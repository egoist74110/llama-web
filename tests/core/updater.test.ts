import { afterEach, beforeEach, expect, test } from 'bun:test'
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { versionsDir, type ReleaseChannel, type RuntimeStatus } from '../../server/core/llamacpp'
import { UpdateCheckStore } from '../../server/core/update-check'
import { pruneCandidates, UpdateError, Updater, versionOfExe, type PruneResult } from '../../server/core/updater'
import { EXE, fakeExtract, fakeGithub, sha, type FakeOpts } from '../fixtures/fake-github'

let data: string
const updaters: Updater[] = []
beforeEach(() => { data = mkdtempSync(join(tmpdir(), 'lw-upd-')) })
afterEach(async () => {
  await Promise.all(updaters.splice(0).map(u => u.stop()))
  rmSync(data, { recursive: true, force: true })
})

const dirOf = (tag: string) => join(versionsDir(data), tag)
function install(...tags: string[]) {
  for (const t of tags) {
    mkdirSync(dirOf(t), { recursive: true })
    writeFileSync(join(dirOf(t), EXE), '')
  }
}
const entries = () => readdirSync(versionsDir(data)).sort()

function setup(o: { current?: string, autoUpdate?: boolean, keep?: number, used?: string[], gh?: FakeOpts, now?: () => number, releaseChannel?: ReleaseChannel } = {}) {
  const cfg = { cudaRuntime: '13.3', current: o.current ?? '', keepVersions: o.keep ?? 2, autoUpdate: o.autoUpdate ?? true, releaseChannel: o.releaseChannel ?? 'stable' }
  const gh = fakeGithub(o.gh)
  const statuses: RuntimeStatus[] = []
  const prunes: PruneResult[] = []
  const used = { exes: (o.used ?? []).map(t => join(dirOf(t), EXE)) }
  const u = new Updater({
    dataDir: data, platform: 'win32', fetch: gh.fetchFn, extract: fakeExtract(), now: o.now,
    llamacpp: () => cfg,
    setCurrent: (t) => { cfg.current = t },
    usedExes: () => used.exes,
    onStatus: s => statuses.push(s),
    net: { sleep: async () => {} },
    onPrune: r => prunes.push(r),
  })
  updaters.push(u)
  return { u, cfg, gh, statuses, prunes, used }
}

test('nothing installed, auto update off: daily metadata check without download', async () => {
  const { u, gh } = setup({ autoUpdate: false })
  expect(await u.run()).toEqual({ state: 'disabled' })
  expect(gh.calls).toHaveLength(3)
  expect(gh.downloads()).toEqual([])
  expect(u.getUpdateCheck()).toMatchObject({ state: 'checked', available: true })
  await u.stop()
})

test('prerelease uses its own check history and installs the newest compatible official build', async () => {
  install('b100')
  const { u, cfg, gh } = setup({ current: 'b100', gh: { tag: 'b300', latestTag: 'v1.0.0' } })
  await u.run({ manual: true })
  expect(u.getUpdateCheck()).toMatchObject({ tag: 'b300', stable: 'v1.0.0' })
  cfg.releaseChannel = 'prerelease'
  expect(u.getUpdateCheck()).toEqual({ state: 'idle' })
  await u.run({ manual: true })
  expect(gh.downloads()).toEqual([])
  expect(u.getUpdateCheck()).toMatchObject({ tag: 'b300', available: true })
  expect(u.getUpdateCheck()).not.toHaveProperty('stable')
  await u.run({ force: true })
  expect(cfg.current).toBe('b300')
  expect(gh.downloads()).toHaveLength(2)
  const restarted = setup({ current: 'b300', releaseChannel: 'prerelease' })
  expect(restarted.u.getUpdateCheck()).toMatchObject({ tag: 'b300', available: false })
  restarted.cfg.releaseChannel = 'stable'
  expect(restarted.u.getUpdateCheck()).toMatchObject({ tag: 'b300', stable: 'v1.0.0' })
})

test('switching away during an official prerelease download keeps the previous runtime current', async () => {
  install('b100')
  const { u, cfg } = setup({ current: 'b100', releaseChannel: 'prerelease', gh: {
    tag: 'b300',
    onDownload: () => { cfg.releaseChannel = 'stable' },
  } })
  await u.run({ force: true })
  expect(cfg.current).toBe('b100')
  expect(u.getUpdateCheck()).toEqual({ state: 'idle' })
  expect(u.versions()).toContainEqual({ tag: 'b300', inUse: false, current: false })
})

