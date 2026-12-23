import { spawn } from 'node:child_process'
import { lstat, mkdtemp, open, rm, writeFile } from 'node:fs/promises'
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
const MAX_FILE_SECONDS = 24 * 3600
const MAX_FILE_BYTES = 10 * 1024 * MiB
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

function decoderInput(format: string, segment?: { start: number, seconds: number }) {
  return [
    '-v', 'error', '-max_alloc', String(64 * MiB), '-protocol_whitelist', 'fd', '-f', format,
    '-max_streams', '16', '-threads', '1', '-max_pixels', String(MAX_PIXELS),
    ...(segment ? ['-ss', segment.start.toFixed(6), '-t', segment.seconds.toFixed(6)] : []),
    '-i', 'fd:',
  ]
}

async function probe(path: string, format: string, signal: AbortSignal, durationLimit: number) {
  const info = await run('ffprobe', path, [
    ...decoderInput(format), '-show_entries',
    'stream=codec_type,width,height,duration:stream_disposition=attached_pic,timed_thumbnails,still_image:format=duration',
    '-of', 'json',
  ], 16384, signal)
  const metadata: {
    streams?: Array<{ codec_type: string, width?: number, height?: number, duration?: string, disposition?: Record<string, number> }>
    format?: { duration?: string }
  } = JSON.parse(info.toString())
  const streams = metadata.streams ?? []
  const video = streams.find(s => s.codec_type === 'video' && !Object.values(s.disposition ?? {}).some(Boolean))
  const seconds = Number(video?.duration ?? metadata.format?.duration)
  if (!video?.width || !video.height || !Number.isFinite(seconds) || seconds <= 0) throw new VideoSampleError('video_invalid')
  if (seconds > durationLimit || video.width * video.height > MAX_PIXELS) throw new VideoSampleError('video_too_large')
  return { duration: seconds, width: video.width, height: video.height, hasAudio: streams.some(s => s.codec_type === 'audio') }
}

async function decode(path: string, format: string, maxFrames: number, edge: number, signal: AbortSignal,
  offset: number, seconds: number, byteLimit: number) {
  const input = decoderInput(format, { start: offset, seconds })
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
  ], byteLimit, signal)
  // The output is our MJPEG encoder's stream without input metadata. Entropy-coded
  // JPEG bytes are stuffed, so an unescaped FF D9 ends a frame.
  let start = 0
  const frames = selected.map(index => {
    const end = images.indexOf(Buffer.from([0xff, 0xd9]), start)
    if (end < 0 || images[start] !== 0xff || images[start + 1] !== 0xd8) throw new VideoSampleError('video_invalid')
    const url = 'data:image/jpeg;base64,' + images.toString('base64', start, end + 2)
    start = end + 2
    return { seconds: offset + index / fps, url }
  })
  return { frames, used: images.length }
}

interface SamplingOptions { maxFrames: number, maxEdge: number, signal: AbortSignal }

function checkSampling({ maxFrames, maxEdge, signal }: SamplingOptions) {
  if (signal.aborted) throw new VideoSampleError('video_cancelled')
  if (!Number.isInteger(maxFrames) || maxFrames < 1 || maxFrames > 128 ||
      !Number.isInteger(maxEdge) || maxEdge < 64 || maxEdge > 1280) throw new VideoSampleError('video_too_large')
}

async function limited<T>(signal: AbortSignal, work: (stop: AbortSignal) => Promise<T>): Promise<T> {
  if (signal.aborted) throw new VideoSampleError('video_cancelled')
  if (active >= 2) throw new VideoSampleError('video_busy')
  active++
  const timeout = AbortSignal.timeout(60_000)
  const stop = AbortSignal.any([signal, timeout])
  try {
    const result = await work(stop)
    stop.throwIfAborted()
    return result
  } catch (error) {
    if (signal.aborted) throw new VideoSampleError('video_cancelled')
    if (timeout.aborted) throw new VideoSampleError('video_timeout')
    throw error instanceof VideoSampleError ? error : new VideoSampleError('video_invalid')
  } finally { active-- }
}

export async function sampleVideo(bytes: Uint8Array, options: SamplingOptions) {
  checkSampling(options)
  if (bytes.length > 75 * MiB) throw new VideoSampleError('video_too_large')
  const format = demuxer(bytes)
  return limited(options.signal, async stop => {
    const dir = await mkdtemp(join(tmpdir(), 'llama-video-'))
    try {
      const path = join(dir, 'input')
      await writeFile(path, bytes, { flag: 'wx', mode: 0o600, signal: stop })
      const { duration } = await probe(path, format, stop, MAX_SECONDS)
      return (await decode(path, format, options.maxFrames, options.maxEdge, stop, 0, duration, 24 * MiB)).frames
    } finally {
      await rm(dir, { recursive: true, force: true, maxRetries: 3 })
    }
  })
}

