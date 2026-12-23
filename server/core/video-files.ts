// Ephemeral uploads. The service owns the data-directory lock before constructing this store.
import { randomBytes } from 'node:crypto'
import { closeSync, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, unlinkSync, type Stats } from 'node:fs'
import { open } from 'node:fs/promises'
import { isIP } from 'node:net'
import { join } from 'node:path'
import { freeBytes } from './disk-space'
import { t } from './i18n'
import type { RequestMeta } from './request-log'

const GiB = 1024 ** 3
const CHUNK = 8 * 1024 ** 2
const BASE = '/v1/video-files'
const HEADERS = { 'cache-control': 'no-store' }

export interface VideoFileOptions {
  maxBytes?: number
  localMaxBytes?: number
  maxTotalBytes?: number
  reserveBytes?: number
  maxConcurrent?: number
  maxFiles?: number
  ttlMs?: number
  onRemove?: (id: string) => void
  now?: () => number
  free?: (path: string) => number | null
}

interface Upload {
  id: string
  owner: string
  path: string
  identity: Stats
  size: number
  offset: number
  expiresAt: number
  removed: boolean
  refs: number
  writer?: AbortController
}

type Failure = 'invalid' | 'limit' | 'local' | 'missing' | 'busy' | 'offset' | 'space' | 'io' | 'timeout'
class UploadError extends Error {
  constructor(readonly status: number, readonly code: Failure, readonly offset?: number) { super(code) }
}

function failure({ status, code, offset }: UploadError) {
  const type = status === 404 ? 'not_found_error' : status < 500 ? 'invalid_request_error' : 'server_error'
  const headers = new Headers(HEADERS)
  if (offset !== undefined) headers.set('Upload-Offset', String(offset))
  return Response.json({ error: { message: t.api.videoFile[code], type, code: 'video_file_' + code } }, { status, headers })
}

function statusOf(file: Upload, status = 200) {
  const { id, size, offset, expiresAt } = file
  return Response.json({ id, size, offset, ready: offset === size, expiresAt }, { status, headers: HEADERS })
}

// Trust only socket metadata from the listener. An unknown peer may upload but never opt into local mode.
function ownerOf(meta?: RequestMeta): string | null {
  if (meta?.keyId != null || meta?.keyName != null) return meta.keyId ? 'key:' + meta.keyId : null
  const ip = meta?.ip?.toLowerCase()
  if (!ip) return 'unknown'
  const v4 = ip.replace(/^::ffff:/, '')
  return ip === '::1' || (isIP(v4) === 4 && v4.startsWith('127.')) ? 'loopback' : 'ip:' + ip
}

function same(a: Stats, b: Stats) {
  return a.dev === b.dev && a.ino === b.ino
}

/** Bound memory even without Content-Length. No data reaches disk until this entire chunk arrives. */
async function readChunk(req: Request, limit: number, signal: AbortSignal): Promise<Buffer> {
  const declared = req.headers.get('content-length')
  if (!req.body || (declared !== null && !/^\d+$/.test(declared))) throw new UploadError(400, 'invalid')
  const capacity = declared === null ? limit : Number(declared)
  if (capacity > limit) throw new UploadError(413, 'limit')
  const bytes = Buffer.allocUnsafe(capacity)
  const reader = req.body.getReader()
  const cancel = () => { void reader.cancel().catch(() => {}) }
  signal.addEventListener('abort', cancel, { once: true })
  let total = 0
  try {
    while (!signal.aborted) {
      const { done, value } = await reader.read()
      if (done) break
      if (value.length > capacity - total) { cancel(); throw new UploadError(413, 'limit') }
      bytes.set(value, total)
      total += value.length
    }
    if (signal.aborted) throw new UploadError(408, 'timeout')
    if (!total || (declared !== null && total !== capacity)) throw new UploadError(400, 'invalid')
    return bytes.subarray(0, total)
  } finally {
    signal.removeEventListener('abort', cancel)
    reader.releaseLock()
  }
}