test('automatic checks survive restart and wait 24 hours, including failed attempts', async () => {
  install('b100')
  let now = Date.UTC(2026, 9, 3, 12)
  const first = setup({ current: 'b100', gh: { fail: 'api.github.com' }, now: () => now })
  await first.u.run()
  await first.u.stop()
  now += 60_000
  const restarted = setup({ current: 'b100', gh: { tag: 'b100' }, now: () => now })
  await restarted.u.run()
  expect(restarted.gh.calls).toEqual([])
  now += 24 * 60 * 60 * 1000
  await restarted.u.run()
  expect(restarted.gh.calls.length).toBeGreaterThan(0)
  await restarted.u.stop()
})

test('a successful runtime check skips another startup while preserving rollback; force checks immediately', async () => {
  install('b100', 'b200')
  const now = () => Date.UTC(2026, 9, 3, 12)
  const first = setup({ current: 'b200', gh: { tag: 'b200' }, now })
  await first.u.run()
  await first.u.stop()
  const restarted = setup({ current: 'b100', gh: { tag: 'b200' }, now })
  expect(await restarted.u.run()).toMatchObject({ state: 'ready', tag: 'b100', note: 'cached' })
  expect(restarted.gh.calls).toEqual([])
  await restarted.u.run({ force: true })
  expect(restarted.gh.calls).toHaveLength(3)
  expect(restarted.cfg.current).toBe('b100')
  await restarted.u.stop()
})

test('auto update off adopts an installed version and reports a new release without installing', async () => {
  install('b100', 'b200')
  const { u, cfg, gh } = setup({ autoUpdate: false, current: 'b999', gh: { tag: 'b300' } })
  expect(await u.run()).toMatchObject({ state: 'ready', tag: 'b200', note: 'available', latest: 'b300' })
  expect(cfg.current).toBe('b200')
  expect(gh.calls).toHaveLength(3)
  expect(gh.downloads()).toEqual([])
  await u.stop()
})

test('first start: downloads the latest and makes it current', async () => {
  const { u, cfg, statuses } = setup({ gh: { tag: 'b300' } })
  expect(await u.run()).toMatchObject({ state: 'ready', tag: 'b300', note: 'updated', from: null, latest: 'b300' })
  expect(cfg.current).toBe('b300')
  expect(statuses.some(s => s.state === 'working' && s.step === 'download' && s.tag === 'b300')).toBe(true)
  expect(existsSync(join(dirOf('b300'), 'cudart64_13.dll'))).toBe(true)
})

test('manual checks bypass the daily limit but never install, even with automatic updates enabled', async () => {
  install('b200')
  const s = setup({ current: 'b200', gh: { tag: 'b300' } })
  try {
    await s.u.run({ manual: true })
    await s.u.run({ manual: true })
    expect(s.gh.calls).toHaveLength(6)
    expect(s.gh.downloads()).toEqual([])
    expect(s.cfg.current).toBe('b200')
    expect(s.u.getUpdateCheck()).toMatchObject({ state: 'checked', tag: 'b300', available: true })
  } finally { await s.u.stop() }
})

test('disabled automatic installation still checks daily across restarts and restores the inline notice', async () => {
  install('b200')
  let now = Date.UTC(2026, 9, 3, 12)
  const a = setup({ current: 'b200', autoUpdate: false, gh: { tag: 'b300', latestTag: 'v1.0.0' }, now: () => now })
  await a.u.run()
  expect(a.u.getUpdateCheck()).toMatchObject({ state: 'checked', tag: 'b300', stable: 'v1.0.0' })
  await a.u.stop()
  const b = setup({ current: 'b200', autoUpdate: false, gh: { tag: 'b400' }, now: () => now })
  try {
    expect(b.u.getUpdateCheck()).toMatchObject({ state: 'checked', tag: 'b300', stable: 'v1.0.0', available: true })
    await b.u.run()
    expect(b.gh.calls).toEqual([])
    now += 24 * 60 * 60 * 1000
    await b.u.run()
    expect(b.gh.calls).toHaveLength(3)
    expect(b.u.getUpdateCheck()).toMatchObject({ state: 'checked', tag: 'b400', available: true })
    expect(b.u.getUpdateCheck()).not.toHaveProperty('stable')
    expect(b.gh.downloads()).toEqual([])
    expect(b.cfg.current).toBe('b200')
  } finally { await b.u.stop() }
})

test('restoring an update check ignores an invalid stable version label', () => {
  new UpdateCheckStore(data).save('llamacpp:win32', 123, { tag: 'b300', stable: 'v1.0.0-rc1' })
  const { u } = setup()
  expect(u.getUpdateCheck()).toMatchObject({ state: 'checked', tag: 'b300' })
  expect(u.getUpdateCheck()).not.toHaveProperty('stable')
})

