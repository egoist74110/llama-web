// llama.cpp runtime acquisition: find installed versions under data/runtime/llama.cpp and, when
// there is none, download the latest official Release (CUDA build + cudart), verify SHA-256 and
// unpack into a version directory. The version directory only appears (by rename) once it is
// complete, so a failed download never leaves a half-installed version. The full update /
// rollback flow is stage 4 (updater); this module is the initial-fetch part.
import { createHash } from 'node:crypto'
import { chmodSync, createReadStream, createWriteStream, existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync, rmdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { checkExtractedTree, extractArchive, type ArchiveOptions } from './archive'
import { pickCuda, type CudaLimits } from './cuda'
import { freeBytes, neededBytes } from './disk-space'
import { STANDALONE_NETWORK, NetworkAccess, canMirror, officialFirst, sourceFailed, type DigestSource } from './net'
import { apiFallbackCode, fetchExpandedAssets, fetchReleasesAtom, fillAssetDigests } from './github-feed'
import { legacyWindows, targetKey, type RuntimeTarget } from './platform'

const REPO = 'ggml-org/llama.cpp'
const TAG_RE = /^b\d+$/
export const STABLE_TAG_RE = /^v\d+\.\d+\.\d+$/
export type ReleaseChannel = 'stable' | 'prerelease'

export type RuntimeErrorCode =
  | 'network' | 'rate-limited' | 'http' | 'no-nightly-tag' | 'bad-tag' | 'asset-missing' | 'no-digest' | 'digest-mismatch' | 'extract-failed' | 'extract-too-large' | 'no-server-exe' | 'no-compatible-cuda' | 'disk-space'

export class RuntimeError extends Error {
  constructor(public code: RuntimeErrorCode, message: string, public detail?: string, public assets?: Array<{ name: string, url: string }>) {
    super(message)
    this.name = 'RuntimeError'
  }
}

export const versionsDir = (dataDir: string, target?: RuntimeTarget) => join(dataDir, 'runtime', 'llama.cpp', ...(target ? [targetKey(target)] : []))
export const serverExeName = (platform = process.platform) => (platform === 'win32' ? 'llama-server.exe' : 'llama-server')

/** Installed version tags (`b1234`) that contain a llama-server binary, newest first. */
export function listInstalled(dataDir: string, platform = process.platform, target?: RuntimeTarget): string[] {
  if (target) return [...new Set([
    ...listTags(versionsDir(dataDir, target), target.os),
    ...(legacyWindows(target) ? listTags(versionsDir(dataDir), 'win32') : []),
  ])].sort((a, b) => Number(b.slice(1)) - Number(a.slice(1)))
  return listTags(versionsDir(dataDir), platform)
}
function listTags(dir: string, platform: NodeJS.Platform): string[] {
  let names: string[]
  try {
    names = readdirSync(dir)
  } catch {
    return []
  }
  return names
    .filter(n => TAG_RE.test(n) && existsSync(join(dir, n, serverExeName(platform))))
    .sort((a, b) => Number(b.slice(1)) - Number(a.slice(1)))
}
export function installedDir(dataDir: string, tag: string, target?: RuntimeTarget): string {
  const scoped = join(versionsDir(dataDir, target), tag)
  if (target && legacyWindows(target) && !existsSync(join(scoped, serverExeName(target.os)))) {
    const old = join(versionsDir(dataDir), tag)
    if (existsSync(join(old, 'llama-server.exe'))) return old
  }
  return scoped
}

export interface ReleaseAsset {
  name: string
  browser_download_url: string
  /** `sha256:<hex>` as published by GitHub. */
  digest?: string | null
  /** Size in bytes as published by GitHub (absent in test fixtures). */
  size?: number
  digestSource?: DigestSource
}

export interface LatestBuild {
  tag: string
  stable?: string
  bin: ReleaseAsset
  digestSource?: DigestSource
  cudart?: ReleaseAsset
}

export type FetchFn = (url: string, init?: RequestInit) => Promise<Response>

const HEADERS = { 'User-Agent': 'llama-web', Accept: 'application/vnd.github+json' }

/**
 * Limits for the update / download HTTP calls. `signal` cancels everything (shutdown). `timeoutMs`
 * bounds a whole small request (answer and body); `stallMs` bounds the wait for the answer of a
 * download and then the silence between two chunks of its body (a big file may take as long as it needs).
 */
export interface NetOptions {
  signal?: AbortSignal
  retryDelaysMs?: readonly number[]
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>
  timeoutMs?: number
  stallMs?: number
  /** Download progress: bytes received so far and the announced size (null when unknown). */
  onProgress?: (received: number, total: number | null) => void
}

const DEFAULT_TIMEOUT_MS = 30_000
const DEFAULT_STALL_MS = 30_000

/**
 * Settles like `p`, but rejects as soon as `signal` aborts (also when `p` itself ignores the signal).
 * `p` always gets its handlers first, so a rejection of `p` after the abort is never unhandled.
 */
function abortable<T>(p: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason)
    p.then(
      (v) => { signal.removeEventListener('abort', onAbort); resolve(v) },
      (e) => { signal.removeEventListener('abort', onAbort); reject(e) },
    )
    if (signal.aborted) return onAbort()
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

/** Controller that aborts with the outer signal or after `ms` of `arm`ed time. Own timers: Bun's AbortSignal.timeout does not keep tests honest. */
function guard(outer: AbortSignal | undefined, ms: number) {
  const ac = new AbortController()
  const onOuter = () => ac.abort(outer!.reason ?? new Error('aborted'))
  if (outer?.aborted) onOuter()
  else outer?.addEventListener('abort', onOuter, { once: true })
  let timer: ReturnType<typeof setTimeout> | undefined
  const arm = (ms2 = ms) => {
    clearTimeout(timer)
    timer = setTimeout(() => ac.abort(new Error('timeout')), ms2)
  }
  arm()
  return {
    signal: ac.signal,
    arm,
    done() {
      clearTimeout(timer)
      outer?.removeEventListener('abort', onOuter)
    },
  }
}

async function fetchChecked(fetchFn: FetchFn, url: string, signal: AbortSignal, headers?: HeadersInit): Promise<Response> {
  let res: Response
  try {
    // Already cancelled (shutdown while an earlier step was still running): do not start a request at all.
    if (signal.aborted) throw signal.reason ?? new Error('aborted')
    res = await abortable(fetchFn(url, { headers: { ...HEADERS, ...headers }, signal }), signal)
  } catch (e) {
    throw new RuntimeError('network', `Cannot reach ${new URL(url).host}`, 'Request failed or timed out')
  }
  if (!res.ok) {
    let limited = res.status === 429 || (res.status === 403 && (res.headers.get('x-ratelimit-remaining') === '0' || res.headers.has('retry-after')))
    if (res.status === 403 && !limited) {
      // Secondary limits may only be identified by the response message. Never log the body:
      // GitHub includes the client's IP in some errors.
      try { limited = /rate limit/i.test(await abortable(res.text(), signal)) } catch { /* Keep the HTTP error. */ }
    } else {
      await abortable(res.body?.cancel().catch(() => {}) ?? Promise.resolve(), signal).catch(() => {})
    }
    throw new RuntimeError(limited ? 'rate-limited' : 'http', `${new URL(url).host} answered ${res.status}`, `HTTP ${res.status} ${new URL(url).host}`)
  }
  return res
}

/** GET with a limit on the wait for the answer; the body is the caller's (see `download`). */
export async function getOk(fetchFn: FetchFn, url: string, net: NetOptions = {}): Promise<Response> {
  const g = guard(net.signal, net.stallMs ?? net.timeoutMs ?? DEFAULT_TIMEOUT_MS)
  try {
    return await fetchChecked(fetchFn, url, g.signal)
  } finally {
    g.done()
  }
}

/** GET and read the whole body as JSON / text within `timeoutMs`. */
export async function getBody(fetchFn: FetchFn, url: string, kind: 'json' | 'text', net: NetOptions = {}): Promise<unknown> {
  const g = guard(net.signal, net.timeoutMs ?? DEFAULT_TIMEOUT_MS)
  try {
    const res = await fetchChecked(fetchFn, url, g.signal)
    try {
      return await abortable(kind === 'json' ? res.json() : res.text(), g.signal)
    } catch (e) {
      sourceFailed(fetchFn)
      throw new RuntimeError('network', `Cannot read ${new URL(url).host}`, 'Request failed or timed out')
    }
  } finally {
    g.done()
  }
}

interface BuildMetadata {
  tag: string
  stable?: string
  assets: ReleaseAsset[]
}

async function resolveViaApi(fetchFn: FetchFn, net: NetOptions): Promise<BuildMetadata> {
  const latest = await getBody(fetchFn, `https://api.github.com/repos/${REPO}/releases/latest`, 'json', net) as { tag_name?: unknown, assets?: ReleaseAsset[] }
  const pointer = latest.assets?.find(a => a.name === 'nightly-tag.txt')
  if (!pointer) throw new RuntimeError('no-nightly-tag', 'nightly-tag.txt not found in the latest release')
  const tag = String(await getBody(fetchFn, pointer.browser_download_url, 'text', net)).trim()
  if (!TAG_RE.test(tag)) throw new RuntimeError('bad-tag', 'Unexpected nightly tag', tag)
  const rel = await getBody(fetchFn, `https://api.github.com/repos/${REPO}/releases/tags/${tag}`, 'json', net) as { assets?: ReleaseAsset[] }
  const stable = typeof latest.tag_name === 'string' && STABLE_TAG_RE.test(latest.tag_name) ? latest.tag_name : undefined
  return { tag, assets: rel.assets ?? [], ...(stable ? { stable } : {}) }
}

/** Same answer without the API: the pointer file by its stable "latest download" URL, the assets from the release page. */
async function resolveViaWeb(fetchFn: FetchFn, net: NetOptions): Promise<BuildMetadata> {
  const tag = String(await getBody(fetchFn, `https://github.com/${REPO}/releases/latest/download/nightly-tag.txt`, 'text', net)).trim()
  if (!TAG_RE.test(tag)) throw new RuntimeError('bad-tag', 'Unexpected nightly tag', tag)
  return { tag, assets: await fetchExpandedAssets(fetchFn, REPO, tag, net) }
}

async function resolvePrereleaseViaApi(fetchFn: FetchFn, net: NetOptions): Promise<BuildMetadata[]> {
  const releases = await getBody(fetchFn, `https://api.github.com/repos/${REPO}/releases?per_page=10`, 'json', net) as
    Array<{ tag_name: string, prerelease: boolean, draft: boolean, assets: ReleaseAsset[] }>
  return releases.filter(r => r.prerelease && !r.draft && TAG_RE.test(r.tag_name))
    .map(r => ({ tag: r.tag_name, assets: r.assets }))
}

/** The Atom feed has no prerelease flag. The official repository publishes numbered builds as prereleases. */
async function* resolvePrereleaseViaWeb(fetchFn: FetchFn, net: NetOptions): AsyncGenerator<BuildMetadata> {
  const tags = (await fetchReleasesAtom(fetchFn, REPO, net)).map(r => r.tag_name)
    .filter((tag): tag is string => typeof tag === 'string' && TAG_RE.test(tag))
  for (const tag of tags.slice(0, 10)) {
    yield { tag, assets: await fetchExpandedAssets(fetchFn, REPO, tag, net) }
  }
}

async function findCompatiblePrerelease(
  releases: Iterable<BuildMetadata> | AsyncIterable<BuildMetadata>,
  select: (build: BuildMetadata) => LatestBuild,
): Promise<BuildMetadata> {
  for await (const build of releases) {
    try {
      select(build)
      return build
    } catch (e) {
      if (!(e instanceof RuntimeError) || e.code !== 'asset-missing') throw e
    }
  }
  throw new RuntimeError('asset-missing', 'No compatible official prerelease in the recent releases')
}

/**
 * The official "latest" release only carries a pointer (nightly-tag.txt) to the newest binary
 * build; resolve it, then pick that build's CUDA assets.
 */
export async function resolveLatest(fetchFn: FetchFn, cudaRuntime: string, platform = process.platform, net: NetOptions = {}, target?: RuntimeTarget, limits?: CudaLimits | null, releaseChannel: ReleaseChannel = 'stable'): Promise<LatestBuild> {
  const metadata = await officialFirst(fetchFn, async f => {
    const select = (found: BuildMetadata) => selectBuild(found, cudaRuntime, platform, target, limits)
    let found: BuildMetadata
    try {
      found = releaseChannel === 'prerelease'
        ? await findCompatiblePrerelease(await resolvePrereleaseViaApi(f, net), select)
        : await resolveViaApi(f, net)
    }
    catch (e) {
      if (!(e instanceof RuntimeError) || !(apiFallbackCode(e) || e.code === 'network' && canMirror(fetchFn)) || net.signal?.aborted) throw e
      try {
        found = releaseChannel === 'prerelease'
          ? await findCompatiblePrerelease(resolvePrereleaseViaWeb(f, net), select)
          : await resolveViaWeb(f, net)
      } catch { throw e }
    }
    try {
      let build = select(found)
      const hasDigest = (a: ReleaseAsset | undefined) => !a || /^sha256:[0-9a-f]{64}$/i.test(a.digest ?? '')
      if (!hasDigest(build.bin) || !hasDigest(build.cudart)) {
        found.assets = await fillAssetDigests(f, REPO, found.tag, found.assets, net)
        build = select(found)
        if (!hasDigest(build.bin) || !hasDigest(build.cudart)) throw new RuntimeError('no-digest', 'Release asset has no SHA-256 digest')
      }
      return { ...build, ...(found.stable ? { stable: found.stable } : {}) }
    } catch (e) {
      if (e instanceof RuntimeError) e.assets = found.assets.filter(a => /^(llama-|cudart-)/.test(a.name) && a.browser_download_url.startsWith('https://github.com/')).map(a => ({ name: a.name, url: a.browser_download_url }))
      throw e
    }
  })
  const build = metadata.value
  for (const a of [build.bin, build.cudart]) if (a) a.digestSource = metadata.digestSource
  return { ...build, digestSource: metadata.digestSource }
}

function selectBuild({ tag, assets }: { tag: string, assets: ReleaseAsset[] }, cudaRuntime: string, platform: NodeJS.Platform, target?: RuntimeTarget, limits?: CudaLimits | null): LatestBuild {
  const os = platform === 'win32' ? 'win' : 'linux'
  if (target?.acceleration === 'vulkan' && (target.os !== 'win32' || target.arch !== 'x64')) throw new RuntimeError('asset-missing', 'Unsupported Vulkan target')
  if (target && target.acceleration !== 'cuda') {
    const name = target.os === 'win32' ? `llama-${tag}-bin-win-${target.acceleration === 'vulkan' ? 'vulkan' : 'cpu'}-${target.arch}.zip`
      : target.os === 'darwin' ? `llama-${tag}-bin-macos-${target.arch}.tar.gz` : ''
    const bin = assets.find(a => a.name === name)
    if (!bin) throw new RuntimeError('asset-missing', 'Release asset not found', name || `${target.os}/${target.arch}`)
    return { tag, bin }
  }
  if (target && (target.os !== 'win32' || target.arch !== 'x64')) throw new RuntimeError('asset-missing', 'Unsupported CUDA target')
  const pair = (cuda: string) => ({
    bin: assets.find(a => a.name === `llama-${tag}-bin-${os}-cuda-${cuda}-x64.zip`),
    cudart: assets.find(a => a.name === `cudart-llama-bin-${os}-cuda-${cuda}-x64.zip`),
  })
  const names = assets.map(a => a.name)
  // Empty `cudaRuntime` = automatic: the newest runtime the driver and GPU can run (decision 37); a value is the user's override.
  const cuda = cudaRuntime ? pickCudaVersion(names, tag, os, cudaRuntime) : pickCuda(cudaVersions(names, tag, os), limits ?? null)
  const { bin, cudart } = pair(cuda ?? cudaRuntime)
  if (!bin) throw new RuntimeError('asset-missing', 'Release asset not found', `llama-${tag}-bin-${os}-cuda-${cudaRuntime}-x64.zip`)
  if (!cudart) throw new RuntimeError('asset-missing', 'Release asset not found', `cudart-llama-bin-${os}-cuda-${cudaRuntime}-x64.zip`)
  return { tag, bin, cudart }
}

/** CUDA versions (`13.3`) a release ships with both the build and its cudart. */
export function cudaVersions(names: string[], tag: string, os: string): string[] {
  const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const binRe = new RegExp(`^llama-${esc(tag)}-bin-${os}-cuda-(\\d+)\\.(\\d+)-x64\\.zip$`)
  return names
    .map(n => binRe.exec(n))
    .filter((m): m is RegExpExecArray => !!m)
    .filter(m => names.includes(`cudart-llama-bin-${os}-cuda-${m[1]}.${m[2]}-x64.zip`))
    .map(m => `${m[1]}.${m[2]}`)
}

/**
 * CUDA version to download: the configured one when the release has it, otherwise the newest
 * minor of the same major (CUDA minor-version compatibility; releases move e.g. 13.3 → 13.4).
 * Only versions that ship both the build and the matching cudart count. Null when none fits.
 */
export function pickCudaVersion(names: string[], tag: string, os: string, wanted: string): string | null {
  const available = cudaVersions(names, tag, os).map(v => ({ v, major: Number(v.split('.')[0]), minor: Number(v.split('.')[1]) }))
  if (available.some(a => a.v === wanted)) return wanted
  const major = Number(wanted.split('.')[0])
  const same = available.filter(a => a.major === major).sort((a, b) => b.minor - a.minor)
  return same[0]?.v ?? null
}

export async function sha256File(file: string): Promise<string> {
  const h = createHash('sha256')
  await pipeline(createReadStream(file), h)
  return h.digest('hex')
}

/**
 * Download one asset to `file` and check its SHA-256; returns the SHA-256 of the file. A stalled
 * connection or a shutdown ends it as `network`. Without a published digest it fails (`no-digest`)
 * unless `allowMissingDigest` is set (hand-added sources: the caller shows the value and asks).
 */
const PART_TTL = 7 * 24 * 60 * 60_000
const downloading = new Set<string>()

/** Expired resumable data is never considered installed. Called at startup and before another download. */
export function cleanupParts(dir: string, now = Date.now()): void {
  let names: string[]
  try { names = readdirSync(dir) } catch { return }
  for (const name of names) {
    if (!name.endsWith('.part') && !name.endsWith('.part.json')) continue
    const part = join(dir, name.replace(/\.json$/, ''))
    if (downloading.has(part.slice(0, -5))) continue
    try {
      if (now - statSync(part).mtimeMs < PART_TTL && existsSync(`${part}.json`)) continue
    } catch { /* Orphan sidecar. */ }
    rmSync(part, { force: true }); rmSync(`${part}.json`, { force: true })
  }
}

/** Disk-space accounting uses only a matching, unexpired, digest-bound partial file. */
export function resumableBytes(asset: ReleaseAsset, file: string, now = Date.now()): number {
  const expected = /^sha256:([0-9a-f]{64})$/i.exec(asset.digest ?? '')?.[1]?.toLowerCase()
  if (!expected) return 0
  try {
    const meta = JSON.parse(readFileSync(`${file}.part.json`, 'utf8'))
    const st = statSync(`${file}.part`)
    return meta.sha256 === expected && meta.size === (asset.size ?? null) && meta.name === asset.name
      && now - st.mtimeMs < PART_TTL && (asset.size === undefined || st.size <= asset.size) ? st.size : 0
  } catch { return 0 }
}

function waitRetry(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const stop = () => { clearTimeout(timer); signal?.removeEventListener('abort', stop); reject(new Error('Cancelled')) }
    const timer = setTimeout(() => { signal?.removeEventListener('abort', stop); resolve() }, ms)
    signal?.addEventListener('abort', stop, { once: true })
    if (signal?.aborted) stop()
  })
}

