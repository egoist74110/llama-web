import { VideoFiles, type VideoFileOptions } from './video-files'
import { VideoUnavailable, type VideoReference } from './video-frames'
import { sampleVideoFile, extractAudio, probeVideoFile } from './video-sampler'
import type { RequestMeta } from './request-log'

type Frames = Awaited<ReturnType<typeof sampleVideoFile>>
type CacheEntry = { id: string, frames: Frames, bytes: number }
const CACHE_BYTES = 48 * 1024 ** 2

/** Cache only derived JPEGs. Every hit still requires a live, caller-owned file. */
export class VideoLibrary {
  readonly files: VideoFiles
  private readonly frames = new Map<string, CacheEntry>()
  private bytes = 0
  readonly stop = new AbortController()

  constructor(root: string, options: VideoFileOptions = {}, private readonly sample = sampleVideoFile,
    readonly probe = probeVideoFile, readonly audio = extractAudio) {
    this.files = new VideoFiles(root, {
      ...options,
      onRemove: id => {
        for (const [key, item] of this.frames) if (item.id === id) this.drop(key)
        options.onRemove?.(id)
      },
    })
  }

  private drop(key: string) {
    this.bytes -= this.frames.get(key)?.bytes ?? 0
    this.frames.delete(key)
  }

  async read(file: VideoReference, meta: RequestMeta | undefined, opts: Parameters<typeof sampleVideoFile>[1]) {
    const { id, start, end } = file
    const lease = this.files.acquire(id, meta)
    if (!lease) throw new VideoUnavailable()
    try {
      const key = JSON.stringify([id, start ?? 0, end, opts.maxFrames, opts.maxEdge])
      const hit = this.frames.get(key)
      if (hit) {
        this.frames.delete(key)
        this.frames.set(key, hit)
        return hit.frames
      }
      const signal = AbortSignal.any([this.stop.signal, opts.signal])
      const frames = await this.sample(lease.path, { ...opts, start, end, signal })
      signal.throwIfAborted()
      // Deletion may have raced with the decoder. Do not reinsert an evicted file.
      const current = this.files.acquire(id, meta)
      if (!current) throw new VideoUnavailable()
      current.release()
      const bytes = frames.reduce((sum, frame) => sum + frame.url.length, 0)
      if (bytes <= CACHE_BYTES) {
        this.drop(key)
        while (this.bytes + bytes > CACHE_BYTES || this.frames.size >= 128) this.drop(this.frames.keys().next().value!)
        this.frames.set(key, { id, bytes, frames })
        this.bytes += bytes
      }
      return frames
    } finally { lease.release() }
  }

  async close() {
    this.stop.abort()
    await this.files.close()
    this.frames.clear()
    this.bytes = 0
  }
}

/** Deployment knobs restrict the upper bounds without changing the saved settings schema. */
export function videoFileOptions(env: NodeJS.ProcessEnv): VideoFileOptions {
  const mib = (key: string, max: number) => {
    const n = Number(env[key])
    return (Number.isInteger(n) && n > 0 ? Math.min(n, max) : max) * 1024 ** 2
  }
  return {
    maxBytes: mib('LLAMA_WEB_VIDEO_UPLOAD_MIB', 2048),
    localMaxBytes: mib('LLAMA_WEB_VIDEO_LOCAL_MIB', 10240),
  }
}
