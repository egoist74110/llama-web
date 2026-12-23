import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const script = fileURLToPath(new URL('../../scripts/video.mjs', import.meta.url))
const id = 'vf_' + 'a'.repeat(32)
const root = '/v1/video-files'
async function node(...args: string[]) {
  const proc = Bun.spawn(['node', ...args], { stdout: 'pipe', stderr: 'pipe' })
  const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited])
  return { result: JSON.parse(stdout), stderr, code }
}
const run = (...args: string[]) => node(script, ...args)

async function fixture(handle: (req: Request) => Response | Promise<Response>, work: (port: string, path: string) => Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), 'lw-video-cli-'))
  const path = join(dir, 'private name.mp4')
  writeFileSync(path, 'abcdefgh')
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: handle })
  try { await work(String(server.port), path) } finally {
    await server.stop(true)
    rmSync(dir, { recursive: true, force: true })
  }
}

test('Node video agent resumes after a lost PATCH reply, asks a follow-up and deletes the temporary ID', async () => {
  const questions: unknown[] = []
  const offsets: string[] = []
  let registration: unknown
  let deleted = false
  let received = ''
  const status = () => Response.json({ id, offset: received.length, ready: received.length === 8, expiresAt: 123 })
  await fixture(async req => {
    const path = new URL(req.url).pathname
    if (path === root && req.method === 'GET') return Response.json({ localMaxBytes: 100, chunkBytes: 3 })
    if (path === root && req.method === 'POST') { registration = await req.json(); return status() }
    if (path === root + '/' + id && req.method === 'PATCH') {
      offsets.push(req.headers.get('upload-offset') ?? '')
      received += await req.text()
      return offsets.length === 1 ? new Response(null, { status: 503 }) : status()
    }
    if (path === root + '/' + id && req.method === 'GET') return status()
    if (path === root + '/' + id && req.method === 'DELETE') { deleted = true; return new Response(null, { status: 204 }) }
    if (path === root + '/' + id + '/analyze' && req.method === 'POST') {
      questions.push(await req.json())
      return Response.json({ answer: 'done', segments: [{ start: 1, end: 2, summary: 'summary' }] })
    }
    return new Response(null, { status: 404 })
  }, async (port, path) => {
    const first = await run(path, '--model', 'demo', '--question', 'What?', '--start', '1', '--end', '2',
      '--segment-seconds', '30', '--transcribe-model', 'asr', '--port', port)
    expect(first.code).toBe(0)
    expect(first.result).toEqual({ id, answer: 'done', segments: [{ start: 1, end: 2, summary: 'summary' }] })
    expect(first.stderr).toContain('100%')
    expect(first.stderr).not.toContain(path)
    expect(received).toBe('abcdefgh')
    expect(registration).toEqual({ size: 8, local: true })
    const next = await run('--id', id, '--model', 'demo', '--question', 'Again?', '--port', port)
    expect(next.code).toBe(0)
    expect(questions).toEqual([
      { model: 'demo', question: 'What?', start: 1, end: 2, segment_seconds: 30, transcription_model: 'asr' },
      { model: 'demo', question: 'Again?' },
    ])
    expect(offsets).toEqual(['0', '3', '6'])
    expect((await run('--id', id, '--delete', '--port', port)).result).toEqual({ id, deleted: true })
    expect(deleted).toBe(true)
  })
}, 20_000)

test('upload-only uses bounded chunks, refuses redirects and hides paths on errors', async () => {
  let redirect = false
  let forwarded = false
  await fixture(req => {
    if (new URL(req.url).pathname === '/other') forwarded = true
    if (redirect) return Response.redirect(new URL('/other', req.url))
    if (req.method === 'GET') return Response.json({ localMaxBytes: 100, chunkBytes: 8 })
    return Response.json({ id, offset: req.method === 'POST' ? 0 : 8, ready: req.method === 'PATCH', expiresAt: 123 })
  }, async (port, path) => {
    const status = await run(path, '--upload-only', '--port', port)
    expect(status.result).toEqual({ id, size: 8, ready: true, expiresAt: 123 })
    redirect = true
    for (const file of [path, path + '.missing', 'https://example.com/clip.mp4']) {
      const error = await run(file, '--upload-only', '--port', port)
      expect(error.code).toBe(1)
      expect(JSON.stringify(error)).not.toContain('private name')
    }
    expect(forwarded).toBe(false)
  })
}, 20_000)

test('invalid IDs and non-numeric ports never reach the service', async () => {
  expect((await run('--id', '../anything', '--delete')).code).toBe(1)
  expect((await run('--id', id, '--delete', '--port', '5001@example.com')).code).toBe(1)
})

test('interrupting a chunk deletes the unfinished upload with a fresh cancellation signal', async () => {
  let removed = false
  await fixture(req => {
    if (req.method === 'GET') return Response.json({ localMaxBytes: 100, chunkBytes: 8 })
    if (req.method === 'DELETE') {
      removed = new URL(req.url).pathname === root + '/' + id
      return new Response(null, { status: 204 })
    }
    return Response.json({ id, offset: 0, ready: false, expiresAt: 123 })
  }, async (port, path) => {
    // Sending SIGINT from another process forcibly exits on Windows. Trigger the
    // CLI's installed handler in its own process immediately before the first PATCH.
    const hook = `const send = globalThis.fetch
      globalThis.fetch = (url, options) => {
        if (options.method === 'PATCH') process.emit('SIGINT')
        return send(url, options)
      }`
    const result = await node('--import', 'data:text/javascript,' + encodeURIComponent(hook),
      script, path, '--upload-only', '--port', port)
    expect(result.code).toBe(130)
    expect(result.result).toEqual({ error: 'Cancelled.' })
    expect(removed).toBe(true)
  })
})