export async function download(fetchFn: FetchFn, asset: ReleaseAsset, file: string, net: NetOptions = {}, allowMissingDigest = false, freeOf: (dir: string) => number | null = freeBytes): Promise<string> {
  const expected = /^sha256:([0-9a-f]{64})$/i.exec(asset.digest ?? '')?.[1]?.toLowerCase()
  if (!expected && !allowMissingDigest) throw new RuntimeError('no-digest', 'Release asset has no SHA-256 digest', asset.name)
  if (downloading.has(file)) throw new RuntimeError('network', 'Download already in progress')
  mkdirSync(dirname(file), { recursive: true })
  cleanupParts(dirname(file))
  downloading.add(file)
  const part = `${file}.part`, sidecar = `${part}.json`
  const identity = JSON.stringify({ sha256: expected ?? null, size: asset.size ?? null, name: asset.name })
  const drop = () => { rmSync(part, { force: true }); rmSync(sidecar, { force: true }) }
  const sizeOf = () => { try { return statSync(part).size } catch { return 0 } }
  try {
    let same = false
    try { same = !!expected && readFileSync(sidecar, 'utf8') === identity } catch { /* New asset. */ }
    if (!same || (asset.size !== undefined && sizeOf() > asset.size)) drop()
    if (expected) {
      const tmp = `${sidecar}.tmp`
      try { writeFileSync(tmp, identity); renameSync(tmp, sidecar) } finally { rmSync(tmp, { force: true }) }
    }
    const delays = net.retryDelaysMs ?? [2000, 5000, 10000]
    for (let attempt = 0; ; attempt++) {
      if (net.signal?.aborted) throw new RuntimeError('network', 'Download cancelled')
      let offset = expected ? sizeOf() : 0
      // Expanded-assets metadata can omit size. A fully received part must not get stuck on HTTP 416.
      if (expected && offset > 0 && asset.size === undefined && await sha256File(part) === expected) {
        if (net.signal?.aborted) throw new RuntimeError('network', 'Download cancelled')
        renameSync(part, file); rmSync(sidecar, { force: true })
        net.onProgress?.(offset, offset)
        return expected
      }
      const need = neededBytes(asset.size)
      const remaining = need === null ? null : Math.max(0, need - offset)
      const free = remaining === null ? null : freeOf(dirname(file))
      if (remaining !== null && free !== null && free < remaining) throw new RuntimeError('disk-space', `Not enough free disk space for ${asset.name}`, String(remaining))
      const g = guard(net.signal, net.stallMs ?? DEFAULT_STALL_MS)
      try {
        // A previous attempt may have received every byte before cancellation. Verify without a 416 request.
        if (!(expected && asset.size !== undefined && offset === asset.size && offset > 0)) {
          const res = await fetchChecked(fetchFn, asset.browser_download_url, g.signal, offset ? { Range: `bytes=${offset}-` } : undefined)
          if (!res.body) throw new RuntimeError('network', 'Empty response body', asset.name)
          if (res.status === 206) {
            const range = /^bytes (\d+)-(\d+)\/(\d+|\*)$/.exec(res.headers.get('content-range') ?? '')
            if (!range || Number(range[1]) !== offset || Number(range[2]) < offset || (asset.size !== undefined && Number(range[3]) !== asset.size)) {
              await res.body.cancel(); throw new RuntimeError('http', 'Invalid partial response')
            }
          } else if (res.status === 200) offset = 0
          else { await res.body.cancel(); throw new RuntimeError('http', 'Unexpected download response') }
          const src = Readable.fromWeb(res.body as never)
          const length = Number(res.headers.get('content-length'))
          const total = asset.size ?? (Number.isSafeInteger(length) && length > 0 ? offset + length : null)
          let received = offset
          net.onProgress?.(received, total)
          g.arm()
          src.on('data', (chunk: Buffer) => { g.arm(); received += chunk.length; net.onProgress?.(received, total) })
          await pipeline(src, createWriteStream(part, { flags: offset ? 'a' : 'w' }), { signal: g.signal })
          if (asset.size !== undefined && received !== asset.size) throw new RuntimeError('network', 'Incomplete download', asset.name)
        }
        const actual = await sha256File(part)
        if (expected && actual !== expected) { drop(); throw new RuntimeError('digest-mismatch', `SHA-256 mismatch: ${asset.name}`) }
        if (net.signal?.aborted) throw new RuntimeError('network', 'Download cancelled')
        renameSync(part, file)
        rmSync(sidecar, { force: true })
        return actual
      } catch (e) {
        if (e instanceof RuntimeError && !['network', 'http'].includes(e.code)) throw e
        const retryable = !(e instanceof RuntimeError) || e.code === 'network' || /^HTTP 5\d\d /.test(e.detail ?? '')
        if (!retryable || net.signal?.aborted || attempt >= delays.length) {
          if (e instanceof RuntimeError) throw e
          throw new RuntimeError('network', `Download interrupted: ${asset.name}`)
        }
        sourceFailed(fetchFn)
      } finally { g.done() }
      try { await (net.sleep ?? waitRetry)(delays[attempt]!, net.signal) }
      catch { throw new RuntimeError('network', 'Download cancelled') }
    }
  } finally {
    downloading.delete(file)
    if (!expected) drop()
  }
}