test('a daily timer checks an open service with automatic installation off and stops cleanly', async () => {
  install('b200')
  let now = Date.UTC(2026, 9, 3, 12)
  const s = setup({ current: 'b200', autoUpdate: false, gh: { tag: 'b300' }, now: () => now })
  try {
    await s.u.run()
    now += 24 * 60 * 60 * 1000 - 10
    s.u.scheduleChecks()
    now += 10
    await new Promise(r => setTimeout(r, 60))
    expect(s.gh.calls).toHaveLength(6)
    expect(s.gh.downloads()).toEqual([])
    s.u.scheduleChecks()
    await s.u.stop()
    now += 24 * 60 * 60 * 1000
    await new Promise(r => setTimeout(r, 20))
    expect(s.gh.calls).toHaveLength(6)
  } finally { await s.u.stop() }
})

test('turning automatic updates off during download prevents changing the selected version', async () => {
  install('b200')
  const s = setup({ current: 'b200', gh: { tag: 'b300', onDownload: () => { s.cfg.autoUpdate = false } } })
  try {
    await s.u.run()
    expect(s.cfg.current).toBe('b200')
    expect(s.u.getUpdateCheck()).toMatchObject({ state: 'checked', available: true })
  } finally { await s.u.stop() }
})

test('new release: installs it, switches current, keeps the previous one for rollback', async () => {
  install('b100', 'b200')
  const { u, cfg } = setup({ current: 'b200', gh: { tag: 'b300' } })
  expect(await u.run()).toMatchObject({ state: 'ready', tag: 'b300', note: 'updated', from: 'b200', latest: 'b300' })
  expect(cfg.current).toBe('b300')
  expect(entries()).toEqual(['b200', 'b300']) // b100 pruned (keep 2)
  expect(u.versions()).toEqual([
    { tag: 'b300', current: true, inUse: false },
    { tag: 'b200', current: false, inUse: false },
  ])
  expect(u.rollbackTarget()).toBe('b200')
})

test('current is the latest: no download, nothing changes', async () => {
  install('b200', 'b300')
  const { u, cfg, gh } = setup({ current: 'b300', gh: { tag: 'b300' } })
  expect(await u.run()).toMatchObject({ state: 'ready', tag: 'b300', note: 'latest', latest: 'b300' })
  expect(gh.downloads()).toEqual([])
  expect(cfg.current).toBe('b300')
  expect(entries()).toEqual(['b200', 'b300'])
})

test('a version rolled back to stays current on the next start (latest already installed)', async () => {
  install('b100', 'b200', 'b300')
  const { u, cfg } = setup({ current: 'b100', gh: { tag: 'b300' } })
  expect(await u.run()).toMatchObject({ state: 'ready', tag: 'b100', note: 'pinned', latest: 'b300' })
  expect(cfg.current).toBe('b100')
  // The newest 2 are kept, and current is never removed even when it is beyond keepVersions.
  expect(entries()).toEqual(['b100', 'b200', 'b300'])
  expect(u.rollbackTarget()).toBeNull() // current is not the newest: no "roll back" hint
})

test('version directory used by a running llama-server is not removed', async () => {
  install('b100', 'b200')
  const s = setup({ current: 'b200', used: ['b100'], gh: { tag: 'b300' } })
  await s.u.run()
  expect(entries()).toEqual(['b100', 'b200', 'b300'])
  expect(s.u.versions().find(v => v.tag === 'b100')?.inUse).toBe(true)
  // Once it has stopped, the next prune removes it.
  s.used.exes = []
  expect(s.u.prune()).toEqual({ removed: ['b100'], failed: [] })
  expect(entries()).toEqual(['b200', 'b300'])
  expect(s.prunes.at(-1)).toEqual({ removed: ['b100'], failed: [] })
})

test('keepVersions below 2 still keeps 2; larger values keep more', async () => {
  expect(pruneCandidates(['b4', 'b3', 'b2', 'b1'], 0, new Set())).toEqual(['b2', 'b1'])
  expect(pruneCandidates(['b4', 'b3', 'b2', 'b1'], 3, new Set())).toEqual(['b1'])
  expect(pruneCandidates(['b4', 'b3', 'b2', 'b1'], Number.NaN, new Set(['b1']))).toEqual(['b2'])
})

test('network failure: error status with the version still in use, nothing changed', async () => {
  install('b100')
  const { u, cfg } = setup({ current: 'b100', gh: { fail: 'api.github.com' } })
  expect(await u.run()).toMatchObject({ state: 'error', code: 'network', using: 'b100' })
  expect(cfg.current).toBe('b100')
  expect(entries()).toEqual(['b100'])
})

