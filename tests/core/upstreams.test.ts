// External upstreams (decision 56): names, addresses, prefix routing and the edits on the document.
import { describe, expect, test } from 'bun:test'
import {
  cleanBaseUrl, createUpstream, defaultUpstreams, findExternal, listExternalNames, cleanStartCommand, cleanStartCwd, localConflict, selfPortsOf, upstreamPrefixClash, modelIdsOf, normalizeUpstreams,
  parseModelList, recordTest, removeUpstream, updateUpstream, UpstreamError, viewUpstreams, UPSTREAMS_MIGRATIONS, UPSTREAMS_VERSION, type EditContext, type UpstreamsDoc,
} from '../../server/core/upstreams'
import { defaultSecrets, normalizeSecrets, SECRETS_MIGRATIONS, SECRETS_VERSION } from '../../server/core/keys'

const ctx: EditContext = { localNames: ['Qwen3-8B', 'Alpha'], selfPorts: [5001, 8080] }
const codeOf = (fn: () => unknown) => { try { fn() } catch (e) { return (e as UpstreamError).code } return null }

function doc(): UpstreamsDoc {
  const d = defaultUpstreams()
  createUpstream(d, { name: 'Strata', baseUrl: 'http://127.0.0.1:9000/v1/', manualModels: ['flash-next'] }, ctx)
  return d
}

describe('address', () => {
  test('trailing slashes go, credentials / query / other schemes are refused', () => {
    expect(cleanBaseUrl('http://127.0.0.1:9000/v1/')).toBe('http://127.0.0.1:9000/v1')
    expect(cleanBaseUrl('https://example.com')).toBe('https://example.com')
    for (const bad of ['', 'ftp://x/v1', 'http://u:p@x/v1', 'http://x/v1?a=1', 'http://x/v1#h', 'not a url', 5]) {
      expect(codeOf(() => cleanBaseUrl(bad))).toBe('bad-url')
    }
  })

  test('an address that points at llama-web itself is refused (forwarding loop)', () => {
    expect(codeOf(() => cleanBaseUrl('http://127.0.0.1:5001/v1', [5001]))).toBe('url-self')
    expect(codeOf(() => cleanBaseUrl('http://localhost:8080/v1', [5001, 8080]))).toBe('url-self')
    expect(codeOf(() => cleanBaseUrl('http://0.0.0.0:5001/v1', [5001]))).toBe('url-self')
    expect(codeOf(() => cleanBaseUrl('http://127.0.0.2:5001/v1', [5001]))).toBe('url-self')
    expect(codeOf(() => cleanBaseUrl('http://[::ffff:127.0.0.1]:5001/v1', [5001]))).toBe('url-self')
    // the same port on another machine stays allowed
    expect(() => cleanBaseUrl('http://192.168.1.5:5001/v1', [5001])).not.toThrow()
    expect(cleanBaseUrl('http://127.0.0.1:9000/v1', [5001, 8080])).toBe('http://127.0.0.1:9000/v1')
    // The same port on another machine is another service.
    expect(cleanBaseUrl('http://192.168.1.5:5001/v1', [5001])).toBe('http://192.168.1.5:5001/v1')
  })
})