/** Compatibility alias for the bounded system archive installer. */
export const extractZip = extractArchive

export interface InstallOptions {
  network?: NetworkAccess
  dataDir: string
  /** Empty = automatic (newest runtime the machine can run, see cuda.ts). */
  cudaRuntime: string
  cudaLimits?: CudaLimits | null
  fetch?: FetchFn
  extract?: (zip: string, dest: string, options?: ArchiveOptions) => Promise<void>
  platform?: NodeJS.Platform
  target?: RuntimeTarget
  /** Time limits and the shutdown signal of the HTTP calls. */
  net?: ArchiveOptions
  onStep?: (step: 'resolve' | 'download' | 'extract', detail: string) => void
}

/** Where the binaries ended up: the root of the extraction, or its only sub-directory. */
function findRoot(dir: string, exe: string): string | null {
  if (!existsSync(dir)) return null
  if (existsSync(join(dir, exe))) return dir
  const subs = readdirSync(dir).filter(n => statSync(join(dir, n)).isDirectory())
  return subs.length === 1 && existsSync(join(dir, subs[0]!, exe)) ? join(dir, subs[0]!) : null
}

/** Leftovers of an interrupted install (`.tmp-`) or removal (`.del-`) never count as a version; clear them. */
export function clearLeftovers(dataDir: string, target?: RuntimeTarget): void {
  if (target && legacyWindows(target)) clearLeftovers(dataDir)
  const base = versionsDir(dataDir, target)
  cleanupParts(join(base, '.downloads'))
  let names: string[]
  try { names = readdirSync(base) } catch { return }
  for (const n of names) {
    if (n.startsWith('.tmp-') || n.startsWith('.del-')) {
      try { rmSync(join(base, n), { recursive: true, force: true }) } catch { /* still locked: next start */ }
    }
  }
}

