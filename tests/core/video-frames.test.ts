import { expect, test } from 'bun:test'
import { convertVideos } from '../../server/core/video-frames'
import { VideoSampleError } from '../../server/core/video-sampler'

const options = { mode: 'frames', quality: 'fast' } as const
const signal = new AbortController().signal
const video = (data: string) => ({ type: 'input_video', input_video: { data } })
const url = (url: string) => ({ type: 'video_url', video_url: { url } })
const message = (...content: unknown[]) => ({ role: 'user', content })
const chat = (...content: unknown[]) => ({ messages: [message(...content)] })
const frame = { seconds: 0, url: 'data:image/jpeg;base64,QQ==' }
const image = { type: 'image_url', image_url: { url: frame.url } }
const text = (text: string) => ({ type: 'text', text })

test('native, remote references and non-chat data never invoke the sampler', async () => {
  const unexpected = async (): Promise<never> => { throw Error('unexpected sampling') }
  const unchanged = { changed: false, frames: 0 }
  const native = chat(video('not valid base64'))
  expect(await convertVideos(native, { ...options, mode: 'native' }, signal, unexpected)).toEqual(unchanged)
  const remote = chat(url('https://example.com/movie'), { type: 'input_video', input_video: { url: 'file:///example.mp4' } })
  const before = structuredClone(remote)
  expect(await convertVideos(remote, options, signal, unexpected)).toEqual(unchanged)
  expect(remote).toEqual(before)
  expect(await convertVideos({ input: [video('QQ==')] }, options, signal, unexpected)).toEqual(unchanged)
})

test('multiple clips retain turn order, timestamps and untouched mixed content, sharing a single frame budget', async () => {
  const remote = url('https://example.com/movie')
  const body = { messages: [
    message(text('look'), url('data:video/mp4;base64,QQ=='), image, video('Qg=='), remote),
    { role: 'assistant', content: 'ok' },
    message({ type: 'video_url', video_url: 'data:video/webm;codecs=vp9;base64,Qw==' }, text('compare')),
  ] }
  const calls: Array<[string, number, number]> = []
  const report = await convertVideos(body, options, signal, async (bytes, opts) => {
    expect(opts.signal).toBe(signal)
    calls.push([Buffer.from(bytes).toString(), opts.maxFrames, opts.maxEdge])
    return calls.length === 1 ? [frame, { ...frame, seconds: 3661.125 }] : [frame]
  })
  expect(report).toEqual({ changed: true, frames: 4 })
  expect(calls).toEqual([['A', 3, 512], ['B', 3, 512], ['C', 5, 512]])
  expect(body.messages).toEqual([
    message(text('look'), text('[Video 1 @ 00:00:00.000]'), image, text('[Video 1 @ 01:01:01.125]'), image,
      image, text('[Video 2 @ 00:00:00.000]'), image, remote),
    { role: 'assistant', content: 'ok' },
    message(text('[Video 4 @ 00:00:00.000]'), image, text('compare')),
  ])
})

test('auto threshold is based on decoded bytes, with exactly 32 MiB left native', async () => {
  const auto = { mode: 'auto', quality: 'deep' } as const
  const limit = 32 * 1024 * 1024
  const base = 'A'.repeat(Math.ceil(limit * 4 / 3))
  const small = chat(video(base + '='))
  const result = await convertVideos(small, auto, signal, async () => { throw Error('unexpected sampling') })
  expect(result.changed).toBe(false)
  const large = chat(video(base + 'A'))
  expect(await convertVideos(large, auto, signal, async (bytes, opts) => {
    expect(bytes.length).toBe(limit + 1)
    expect(opts).toMatchObject({ maxFrames: 128, maxEdge: 1280 })
    return [frame]
  })).toEqual({ changed: true, frames: 1 })
})

test('invalid data and excess clip count are rejected before starting any decoder', async () => {
  const unexpected = async (): Promise<never> => { throw Error('unexpected sampling') }
  for (const invalid of [video(''), video('A'), video('A=== '), video('!bad'), url('data:video/mp4,abc')]) {
    await expect(convertVideos(chat(video('QQ=='), invalid), options, signal, unexpected))
      .rejects.toMatchObject({ code: 'video_invalid' })
  }
  await expect(convertVideos(chat(...Array(9).fill(video('QQ=='))), options, signal, unexpected))
    .rejects.toMatchObject({ code: 'video_too_large' })
})

test('later failure, cancellation or output overflow never leaves a partially converted body', async () => {
  const body = chat(video('QQ=='), video('Qg=='))
  const before = structuredClone(body)
  await expect(convertVideos(body, options, signal, async bytes => {
    if (bytes[0] === 66) throw new VideoSampleError('video_timeout')
    return [frame]
  })).rejects.toMatchObject({ code: 'video_timeout' })
  expect(body).toEqual(before)
  const ac = new AbortController()
  await expect(convertVideos(body, options, ac.signal, async () => {
    ac.abort()
    return [frame]
  })).rejects.toMatchObject({ code: 'video_cancelled' })
  expect(body).toEqual(before)
  await expect(convertVideos(body, options, ac.signal, async () => { throw Error('unexpected sampling') }))
    .rejects.toMatchObject({ code: 'video_cancelled' })
  await expect(convertVideos(body, options, signal, async () => []))
    .rejects.toMatchObject({ code: 'video_invalid' })
  await expect(convertVideos(body, options, signal, async () => Array(5).fill(frame)))
    .rejects.toMatchObject({ code: 'video_too_large' })
  const big = { ...frame, url: frame.url + 'A'.repeat(6 * 1024 * 1024) }
  await expect(convertVideos(body, options, signal, async () => Array(4).fill(big)))
    .rejects.toMatchObject({ code: 'video_too_large' })
  expect(body).toEqual(before)
})