export class VideoFiles {
  private readonly files = new Map<string, Upload>()
  private readonly pending = new Set<Promise<Response>>()
  private readonly stop = new AbortController()
  private readonly timer: ReturnType<typeof setInterval>
  private readonly limits: { maxBytes: number, localMaxBytes: number, chunkBytes: number, ttlMs: number }
  private readonly now: () => number
  private readonly directory?: Stats

  constructor(private readonly root: string, private readonly options: VideoFileOptions = {}) {
    this.now = options.now ?? Date.now
    this.limits = {
      maxBytes: options.maxBytes ?? 2 * GiB, localMaxBytes: options.localMaxBytes ?? 10 * GiB,
      chunkBytes: CHUNK, ttlMs: options.ttlMs ?? 30 * 60_000,
    }
    try {
      mkdirSync(root, { recursive: true, mode: 0o700 })
      const directory = lstatSync(root)
      if (directory.isDirectory()) {
        for (const entry of readdirSync(root, { withFileTypes: true })) {
          if (entry.isFile() && /^vf_[a-f0-9]{32}\.upload$/.test(entry.name)) unlinkSync(join(root, entry.name))
        }
        this.directory = directory
      }
    } catch { /* Disable uploads if the temporary directory cannot be safely prepared. */ }
    this.timer = setInterval(() => this.sweep(), Math.min(60_000, this.limits.ttlMs))
    this.timer.unref()
  }

  private verifyRoot() {
    const dir = lstatSync(this.root)
    if (!this.directory || !dir.isDirectory() || !same(this.directory, dir)) throw new UploadError(500, 'io')
  }

  private remove(file: Upload) {
    if (!file.removed) {
      file.removed = true
      file.writer?.abort()
      try { this.options.onRemove?.(file.id) } catch { /* Cache eviction cannot block disk cleanup. */ }
    }
    if (file.refs || file.writer) return
    try {
      this.verifyRoot()
      const stat = lstatSync(file.path, { throwIfNoEntry: false })
      if (stat?.isFile() && same(stat, file.identity)) unlinkSync(file.path)
      this.files.delete(file.id)
    } catch { /* Retry next sweep. Retain the reservation while unlink is pending. */ }
  }

  private sweep() {
    const now = this.now()
    for (const file of this.files.values()) {
      if (file.removed || file.expiresAt <= now) this.remove(file)
    }
  }

  private lookup(id: string, meta?: RequestMeta) {
    const file = this.files.get(id)
    if (!file || file.removed || file.owner !== ownerOf(meta)) return null
    if (file.expiresAt <= this.now()) { this.remove(file); return null }
    return file
  }

  acquire(id: string, meta?: RequestMeta): { path: string, release(): void } | null {
    const file = this.lookup(id, meta)
    if (!file || file.writer || file.offset !== file.size) return null
    try {
      this.verifyRoot()
      const stat = lstatSync(file.path)
      if (!stat.isFile() || stat.nlink !== 1 || !same(stat, file.identity) || stat.size !== file.size) return null
    } catch { return null }
    file.expiresAt = this.now() + this.limits.ttlMs
    file.refs++
    let released = false
    return { path: file.path, release: () => {
      if (released) return
      released = true
      file.refs--
      if (file.removed || file.expiresAt <= this.now()) this.remove(file)
    } }
  }

  private checkSpace(extra: number) {
    this.verifyRoot()
    let total = extra
    let needed = extra + (this.options.reserveBytes ?? GiB)
    for (const file of this.files.values()) {
      total += file.size
      needed += file.size - file.offset
    }
    const free = (this.options.free ?? freeBytes)(this.root)
    if (total > (this.options.maxTotalBytes ?? 20 * GiB) || free === null || free < needed) throw new UploadError(507, 'space')
  }