/**
 * Download, verify and install one resolved build; returns its tag. Already installed => no download.
 * Everything happens in a `.tmp-` work directory; the version directory only appears by the final
 * rename, so an interrupted download / extract never leaves a usable-looking half version.
 */
export async function installBuild(build: LatestBuild, opts: InstallOptions): Promise<string> {
  const platform = opts.target?.os ?? opts.platform ?? process.platform
  const fetchFn = opts.fetch ?? (opts.network ?? new NetworkAccess({ settings: () => STANDALONE_NETWORK })).source()
  const extract = opts.extract ?? extractZip
  const exe = serverExeName(platform)
  if (!TAG_RE.test(build.tag)) throw new RuntimeError('bad-tag', 'Invalid build tag')
  const base = versionsDir(opts.dataDir, opts.target)
  mkdirSync(base, { recursive: true })
  const dest = join(base, build.tag)
  if (listInstalled(opts.dataDir, platform, opts.target).includes(build.tag)) return build.tag

  const work = join(base, `.tmp-${build.tag}-${process.pid}`)
  try {
    mkdirSync(join(work, 'dl'), { recursive: true })
    const extracted = join(work, 'out')
    for (const asset of [build.bin, build.cudart].filter((a): a is ReleaseAsset => !!a)) {
      if (asset.name !== asset.name.split(/[\\/]/).pop() || !/\.(zip|tar\.gz|tgz)$/.test(asset.name)) throw new RuntimeError('extract-failed', 'Invalid archive name')
      const zip = join(base, '.downloads', asset.name)
      opts.onStep?.('download', asset.name)
      await download(fetchFn, asset, zip, opts.net)
      opts.onStep?.('extract', asset.name)
      try { await extract(zip, extracted, opts.net) } finally { rmSync(zip, { force: true }) }
      if (opts.net?.signal?.aborted) throw new RuntimeError('extract-failed', 'Extraction cancelled')
    }
    const root = findRoot(extracted, exe)
    if (!root) throw new RuntimeError('no-server-exe', `${exe} not found in the downloaded archive`)
    checkExtractedTree(root)
    if (platform !== 'win32') chmodSync(join(root, exe), 0o755)
    rmSync(dest, { recursive: true, force: true }) // an incomplete directory without the exe
    renameSync(root, dest)
    return build.tag
  } finally {
    try { rmdirSync(join(base, '.downloads')) } catch { /* resumable data remains */ }
    rmSync(work, { recursive: true, force: true })
  }
}

