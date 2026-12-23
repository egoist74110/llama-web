import { afterEach, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { VideoFiles, type VideoFileOptions } from '../../server/core/video-files'
import type { RequestMeta } from '../../server/core/request-log'

const base = 'http://localhost/v1/video-files'
const GiB = 1024 ** 3
const local = { ip: '127.0.0.1' }
const lan = { ip: '192.0.2.1' }
const key = { ...local, keyName: 'client', keyId: 'one' }
const cleanups: Array<() => Promise<void>> = []
afterEach(async () => { for (const cleanup of cleanups.splice(0)) await cleanup() })

function setup(options: VideoFileOptions = {}, prepare?: (root: string) => void) {
  const root = mkdtempSync(join(tmpdir(), 'video-files-'))
  prepare?.(root)
  const files = new VideoFiles(root, { free: () => 32 * GiB, ...options })
  cleanups.push(async () => {
    await files.close()
    rmSync(root, { recursive: true, force: true })
  })
  const create = (size: number, meta?: RequestMeta, large = false) => files.handle(new Request(base, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ size, local: large }),
  }), meta)
  const init = async (size: number, meta?: RequestMeta, large = false) => {
    const response = await create(size, meta, large)
    expect(response.status).toBe(201)
    const info = await response.json() as { id: string }
    expect(info.id).toMatch(/^vf_[a-f0-9]{32}$/)
    return info.id
  }
  const get = (id: string, meta?: RequestMeta, method = 'GET') => files.handle(new Request(base + '/' + id, { method }), meta)
  const patch = (id: string, offset: number, body: BodyInit, meta?: RequestMeta, signal?: AbortSignal) =>
    files.handle(new Request(base + '/' + id, { method: 'PATCH', headers: { 'upload-offset': String(offset) }, body, signal }), meta)
  return { root, files, init, create, get, patch }
}

test('chunk upload resumes from the committed offset, never exposes a path and supports repeated acquisition', async () => {
  const { files, init, patch, get } = setup({ now: () => 1 })
  const id = await init(6)
  expect(files.acquire(id)).toBeNull()
  expect(await (await patch(id, 0, 'abc')).json()).toEqual({ id, size: 6, ready: false, offset: 3, expiresAt: 1800001 })
  const conflict = await patch(id, 0, 'abc')
  expect(conflict.status).toBe(409)
  expect(conflict.headers.get('Upload-Offset')).toBe('3')
  expect(await conflict.json()).toMatchObject({ error: { code: 'video_file_offset', type: 'invalid_request_error' } })
  expect((await patch(id, 3, 'xxxx')).status).toBe(413)
  expect(await (await get(id)).json()).toMatchObject({ offset: 3, ready: false })
  expect(await (await patch(id, 3, 'def')).json()).toMatchObject({ offset: 6, ready: true })
  expect((await patch(id, 6, 'g')).status).toBe(409)
  const a = files.acquire(id)!
  const b = files.acquire(id)!
  expect(readFileSync(a.path, 'utf8')).toBe('abcdef')
  expect((await get(id, undefined, 'DELETE')).status).toBe(204)
  expect(files.acquire(id)).toBeNull()
  a.release()
  a.release()
  expect(existsSync(b.path)).toBe(true)
  b.release()
  expect(existsSync(b.path)).toBe(false)
})

test('real HTTP boundary accepts an 8 MiB chunk followed by a final short chunk', async () => {
  const { files } = setup()
  const server = Bun.serve({
    hostname: '127.0.0.1', port: 0,
    fetch: (req, srv) => files.handle(req, { ip: srv.requestIP(req)?.address }),
  })
  try {
    const endpoint = new URL('/v1/video-files', server.url).href
    const size = 8 * 1024 ** 2
    const created = await fetch(endpoint, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ size: size + 1 }),
    })
    expect(created.status).toBe(201)
    const { id } = await created.json() as { id: string }
    for (const offset of [0, size]) {
      const response = await fetch(endpoint + '/' + id, {
        method: 'PATCH', headers: { 'upload-offset': String(offset) },
        body: offset ? Buffer.of(1) : Buffer.alloc(size, 2),
      })
      expect(response.status).toBe(200)
      expect(await response.json()).toMatchObject({ offset: offset ? size + 1 : size, ready: !!offset })
    }
    const lease = files.acquire(id, local)!
    try {
      const bytes = readFileSync(lease.path)
      expect(bytes.length).toBe(size + 1)
      expect(bytes[size - 1]).toBe(2)
      expect(bytes[size]).toBe(1)
    } finally { lease.release() }
  } finally { await server.stop(true) }
})

test('large upload opt-in needs socket loopback, without any public key or forwarding-header shortcut', async () => {
  const { files, init, create, root } = setup()
  expect(await (await files.handle(new Request(base))).json()).toEqual({
    maxBytes: 2 * GiB, localMaxBytes: 10 * GiB, chunkBytes: 8 * 1024 ** 2, ttlMs: 1800000,
  })
  for (const meta of [undefined, lan, key, { ip: 'localhost' }, { ip: '127.0.0.999' }, { ip: '::1', keyName: 'public' }]) {
    expect((await create(3 * GiB, meta, true)).status).toBe(403)
  }
  expect((await create(2 * GiB + 1, local)).status).toBe(413)
  expect((await create(10 * GiB + 1, local, true)).status).toBe(413)
  await init(2 * GiB, key)
  await init(10 * GiB, { ip: '::1' }, true)
  await init(3 * GiB, { ip: '::ffff:127.0.0.1' }, true)
  for (const entry of readdirSync(root)) expect(statSync(join(root, entry)).size).toBe(0)
})