  private create(body: Buffer, owner: string) {
    let data
    try { data = JSON.parse(body.toString()) } catch { throw new UploadError(400, 'invalid') }
    if (!Number.isSafeInteger(data?.size) || data.size <= 0 || (data.local !== undefined && typeof data.local !== 'boolean')) {
      throw new UploadError(400, 'invalid')
    }
    if (data.local && owner !== 'loopback') throw new UploadError(403, 'local')
    if (data.size > (data.local ? this.limits.localMaxBytes : this.limits.maxBytes)) throw new UploadError(413, 'limit')
    this.sweep()
    if (this.files.size >= (this.options.maxFiles ?? 64)) throw new UploadError(429, 'busy')
    this.checkSpace(data.size)
    const id = 'vf_' + randomBytes(16).toString('hex')
    const path = join(this.root, id + '.upload')
    const fd = openSync(path, 'wx', 0o600)
    let identity: Stats
    try { identity = fstatSync(fd) } finally { closeSync(fd) }
    const file = { id, path, identity, owner, size: data.size, offset: 0, expiresAt: this.now() + this.limits.ttlMs, refs: 0, removed: false }
    this.files.set(id, file)
    return statusOf(file, 201)
  }

  private async patch(req: Request, file: Upload, signal: AbortSignal) {
    if (file.writer || file.offset === file.size || req.headers.get('upload-offset') !== String(file.offset)) {
      throw new UploadError(409, 'offset', file.offset)
    }
    file.writer = new AbortController()
    const active = AbortSignal.any([signal, file.writer.signal])
    try {
      const bytes = await readChunk(req, Math.min(CHUNK, file.size - file.offset), active)
      if (active.aborted) throw new UploadError(408, 'timeout')
      this.checkSpace(0)
      try {
        const handle = await open(file.path, 'r+')
        try {
          const stat = await handle.stat()
          if (!same(stat, file.identity) || stat.nlink !== 1 || stat.size !== file.offset) throw new UploadError(500, 'io')
          let written = 0
          while (written < bytes.length) {
            const { bytesWritten } = await handle.write(bytes, written, bytes.length - written, file.offset + written)
            if (!bytesWritten) throw new UploadError(500, 'io')
            written += bytesWritten
          }
        } finally { await handle.close() }
      } catch (e) {
        this.remove(file)
        throw e
      }
      if (file.removed) throw new UploadError(404, 'missing')
      file.offset += bytes.length
      file.expiresAt = this.now() + this.limits.ttlMs
      return statusOf(file)
    } finally {
      file.writer = undefined
      if (file.removed) this.remove(file)
    }
  }

  private async route(req: Request, meta?: RequestMeta): Promise<Response> {
    if (this.stop.signal.aborted) throw new UploadError(503, 'busy')
    const path = new URL(req.url).pathname
    const owner = ownerOf(meta)
    if (!owner) throw new UploadError(403, 'local')
    let file: Upload | null = null
    if (path === BASE) {
      if (req.method === 'GET') return Response.json(this.limits, { headers: HEADERS })
      if (req.method !== 'POST') throw new UploadError(405, 'invalid')
      if (!/^application\/json(?:\s*;|$)/i.test(req.headers.get('content-type') ?? '')) throw new UploadError(415, 'invalid')
    } else {
      if (!path.startsWith(BASE + '/')) throw new UploadError(404, 'missing')
      file = this.lookup(path.slice(BASE.length + 1), meta)
      if (!file) throw new UploadError(404, 'missing')
      if (req.method === 'GET') return statusOf(file)
      if (req.method === 'DELETE') { this.remove(file); return new Response(null, { status: 204, headers: HEADERS }) }
      if (req.method !== 'PATCH') throw new UploadError(405, 'invalid')
    }
    if (this.pending.size >= (this.options.maxConcurrent ?? 4)) throw new UploadError(429, 'busy')
    const signal = AbortSignal.any([this.stop.signal, req.signal, AbortSignal.timeout(60_000)])
    if (file) return this.patch(req, file, signal)
    const bytes = await readChunk(req, 4096, signal)
    if (signal.aborted) throw new UploadError(408, 'timeout')
    return this.create(bytes, owner)
  }

  async handle(req: Request, meta?: RequestMeta): Promise<Response> {
    const result = this.route(req, meta)
    this.pending.add(result)
    try { return await result } catch (e) {
      if (!req.bodyUsed) void req.body?.cancel().catch(() => {})
      return failure(e instanceof UploadError ? e : new UploadError(500, 'io'))
    } finally { this.pending.delete(result) }
  }

  async close(): Promise<void> {
    clearInterval(this.timer)
    this.stop.abort()
    for (const file of this.files.values()) this.remove(file)
    await Promise.allSettled(this.pending)
  }
}
