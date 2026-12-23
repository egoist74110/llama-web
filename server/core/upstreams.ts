// External upstreams (decision 56): other OpenAI-compatible services llama-web forwards to. Pure module (no
// Nitro). The list lives in data/upstreams.json; the upstream API keys live in data/secrets.json
// (`upstreamKeys`, by upstream id) and never appear in a view, a log or an event.
import { isVideoMode, type VideoPreprocess } from './video-quality'
import { randomBytes } from 'node:crypto'
import { ArgsSyntaxError, splitArgs } from './args'
import type { SecretsDoc } from './keys'
import type { LaunchState } from './upstream-launcher'
import { BindingError, defaultBinding, normalizeBinding, parseBinding, unknownBoundKb, type KnowledgeBinding } from './kb/binding'

export type ImageCompressMode = 'inherit' | 'on' | 'off'

export interface StartCommand {
  id: string
  /** Shown instead of the command. '' only on the default entry = the page's own default label. */
  name: string
  command: string
}

/** Id of the entry that always exists and is always first. */
export const DEFAULT_COMMAND_ID = 'default'
export const MAX_START_COMMANDS = 10
export const MAX_COMMAND_NAME_LENGTH = 24

export interface Upstream {
  id: string
  /** Also the model prefix: clients call `<name>-<upstream model id>`. */
  name: string
  /** Includes the `/v1` part, no trailing slash. */
  baseUrl: string
  /** Link to the upstream's own monitor page (only opened by the user); '' = none. */
  monitorUrl: string
  imageCompress: ImageCompressMode
  videoMode?: VideoPreprocess['mode'] | 'inherit'
  /** Runs on this machine (shares its GPU / memory). Default true. */
  local: boolean
  /** While it runs, llama-web's own llama-servers are unloaded and none may load (default true; only used when `local`). */
  exclusive: boolean
  /**
   * How to start the service by hand when it is not up (decision 56 ⑩, decision 68): named command lines, each split into an
   * argument array (never run through a shell). The first one is always the default entry (id `default`, can be renamed,
   * cannot be removed); its command may be '' (= none). Nothing that stops or force-stops the service looks at these.
   */
  startCommands: StartCommand[]
  /** Working directory of the start command; '' = llama-web's own. */
  startCwd: string
  /**
   * When llama-web exits, also stop the service it started from here (decision 60). Default false: the service is the
   * user's and keeps running (decision 56 ⑩). Only a process this llama-web run started is ever stopped.
   */
  stopOnExit: boolean
  /** Model ids from the last successful connection test. */
  models: string[]
  /** Model ids typed in by hand (for upstreams without `/v1/models`). */
  manualModels: string[]
  /** ISO time of the last connection test; '' = never. */
  testedAt: string
  /** Knowledge for every model of this upstream (decision 65 ⑨); off by default. */
  knowledge: KnowledgeBinding
  /** Gateway web search for every model of this upstream (decision 67); on by default. */
  webSearch: boolean
}

export interface UpstreamsDoc {
  version: number
  upstreams: Upstream[]
}

export const UPSTREAMS_VERSION = 4
export const MAX_UPSTREAMS = 20
export const MAX_NAME_LENGTH = 24
export const MAX_MODELS = 500

export function defaultUpstreams(): UpstreamsDoc {
  return { version: UPSTREAMS_VERSION, upstreams: [] }
}

/** `migrations[n]` turns a version-n upstreams.json into version n + 1. */
export const UPSTREAMS_MIGRATIONS: Record<number, (old: any) => any> = {
  // 2: knowledge binding per upstream (decision 65 ⑨): off, so nothing changes for an existing upstream.
  1: (old) => {
    if (Array.isArray(old?.upstreams)) {
      for (const u of old.upstreams) if (u && typeof u === 'object' && u.knowledge === undefined) u.knowledge = defaultBinding()
    }
    return old
  },
  // 3: gateway web search per upstream (decision 67): on, which is the default for a new upstream too.
  2: (old) => {
    if (Array.isArray(old?.upstreams)) {
      for (const u of old.upstreams) if (u && typeof u === 'object' && u.webSearch === undefined) u.webSearch = true
    }
    return old
  },
  // 4: several named start commands (decision 68): the old single command becomes the default entry.
  3: (old) => {
    if (Array.isArray(old?.upstreams)) {
      for (const u of old.upstreams) {
        if (!u || typeof u !== 'object') continue
        if (u.startCommands === undefined) u.startCommands = [{ id: DEFAULT_COMMAND_ID, name: '', command: typeof u.startCommand === 'string' ? u.startCommand : '' }]
        delete u.startCommand
      }
    }
    return old
  },
}