test('GET, PATCH, DELETE and acquire are scoped by key id or socket peer', async () => {
  const { files, init, patch, get } = setup()
  const peers = [key, { ...key, keyId: 'two' }, local, lan, { ip: '192.0.2.2' }, undefined]
  for (const owner of peers) {
    const id = await init(1, owner)
    for (const other of peers.filter(peer => peer !== owner)) {
      expect((await get(id, other)).status).toBe(404)
      expect((await patch(id, 0, 'x', other)).status).toBe(404)
      expect((await get(id, other, 'DELETE')).status).toBe(404)
    }
    expect((await patch(id, 0, 'x', owner)).status).toBe(200)
    for (const other of peers.filter(peer => peer !== owner)) expect(files.acquire(id, other)).toBeNull()
    if (owner === key) expect((await get(id, { ...key, keyName: 'renamed' })).status).toBe(200)
  }
})

test('invalid metadata and excess chunk sizes are rejected without consuming upload space', async () => {
  const { files, root, init, patch, create, get } = setup({ maxBytes: 9 * 1024 ** 2 })
  for (const size of [-1, 0, 1.5, NaN]) expect((await create(size)).status).toBe(400)
  expect((await create(10 * 1024 ** 2)).status).toBe(413)
  expect((await files.handle(new Request(base, { method: 'POST', body: '{}' }))).status).toBe(415)
  expect((await files.handle(new Request(base, { method: 'POST', headers: { 'content-type': 'application/json' }, body: ' '.repeat(4097) }))).status).toBe(413)
  expect(readdirSync(root)).toEqual([])
  const id = await init(9 * 1024 ** 2)
  const oversized = new ReadableStream({ start(c) {
    c.enqueue(new Uint8Array(8 * 1024 ** 2))
    c.enqueue(new Uint8Array(1))
    c.close()
  } })
  expect((await patch(id, 0, oversized)).status).toBe(413)
  expect(await (await get(id)).json()).toMatchObject({ offset: 0 })
})

test('reservations cover unfinished files, available disk is checked again before every commit', async () => {
  let available = 20
  const { create, init, get, patch } = setup({ maxTotalBytes: 16, reserveBytes: 4, free: () => available })
  const id = await init(12)
  expect((await create(5)).status).toBe(507)
  available = 15
  expect((await patch(id, 0, 'x')).status).toBe(507)
  available = 16
  expect((await patch(id, 0, 'x')).status).toBe(200)
  expect((await get(id, undefined, 'DELETE')).status).toBe(204)
  expect((await create(12)).status).toBe(201)
})

test('cancelling a stalled writer unlocks retries, deleting and closing cancel outstanding reads', async () => {
  const { files, root, init, create, get, patch } = setup({ maxConcurrent: 2 })
  const id = await init(1)
  const next = await init(1)
  const ac = new AbortController()
  const first = patch(id, 0, new ReadableStream(), undefined, ac.signal)
  expect((await patch(id, 0, 'a')).status).toBe(409)
  const second = patch(next, 0, new ReadableStream())
  expect((await create(1)).status).toBe(429)
  ac.abort()
  expect((await first).status).toBe(408)
  expect((await get(next, undefined, 'DELETE')).status).toBe(204)
  expect((await second).ok).toBe(false)
  const last = patch(id, 0, new ReadableStream())
  await files.close()
  expect((await last).ok).toBe(false)
  expect(readdirSync(root)).toEqual([])
  expect((await create(1)).status).toBe(503)
})

test('expiry revokes new leases and evicts cached data while existing readers finish', async () => {
  let now = 0
  const expired: string[] = []
  const { files, root, init, get, patch } = setup({ now: () => now, ttlMs: 1000, onRemove: id => expired.push(id) })
  const id = await init(1)
  await patch(id, 0, 'x')
  now = 500
  const lease = files.acquire(id)!
  now = 1000
  expect((await get(id)).status).toBe(200)
  now = 1500
  expect(files.acquire(id)).toBeNull()
  expect((await get(id)).status).toBe(404)
  expect(expired).toEqual([id])
  expect(readFileSync(lease.path, 'utf8')).toBe('x')
  lease.release()
  expect(readdirSync(root)).toEqual([])
})

test('startup removes only owned orphan names and replacement files cannot be written or removed', async () => {
  const { root, init, patch, files } = setup({}, root => {
    writeFileSync(join(root, 'vf_' + 'a'.repeat(32) + '.upload'), 'orphan')
    writeFileSync(join(root, 'notes.upload'), 'keep')
  })
  expect(readdirSync(root)).toEqual(['notes.upload'])
  const id = await init(1)
  const path = join(root, id + '.upload')
  renameSync(path, join(root, 'moved'))
  writeFileSync(path, '')
  expect((await patch(id, 0, 'x')).status).toBe(500)
  await files.close()
  expect(readFileSync(path, 'utf8')).toBe('')
})