// Only accept paths leased by the file store. Never resolve a client-provided path here.
async function fileFormat(path: string) {
  const stat = await lstat(path)
  if (!stat.isFile()) throw new VideoSampleError('video_invalid')
  if (stat.size > MAX_FILE_BYTES) throw new VideoSampleError('video_too_large')
  const file = await open(path, 'r')
  try {
    const header = Buffer.alloc(12)
    const { bytesRead } = await file.read(header, 0, header.length, 0)
    return demuxer(header.subarray(0, bytesRead))
  } finally { await file.close() }
}

export async function probeVideoFile(path: string, signal: AbortSignal) {
  return limited(signal, async stop => probe(path, await fileFormat(path), stop, MAX_FILE_SECONDS))
}

function checkRange(start: number, end: number) {
  if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end <= start) throw new VideoSampleError('video_invalid')
  if (end > MAX_FILE_SECONDS) throw new VideoSampleError('video_too_large')
}

export async function sampleVideoFile(path: string, options: SamplingOptions & { start?: number, end?: number }) {
  checkSampling(options)
  const { signal, maxFrames, maxEdge, start = 0 } = options
  return limited(signal, async stop => {
    const format = await fileFormat(path)
    const { duration } = await probe(path, format, stop, MAX_FILE_SECONDS)
    const end = options.end ?? duration
    checkRange(start, end)
    if (end > duration + 0.001) throw new VideoSampleError('video_invalid')
    const length = end - start
    // Analysis segments scan contiguous windows including the middle. An unrestricted
    // preview of a long file seeks to sparse windows to bound decoded time.
    const windows = Math.min(maxFrames, 8, Math.ceil(length / 60))
    const full = length <= 60 || (options.end !== undefined && length <= 300)
    const span = full ? length / windows : Math.min(10, length / windows)
    const frames: Array<{ seconds: number, url: string }> = []
    let remaining = 24 * MiB
    for (let i = 0; i < windows; i++) {
      const offset = start + (length - span) * (windows === 1 ? 0 : i / (windows - 1))
      const budget = Math.ceil((maxFrames - frames.length) / (windows - i))
      const batch = await decode(path, format, budget, maxEdge, stop, offset, span, remaining)
      remaining -= batch.used
      for (const frame of batch.frames) {
        if (frame.url !== frames.at(-1)?.url && frame.seconds < end) frames.push(frame)
      }
    }
    if (!frames.length) throw new VideoSampleError('video_invalid')
    return frames
  })
}

export async function extractAudio(path: string, options: { start: number, end: number, signal: AbortSignal }): Promise<Uint8Array> {
  const { start, end, signal } = options
  checkRange(start, end)
  const seconds = end - start
  if (seconds > 300) throw new VideoSampleError('video_too_large')
  return limited(signal, async stop => {
    const format = await fileFormat(path)
    const pcm = await run('ffmpeg', path, [
      ...decoderInput(format, { start, seconds }), '-nostdin', '-xerror', '-map', '0:a:0', '-map_metadata', '-1',
      '-filter_threads', '1', '-threads', '1', '-t', seconds.toFixed(6), '-ac', '1', '-ar', '16000',
      '-c:a', 'pcm_s16le', '-f', 's16le', 'pipe:1',
    ], 300 * 32000, stop)
    if (!pcm.length || pcm.length % 2) throw new VideoSampleError('video_invalid')
    // A WAV muxer on a non-seekable pipe cannot patch the final lengths. Write
    // a canonical PCM header so transcription services can validate the upload.
    const wav = Buffer.alloc(44 + pcm.length)
    wav.write('RIFF', 0)
    wav.writeUInt32LE(36 + pcm.length, 4)
    wav.write('WAVEfmt ', 8)
    wav.writeUInt32LE(16, 16)
    wav.writeUInt16LE(1, 20)
    wav.writeUInt16LE(1, 22)
    wav.writeUInt32LE(16000, 24)
    wav.writeUInt32LE(32000, 28)
    wav.writeUInt16LE(2, 32)
    wav.writeUInt16LE(16, 34)
    wav.write('data', 36)
    wav.writeUInt32LE(pcm.length, 40)
    pcm.copy(wav, 44)
    return wav
  })
}
