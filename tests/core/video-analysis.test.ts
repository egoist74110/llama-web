import { afterEach, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { defaultSettings } from '../../server/core/config'
import { createProxy } from '../../server/core/proxy'
import type { RequestMeta, RequestRecord } from '../../server/core/request-log'
import { createUpstream, defaultUpstreams } from '../../server/core/upstreams'
import { VideoLibrary, videoFileOptions } from '../../server/core/video-library'
import { frameBudget, videoContext } from '../../server/core/video-budget'

const owner = { keyId: 'client1', keyName: 'one', ip: '127.0.0.1' }
const other = { ...owner, keyId: 'client2' }
const cleanups: Array<() => Promise<void>> = []
afterEach(async () => { for (const fn of cleanups.splice(0)) await fn() })

async function setup(duration = 150, hasAudio = true) {
  const dir = mkdtempSync(join(tmpdir(), 'video-api-'))
  const sampled: number[][] = []
  const library = new VideoLibrary(dir, { reserveBytes: 0, free: () => 1024 }, async (_, opts) => {
    sampled.push([opts.start ?? 0, opts.end ?? duration, opts.maxFrames])
    return [{ url: 'data:image/jpeg;base64,QUJD', seconds: opts.start ?? 0 }]
  }, async () => ({ duration, hasAudio, width: 128, height: 128 }), async () => Buffer.from('RIFF'))
  cleanups.push(async () => { await library.close(); rmSync(dir, { recursive: true, force: true }) })
  const records: RequestRecord[] = []
  const calls: any[] = []
  let audio = 0
  const doc = defaultUpstreams()
  createUpstream(doc, { name: 'Mock', baseUrl: 'http://127.0.0.1:9876/v1', manualModels: ['vision', 'speech'] }, { localNames: [], selfPorts: [] })
  const proxy = createProxy({
    getSettings: () => defaultSettings(), getModels: () => ({ version: 1, models: [] }),
    getUpstreams: () => doc, videos: library, onRequest: r => records.push(r),
    scheduler: {
      acquire: async () => { throw Error('no local loads') },
      snapshot: () => ({ models: [], queue: [] }), stateOf: () => 'stopped',
    },
    fetchImpl: (async (url: string, init: RequestInit) => {
      const req = new Request(url, init)
      if (req.url.endsWith('/audio/transcriptions')) {
        const form = await req.formData()
        expect(form.get('model')).toBe('speech')
        expect(await (form.get('file') as File).text()).toBe('RIFF')
        audio++
        return Response.json({ text: 'sample words' })
      }
      calls.push(await req.json())
      return Response.json({ choices: [{ message: { content: 'result ' + calls.length } }] })
    }) as unknown as typeof fetch,
  })
  const api = (path: string, body?: unknown, meta: RequestMeta = owner, method?: string) =>
    proxy.handleV1(new Request('http://localhost/v1/' + path, {
      method: method ?? (body ? 'POST' : 'GET'),
      headers: { 'content-type': 'application/json', 'upload-offset': '0' },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    }), meta)
  const result = await api('video-files', { size: 3 })
  const { id } = await result.json() as { id: string }
  const route = 'video-files/' + id
  expect((await api(route, 'abc', owner, 'PATCH')).status).toBe(200)
  const ask = (meta = owner) => api('chat/completions', {
    model: 'Mock-vision', messages: [{ role: 'user', content: [{ type: 'video_file', video_file: { id } }] }],
  }, meta)
  return { id, route, calls, records, api, ask, sampled, audio: () => audio, library }
}

const task = { model: 'Mock-vision', question: 'what happens?' }

test('analysis samples absolute ranges, transcribes only on request, and reduces notes without forwarding file IDs', async () => {
  const s = await setup()
  const r = await s.api(s.route + '/analyze', { ...task, transcription_model: 'Mock-speech' })
  expect(r.status).toBe(200)
  expect(await r.json()).toMatchObject({ answer: 'result 3', segments: [
    { start: 0, end: 120, transcript: 'sample words' }, { start: 120, end: 150, summary: 'result 2' },
  ] })
  expect(s.audio()).toBe(2)
  expect(s.sampled.map(row => row.slice(0, 2))).toEqual([[0, 120], [120, 150]])
  expect(s.calls[1].messages[1].content[1].text).toContain('00:02:00')
  expect(JSON.stringify(s.calls[2])).toContain('result 1')
  expect(JSON.stringify(s.calls)).not.toContain(s.id)
  expect(JSON.stringify(s.records)).not.toContain(s.id)
  expect(JSON.stringify(s.records)).not.toContain('sample words')
  expect(s.records.every(r => r.keyName === owner.keyName)).toBe(true)
})

test('reuse cached frames only while file and owner remain valid, even in native mode', async () => {
  const s = await setup()
  for (let i = 0; i < 2; i++) expect((await s.ask()).status).toBe(200)
  expect(s.sampled).toHaveLength(1)
  expect((await s.ask(other)).status).toBe(404)
  expect((await s.api(s.route + '/probe', undefined, other)).status).toBe(404)
  expect((await s.api(s.route, undefined, owner, 'DELETE')).status).toBe(204)
  expect((await s.ask()).status).toBe(404)
  expect(s.calls).toHaveLength(2)
  expect(s.audio()).toBe(0)
})

test('range, audio, model and segment limits fail before forwarding', async () => {
  const s = await setup(6000, false)
  for (const args of [{ start: -1 }, { end: 6001 }, { segment_seconds: 2 }, { transcription_model: 'missing' }, { transcription_model: 'Mock-speech' }]) {
    expect((await s.api(s.route + '/analyze', { ...task, ...args })).status).toBe(400)
  }
  expect((await s.api(s.route + '/analyze', { ...task, segment_seconds: 30 })).status).toBe(413)
  expect(s.calls).toHaveLength(0)
  expect(s.audio()).toBe(0)
  const r = await s.api(s.route + '/analyze', { ...task, start: 120, end: 150 })
  expect(await r.json()).toMatchObject({ answer: 'result 1' })
  expect(s.sampled).toHaveLength(1)
  expect(s.audio()).toBe(0)
})

test('caps may be lowered, context accounts for history, images, tool data and reply reserve', () => {
  expect(videoFileOptions({ LLAMA_WEB_VIDEO_UPLOAD_MIB: '50', LLAMA_WEB_VIDEO_LOCAL_MIB: '99999' } as NodeJS.ProcessEnv))
    .toEqual({ maxBytes: 50 * 1024 ** 2, localMaxBytes: 10 * 1024 ** 3 })
  expect(videoContext(defaultSettings(), { overrides: {}, extraArgs: '-c 8192' }, '9000')).toBe(8192)
  expect(videoContext(defaultSettings(), undefined, '4000')).toBe(4000)
  const before = frameBudget({ messages: [] }, 'balanced', 8192)
  const after = frameBudget({ messages: [{ content: [{ type: 'image_url' }, { text: 'a'.repeat(2000) }] }], tools: [{}] }, 'balanced', 8192)
  expect(after).toBeLessThan(before)
  expect(frameBudget({ messages: [], max_tokens: 8192 }, 'fast', 8192)).toBe(0)
})
