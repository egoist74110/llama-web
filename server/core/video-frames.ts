import { VIDEO_AUTO_MIB, VIDEO_QUALITY, type VideoPreprocess } from './video-quality'
import { sampleVideo, VideoSampleError } from './video-sampler'

// Bound process starts as well as frames. The proxy separately checks the final encoded request.
const MAX_CLIPS = 8
const MAX_FRAME_BYTES = 48 * 1024 * 1024
const AUTO_BYTES = VIDEO_AUTO_MIB * 1024 * 1024

export interface VideoReference { id: string, start?: number, end?: number }
type FileSampler = (file: VideoReference, options: Parameters<typeof sampleVideo>[1]) => ReturnType<typeof sampleVideo>
export class VideoUnavailable extends Error {}
export class VideoContextFull extends Error {}

interface Clip {
  content: unknown[]
  index: number
  number: number
  source: string | VideoReference
  parts: unknown[]
}

/** Only a data URI or an explicit data field can supply bytes. Never dereference a URL. */
function inlineData(media: unknown, auto: boolean): string | null {
  const object = media as { data?: unknown, url?: unknown } | null
  const value = typeof media === 'string' ? media : object?.data ?? object?.url
  if (typeof value !== 'string') return null
  const uri = /^data:/i.test(value)
  if (!uri && typeof object?.data !== 'string') return null
  const prefix = uri ? /^data:video\/[^,;]+(?:;[^,]*)?;base64,/i.exec(value)?.[0] : ''
  if (prefix === undefined) throw new VideoSampleError('video_invalid')
  const data = value.slice(prefix.length)
  const padding = data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0
  const length = data.length - padding
  if (auto && Math.floor(length * 3 / 4) <= AUTO_BYTES) return null
  if (!length || length % 4 === 1 || (padding && data.length % 4) || /[^a-zA-Z0-9+/]/.test(data.slice(0, length))) {
    throw new VideoSampleError('video_invalid')
  }
  return data
}

function timestamp(seconds: number): string {
  const ms = Math.round(seconds * 1000)
  const two = (n: number) => String(Math.floor(n)).padStart(2, '0')
  return `${two(ms / 3600000)}:${two(ms / 60000 % 60)}:${two(ms / 1000 % 60)}.${String(ms % 1000).padStart(3, '0')}`
}

/** Replace inline chat videos only after all sampling succeeds, preserving all other parts. */
export async function convertVideos(
  body: unknown,
  options: VideoPreprocess,
  signal: AbortSignal,
  sample = sampleVideo,
  files?: FileSampler,
  frameBudget?: number,
): Promise<{ changed: boolean, frames: number }> {
  const messages = (body as { messages?: unknown } | null)?.messages
  if (!Array.isArray(messages)) return { changed: false, frames: 0 }
  if (signal.aborted) throw new VideoSampleError('video_cancelled')
  const clips: Clip[] = []
  let number = 0
  for (const message of messages) {
    const content = message?.content
    if (!Array.isArray(content)) continue
    for (const [index, part] of content.entries()) {
      if (part?.type === 'video_file') {
        const file = part.video_file
        if (!files || typeof file?.id !== 'string' || !/^vf_[a-f0-9]{32}$/.test(file.id)) throw new VideoUnavailable()
        if ((file.start !== undefined && (!Number.isFinite(file.start) || file.start < 0)) ||
            (file.end !== undefined && (!Number.isFinite(file.end) || file.end <= (file.start ?? 0)))) throw new VideoSampleError('video_invalid')
        if (clips.length >= MAX_CLIPS) throw new VideoSampleError('video_too_large')
        clips.push({ content, index, number: ++number, source: file, parts: [] })
        continue
      }
      if (part?.type !== 'video_url' && part?.type !== 'input_video') continue
      number++
      if (options.mode === 'native') continue
      const data = inlineData(part[part.type], options.mode === 'auto')
      if (data === null) continue
      if (clips.length >= MAX_CLIPS) throw new VideoSampleError('video_too_large')
      clips.push({ content, index, number, source: data, parts: [] })
    }
  }
  const { maxFrames: ceiling, maxEdge } = VIDEO_QUALITY[options.quality]
  const maxFrames = Math.min(ceiling, frameBudget ?? ceiling)
  if (clips.length > maxFrames) throw new VideoContextFull()
  let frames = 0
  let bytes = 0
  for (const [i, clip] of clips.entries()) {
    // Share the remaining budget across all turns, carrying unused frames forward.
    const budget = Math.ceil((maxFrames - frames) / (clips.length - i))
    const limits = { signal, maxFrames: budget, maxEdge }
    const images = typeof clip.source === 'string'
      ? await sample(Buffer.from(clip.source, 'base64'), limits)
      : await files!(clip.source, limits)
    if (signal.aborted) throw new VideoSampleError('video_cancelled')
    if (!images.length) throw new VideoSampleError('video_invalid')
    if (images.length > budget) throw new VideoSampleError('video_too_large')
    for (const { seconds, url } of images) {
      bytes += Buffer.byteLength(url)
      if (bytes > MAX_FRAME_BYTES) throw new VideoSampleError('video_too_large')
      clip.parts.push(
        { type: 'text', text: `[Video ${clip.number} @ ${timestamp(seconds)}]` },
        { type: 'image_url', image_url: { url } },
      )
    }
    frames += images.length
  }
  // Work backwards so expansion never invalidates another clip's index.
  for (const clip of clips.reverse()) clip.content.splice(clip.index, 1, ...clip.parts)
  return { changed: clips.length > 0, frames }
}
