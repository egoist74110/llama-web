import { afterEach, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { VideoFiles } from '../../server/core/video-files'
import { newMessage, sessionImageBytes, toRequestMessages, videoRefs } from '../../app/utils/chat'
import {
  checkVideos, DEFAULT_LIMITS, deleteVideo, uploadVideo, videoLimits, type ChatVideo,
} from '../../app/utils/chat-video'

const cleanup: Array<() => Promise<void>> = []
afterEach(async () => { for (const dispose of cleanup.splice(0)) await dispose() })

function fixture() {
  let now = 1000
  const dir = mkdtempSync(join(tmpdir(), 'chat-video-'))
  const files = new VideoFiles(dir, { free: () => 10 ** 9, reserveBytes: 0, now: () => now, ttlMs: 5000, maxBytes: 30 })
  cleanup.push(async () => {
    await files.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const api = (async (path: string, init: RequestInit) =>
    files.handle(new Request('http://localhost' + path, init), { ip: '127.0.0.1' })) as unknown as typeof fetch
  const file = new File(['12345678'], 'clip.mp4', { type: 'video/mp4' })
  return { dir, api, file, advance: (ms: number) => { now += ms } }
}

test('chunked uploads resume at the server offset after a lost reply and send only file IDs in history', async () => {
  const { dir, api, file } = fixture()
  const { signal } = new AbortController()
  const limits = await videoLimits(api, signal, 'example.com')
  expect(limits).toMatchObject({ maxBytes: 30, chunkBytes: 8 * 1024 ** 2, ttlMs: 5000 })
  expect(limits.localMaxBytes).toBeUndefined()
  limits.chunkBytes = 3
  let id = ''
  const interrupted = (async (path: string, init: RequestInit) => {
    const res = await api(path, init)
    if (init.method === 'PATCH') throw new Error('lost reply')
    return res
  }) as unknown as typeof fetch
  await expect(uploadVideo(interrupted, file, limits, signal, state => { id = state.id })).rejects.toThrow('lost reply')
  const progress: number[] = []
  const ref = await uploadVideo(api, file, limits, signal, state => progress.push(state.offset), id)
  expect(progress).toEqual([3, 6, 8])
  expect(ref.id).toBe(id)
  expect(readFileSync(join(dir, id + '.upload'), 'utf8')).toBe('12345678')
  const pic = 'data:image/png;base64,QQ=='
  const messages = [newMessage('user', 'describe', [ref, pic]), newMessage('assistant', 'ok'), newMessage('user', 'again')]
  expect(videoRefs(messages)).toEqual([ref])
  expect(sessionImageBytes({ messages })).toBe(1)
  expect(toRequestMessages(messages)[0]!.content).toEqual([
    { type: 'text', text: 'describe' }, { type: 'video_file', video_file: { id } }, { type: 'image_url', image_url: { url: pic } },
  ])
  expect(JSON.stringify(toRequestMessages(messages))).not.toContain(file.name)
  expect(JSON.stringify(ref)).not.toContain('12345678')
  await deleteVideo(api, id)
  expect(readdirSync(dir)).toEqual([])
})

test('loopback alone can opt into the higher local limit, and the gateway checks it', async () => {
  const { api } = fixture()
  const { signal } = new AbortController()
  const file = new File(['x'.repeat(31)], 'local.mp4')
  const local = await videoLimits(api, signal, '127.0.0.1')
  expect(local.localMaxBytes).toBe(10 * 1024 ** 3)
  const ref = await uploadVideo(api, file, local, signal, () => {})
  expect(ref.size).toBe(31)
  const remote = await videoLimits(api, signal, 'localhost.example.com')
  await expect(uploadVideo(api, file, remote, signal, () => {})).rejects.toThrow('413')
})

test('cancel between chunks stops uploading and releases the temporary file', async () => {
  const { dir, api, file } = fixture()
  const controller = new AbortController()
  let id = ''
  await expect(uploadVideo(api, file, { ...DEFAULT_LIMITS, chunkBytes: 2 }, controller.signal, state => {
    id = state.id
    if (state.offset > 0) controller.abort()
  })).rejects.toThrow()
  expect(readFileSync(join(dir, id + '.upload'), 'utf8')).toBe('12')
  await deleteVideo(api, id)
  expect(readdirSync(dir)).toEqual([])
})

test('the server decides expiry, a stale upload can restart, and invalid IDs never reach fetch', async () => {
  const { api, file, advance } = fixture()
  const { signal } = new AbortController()
  const ref = await uploadVideo(api, file, DEFAULT_LIMITS, signal, () => {})
  ref.expiresAt = 0
  expect(await checkVideos(api, [ref], signal)).toBe(true)
  advance(5001)
  expect(await checkVideos(api, [ref], signal)).toBe(false)
  expect(ref.unavailable).toBe(true)
  const fresh = await uploadVideo(api, file, DEFAULT_LIMITS, signal, () => {}, ref.id)
  expect(fresh.id).not.toBe(ref.id)
  let calls = 0
  const unexpected = (async () => { calls++; throw new Error('unexpected request') }) as unknown as typeof fetch
  const bad: ChatVideo = { ...fresh, id: '../other' }
  expect(await checkVideos(unexpected, [bad], signal)).toBe(false)
  await deleteVideo(unexpected, bad.id)
  await expect(uploadVideo(unexpected, file, { ...DEFAULT_LIMITS, maxBytes: 7 }, signal, () => {})).rejects.toThrow('413')
  expect(calls).toBe(0)
})