const isObj = (v: unknown): v is Record<string, any> => !!v && typeof v === 'object' && !Array.isArray(v)

export type UpstreamErrorCode =
  | 'bad-key'
  | 'bad-name' | 'name-taken' | 'name-local-conflict' | 'bad-url' | 'url-self' | 'bad-monitor-url'
  | 'rollback-failed'
  | 'bad-model' | 'not-found' | 'too-many' | 'bad-mode' | 'bad-video-mode' | 'bad-start-command' | 'bad-start-cwd' | 'bad-knowledge' | 'kb-not-found'
  | 'bad-command-name' | 'command-name-taken' | 'too-many-commands' | 'command-needed'

export class UpstreamError extends Error {
  constructor(public code: UpstreamErrorCode, public detail = '') {
    super(detail ? `${code}: ${detail}` : code)
    this.name = 'UpstreamError'
  }
}

/** The two files an upstream edit touches: upstreams.json (address) and secrets.json (key). */
export interface UpstreamFiles {
  getUpstreams(): UpstreamsDoc
  updateUpstreams(fn: (draft: UpstreamsDoc) => UpstreamsDoc | void): UpstreamsDoc
  updateSecrets(fn: (draft: SecretsDoc) => SecretsDoc | void): SecretsDoc
}

/**
 * Two files, one change (upstreams.json, then secrets.json): when the second write fails the first is put back, so an
 * address never ends up paired with the key of another one. Throws what the failed write threw. When the put-back
 * fails as well the two files may disagree: that is reported as `rollback-failed` (never swallowed), and nothing is
 * sent on until the user has looked at the data folder.
 */
export function saveUpstreamsAndKeys(files: UpstreamFiles, changeUpstreams: (draft: UpstreamsDoc) => UpstreamsDoc | void, changeKeys: (draft: SecretsDoc) => SecretsDoc | void): void {
  const before = structuredClone(files.getUpstreams())
  files.updateUpstreams(changeUpstreams)
  try {
    files.updateSecrets(changeKeys)
  } catch (e) {
    try {
      files.updateUpstreams(() => before)
    } catch (rollback) {
      throw new UpstreamError('rollback-failed', `${(e as Error)?.message ?? e}; ${(rollback as Error)?.message ?? rollback}`)
    }
    throw e
  }
}

/** Prefix of a client-visible model name. No `-` (the prefix ends at the first one), no colon, no spaces. */
export function cleanName(raw: unknown): string {
  const name = typeof raw === 'string' ? raw.trim() : ''
  if (!name || name.length > MAX_NAME_LENGTH || /[-:/\\\s\u0000-\u001f\u007f]/.test(name)) throw new UpstreamError('bad-name')
  return name
}

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]', '::1'])

export function isLoopbackHost(hostname: string): boolean {
  const h = hostname.toLowerCase()
  // 127.0.0.0/8, and the same address as an IPv4-mapped IPv6 one (the URL parser writes `[::ffff:7f00:1]`).
  return LOOPBACK.has(h) || h.endsWith('.localhost') || /^127(\.\d{1,3}){3}$/.test(h) || /^\[::ffff:(7f[0-9a-f]{2}:[0-9a-f]{1,4}|127(\.\d{1,3}){3})\]$/.test(h)
}

/**
 * `http(s)://host[:port]/path`, no credentials / query / hash; trailing slashes removed. `selfPorts` are the ports
 * llama-web itself listens on: an upstream pointing there would forward to ourselves in a loop.
 */
export function cleanBaseUrl(raw: unknown, selfPorts: readonly number[] = []): string {
  if (typeof raw !== 'string') throw new UpstreamError('bad-url')
  let u: URL
  try { u = new URL(raw.trim()) } catch { throw new UpstreamError('bad-url') }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new UpstreamError('bad-url')
  if (u.username || u.password || u.search || u.hash) throw new UpstreamError('bad-url')
  const port = u.port ? Number(u.port) : u.protocol === 'https:' ? 443 : 80
  if ((isLoopbackHost(u.hostname) || u.hostname === '0.0.0.0') && selfPorts.includes(port)) throw new UpstreamError('url-self')
  return `${u.origin}${u.pathname.replace(/\/+$/, '')}`
}

