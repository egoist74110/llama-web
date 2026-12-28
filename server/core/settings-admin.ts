// Validation for edits made on the settings page. Pure module (no Nitro): takes the current
// settings plus an untrusted patch from the client and either applies it to the draft or throws
// SettingsError. Sections are independent; a missing section is left alone.
import { existsSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import { applyGpuChoice, hasGpuFields, sanitizeGpuChoice } from './gpu-group'
import { ArgsSyntaxError, PARAM_DEFS, paramValueOk, splitArgs, type LaunchDefaults, type ParamValue } from './args'
import { cleanWizard, hasCpuChannel, hasDeviceSelection, MAX_LOADED_LIMIT, NO_ROOM_POLICIES, TUNNEL_MODES, TUNNEL_PROTOCOLS, type ModelsDoc, type NoRoomPolicy, type Settings, type TunnelMode, type TunnelProtocol } from './config'
import { normalizeProxyUrl } from './net'
import { normalizeCustomMirror } from './mirrors'
import { LOCALES, type LocaleCode } from '../../i18n/messages'
import type { Acceleration, PlatformInfo, RuntimeSelection, RuntimeTarget } from './platform'
import type { PublicStatus } from './public-entry'
import type { ModelDir } from './types'
import { isVideoMode, isVideoQuality } from './video-quality'

export type SettingsErrorCode =
  | 'bad-request' | 'dir-path' | 'dir-duplicate' | 'dir-depth' | 'dir-in-use' | 'dir-limit'
  | 'bad-param' | 'bad-extra-args' | 'bad-image' | 'bad-video' | 'bad-port' | 'bad-port-range' | 'bad-timeout'
  | 'bad-proxy' | 'bad-network' | 'bad-public-port' | 'bad-domain' | 'bad-mirror' | 'bad-max-loaded' | 'bad-on-no-room' | 'bad-locale' | 'bad-acceleration'

export class SettingsError extends Error {
  constructor(public code: SettingsErrorCode, public detail = '') {
    super(detail ? `${code}: ${detail}` : code)
    this.name = 'SettingsError'
  }
}

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)

function int(v: unknown, min: number, max: number): number | null {
  return typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max ? v : null
}

const MAX_DIRS = 32
export const MAX_DEPTH = 10

/** Stable form of a directory path for duplicate detection (case-insensitive on Windows). */
export function dirKey(path: string): string {
  const p = resolve(path).replace(/[\\/]+$/, '')
  return process.platform === 'win32' ? p.toLowerCase() : p
}

/** A leading `~` (alone or before a separator) means the user's home folder; other forms are left alone. */
export function expandHome(p: string, home: string = homedir()): string {
  // slice(2) drops the separator itself: `~\models` must not become a path starting with a literal backslash on POSIX
  return p === '~' ? home : /^~[\\/]/.test(p) ? join(home, p.slice(2)) : p
}

function cleanPath(raw: unknown): string {
  if (typeof raw !== 'string') throw new SettingsError('dir-path')
  const p = expandHome(raw.trim().replace(/^"(.*)"$/, '$1').trim())
  if (!p || p.length > 500 || /[\u0000-\u001f]/.test(p) || !isAbsolute(p)) throw new SettingsError('dir-path', raw.trim())
  return p
}

function nextDirId(used: Set<string>): string {
  for (let n = 1; ; n++) {
    const id = `dir-${n}`
    if (!used.has(id)) return id
  }
}

/** Model references that point into a directory, as model names. */
function modelsUsingDir(models: ModelsDoc, dirId: string): string[] {
  return models.models
    .filter(m => [m.file, m.mmproj, m.draft].some(f => f?.dirId === dirId))
    .map(m => m.name)
}

/**
 * Replace the model directory list. Existing ids are kept (models reference them, plan 13b);
 * entries with an unknown or missing id are new and get a fresh id. A directory that enabled
 * models still use cannot be removed (disable it, or change its path, instead).
 */