describe('names and routing', () => {
  test('a prefix has no dash, colon, slash or space', () => {
    for (const bad of ['', ' ', 'a-b', 'a:b', 'a/b', 'a b', 'x'.repeat(25)]) {
      expect(codeOf(() => createUpstream(defaultUpstreams(), { name: bad, baseUrl: 'http://x/v1' }, ctx))).toBe('bad-name')
    }
  })

  test('the prefix must be unique (case-insensitive) and must not shadow a local model', () => {
    const d = doc()
    expect(codeOf(() => createUpstream(d, { name: 'strata', baseUrl: 'http://x/v1' }, ctx))).toBe('name-taken')
    expect(codeOf(() => createUpstream(d, { name: 'qwen3', baseUrl: 'http://x/v1' }, ctx))).toBe('name-local-conflict')
    // A local model that only equals the prefix is no conflict: the client name always has a dash after it.
    expect(() => createUpstream(d, { name: 'Alpha', baseUrl: 'http://x/v1' }, ctx)).not.toThrow()
    expect(localConflict('Qwen3', ['Qwen3-8B'])).toBe('Qwen3-8B')
    expect(localConflict('Qwen', ['Qwen3-8B'])).toBeNull()
  })

  test('the start command is checked, kept as written and optional; edits can set and clear it', () => {
    expect(cleanStartCommand(undefined)).toBe('')
    expect(cleanStartCommand('   ')).toBe('')
    expect(cleanStartCommand('  cmd /c "X:\\a b\\start.bat"  ')).toBe('cmd /c "X:\\a b\\start.bat"')
    for (const bad of ['a "unterminated', 'one\ntwo', 5, 'x'.repeat(2001)]) expect(codeOf(() => cleanStartCommand(bad))).toBe('bad-start-command')
    expect(codeOf(() => cleanStartCwd('a\u0000b'))).toBe('bad-start-cwd')
    const d = doc()
    const u = createUpstream(d, { name: 'Cmd', baseUrl: 'http://x/v1', startCommand: 'run it', startCwd: 'X:\\w' }, ctx)
    expect([u.startCommands, u.startCwd]).toEqual([[{ id: 'default', name: '', command: 'run it' }], 'X:\\w'])
    updateUpstream(d, u.id, { startCommand: '', startCwd: '' }, ctx)
    expect([u.startCommands[0]!.command, u.startCwd]).toEqual(['', ''])
    // An old upstreams.json without the fields gets an empty default entry.
    const old = normalizeUpstreams({ version: 1, upstreams: [{ id: 'u-1', name: 'Old', baseUrl: 'http://x/v1', monitorUrl: '', imageCompress: 'inherit', models: [], manualModels: [], testedAt: '' } as any] })
    expect([old.upstreams[0]!.startCommands, old.upstreams[0]!.startCwd]).toEqual([[{ id: 'default', name: '', command: '' }], ''])
  })

  test('several named start commands: the default entry stays first, can be renamed, cannot be removed', () => {
    const d = doc()
    const u = createUpstream(d, { name: 'Multi', baseUrl: 'http://x/v1', startCommand: 'base' }, ctx)
    updateUpstream(d, u.id, { startCommands: [
      { id: 'default', name: 'Plain', command: 'base' },
      { name: 'Web', command: 'base --web' },
      { id: 'mine', name: 'Fast', command: 'base --fast' },
    ] }, ctx)
    expect(u.startCommands.map(c => [c.name, c.command])).toEqual([['Plain', 'base'], ['Web', 'base --web'], ['Fast', 'base --fast']])
    expect(u.startCommands[0]!.id).toBe('default')
    expect(u.startCommands[1]!.id).toMatch(/^c-[0-9a-f]{6}$/)
    expect(u.startCommands[2]!.id).toBe('mine')
    // A list without the default entry gets one back, first, with its old command lost (the client always sends it).
    updateUpstream(d, u.id, { startCommands: [{ name: 'Only', command: 'x' }] }, ctx)
    expect(u.startCommands.map(c => c.id)).toEqual(['default', expect.any(String)])
    expect(u.startCommands[0]).toEqual({ id: 'default', name: '', command: '' })
    // Checks
    const bad = (cmds: unknown) => codeOf(() => updateUpstream(d, u.id, { startCommands: cmds }, ctx))
    expect(bad([{ name: '', command: 'x' }])).toBe('bad-command-name')
    expect(bad([{ name: 'a', command: '' }])).toBe('command-needed')
    expect(bad([{ name: 'a', command: 'x' }, { name: 'A', command: 'y' }])).toBe('command-name-taken')
    expect(bad([{ id: 'default', name: 'a', command: '' }, { name: 'A', command: 'y' }])).toBe('command-name-taken')
    expect(bad(Array.from({ length: 10 }, (_, i) => ({ name: `n${i}`, command: 'x' })))).toBe('too-many-commands')
    expect(bad([{ name: 'a', command: 'unterminated "' }])).toBe('bad-start-command')
    // a rejected edit leaves the old list alone
    expect(u.startCommands).toHaveLength(2)
  })

  test('the single start command of an old upstreams.json becomes the default entry (migration 3 → 4)', () => {
    expect(UPSTREAMS_VERSION).toBe(4)
    const m = UPSTREAMS_MIGRATIONS[3]!({ version: 3, upstreams: [{ id: 'a', startCommand: 'run it' }, { id: 'b', startCommand: '' }, { id: 'c' }] })
    expect(m.upstreams.map((x: any) => x.startCommands)).toEqual([
      [{ id: 'default', name: '', command: 'run it' }], [{ id: 'default', name: '', command: '' }], [{ id: 'default', name: '', command: '' }],
    ])
    expect(m.upstreams.every((x: any) => x.startCommand === undefined)).toBe(true)
  })

  test('a local model name is checked against the prefixes the other way round', () => {
    expect(upstreamPrefixClash('Strata-Local', ['strata'])).toBe('strata')
    expect(upstreamPrefixClash('Strata', ['strata'])).toBeNull()
    expect(upstreamPrefixClash('Stratagem-1', ['strata'])).toBeNull()
  })

  test('<prefix>-<id> finds the upstream and its own model id, with any dashes after the first', () => {
    const d = doc()
    const r = findExternal(d, 'Strata-flash-next-v2')
    expect(r?.upstream.name).toBe('Strata')
    expect(r?.modelId).toBe('flash-next-v2')
    expect(findExternal(d, 'strata-x')?.modelId).toBe('x')
    for (const no of ['Strata', 'Strata-', '-x', 'Other-x', '', 7, null, undefined]) expect(findExternal(d, no)).toBeNull()
    expect(findExternal(null, 'Strata-x')).toBeNull()
  })

  test('the model list shows tested and hand-typed ids once, with the prefix', () => {
    const d = doc()
    recordTest(d, d.upstreams[0]!.id, ['a', 'flash-next', 'b'])
    expect(modelIdsOf(d.upstreams[0]!)).toEqual(['a', 'flash-next', 'b'])
    expect(listExternalNames(d)).toEqual(['Strata-a', 'Strata-flash-next', 'Strata-b'])
  })

  test('parseModelList reads OpenAI answers and ignores anything else', () => {
    expect(parseModelList({ data: [{ id: 'a' }, { id: 'b' }, { id: 'a' }, {}, 'c'] })).toEqual(['a', 'b', 'c'])
    expect(parseModelList(['x', { id: 'y' }])).toEqual(['x', 'y'])
    expect(parseModelList({ error: 'nope' })).toEqual([])
    expect(parseModelList(null)).toEqual([])
  })
})