/** Monitor link: any http(s) URL, or ''. */
export function cleanMonitorUrl(raw: unknown): string {
  if (raw === undefined || raw === null || raw === '') return ''
  if (typeof raw !== 'string') throw new UpstreamError('bad-monitor-url')
  let u: URL
  try { u = new URL(raw.trim()) } catch { throw new UpstreamError('bad-monitor-url') }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new UpstreamError('bad-monitor-url')
  if (u.username || u.password) throw new UpstreamError('bad-monitor-url')
  return u.toString()
}

export const MAX_START_COMMAND = 2000

/** A start command line: at least one token once split (quotes understood), no control characters. '' = none. */
export function cleanStartCommand(raw: unknown): string {
  if (raw === undefined || raw === null) return ''
  if (typeof raw !== 'string') throw new UpstreamError('bad-start-command')
  const text = raw.trim()
  if (!text) return ''
  if (text.length > MAX_START_COMMAND || /[\u0000-\u001f\u007f]/.test(text)) throw new UpstreamError('bad-start-command')
  try {
    if (splitArgs(text).length === 0) throw new UpstreamError('bad-start-command')
  } catch (e) {
    if (e instanceof ArgsSyntaxError) throw new UpstreamError('bad-start-command', e.message)
    throw e
  }
  return text
}

function cleanCommandName(raw: unknown, allowEmpty: boolean): string {
  const name = raw === undefined || raw === null ? '' : typeof raw === 'string' ? raw.trim() : null
  if (name === null || name.length > MAX_COMMAND_NAME_LENGTH || /[\u0000-\u001f\u007f]/.test(name) || (!name && !allowEmpty)) throw new UpstreamError('bad-command-name')
  return name
}

/**
 * The list of start commands from a form or a hand-edited file. The default entry always exists and comes first (its
 * name may be changed, its command may be empty); the others need a name (unique) and a command. Entries keep their id
 * when it is a usable one, else get a new one.
 */
export function cleanStartCommands(raw: unknown, rand: (n: number) => Buffer = randomBytes): StartCommand[] {
  if (raw !== undefined && raw !== null && !Array.isArray(raw)) throw new UpstreamError('bad-start-command')
  const list = (raw ?? []) as unknown[]
  if (list.length > MAX_START_COMMANDS + 1) throw new UpstreamError('too-many-commands')
  const ids = new Set<string>([DEFAULT_COMMAND_ID])
  let def: StartCommand = { id: DEFAULT_COMMAND_ID, name: '', command: '' }
  const rest: StartCommand[] = []
  for (const item of list) {
    if (!isObj(item)) throw new UpstreamError('bad-start-command')
    const isDefault = item.id === DEFAULT_COMMAND_ID
    if (isDefault) {
      def = { id: DEFAULT_COMMAND_ID, name: cleanCommandName(item.name, true), command: cleanStartCommand(item.command) }
      continue
    }
    const command = cleanStartCommand(item.command)
    if (!command) throw new UpstreamError('command-needed')
    let id = typeof item.id === 'string' && /^[A-Za-z0-9_-]{1,32}$/.test(item.id) && !ids.has(item.id) ? item.id : ''
    while (!id || ids.has(id)) id = `c-${rand(3).toString('hex')}`
    ids.add(id)
    rest.push({ id, name: cleanCommandName(item.name, false), command })
  }
  if (rest.length > MAX_START_COMMANDS - 1) throw new UpstreamError('too-many-commands')
  const seen = new Set<string>()
  for (const c of [def, ...rest]) {
    if (!c.name) continue
    const k = c.name.toLowerCase()
    if (seen.has(k)) throw new UpstreamError('command-name-taken', c.name)
    seen.add(k)
  }
  return [def, ...rest]
}

/** Commands that can be run (the default entry may be empty). */
export const runnableCommands = (u: Pick<Upstream, 'startCommands'>): StartCommand[] => u.startCommands.filter(c => c.command)

export function cleanStartCwd(raw: unknown): string {
  if (raw === undefined || raw === null) return ''
  if (typeof raw !== 'string') throw new UpstreamError('bad-start-cwd')
  const text = raw.trim()
  if (text.length > 500 || /[\u0000-\u001f\u007f]/.test(text)) throw new UpstreamError('bad-start-cwd')
  return text
}