export function applyModelDirs(draft: Settings, raw: unknown, models: ModelsDoc): void {
  if (!Array.isArray(raw) || raw.length > MAX_DIRS) throw new SettingsError(Array.isArray(raw) ? 'dir-limit' : 'bad-request')
  const known = new Map(draft.modelDirs.map(d => [d.id, d]))
  const used = new Set<string>(known.keys())
  const seen = new Set<string>()
  const keep = new Set<string>()
  const next: ModelDir[] = []
  for (const item of raw) {
    if (!isObj(item)) throw new SettingsError('bad-request')
    const path = cleanPath(item.path)
    const maxDepth = int(item.maxDepth, 0, MAX_DEPTH)
    if (maxDepth === null) throw new SettingsError('dir-depth', path)
    if (typeof item.enabled !== 'boolean') throw new SettingsError('bad-request')
    const key = dirKey(path)
    if (seen.has(key)) throw new SettingsError('dir-duplicate', path)
    seen.add(key)
    let id = typeof item.id === 'string' && known.has(item.id) && !keep.has(item.id) ? item.id : ''
    if (!id) {
      id = nextDirId(used)
      used.add(id)
    }
    keep.add(id)
    next.push({ id, path, enabled: item.enabled, maxDepth })
  }
  for (const d of draft.modelDirs) {
    if (keep.has(d.id)) continue
    const users = modelsUsingDir(models, d.id)
    if (users.length) throw new SettingsError('dir-in-use', `${d.path}: ${users.join(', ')}`)
  }
  draft.modelDirs = next
}

/** Global default launch parameters. Missing keys keep their value; `''` / null mean "do not pass". */
export function applyDefaults(draft: Settings, raw: unknown, key: 'defaults' | 'defaultsCpu' = 'defaults', host: { os: NodeJS.Platform } = { os: process.platform }): void {
  if (!isObj(raw)) throw new SettingsError('bad-request')
  const next: Record<string, unknown> = { ...draft[key] }
  for (const d of PARAM_DEFS) {
    const v = raw[d.key]
    if (v === undefined) continue
    if (v === null || v === '') next[d.key] = null
    else if (typeof v === 'number' && Number.isFinite(v)) next[d.key] = v
    else if (typeof v === 'string' && v.length <= 200 && !/[\r\n]/.test(v)) next[d.key] = v.trim()
    else throw new SettingsError('bad-param', d.key)
    if (!paramValueOk(d.key, next[d.key] as ParamValue)) throw new SettingsError('bad-param', d.key)
  }
  // The device choice is five fields (single device, or a GPU group with its split settings): any of them in the body replaces the whole choice.
  if (hasGpuFields(raw)) {
    const c = sanitizeGpuChoice(raw)
    if (!c || ((c.device || c.devices.length) && !hasDeviceSelection(host))) throw new SettingsError('bad-param', 'device')
    applyGpuChoice(next, c)
  }
  if (raw.extraArgs !== undefined) {
    if (typeof raw.extraArgs !== 'string' || raw.extraArgs.length > 10_000) throw new SettingsError('bad-extra-args')
    try {
      splitArgs(raw.extraArgs)
    } catch (e) {
      if (e instanceof ArgsSyntaxError) throw new SettingsError('bad-extra-args', e.message)
      throw e
    }
    next.extraArgs = raw.extraArgs
  }
  draft[key] = next as unknown as LaunchDefaults
}

const IMAGE_FORMATS = ['jpeg', 'png', 'webp']

export function applyImagePreprocess(draft: Settings, raw: unknown): void {
  if (!isObj(raw)) throw new SettingsError('bad-request')
  const cur = draft.preprocess.image
  const enabled = raw.enabled === undefined ? cur.enabled : raw.enabled
  const maxEdge = raw.maxEdge === undefined ? cur.maxEdge : int(raw.maxEdge, 64, 8192)
  const quality = raw.quality === undefined ? cur.quality : int(raw.quality, 1, 100)
  const format = raw.format === undefined ? cur.format : raw.format
  if (typeof enabled !== 'boolean') throw new SettingsError('bad-image', 'enabled')
  if (maxEdge === null) throw new SettingsError('bad-image', 'maxEdge')
  if (quality === null) throw new SettingsError('bad-image', 'quality')
  if (typeof format !== 'string' || !IMAGE_FORMATS.includes(format)) throw new SettingsError('bad-image', 'format')
  draft.preprocess.image = { enabled, maxEdge, quality, format: format as typeof cur.format }
}