describe('edits', () => {
  test('defaults: runs here and exclusive; images follow the global switch', () => {
    const u = doc().upstreams[0]!
    expect(u).toMatchObject({ local: true, exclusive: true, imageCompress: 'inherit', models: [], baseUrl: 'http://127.0.0.1:9000/v1' })
    expect(u.id).toMatch(/^u-[0-9a-f]{8}$/)
  })

  test('an upstream may override the video mode or return to following the global setting', () => {
    const d = doc()
    const u = d.upstreams[0]!
    expect(u.videoMode).toBe('inherit')
    for (const videoMode of ['frames', 'native', 'auto', 'inherit']) {
      updateUpstream(d, u.id, { videoMode }, ctx)
      expect(u.videoMode).toBe(videoMode)
    }
    expect(codeOf(() => updateUpstream(d, u.id, { videoMode: 'bad' }, ctx))).toBe('bad-video-mode')
  })

  test('a changed address drops the tested model list, other edits keep it', () => {
    const d = doc()
    const id = d.upstreams[0]!.id
    recordTest(d, id, ['a'])
    updateUpstream(d, id, { imageCompress: 'off', exclusive: false }, ctx)
    expect(d.upstreams[0]).toMatchObject({ models: ['a'], imageCompress: 'off', exclusive: false })
    updateUpstream(d, id, { baseUrl: 'http://127.0.0.1:9001/v1' }, ctx)
    expect(d.upstreams[0]).toMatchObject({ models: [], testedAt: '' })
    expect(codeOf(() => updateUpstream(d, id, { imageCompress: 'maybe' }, ctx))).toBe('bad-mode')
    expect(codeOf(() => updateUpstream(d, 'nope', {}, ctx))).toBe('not-found')
  })

  test('renaming keeps the same checks, and the old name is free again', () => {
    const d = doc()
    createUpstream(d, { name: 'Vllm', baseUrl: 'http://x/v1' }, ctx)
    const [a, b] = d.upstreams
    expect(codeOf(() => updateUpstream(d, b!.id, { name: 'STRATA' }, ctx))).toBe('name-taken')
    expect(() => updateUpstream(d, a!.id, { name: 'Strata' }, ctx)).not.toThrow()
    updateUpstream(d, a!.id, { name: 'Strata2' }, ctx)
    expect(() => updateUpstream(d, b!.id, { name: 'Strata' }, ctx)).not.toThrow()
  })

  test('remove', () => {
    const d = doc()
    expect(removeUpstream(d, d.upstreams[0]!.id).name).toBe('Strata')
    expect(d.upstreams).toEqual([])
    expect(codeOf(() => removeUpstream(d, 'x'))).toBe('not-found')
  })

  test('a view tells whether a key is saved, never the key', () => {
    const d = doc()
    const id = d.upstreams[0]!.id
    const views = viewUpstreams(d, { [id]: 'sk-secret-secret-secret' }) // pre-commit:allow fake test key
    expect(views[0]!.hasKey).toBe(true)
    expect(JSON.stringify(views)).not.toContain('sk-secret')
    expect(viewUpstreams(d, {})[0]!.hasKey).toBe(false)
  })
})