test('failed download (SHA-256 mismatch) leaves no half version and keeps the old one current', async () => {
  install('b100')
  const bin = 'llama-b300-bin-win-cuda-13.3-x64.zip'
  const { u, cfg } = setup({ current: 'b100', gh: { tag: 'b300', bodies: { [bin]: 'TAMPERED' }, digests: { [bin]: `sha256:${sha('BIN-ZIP')}` } } })
  expect(await u.run()).toMatchObject({ state: 'error', code: 'digest-mismatch', using: 'b100' })
  expect(cfg.current).toBe('b100')
  expect(entries()).toEqual(['b100'])
})

test('nothing installed and the download fails: error without a usable version', async () => {
  const { u } = setup({ gh: { fail: 'dl.test/llama-' } })
  expect(await u.run()).toMatchObject({ state: 'error', code: 'network', using: null })
  expect(entries()).toEqual(['.downloads'])
})

test('loads during the download keep using the old version; a version picked meanwhile wins', async () => {
  install('b100', 'b200')
  let seenCurrent = ''
  const s = setup({
    current: 'b200',
    gh: {
      tag: 'b300',
      onDownload: () => {
        seenCurrent ||= s.cfg.current
        s.u.use('b100') // user rolls back while the download runs
      },
    },
  })
  expect(await s.u.run()).toMatchObject({ state: 'ready', tag: 'b100', note: 'pinned', latest: 'b300' })
  expect(seenCurrent).toBe('b200')
  expect(s.cfg.current).toBe('b100')
  expect(existsSync(join(dirOf('b300'), EXE))).toBe(true)
})

test('use(): only installed versions; bad tags refused', () => {
  install('b100', 'b200')
  const { u, cfg } = setup({ current: 'b200' })
  expect(u.use('b100')).toBe('b100')
  expect(cfg.current).toBe('b100')
  expect(() => u.use('b999')).toThrow(UpdateError)
  expect(() => u.use('../b100')).toThrow(UpdateError)
  expect(() => u.use(42)).toThrow(UpdateError)
  try { u.use('b999') } catch (e) { expect((e as UpdateError).code).toBe('not-installed') }
  expect(cfg.current).toBe('b100')
})

test('rollbackTarget: newest older version while current is the newest', () => {
  install('b100', 'b200', 'b300')
  expect(setup({ current: 'b300' }).u.rollbackTarget()).toBe('b200')
  expect(setup({ current: 'b200' }).u.rollbackTarget()).toBeNull()
  rmSync(versionsDir(data), { recursive: true })
  install('b300')
  expect(setup({ current: 'b300' }).u.rollbackTarget()).toBeNull()
})

test('run() is single flight', async () => {
  const { u, gh } = setup({ gh: { tag: 'b300' } })
  const [a, b] = await Promise.all([u.run(), u.run()])
  expect(a).toEqual(b)
  expect(gh.downloads().length).toBe(2) // bin + cudart once
})

test('leftovers of interrupted installs / removals are cleared at the next start', async () => {
  install('b100')
  mkdirSync(join(versionsDir(data), '.tmp-b300-1', 'out'), { recursive: true })
  mkdirSync(join(versionsDir(data), '.del-b50-1-2'), { recursive: true })
  await setup({ current: 'b100', autoUpdate: false }).u.run()
  expect(entries()).toEqual(['b100'])
})

test('versionOfExe: only executables inside a version directory', () => {
  const base = versionsDir(data)
  expect(versionOfExe(data, join(base, 'b100', EXE), 'win32')).toBe('b100')
  expect(versionOfExe(data, join(base, 'b100', EXE).toUpperCase(), 'win32')).toBe('b100')
  expect(versionOfExe(data, join(base, 'notes', EXE), 'win32')).toBeNull()
  expect(versionOfExe(data, join(data, 'elsewhere', 'b100', EXE), 'win32')).toBeNull()
})

test.skipIf(process.platform !== 'win32')('a directory held open by an unknown process is left intact', async () => {
  install('b100', 'b200', 'b300')
  // A process whose working directory is inside b100 (like a llama-server we did not start).
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 20000)'], { cwd: dirOf('b100'), stdio: 'ignore' })
  try {
    await new Promise(r => setTimeout(r, 500))
    const { u } = setup({ current: 'b300' })
    const r = u.prune()
    expect(r.removed).toEqual([])
    expect(r.failed.map(f => f.tag)).toEqual(['b100'])
    expect(existsSync(join(dirOf('b100'), EXE))).toBe(true)
  } finally {
    child.kill()
    await new Promise(r => child.once('exit', r))
  }
}, 30_000)

