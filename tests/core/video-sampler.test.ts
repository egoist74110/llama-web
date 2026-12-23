import { expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import sharp from 'sharp'
import { sampleVideo, VideoSampleError } from '../../server/core/video-sampler'
import { videoToolsOnPath } from '../../server/core/video'

const options = { maxFrames: 6, maxEdge: 128, signal: new AbortController().signal }
const header = Buffer.from('000000186674797069736f6d', 'hex')
const tempDirs = () => readdirSync(tmpdir()).filter(name => name.startsWith('llama-video-')).sort()
const failed = (promise: Promise<unknown>) => promise.then(() => 'unexpected success', error => {
  expect(error).toBeInstanceOf(VideoSampleError)
  return error.code
})

test('sampler rejects playlists, invalid limits and prior cancellations before opening any file', async () => {
  expect(await failed(sampleVideo(Buffer.from('#EXTM3U\nhttps://example.com/clip.mp4'), options))).toBe('video_invalid')
  expect(await failed(sampleVideo(header, { ...options, maxEdge: 1281 }))).toBe('video_too_large')
  expect(await failed(sampleVideo(header, { ...options, maxFrames: 129 }))).toBe('video_too_large')
  expect(await failed(sampleVideo(header, { ...options, signal: AbortSignal.abort() }))).toBe('video_cancelled')
})

test('sampler admits only two jobs and cleans up both cancelled inputs', async () => {
  const before = tempDirs()
  const controller = new AbortController()
  const opts = { ...options, signal: controller.signal }
  const first = failed(sampleVideo(header, opts))
  const second = failed(sampleVideo(header, opts))
  const third = failed(sampleVideo(header, opts))
  controller.abort()
  expect(await Promise.all([first, second, third])).toEqual(['video_cancelled', 'video_cancelled', 'video_busy'])
  expect(tempDirs()).toEqual(before)
})

// Real decoding is optional on hosts without compatible tools. No external media or GPU required.
const available = videoToolsOnPath() && /\sfd\s/.test(spawnSync('ffmpeg', ['-hide_banner', '-protocols'], {
  windowsHide: true, timeout: 5000,
}).stdout?.toString() ?? '')
function clip(source: string) {
  const result = spawnSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', source, '-threads', '1',
    '-c:v', 'mpeg4', '-movflags', 'frag_keyframe+empty_moov', '-f', 'mp4', 'pipe:1'],
  { windowsHide: true, timeout: 10_000 })
  expect(result.status).toBe(0)
  return result.stdout
}

test.if(available)('real MP4 scene change yields two bounded JPEGs and collapses static repeats', async () => {
  const before = tempDirs()
  const data = clip('color=red:s=320x180:r=8:d=1[a];color=blue:s=320x180:r=8:d=1[b];[a][b]concat=n=2:v=1:a=0')
  const frames = await sampleVideo(data, options)
  expect(frames).toHaveLength(2)
  expect(frames[0]!.seconds).toBe(0)
  expect(frames[1]!.seconds).toBeCloseTo(1, 1)
  for (const [index, frame] of frames.entries()) {
    expect(frame.url.startsWith('data:image/jpeg;base64,')).toBe(true)
    const image = sharp(Buffer.from(frame.url.split(',')[1]!, 'base64'))
    expect(await image.metadata()).toMatchObject({ format: 'jpeg', width: 128, height: 72 })
    const pixel = await image.resize(1, 1).raw().toBuffer()
    expect(pixel[index * 2]).toBeGreaterThan(200)
  }
  expect(tempDirs()).toEqual(before)
}, 30_000)

test.if(available)('real motion stays within the frame budget and malformed containers leave no files', async () => {
  const before = tempDirs()
  const frames = await sampleVideo(clip('testsrc2=size=320x180:rate=10:duration=3'), { ...options, maxFrames: 3 })
  expect(frames.length).toBeGreaterThan(1)
  expect(frames.length).toBeLessThanOrEqual(3)
  expect(frames.at(-1)!.seconds).toBeGreaterThan(2)
  expect(await failed(sampleVideo(header, options))).toBe('video_invalid')
  expect(tempDirs()).toEqual(before)
}, 30_000)

test.if(available)('a static clip yields one image, and aborting during processing frees the input', async () => {
  const before = tempDirs()
  const data = clip('color=green:s=320x180:r=10:d=3')
  const controller = new AbortController()
  const pending = failed(sampleVideo(data, { ...options, signal: controller.signal }))
  const timer = setTimeout(() => controller.abort(), 20)
  try {
    expect(await pending).toBe('video_cancelled')
  } finally {
    clearTimeout(timer)
  }
  expect(tempDirs()).toEqual(before)
  expect(await sampleVideo(data, options)).toHaveLength(1)
  expect(tempDirs()).toEqual(before)
}, 30_000)