describe('upstreams.json and secrets.json', () => {
  test('a hand-edited file is normalised; a broken one is refused', () => {
    const d = normalizeUpstreams({ version: 1, upstreams: [{ id: 'u1', name: 'A', baseUrl: 'http://x/v1/' } as any] })
    expect(d.upstreams[0]).toMatchObject({ baseUrl: 'http://x/v1', local: true, exclusive: true, imageCompress: 'inherit', models: [], manualModels: [] })
    expect(() => normalizeUpstreams({ version: 1, upstreams: [{ id: 'u1', name: 'A-B', baseUrl: 'http://x/v1' } as any] })).toThrow()
    expect(() => normalizeUpstreams({ version: 1, upstreams: [{ id: 'u1', name: 'A', baseUrl: 'http://x/v1' }, { id: 'u2', name: 'a', baseUrl: 'http://x/v1' }] as any })).toThrow()
  })

  test('secrets version 4 adds upstreamKeys; version 3 files migrate without losing anything', () => {
    expect(SECRETS_VERSION).toBe(6)
    expect(defaultSecrets().upstreamKeys).toEqual({})
    const migrated = SECRETS_MIGRATIONS[3]!({ version: 3, apiKeys: [], tunnelToken: 't', cloudflareToken: 'c' })
    expect(migrated).toMatchObject({ tunnelToken: 't', cloudflareToken: 'c', upstreamKeys: {} })
    expect(() => normalizeSecrets({ ...defaultSecrets(), upstreamKeys: { u1: 5 as any } })).toThrow()
  })
})

describe('stop when llama-web exits (decision 60)', () => {
  const ctx = { localNames: [], selfPorts: [] }
  test('off by default, also for an upstreams.json written before the field existed', () => {
    const d = defaultUpstreams()
    expect(createUpstream(d, { name: 'A', baseUrl: 'http://127.0.0.1:9/v1' }, ctx).stopOnExit).toBe(false)
    const old: any = { version: 1, upstreams: [{ id: 'u-1', name: 'B', baseUrl: 'http://127.0.0.1:9/v1' }] }
    expect(normalizeUpstreams(old).upstreams[0]!.stopOnExit).toBe(false)
    const odd: any = { version: 1, upstreams: [{ id: 'u-1', name: 'B', baseUrl: 'http://127.0.0.1:9/v1', stopOnExit: 'yes' }] }
    expect(normalizeUpstreams(odd).upstreams[0]!.stopOnExit).toBe(false)
  })

  test('set on create and on edit; an edit without the field keeps it', () => {
    const d = defaultUpstreams()
    const u = createUpstream(d, { name: 'A', baseUrl: 'http://127.0.0.1:9/v1', stopOnExit: true }, ctx)
    expect(u.stopOnExit).toBe(true)
    updateUpstream(d, u.id, { name: 'A2' }, ctx)
    expect(u.stopOnExit).toBe(true)
    updateUpstream(d, u.id, { stopOnExit: false }, ctx)
    expect(u.stopOnExit).toBe(false)
  })
})