/** Resolve the latest build and install it; returns its tag. */
export async function installLatest(opts: InstallOptions): Promise<string> {
  clearLeftovers(opts.dataDir, opts.target)
  opts.onStep?.('resolve', '')
  const fetchFn = opts.fetch ?? (opts.network ?? new NetworkAccess({ settings: () => STANDALONE_NETWORK })).source()
  const latest = await resolveLatest(fetchFn, opts.cudaRuntime, opts.platform ?? process.platform, opts.net, opts.target, opts.cudaLimits)
  return installBuild(latest, { ...opts, fetch: fetchFn })
}

/**
 * llama.cpp status shown on the page. `ready.note`: `latest` = the current version is the newest
 * release; `updated` = it was just downloaded (from the previous `from`); `pinned` = a version picked
 * by hand stays current although `latest` is installed; `auto-off` = no check (autoUpdate off);
 * `switched` = picked on the settings page just now (rollback).
 * `error.using` is the installed version that keeps being used after a failed check / download.
 */
export type RuntimeStatus =
  | { state: 'idle' }
  | { state: 'disabled' }
  | { state: 'working', digestSource?: DigestSource, step: 'resolve' | 'download' | 'extract', detail: string, tag?: string }
  | { state: 'ready', digestSource?: DigestSource, tag: string, label?: string, note?: 'latest' | 'updated' | 'pinned' | 'auto-off' | 'switched' | 'cached' | 'available', from?: string | null, latest?: string }
  /** `offer`: a user-started check / download failed in a way a mirror may fix; the page then asks which mirror to use (never set by automatic checks). */
  | { state: 'error', digestSource?: DigestSource, assets?: Array<{ name: string, url: string }>, releasesUrl?: string, code: string, detail: string, using?: string | null, usingLabel?: string, offer?: 'check' | 'download' }