export function cleanModelIds(raw: unknown): string[] {
  if (raw === undefined || raw === null) return []
  if (!Array.isArray(raw)) throw new UpstreamError('bad-model')
  const out: string[] = []
  for (const v of raw) {
    if (typeof v !== 'string') throw new UpstreamError('bad-model')
    const id = v.trim()
    if (!id || id.length > 200 || /[\u0000-\u001f\u007f]/.test(id)) throw new UpstreamError('bad-model')
    if (!out.includes(id)) out.push(id)
  }
  if (out.length > MAX_MODELS) throw new UpstreamError('bad-model')
  return out
}

function cleanVideoMode(raw: unknown) {
  if (raw === undefined || raw === 'inherit') return 'inherit'
  if (isVideoMode(raw)) return raw
  throw new UpstreamError('bad-video-mode')
}

function cleanMode(raw: unknown): ImageCompressMode {
  if (raw === undefined || raw === null) return 'inherit'
  if (raw === 'inherit' || raw === 'on' || raw === 'off') return raw
  throw new UpstreamError('bad-mode')
}

/** Validate a (possibly hand-edited) upstreams.json. Throws on a wrong shape. */
export function normalizeUpstreams(doc: UpstreamsDoc): UpstreamsDoc {
  if (!isObj(doc)) throw new Error('upstreams must be an object')
  if (doc.upstreams === undefined) doc.upstreams = []
  if (!Array.isArray(doc.upstreams)) throw new Error('"upstreams" must be an array')
  const ids = new Set<string>()
  const names = new Set<string>()
  for (const u of doc.upstreams) {
    if (!isObj(u) || typeof u.id !== 'string' || !u.id) throw new Error('every upstream needs a string "id"')
    if (ids.has(u.id)) throw new Error(`duplicate upstream id "${u.id}"`)
    ids.add(u.id)
    try {
      u.name = cleanName(u.name)
      u.baseUrl = cleanBaseUrl(u.baseUrl)
      u.monitorUrl = cleanMonitorUrl(u.monitorUrl)
      u.imageCompress = cleanMode(u.imageCompress)
      u.videoMode = cleanVideoMode(u.videoMode)
      u.models = cleanModelIds(u.models)
      u.manualModels = cleanModelIds(u.manualModels)
      u.startCommands = cleanStartCommands(u.startCommands)
      delete (u as { startCommand?: unknown }).startCommand
      u.startCwd = cleanStartCwd(u.startCwd)
      u.knowledge = normalizeBinding(u.knowledge)
      u.webSearch = u.webSearch !== false
    } catch (e) {
      throw new Error(`upstream "${u.id}": ${(e as Error).message}`)
    }
    if (names.has(u.name.toLowerCase())) throw new Error(`duplicate upstream name "${u.name}"`)
    names.add(u.name.toLowerCase())
    u.local = u.local !== false
    u.exclusive = u.exclusive !== false
    u.stopOnExit = u.stopOnExit === true
    if (typeof u.testedAt !== 'string') u.testedAt = ''
  }
  return doc
}

/** Client-visible name of one upstream model. */
export const clientName = (u: Pick<Upstream, 'name'>, modelId: string): string => `${u.name}-${modelId}`

/** Every model of an upstream (tested ones first, then hand-typed ones), without duplicates. */
export function modelIdsOf(u: Pick<Upstream, 'models' | 'manualModels'>): string[] {
  return [...new Set([...u.models, ...u.manualModels])]
}

/** Names `GET /v1/models` adds for the upstreams. */
export function listExternalNames(doc: UpstreamsDoc): string[] {
  return doc.upstreams.flatMap(u => modelIdsOf(u).map(id => clientName(u, id)))
}

export interface ExternalRoute {
  upstream: Upstream
  /** The id the upstream itself uses (the prefix removed). */
  modelId: string
  /** The name the client used. */
  name: string
}

/**
 * `<prefix>-<id>` -> the upstream and its own model id. Any id after the prefix is accepted (the upstream decides
 * whether it exists); the prefix is compared without regard to case.
 */
export function findExternal(doc: UpstreamsDoc | null | undefined, field: unknown): ExternalRoute | null {
  if (!doc || typeof field !== 'string') return null
  const name = field.trim()
  const i = name.indexOf('-')
  if (i <= 0 || i === name.length - 1) return null
  const prefix = name.slice(0, i).toLowerCase()
  const upstream = doc.upstreams.find(u => u.name.toLowerCase() === prefix)
  return upstream ? { upstream, modelId: name.slice(i + 1), name } : null
}

/** A local model name that an upstream prefix would shadow (`Prefix-...`); used when saving an upstream. */
export function localConflict(prefix: string, localNames: readonly string[]): string | null {
  const p = `${prefix.toLowerCase()}-`
  return localNames.find(n => n.toLowerCase().startsWith(p)) ?? null
}