function applyVideoPreprocess(draft: Settings, raw: unknown): void {
  if (!isObj(raw) || !Object.keys(raw).length || Object.keys(raw).some(key => key !== 'mode' && key !== 'quality')) {
    throw new SettingsError('bad-request')
  }
  const current = draft.preprocess.video
  const mode = raw.mode === undefined ? current.mode : raw.mode
  const quality = raw.quality === undefined ? current.quality : raw.quality
  if (!isVideoMode(mode)) throw new SettingsError('bad-video', 'mode')
  if (!isVideoQuality(quality)) throw new SettingsError('bad-video', 'quality')
  draft.preprocess.video = { mode, quality }
}

export interface PortsPatch {
  port?: unknown
  portRange?: unknown
  loadTimeoutSec?: unknown
  drainTimeoutSec?: unknown
  multiLoad?: unknown
  maxLoaded?: unknown
  onNoRoom?: unknown
}

/**
 * Listening port, llama-server port range and timeouts, and the multi-model switches (decision 41): `multiLoad`,
 * the online limit `maxLoaded` (1-99, and while `multiLoad` is on not more than there are ports in the range) and
 * `onNoRoom` (what a request does when the next model does not fit, decision 42).
 */
export function applyServer(draft: Settings, raw: unknown): void {
  if (!isObj(raw)) throw new SettingsError('bad-request')
  const p = raw as PortsPatch
  const port = p.port === undefined ? draft.server.port : int(p.port, 1024, 65535)
  if (port === null) throw new SettingsError('bad-port')
  if (port === draft.public.port) throw new SettingsError('bad-port', String(port))
  let range = draft.scheduler.portRange
  if (p.portRange !== undefined) {
    const r = p.portRange
    const from = Array.isArray(r) && r.length === 2 ? int(r[0], 1024, 65535) : null
    const to = Array.isArray(r) && r.length === 2 ? int(r[1], 1024, 65535) : null
    if (from === null || to === null || from > to) throw new SettingsError('bad-port-range')
    range = [from, to]
  }
  if (port >= range[0] && port <= range[1]) throw new SettingsError('bad-port-range', String(port))
  if (draft.public.port >= range[0] && draft.public.port <= range[1]) throw new SettingsError('bad-port-range', String(draft.public.port))
  const load = p.loadTimeoutSec === undefined ? draft.scheduler.loadTimeoutSec : int(p.loadTimeoutSec, 10, 7200)
  const drain = p.drainTimeoutSec === undefined ? draft.scheduler.drainTimeoutSec : int(p.drainTimeoutSec, 5, 7200)
  if (load === null) throw new SettingsError('bad-timeout', 'loadTimeoutSec')
  if (drain === null) throw new SettingsError('bad-timeout', 'drainTimeoutSec')
  const multi = p.multiLoad === undefined ? draft.scheduler.multiLoad : p.multiLoad
  if (typeof multi !== 'boolean') throw new SettingsError('bad-request', 'multiLoad')
  const maxLoaded = p.maxLoaded === undefined ? draft.scheduler.maxLoaded : int(p.maxLoaded, 1, MAX_LOADED_LIMIT)
  if (maxLoaded === null) throw new SettingsError('bad-max-loaded', String(MAX_LOADED_LIMIT))
  // One port per process: the limit must fit the range (checked only while the switch is on).
  if (multi && maxLoaded > range[1] - range[0] + 1) throw new SettingsError('bad-max-loaded', `${range[1] - range[0] + 1}`)
  const onNoRoom = p.onNoRoom === undefined ? draft.scheduler.onNoRoom : p.onNoRoom
  if (!NO_ROOM_POLICIES.includes(onNoRoom as NoRoomPolicy)) throw new SettingsError('bad-on-no-room')
  draft.server.port = port
  draft.scheduler.portRange = range
  draft.scheduler.multiLoad = multi
  draft.scheduler.maxLoaded = maxLoaded
  draft.scheduler.onNoRoom = onNoRoom as NoRoomPolicy
  draft.scheduler.loadTimeoutSec = load
  draft.scheduler.drainTimeoutSec = drain
}

// A bare host name such as `llm.example.com` (no scheme, port or path).
const DOMAIN = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/

/**
 * Public entry (plan 关键决定 3): on/off, its port (loopback only, never the main port or inside
 * the llama-server range), the public domain (display only), whether llama-web hosts the tunnel,
 * which kind of tunnel (own / quick, decision 31), its protocol (HTTP/2 / QUIC) and the progress of the public access guide.
 * The tunnel token is not part of this patch: it has its own endpoint and is never echoed back.
 */
