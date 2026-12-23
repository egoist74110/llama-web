import { expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { appendFileSync, mkdtempSync, rmSync, statSync, truncateSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import sharp from 'sharp'
import { extractAudio, probeVideoFile, sampleVideoFile, VideoSampleError } from '../../server/core/video-sampler'
import { videoToolsOnPath } from '../../server/core/video'

const signal = new AbortController().signal
const options = { signal, maxFrames: 4, maxEdge: 128 }
const available = videoToolsOnPath() && /\sfd\s/.test(spawnSync('ffmpeg', ['-hide_banner', '-protocols'], {
  windowsHide: true, timeout: 5000,
}).stdout?.toString() ?? '')
const failure = (promise: Promise<unknown>) => promise.then(() => 'unexpected success', error => {
  expect(error).toBeInstanceOf(VideoSampleError)
  return error.code
})

async function withClip(audio: boolean, check: (path: string) => Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), 'lw-segment-test-'))
  const path = join(dir, 'clip.mp4')
  try {
    const color = audio ? 's=160x90:r=8:d=2' : 's=160x90:r=2'
    const source = audio
      ? `color=red:${color}[a];color=blue:${color}[b];[a][b]concat=n=2:v=1:a=0`
      : `color=red:${color}:d=20[a];color=lime:${color}:d=15[b];color=red:${color}:d=30[c];color=blue:${color}:d=65[d];[a][b][c][d]concat=n=4:v=1:a=0`
    const result = spawnSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i',
      source,
      ...(audio ? ['-f', 'lavfi', '-i', 'sine=frequency=440:duration=4', '-c:a', 'aac'] : []),
      '-threads', '1', '-c:v', 'mpeg4', '-movflags', '+faststart', path],
    { windowsHide: true, timeout: 10_000 })
    expect(result.status).toBe(0)
    await check(path)
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
  }
}

test('file cancellation and invalid audio ranges are rejected before opening a file', async () => {
  const stopped = AbortSignal.abort()
  expect(await failure(probeVideoFile('', stopped))).toBe('video_cancelled')
  expect(await failure(sampleVideoFile('', { ...options, signal: stopped }))).toBe('video_cancelled')
  expect(await failure(extractAudio('', { signal, start: 1, end: 301.1 }))).toBe('video_too_large')
  expect(await failure(extractAudio('', { signal, start: -1, end: 10 }))).toBe('video_invalid')
})

test.if(available)('seeked frames have absolute timestamps and a one-second audio slice has a complete WAV header', async () => {
  await withClip(true, async path => {
    const info = await probeVideoFile(path, signal)
    expect(info).toMatchObject({ width: 160, height: 90, hasAudio: true })
    expect(info.duration).toBeCloseTo(4)
    const frames = await sampleVideoFile(path, { ...options, start: 2.5, end: 3.5 })
    expect(frames).toHaveLength(1)
    expect(frames[0]!.seconds).toBe(2.5)
    const pixel = await sharp(Buffer.from(frames[0]!.url.split(',')[1]!, 'base64')).resize(1, 1).raw().toBuffer()
    expect(pixel[2]).toBeGreaterThan(200)
    const wav = Buffer.from(await extractAudio(path, { signal, start: 1, end: 2 }))
    expect(wav.toString('ascii', 0, 4)).toBe('RIFF')
    expect(wav.toString('ascii', 8, 16)).toBe('WAVEfmt ')
    expect(wav.readUInt32LE(4)).toBe(wav.length - 8)
    expect(wav.readUInt16LE(22)).toBe(1)
    expect(wav.readUInt32LE(24)).toBe(16000)
    expect(wav.readUInt16LE(34)).toBe(16)
    expect(wav.readUInt32LE(40)).toBe(wav.length - 44)
    expect(wav.length).toBe(32044)
    expect(wav.subarray(44).some(n => n > 0)).toBe(true)
  })
}, 30_000)

test.if(available)('long video sampling seeks across the timeline and respects the shared budget', async () => {
  await withClip(false, async path => {
    expect((await probeVideoFile(path, signal)).hasAudio).toBe(false)
    const frames = await sampleVideoFile(path, options)
    expect(frames.length).toBeLessThanOrEqual(options.maxFrames)
    expect(frames[0]!.seconds).toBe(0)
    expect(frames.at(-1)!.seconds).toBeGreaterThanOrEqual(65)
    expect(frames.at(-1)!.seconds).toBeLessThan(130)
  })
}, 30_000)

test.if(available)('an explicit analysis range finds an interior scene missed by sparse preview windows', async () => {
  await withClip(false, async path => {
    const frames = await sampleVideoFile(path, { ...options, maxFrames: 12, start: 0, end: 130 })
    const green = frames.find(f => f.seconds >= 20 && f.seconds < 35)
    expect(green).toBeDefined()
    const pixel = await sharp(Buffer.from(green!.url.split(',')[1]!, 'base64')).resize(1, 1).raw().toBuffer()
    expect(pixel[1]).toBeGreaterThan(200)
  })
}, 30_000)

// Extend the final free box without writing its contents. Never allocate a 10 GiB fixture.
test.if(available && process.platform === 'win32')('sparse file at 10 GiB is readable, one extra byte is refused', async () => {
  await withClip(false, async path => {
    const result = spawnSync('fsutil', ['sparse', 'setflag', path], { windowsHide: true, timeout: 5000 })
    if (result.status !== 0) return // Not all temporary filesystems support sparse files.
    appendFileSync(path, Buffer.from('0000000066726565', 'hex'))
    const limit = 10 * 1024 ** 3
    truncateSync(path, limit)
    expect(statSync(path).size).toBe(limit)
    expect((await probeVideoFile(path, signal)).duration).toBeCloseTo(130)
    truncateSync(path, limit + 1)
    expect(await failure(probeVideoFile(path, signal))).toBe('video_too_large')
  })
}, 30_000)