/** The upstream prefix a new local model name would be shadowed by (`Prefix-...`, case-insensitive), or null. */
export function upstreamPrefixClash(modelName: string, prefixes: readonly string[]): string | null {
  const n = modelName.toLowerCase()
  return prefixes.find(p => n.startsWith(`${p.toLowerCase()}-`)) ?? null
}

// ---------------------------------------------------------------------------------------
// Edits (on a draft of the document)

export interface UpstreamForm {
  name?: unknown
  baseUrl?: unknown
  monitorUrl?: unknown
  imageCompress?: unknown
  videoMode?: unknown
  local?: unknown
  exclusive?: unknown
  manualModels?: unknown
  /** The whole list of start commands (replaces the old one). */
  startCommands?: unknown
  /** Shortcut: set only the command of the default entry (ignored when `startCommands` is given). */
  startCommand?: unknown
  startCwd?: unknown
  stopOnExit?: unknown
  knowledge?: unknown
  webSearch?: unknown
}

/**
 * Ports llama-web itself answers on. The public port counts only while the public entry is really listening: switched on
 * but failed to bind (another engine owns :8080) it is not ours, and an upstream there is legitimate.
 */
export function selfPortsOf(serverPort: number, bootPort: number, publicEntry: { state: string, port?: number }): number[] {
  return [serverPort, bootPort, ...(publicEntry.state === 'listening' && publicEntry.port ? [publicEntry.port] : [])]
}

export interface EditContext {
  localNames: readonly string[]
  selfPorts: readonly number[]
  /** Ids of the knowledge bases that exist; when given, a binding to another one is refused. */
  kbIds?: readonly string[]
  rand?: (n: number) => Buffer
}

/** A binding from a form: the shape must hold, and (when `ctx.kbIds` is known) every knowledge base must exist. */
export function cleanKnowledge(raw: unknown, ctx: EditContext): KnowledgeBinding {
  let binding: KnowledgeBinding
  try { binding = parseBinding(raw) } catch (e) {
    if (e instanceof BindingError) throw new UpstreamError('bad-knowledge')
    throw e
  }
  const missing = ctx.kbIds ? unknownBoundKb(binding, ctx.kbIds) : null
  if (missing) throw new UpstreamError('kb-not-found', missing)
  return binding
}

/** The start commands a form asks for: the full list, or only the default entry's command (on top of the old list). */
function formCommands(form: UpstreamForm, old: Upstream | null, ctx: EditContext): StartCommand[] {
  if (form.startCommands !== undefined) return cleanStartCommands(form.startCommands, ctx.rand)
  const list = (old?.startCommands ?? [{ id: DEFAULT_COMMAND_ID, name: '', command: '' }]).map(c => ({ ...c }))
  if (form.startCommand !== undefined) list[0] = { ...list[0]!, command: cleanStartCommand(form.startCommand) }
  return cleanStartCommands(list, ctx.rand)
}

function checkName(draft: UpstreamsDoc, name: string, exceptId: string | null, ctx: EditContext) {
  if (draft.upstreams.some(u => u.id !== exceptId && u.name.toLowerCase() === name.toLowerCase())) throw new UpstreamError('name-taken', name)
  const clash = localConflict(name, ctx.localNames)
  if (clash) throw new UpstreamError('name-local-conflict', clash)
}

export function createUpstream(draft: UpstreamsDoc, form: UpstreamForm, ctx: EditContext): Upstream {
  if (draft.upstreams.length >= MAX_UPSTREAMS) throw new UpstreamError('too-many')
  const name = cleanName(form.name)
  checkName(draft, name, null, ctx)
  const ids = new Set(draft.upstreams.map(u => u.id))
  const rand = ctx.rand ?? randomBytes
  let id: string
  do id = `u-${rand(4).toString('hex')}`
  while (ids.has(id))
  const u: Upstream = {
    id, name, baseUrl: cleanBaseUrl(form.baseUrl, ctx.selfPorts), monitorUrl: cleanMonitorUrl(form.monitorUrl),
    videoMode: cleanVideoMode(form.videoMode),
    imageCompress: cleanMode(form.imageCompress), local: form.local !== false, exclusive: form.exclusive !== false,
    startCommands: formCommands(form, null, ctx), startCwd: cleanStartCwd(form.startCwd), stopOnExit: form.stopOnExit === true,
    models: [], manualModels: cleanModelIds(form.manualModels), testedAt: '',
    knowledge: form.knowledge === undefined ? defaultBinding() : cleanKnowledge(form.knowledge, ctx),
    webSearch: form.webSearch !== false,
  }
  draft.upstreams.push(u)
  return u
}