export function applyPublic(draft: Settings, raw: unknown): void {
  if (!isObj(raw)) throw new SettingsError('bad-request')
  const cur = draft.public
  const enabled = raw.enabled === undefined ? cur.enabled : raw.enabled
  if (typeof enabled !== 'boolean') throw new SettingsError('bad-request')
  const port = raw.port === undefined ? cur.port : int(raw.port, 1024, 65535)
  if (port === null || port === draft.server.port) throw new SettingsError('bad-public-port')
  const [from, to] = draft.scheduler.portRange
  if (port >= from && port <= to) throw new SettingsError('bad-public-port')
  let domain = cur.domain
  if (raw.domain !== undefined) {
    if (typeof raw.domain !== 'string') throw new SettingsError('bad-domain')
    domain = raw.domain.trim().toLowerCase()
    if (domain && !DOMAIN.test(domain)) throw new SettingsError('bad-domain', raw.domain.trim().slice(0, 100))
  }
  const tunnelEnabled = raw.tunnelEnabled === undefined ? cur.tunnelEnabled : raw.tunnelEnabled
  if (typeof tunnelEnabled !== 'boolean') throw new SettingsError('bad-request')
  const tunnelMode = raw.tunnelMode === undefined ? cur.tunnelMode : raw.tunnelMode
  if (!TUNNEL_MODES.includes(tunnelMode as TunnelMode)) throw new SettingsError('bad-request')
  const tunnelProtocol = raw.tunnelProtocol === undefined ? cur.tunnelProtocol : raw.tunnelProtocol
  if (!TUNNEL_PROTOCOLS.includes(tunnelProtocol as TunnelProtocol)) throw new SettingsError('bad-request')
  // Guide progress: null ends it; anything else must be a complete, valid progress.
  let wizard = cur.wizard
  if (raw.wizard !== undefined) {
    wizard = raw.wizard === null ? null : cleanWizard(raw.wizard)
    if (raw.wizard !== null && !wizard) throw new SettingsError('bad-request')
  }
  draft.public = { enabled, port, domain, tunnelEnabled, tunnelMode: tunnelMode as TunnelMode, tunnelProtocol: tunnelProtocol as TunnelProtocol, wizard }
}

/** Editable global acceleration choices; Macs keep the current setting (decision 38). */
export function accelerationOptions(host: { os: NodeJS.Platform, arch?: string }, current: Acceleration): Acceleration[] {
  if (host.os === 'win32' && host.arch === 'x64') return ['auto', 'cuda', 'cpu', 'vulkan']
  if (host.os === 'darwin') return [current]
  return []
}

export interface AccelerationView {
  saved: Acceleration
  active: RuntimeTarget['acceleration']
  gpuChannel: NonNullable<RuntimeTarget['gpuChannel']> | null
  choiceNeeded: boolean
  reason: 'nvidia-missing' | 'nvidia-failed' | 'cuda-unusable' | null
  options: Acceleration[]
  restartNeeded: boolean
}

/** Saved preferences beside the startup snapshot: saving does not change the running target. */
export function describeAcceleration(saved: Acceleration, host: PlatformInfo, boot: RuntimeSelection): AccelerationView {
  const choiceNeeded = !!boot.selectionError
  const reason = choiceNeeded && host.os === 'win32'
    ? host.nvidiaProbe === 'found' && host.cudaRunnable === false ? 'cuda-unusable' : host.nvidiaProbe === 'missing' ? 'nvidia-missing' : host.nvidiaProbe === 'failed' ? 'nvidia-failed' : null
    : null
  return {
    saved, active: boot.target.acceleration, gpuChannel: boot.target.gpuChannel ?? null,
    choiceNeeded, reason, options: accelerationOptions(host, saved), restartNeeded: saved !== boot.requested,
  }
}

export interface SettingsPatch {
  modelDirs?: unknown
  defaults?: unknown
  /** CPU build defaults (Windows only, decision 36). */
  defaultsCpu?: unknown
  image?: unknown
  video?: unknown
  server?: unknown
  public?: unknown
  /** Runtime preferences: autoUpdate, releaseChannel, and acceleration (takes effect after restart). */
  llamacpp?: unknown
  /** Own mirror prefix: { custom: string }. */
  network?: unknown
  mirror?: unknown
  /** Interface language (decision 18): { locale: 'zh-CN' | 'en' }. */
  ui?: unknown
  /** Marks the first-run wizard as finished (or skipped). */
  setupDone?: unknown
}