// ---------------------------------------------------------------------------------------
// Network stalls and shutdown (CR-009)

const hang = () => new Promise<Response>(() => {})
/** A body that sends one chunk and then never ends. */
const stuckBody = () => new Response(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode('partial')) } }))

function stalled(o: { current?: string, fetch: typeof fetch, net?: { timeoutMs?: number, stallMs?: number } }) {
  const s = setup({ current: o.current })
  const u = new Updater({
    dataDir: data, platform: 'win32', fetch: o.fetch as never, extract: fakeExtract(), net: { ...o.net, sleep: async () => {} },
    llamacpp: () => ({ cudaRuntime: '13.3', current: s.cfg.current, keepVersions: 2, autoUpdate: true }),
    setCurrent: (t) => { s.cfg.current = t },
    usedExes: () => [],
  })
  updaters.push(u)
  return { u, cfg: s.cfg }
}

test('a release request that never answers ends as a network error and keeps the installed version', async () => {
  install('b200')
  const { u, cfg } = stalled({ current: 'b200', fetch: hang as never, net: { timeoutMs: 60 } })
  const r = await u.run()
  expect(r).toMatchObject({ state: 'error', code: 'network', using: 'b200' })
  expect(cfg.current).toBe('b200')
})

test('a response body that stalls half way is a network error (JSON bodies are bounded too)', async () => {
  install('b200')
  const { u } = stalled({ current: 'b200', fetch: (async () => new Response(new ReadableStream({ start() {} }), { headers: { 'content-type': 'application/json' } })) as never, net: { timeoutMs: 60 } })
  expect(await u.run()).toMatchObject({ state: 'error', code: 'network', using: 'b200' })
})

test('a stalled download keeps a resumable part without exposing an installed build', async () => {
  install('b200')
  const gh = fakeGithub({ tag: 'b300' })
  const { u, cfg } = stalled({
    current: 'b200', net: { timeoutMs: 2000, stallMs: 80 },
    fetch: (async (url: string) => (url.startsWith('https://dl.test/') && url.endsWith('.zip') ? stuckBody() : gh.fetchFn(url))) as never,
  })
  const r = await u.run()
  expect(r).toMatchObject({ state: 'error', code: 'network', using: 'b200' })
  expect(cfg.current).toBe('b200')
  expect(entries()).toEqual(['.downloads', 'b200'])
  expect(existsSync(join(versionsDir(data), '.downloads', 'llama-b300-bin-win-cuda-13.3-x64.zip.part'))).toBe(true)
})

test('stop() cancels a running check and waits for it', async () => {
  install('b200')
  const { u } = stalled({ current: 'b200', fetch: hang as never, net: { timeoutMs: 60_000 } })
  const running = u.run()
  await new Promise(r => setTimeout(r, 30))
  const t0 = Date.now()
  await u.stop()
  expect(Date.now() - t0).toBeLessThan(2000)
  expect(await running).toMatchObject({ state: 'error', code: 'network' })
})

test('a request started after the signal was already cancelled makes no request and leaves no unhandled rejection', async () => {
  const { getBody, getOk } = await import('../../server/core/llamacpp')
  const unhandled: unknown[] = []
  const onUnhandled = (e: unknown) => { unhandled.push(e) }
  process.on('unhandledRejection', onUnhandled)
  try {
    const ac = new AbortController()
    ac.abort(new Error('shutdown'))
    let calls = 0
    // A fetch that rejects on its own when cancelled (like the real one), and one that ignores the signal.
    const rejecting = (async (_u: string, init?: RequestInit) => { calls++; throw init?.signal?.reason ?? new Error('x') }) as never
    const ignoring = (async () => { calls++; return new Response('{}') }) as never
    for (const f of [rejecting, ignoring]) {
      await expect(getBody(f, 'https://example.test/x', 'json', { signal: ac.signal })).rejects.toMatchObject({ code: 'network' })
      await expect(getOk(f, 'https://example.test/x', { signal: ac.signal })).rejects.toMatchObject({ code: 'network' })
    }
    // Also the native fetch with an already aborted signal.
    await expect(getBody(fetch as never, 'https://example.test/x', 'json', { signal: ac.signal })).rejects.toMatchObject({ code: 'network' })
    await new Promise(r => setTimeout(r, 50))
    expect(calls).toBe(0)
    expect(unhandled).toEqual([])
  } finally {
    process.off('unhandledRejection', onUnhandled)
  }
})