/** Fields that are present in `form` replace the old ones; a changed address drops the tested model list. */
export function updateUpstream(draft: UpstreamsDoc, id: unknown, form: UpstreamForm, ctx: EditContext): Upstream {
  const u = draft.upstreams.find(x => x.id === id)
  if (!u) throw new UpstreamError('not-found')
  if (form.name !== undefined) {
    const name = cleanName(form.name)
    checkName(draft, name, u.id, ctx)
    u.name = name
  }
  if (form.baseUrl !== undefined) {
    const url = cleanBaseUrl(form.baseUrl, ctx.selfPorts)
    if (url !== u.baseUrl) { u.baseUrl = url; u.models = []; u.testedAt = '' }
  }
  if (form.monitorUrl !== undefined) u.monitorUrl = cleanMonitorUrl(form.monitorUrl)
  if (form.videoMode !== undefined) u.videoMode = cleanVideoMode(form.videoMode)
  if (form.imageCompress !== undefined) u.imageCompress = cleanMode(form.imageCompress)
  if (form.local !== undefined) u.local = form.local === true
  if (form.exclusive !== undefined) u.exclusive = form.exclusive === true
  if (form.manualModels !== undefined) u.manualModels = cleanModelIds(form.manualModels)
  if (form.startCommands !== undefined || form.startCommand !== undefined) u.startCommands = formCommands(form, u, ctx)
  if (form.startCwd !== undefined) u.startCwd = cleanStartCwd(form.startCwd)
  if (form.stopOnExit !== undefined) u.stopOnExit = form.stopOnExit === true
  if (form.knowledge !== undefined) u.knowledge = cleanKnowledge(form.knowledge, ctx)
  if (form.webSearch !== undefined) u.webSearch = form.webSearch !== false
  return u
}

export function removeUpstream(draft: UpstreamsDoc, id: unknown): Upstream {
  const i = draft.upstreams.findIndex(x => x.id === id)
  if (i < 0) throw new UpstreamError('not-found')
  return draft.upstreams.splice(i, 1)[0]!
}

/** Store the model ids a connection test found. */
export function recordTest(draft: UpstreamsDoc, id: string, models: string[], now = new Date()): void {
  const u = draft.upstreams.find(x => x.id === id)
  if (!u) throw new UpstreamError('not-found')
  // The upstream's own ids are taken as they are; ones that could not be saved (control characters, too long) are left out.
  u.models = models.filter(m => m.trim() && m.length <= 200 && !/[\u0000-\u001f\u007f]/.test(m)).slice(0, MAX_MODELS)
  u.testedAt = now.toISOString()
}

// ---------------------------------------------------------------------------------------
// Views and the upstream's own model list

/** An upstream as list responses show it: the key itself never, only whether one is saved. */
export interface UpstreamView extends Upstream {
  hasKey: boolean
}

/** An upstream with what the health probe last saw (the live snapshot carries these). */
export interface ConnectionView extends UpstreamView {
  up: boolean
  /** Epoch ms of the last probe; null = none yet. */
  checkedAt: number | null
  /** The manual start (decision 56 ⑩). */
  launch: LaunchState
  /** The service was started from here and can be stopped from here. */
  canStop: boolean
  /** Online on a loopback address but not ours to stop normally: it can only be force-stopped (decision 66). */
  canForceStop: boolean
}

export function viewUpstreams(doc: UpstreamsDoc, keys: Record<string, string>): UpstreamView[] {
  return doc.upstreams.map(u => ({ ...u, startCommands: u.startCommands.map(c => ({ ...c })), models: [...u.models], manualModels: [...u.manualModels], knowledge: { ...u.knowledge, kbs: [...u.knowledge.kbs] }, hasKey: !!keys[u.id] }))
}

/** Model ids out of an OpenAI-style `/models` answer; anything else is an empty list. */
export function parseModelList(body: unknown): string[] {
  const data = isObj(body) && Array.isArray(body.data) ? body.data : Array.isArray(body) ? body : []
  const ids: string[] = []
  for (const m of data) {
    const id = typeof m === 'string' ? m : isObj(m) && typeof m.id === 'string' ? m.id : null
    if (id && id.trim() && !ids.includes(id)) ids.push(id)
  }
  return ids.slice(0, MAX_MODELS)
}