const SECTIONS = ['modelDirs', 'defaults', 'defaultsCpu', 'image', 'video', 'server', 'public', 'setupDone', 'llamacpp', 'mirror', 'ui', 'network']

/** Apply every section present in the patch; validation of any section failing aborts the whole patch. */
export function applySettingsPatch(draft: Settings, patch: unknown, models: ModelsDoc, host: { os: NodeJS.Platform, arch?: string } = { os: process.platform, arch: process.arch }): void {
  if (!isObj(patch) || !SECTIONS.some(k => patch[k] !== undefined)) throw new SettingsError('bad-request')
  const p = patch as SettingsPatch
  if (p.modelDirs !== undefined) applyModelDirs(draft, p.modelDirs, models)
  if (p.defaults !== undefined) applyDefaults(draft, p.defaults, 'defaults', host)
  if (p.defaultsCpu !== undefined) {
    // A Mac has one channel and one set of defaults.
    if (!hasCpuChannel(host)) throw new SettingsError('bad-request')
    applyDefaults(draft, p.defaultsCpu, 'defaultsCpu', host)
  }
  if (p.image !== undefined) applyImagePreprocess(draft, p.image)
  if (p.video !== undefined) applyVideoPreprocess(draft, p.video)
  if (p.server !== undefined) applyServer(draft, p.server)
  if (p.public !== undefined) applyPublic(draft, p.public)
  if (p.llamacpp !== undefined) {
    const raw = p.llamacpp
    if (!isObj(raw) || !Object.keys(raw).length || Object.keys(raw).some(k => !['autoUpdate', 'acceleration', 'releaseChannel'].includes(k))) throw new SettingsError('bad-request')
    const updateAuto = Object.hasOwn(raw, 'autoUpdate')
    const updateAccel = Object.hasOwn(raw, 'acceleration')
    if (updateAuto && typeof raw.autoUpdate !== 'boolean') throw new SettingsError('bad-request')
    if (updateAccel && !accelerationOptions(host, draft.llamacpp.acceleration).includes(raw.acceleration as Acceleration)) throw new SettingsError('bad-acceleration')
    const releaseChannel = raw.releaseChannel
    if (Object.hasOwn(raw, 'releaseChannel') && releaseChannel !== 'stable' && releaseChannel !== 'prerelease') throw new SettingsError('bad-request')
    if (updateAuto) draft.llamacpp.autoUpdate = raw.autoUpdate as boolean
    if (updateAccel) draft.llamacpp.acceleration = raw.acceleration as Acceleration
    if (releaseChannel === 'stable' || releaseChannel === 'prerelease') draft.llamacpp.releaseChannel = releaseChannel
  }
  if (p.network !== undefined) {
    const raw = p.network
    if (!isObj(raw) || Object.keys(raw).some(k => !['proxy', 'downloadSource', 'mirror'].includes(k))) throw new SettingsError('bad-network')
    const next = { ...draft.network, proxy: { ...draft.network.proxy } }
    if (raw.proxy !== undefined) {
      if (!isObj(raw.proxy) || Object.keys(raw.proxy).some(k => !['mode', 'url'].includes(k))) throw new SettingsError('bad-proxy')
      const mode = raw.proxy.mode ?? next.proxy.mode, url = raw.proxy.url ?? next.proxy.url
      if (!['system', 'manual', 'off'].includes(String(mode)) || typeof url !== 'string') throw new SettingsError('bad-proxy')
      if (url && !normalizeProxyUrl(url) || mode === 'manual' && !normalizeProxyUrl(url)) throw new SettingsError('bad-proxy')
      next.proxy = { mode: mode as typeof next.proxy.mode, url: url ? normalizeProxyUrl(url)! : '' }
    }
    if (raw.downloadSource !== undefined) {
      if (!['ask', 'auto', 'mirror'].includes(String(raw.downloadSource))) throw new SettingsError('bad-network')
      next.downloadSource = raw.downloadSource as typeof next.downloadSource
    }
    if (raw.mirror !== undefined) {
      if (typeof raw.mirror !== 'string' || !['', 'ghfast', 'gh-proxy', 'ghproxy-net', 'custom'].includes(raw.mirror)) throw new SettingsError('bad-network')
      next.mirror = raw.mirror
    }
    draft.network = next
  }
  if (p.mirror !== undefined) {
    if (!isObj(p.mirror) || Object.keys(p.mirror).some(k => k !== 'custom')) throw new SettingsError('bad-request')
    const base = normalizeCustomMirror(p.mirror.custom)
    if (base === null) throw new SettingsError('bad-mirror')
    draft.mirror.custom = base
  }
  // Interface language (decision 18): `{ locale }` only, and only a language llama-web has a
  // dictionary for. A value the page did not send is refused here rather than dropped: the page can
  // only offer a language that exists.
  if (p.ui !== undefined) {
    if (!isObj(p.ui) || Object.keys(p.ui).some(k => k !== 'locale')) throw new SettingsError('bad-request')
    if (!LOCALES.includes(p.ui.locale as LocaleCode)) throw new SettingsError('bad-locale', String(p.ui.locale).slice(0, 40))
    draft.ui.locale = p.ui.locale as LocaleCode
  }
  if (p.setupDone !== undefined) {
    if (typeof p.setupDone !== 'boolean') throw new SettingsError('bad-request')
    draft.setup.done = p.setupDone
  }
}

