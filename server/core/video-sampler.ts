import { spawn } from 'node:child_process'
import { mkdtemp, open, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { killTree } from './runner'

type Failure = 'video_invalid' | 'video_busy' | 'video_timeout' | 'video_tools_missing' | 'video_too_large' | 'video_cancelled'
export class VideoSampleError extends Error {
  constructor(readonly code: Failure) { super(code) }
}

const MiB = 1024 * 1024
const MAX_PIXELS = 4096 * 2160
const MAX_SECONDS = 7200
const THUMB_BYTES = 16 * 16 * 3
let active = 0

// Never let a container select an arbitrary demuxer (e.g. playlists). A seekable read-only
// descriptor also works for MP4s whose index is at the end, without enabling the file protocol.
function demuxer(bytes: Uint8Array) {
  const header = Buffer.from(bytes.subarray(0, 12))
  if (header.length >= 12 && header.toString('latin1', 4, 8) === 'ftyp') return 'mov'
  if (header.length >= 4 && header.readUInt32BE() === 0x1a45dfa3) return 'matroska'
  throw new VideoSampleError('video_invalid')
}

async function run(tool: 'ffmpeg' | 'ffprobe', path: string, args: string[], limit: number, signal: AbortSignal) {
  const input = await open(path, 'r')
  try {
    signal.throwIfAborted()
    return await new Promise<Buffer>((resolve, reject) => {
      const child = spawn(tool, args, {
        stdio: [input.fd, 'pipe', 'pipe'], windowsHide: true, shell: false, detached: process.platform !== 'win32',
      })
      let failure: Failure | undefined
      let stopping: Promise<void> | undefined
      const stop = (code: Failure) => {
        if (failure) return
        failure = code
        if (child.pid && child.exitCode === null && child.signalCode === null) {
          stopping = killTree(child.pid).catch(() => {}).finally(() => { child.kill('SIGKILL') })
        }
      }
      const abort = () => stop('video_cancelled')
      signal.addEventListener('abort', abort, { once: true })
      const chunks: Buffer[] = []
      let length = 0
      let diagnostics = ''
      child.stdout!.on('data', (chunk: Buffer) => {
        if (failure) return
        length += chunk.length
        if (length > limit) stop('video_too_large')
        else chunks.push(chunk)
      })
      child.stderr!.on('data', (chunk: Buffer) => {
        if (diagnostics.length < 1024) diagnostics += chunk.toString('utf8', 0, 1024)
      })
      child.on('error', () => { failure ??= 'video_tools_missing' })
      child.on('close', async code => {
        signal.removeEventListener('abort', abort)
        await stopping
        if (code !== 0) failure ??= /protocol not found|unrecognized option/i.test(diagnostics) ? 'video_tools_missing' : 'video_invalid'
        if (failure) reject(new VideoSampleError(failure))
        else resolve(Buffer.concat(chunks, length))
      })
    })
  } finally {
    await input.close()
  }
}

// Reserve half of the budget for broad time coverage. Fill gaps with the strongest changes
// between low-resolution RGB samples, then remove adjacent near-duplicates in time order.
function pickFrames(scan: Buffer, budget: number) {
  if (!scan.length || scan.length % THUMB_BYTES) throw new VideoSampleError('video_invalid')
  const count = scan.length / THUMB_BYTES
  const distance = (a: number, b: number) => {
    let sum = 0
    for (let i = 0; i < THUMB_BYTES; i++) sum += Math.abs(scan[a * THUMB_BYTES + i]! - scan[b * THUMB_BYTES + i]!)
    return sum / THUMB_BYTES
  }
  const chosen = new Set<number>()
  const uniform = Math.min(count, Math.ceil(budget / 2))
  for (let i = 0; i < uniform; i++) chosen.add(Math.round(i * (count - 1) / Math.max(1, uniform - 1)))
  const changes = Array.from({ length: count - 1 }, (_, i) => ({ index: i + 1, score: distance(i, i + 1) }))
  for (const { index } of changes.sort((a, b) => b.score - a.score)) {
    if (chosen.size >= budget) break
    chosen.add(index)
  }
  const out: number[] = []
  for (const index of [...chosen].sort((a, b) => a - b)) {
    if (!out.length || distance(out[out.length - 1]!, index) >= 3) out.push(index)
  }
  return out
}

async function decode(path: string, format: string, maxFrames: number, edge: number, signal: AbortSignal) {
  const input = [
    '-v', 'error', '-max_alloc', String(64 * MiB), '-protocol_whitelist', 'fd', '-f', format,
    '-max_streams', '16', '-threads', '1', '-max_pixels', String(MAX_PIXELS), '-i', 'fd:',
  ]
  const info = await run('ffprobe', path, [
    ...input, '-select_streams', 'V:0', '-show_entries', 'stream=width,height,duration:format=duration', '-of', 'json',
  ], 8192, signal)
  const metadata = JSON.parse(info.toString())
  const video = metadata.streams?.[0]
  const seconds = Number(video?.duration ?? metadata.format?.duration)
  if (!video?.width || !video.height || !Number.isFinite(seconds) || seconds <= 0) throw new VideoSampleError('video_invalid')
  if (seconds > MAX_SECONDS || video.width * video.height > MAX_PIXELS) throw new VideoSampleError('video_too_large')

  // Use the same sample clock for both passes. Only thumbnails and the selected JPEGs
  // cross the process boundary. Decoder, filter and encoder threads are capped separately.
  const candidates = Math.max(8, 4 * maxFrames)
  const fps = Math.min(6, candidates / seconds)
  const clock = `setpts=PTS-STARTPTS,fps=${fps}:round=up:eof_action=pass`
  const common = [...input, '-nostdin', '-xerror', '-map', '0:V:0', '-map_metadata', '-1',
    '-filter_threads', '1', '-threads', '1', '-fps_mode', 'passthrough']
  const scan = await run('ffmpeg', path, [
    ...common, '-vf', `${clock},scale=16:16:flags=area`, '-frames:v', String(candidates),
    '-pix_fmt', 'rgb24', '-f', 'rawvideo', 'pipe:1',
  ], candidates * THUMB_BYTES, signal)
  const selected = pickFrames(scan, maxFrames)
  const select = selected.map(n => `eq(n,${n})`).join('+')
  const scale = `scale='min(iw,${edge})':'min(ih,${edge})':force_original_aspect_ratio=decrease`
  const images = await run('ffmpeg', path, [
    ...common, '-vf', `${clock},select='${select}',${scale}`, '-frames:v', String(selected.length),
    '-c:v', 'mjpeg', '-q:v', '4', '-f', 'image2pipe', 'pipe:1',
  ], 24 * MiB, signal)
  // The output is our MJPEG encoder's stream without input metadata. Entropy-coded
  // JPEG bytes are stuffed, so an unescaped FF D9 ends a frame.
  let start = 0
  return selected.map(index => {
    const end = images.indexOf(Buffer.from([0xff, 0xd9]), start)
    if (end < 0 || images[start] !== 0xff || images[start + 1] !== 0xd8) throw new VideoSampleError('video_invalid')
    const url = 'data:image/jpeg;base64,' + images.toString('base64', start, end + 2)
    start = end + 2
    return { seconds: index / fps, url }
  })
}

export async function sampleVideo(bytes: Uint8Array, options: { maxFrames: number, maxEdge: number, signal: AbortSignal }) {
  const { maxFrames, maxEdge, signal } = options
  if (signal.aborted) throw new VideoSampleError('video_cancelled')
  if (!Number.isInteger(maxFrames) || maxFrames < 1 || maxFrames > 128 ||
      !Number.isInteger(maxEdge) || maxEdge < 64 || maxEdge > 1280 || bytes.length > 75 * MiB) throw new VideoSampleError('video_too_large')
  const format = demuxer(bytes)
  if (active >= 2) throw new VideoSampleError('video_busy')
  active++
  const timeout = AbortSignal.timeout(60_000)
  const stop = AbortSignal.any([signal, timeout])
  let dir: string | undefined
  try {
    dir = await mkdtemp(join(tmpdir(), 'llama-video-'))
    const path = join(dir, 'input')
    await writeFile(path, bytes, { flag: 'wx', mode: 0o600, signal: stop })
    return await decode(path, format, maxFrames, maxEdge, stop)
  } catch (error) {
    if (signal.aborted) throw new VideoSampleError('video_cancelled')
    if (timeout.aborted) throw new VideoSampleError('video_timeout')
    throw error instanceof VideoSampleError ? error : new VideoSampleError('video_invalid')
  } finally {
    try {
      if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 3 })
    } finally { active-- }
  }
}