/** What GET /api/settings returns (and the settings page edits). */
export interface SettingsDoc {
  /** Monotonic version of the saved settings; a copy with a lower one is older. */
  rev: number
  /** Start number (absent when the server could not persist one) of the server process `rev` counts in; a higher boot is newer whatever the rev. */
  boot?: number
  modelDirs: Array<ModelDir & DirStatus>
  defaults: LaunchDefaults
  builtinDefaults: LaunchDefaults
  /** Windows only (absent on a Mac): defaults of CPU builds and their built-in values. */
  defaultsCpu?: LaunchDefaults
  builtinDefaultsCpu?: LaunchDefaults
  image: Settings['preprocess']['image']
  video: Settings['preprocess']['video']
  network: Settings['network']
  mirror: Settings['mirror']
  /** Interface language (decision 18), so the page can show and change it without a restart. */
  ui: Settings['ui']
  /** Saved global acceleration beside the fixed startup state. */
  acceleration: AccelerationView
  server: { port: number, portRange: [number, number], loadTimeoutSec: number, drainTimeoutSec: number, multiLoad: boolean, maxLoaded: number, onNoRoom: NoRoomPolicy }
  public: Settings['public'] & {
    /** State of the public listener right now. */
    status: PublicStatus
    /** Keys that would be accepted (not revoked). */
    activeKeys: number
    /** The saved tunnel token, masked (never the token itself). */
    tunnel: { hasToken: boolean, maskedToken: string | null }
    /** cloudflared on this machine: already copied under data/runtime, installed elsewhere, or none (downloaded on first start). */
    cloudflared: 'runtime' | 'system' | 'none'
  }
  setupDone: boolean
  /** The saved port differs from the one this process is listening on. */
  restartRequired: boolean
  /** Port this process is listening on. */
  bootPort: number
}

export interface DirStatus {
  exists: boolean
}

/** Whether a model directory is currently readable (a moved / unmounted disk shows up here). */
export function dirStatus(dir: ModelDir): DirStatus {
  try {
    return { exists: existsSync(dir.path) && statSync(dir.path).isDirectory() }
  } catch {
    return { exists: false }
  }
}

/**
 * Installations that were already set up before the guide had its own "done" flag (models, a model directory or an
 * external service, but the guide never finished or skipped): marked done once at startup so the guide stays hidden.
 */
export function needsSetupDone(settings: Settings, models: ModelsDoc, upstreamCount: number): boolean {
  return !settings.setup.done && (settings.modelDirs.length > 0 || models.models.length > 0 || upstreamCount > 0)
}

/** The first-run wizard is offered while nothing is configured (no model directory, model or upstream) and it has not been dismissed. */
export function isFirstRun(settings: Settings, models: ModelsDoc, upstreamCount = 0): boolean {
  return !settings.setup.done && settings.modelDirs.length === 0 && models.models.length === 0 && upstreamCount === 0
}
