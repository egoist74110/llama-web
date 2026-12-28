// OpenAI-compatible forwarding for /v1/* and raw pass-through for /upstream/:model/*.
// Works on standard Request / Response so it runs under the custom Bun entry (production)
// and behind a Nitro route (nuxt dev) alike.
//
// Invariants:
// - Every lease is released exactly once: when the upstream body ends, errors, or the
//   client goes away (req.signal abort or response body cancel). Otherwise draining never ends.
// - Streaming bodies are passed through chunk by chunk (pull-driven, no buffering).
// - While a streaming request waits for a model load, `: loading` SSE comments keep the
//   connection alive every heartbeat interval.
import type { VideoLibrary } from './video-library'
import { videoApi, videoFailure } from './video-analysis'
import { videoContext, frameBudget } from './video-budget'
import { convertVideos } from './video-frames'
import { VideoSampleError, type sampleVideo } from './video-sampler'
import { DEFAULT_VIDEO, type VideoPreprocess } from './video-quality'
import type { ModelsDoc, Profile, Settings } from './config'
import { fmt, t } from './i18n'
import { resolvePreprocessOptions, runPreprocess, type PreprocessResult } from './preprocess'
import { sourceOf, summarizeImages, summarizeParams, summarizeVideos, UsageTap, type KnowledgeSummary, type RequestMeta, type RequestRecord, type WebSearchSummary } from './request-log'
import { findModel, hasImages, listModelNames, resolveTarget, type RouteResult } from './routing'
import { findExternal, listExternalNames, type ExternalRoute, type Upstream, type UpstreamsDoc } from './upstreams'
import { isJobId, jobOwnerOf, matchJobCreate, matchJobFollowUp, sameOwner, type AsyncJobApi, type JobRegistry } from './async-jobs'
import { diagnose } from './errors'
import { multipartBoundary, multipartField, parseMultipart, rewriteMultipartField, type MultipartPart } from './multipart'
import { redactHeaders, redactText, StreamRedactor } from './redact'
import { effectiveReasoning, forceThinkingOff } from './thinking-guard'
import type { SpeedMeter } from './speed'
import { SchedulerError, type Lease, type NoRoomDetail, type Scheduler, type Target } from './scheduler'
import { clampTopK, resolveKnowledge, type KbRef, type KnowledgeBinding } from './kb/binding'
import type { TagCount } from './kb/tags'
import { responsesPath, inputMessages, responseText, flattenTools, responseCalls, respond, stripResponse, mergeResponseUsage, ResponsesRound } from './responses-tools'
import { addTool, formatHits, hasToolNamed, injectBlock, injectIntoSystem, MAX_TOOL_ROUNDS, messagesOf, queryOf, TOOL_NAME, type HitText } from './kb/inject'
import { BACKENDS, type BackendId } from './web-search/backends'
import { AllBackendsFailed, type BackendOption, type Reporter, type SearchOutcome } from './web-search/manager'
import { fetchFailureText, parseFetchArguments, type Page } from './web-search/fetch'
import { addWebTools, dropClientSearch, backendLabel, backendList, FETCH_TOOL_NAME, formatPage, formatWebResults, GUIDE_TOOL_NAME, guideText, hasWebTool, MAX_LIMIT_ROUNDS, MAX_WEB_ROUNDS, offerableBackends, parseWebArguments, WEB_TOOL_NAME } from './web-search/tool'
import { createToolHistory } from './kb/tool-history'
import { addUsage, allOurs, callsOfMessage, followUp, hasUsage, noUsage, parseSearchArguments, SseSplitter, StreamRound, stripCalls, type ToolCall, type Usage } from './kb/tool-loop'

/** Request body limit for /v1 and /upstream (bytes). */
export const MAX_BODY_BYTES = 100 * 1024 * 1024

/** Largest create response of an async API that is read to find the job id (bytes); bigger ones pass through. */
const JOB_RESPONSE_PEEK = 1024 * 1024

export type ProxyEvent =
  | { type: 'preprocess', target: Target, result: PreprocessResult }
  | { type: 'upstream-error', target: Target, error: unknown }
  /** A failure that is not a SchedulerError: server-side diagnostics only, never a client message. */
  | { type: 'internal-error', target: Target, error: unknown }
  /** The knowledge search failed (decision 65 ⑨): the request went on without it. */
  | { type: 'kb-error', error: unknown }
  /** Bound knowledge bases that do not exist any more were left out of a request. */
  | { type: 'kb-skipped', ids: string[] }
  /** A web search failed in an unexpected way (decision 67); the model was told it is unavailable. */
  | { type: 'web-search-error', error: unknown }

/**
 * `p`, rejected early when `signal` aborts (or after `ms`). The abort listener lives only
 * as long as this one wait, so calling it once per chunk does not accumulate waiters.
 */
export function bounded<T>(p: Promise<T>, signal: AbortSignal, ms?: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | undefined
    let listening = false
    const onAbort = () => { done(); reject(signal.reason) }
    const done = () => {
      if (listening) {
        listening = false
        activeWaits--
        signal.removeEventListener('abort', onAbort)
      }
      if (timer) clearTimeout(timer)
    }
    p.then((v) => { done(); resolve(v) }, (e) => { done(); reject(e) })
    if (signal.aborted) return onAbort()
    signal.addEventListener('abort', onAbort, { once: true })
    listening = true
    activeWaits++
    if (ms !== undefined) timer = setTimeout(() => { done(); reject(new Error(`timed out after ${ms} ms`)) }, ms)
  })
}

let activeWaits = 0

/** Number of bounded() waits currently holding an abort listener (tests). */
export function activeBoundedWaits(): number {
  return activeWaits
}

/** What the proxy needs of the knowledge bases (decision 65 ⑨); `KbManager` provides it, tests use a fake. */
export interface KnowledgeDeps {
  search(kbIds: string[], query: string, opts: { topK: number, tags?: readonly string[], minSimilarity?: number | null }): Promise<{ hits: Array<HitText> }>
  /** Tags (with chunk counts) of these knowledge bases; absent = none known, so the tool gets no `tags` parameter. */
  tags?(kbIds: string[]): Promise<TagCount[]>
  /** The knowledge bases that exist now. */
  list(): readonly KbRef[]
  /** Knowledge base ids the caller may use; null = all (an API key's own list, decision 65 ⑧). */
  allowedKbs?(meta: RequestMeta | undefined): string[] | null
}

/** What the proxy needs of the web search (decision 67); `createWebSearch` provides `search`, tests use a fake. */
export interface WebSearchDeps {
  gatewayFirst?(): boolean
  /** The global switch (settings); false = no request gets the tool. */
  enabled(): boolean
  /** The usage guide setting: the user's own text ('' = the default) and whether it must be read first. */
  guide(): { custom: string, required: boolean }
  /** `only` = the backend the model named. */
  search(query: string, count: number, signal: AbortSignal, only?: BackendId, report?: Reporter): Promise<SearchOutcome>
  /** Backends the model may name now and whether the gateway may pick a paid one by itself (order setting is not free-only). */
  offer(): { backends: BackendOption[], autoPaid: boolean }
  /** Read one page as text for `fetch_url`; rejects with a PageFetchError. */
  fetchPage(url: string, maxChars: number, signal: AbortSignal): Promise<Page>
}

export interface ProxyDeps {
  scheduler: Pick<Scheduler, 'acquire' | 'snapshot' | 'stateOf'>
  getModels(): ModelsDoc
  getSettings(): Settings
  maxBodyBytes?: number
  sampleVideo?: typeof sampleVideo
  videos?: VideoLibrary
  /** Heartbeat interval in ms; defaults to settings.scheduler.heartbeatSec. */
  heartbeatMs?: number
  /** How long to wait for a stalled client to take the final error event (tests). */
  finalEventTimeoutMs?: number
  /** Load progress 0..100 for the heartbeat comment, when known. */
  progressOf?(target: Target): number | null
  /** Host llama-server listens on. */
  upstreamHost?: string
  onEvent?(e: ProxyEvent): void
  /** Called once per finished /v1 request (not for GET /v1/models). Must not throw. */
  onRequest?(r: RequestRecord): void
  /** Live speed tracking for streaming responses (estimate per chunk, exact timings at the end). */
  speed?: SpeedMeter
  /** External upstreams (decision 56); absent = none. */
  getUpstreams?(): UpstreamsDoc
  /** API key of an upstream ('' = none). Never leaves this process except in the request to that upstream. */
  getUpstreamKey?(id: string): string
  /** `fetch` used for external upstreams (tests). */
  fetchImpl?: typeof fetch
  /** Async job ids of external upstreams (decision 59); absent = follow-ups route like any request without a model. */
  jobs?: JobRegistry
  /** Knowledge for the chat models (decision 65 ⑨); absent = none (the request field is still removed). */
  knowledge?: KnowledgeDeps
  /** Gateway web search (decision 67); absent = none. */
  webSearch?: WebSearchDeps
  /** External knowledge base API: REST under /v1/kb and MCP at /v1/mcp (decisions 65 ⑦ / 69 ⑦); absent = those paths are not special. */
  kbApi?: { handle(req: Request, meta: RequestMeta | undefined): Promise<Response> }
  /** Embedding engine (decision 64); absent = none. */
  embedding?: {
    /** The name clients send, or null while the engine is off. */
    routeName(): string | null
    /** Lease the engine for one request, starting it when needed; rejects with an EmbeddingError. */
    acquire(signal?: AbortSignal): Promise<Lease>
  }
}

// ---------------------------------------------------------------------------------------
// Errors

type ErrorType = 'invalid_request_error' | 'not_found_error' | 'server_error'

const errorCodes = new WeakMap<Response, string>()

export function errorResponse(status: number, code: string, message: string): Response {
  const type: ErrorType = status === 404 ? 'not_found_error' : status < 500 ? 'invalid_request_error' : 'server_error'
  const res = Response.json({ error: { message, type, code } }, { status })
  errorCodes.set(res, code)
  return res
}

/** decodeURIComponent that keeps a malformed escape as it is: the name then simply matches nothing (404). */
function safeDecode(raw: string): string {
  try { return decodeURIComponent(raw) } catch { return raw }
}

/** Error code of a response made by errorResponse(), for the request record. */
const codeOf = (res: Response): string | null => errorCodes.get(res) ?? null

/** Collects what the request record needs while a request is handled; `finish` emits it once. */
class RequestTrace {
  readonly at = Date.now()
  readonly tap = new UsageTap()
  modelId: string | null = null
  modelName: string | null = null
  profile: string | null = null
  stream = false
  params: RequestRecord['params'] = {}
  videos: RequestRecord['videos']
  images: RequestRecord['images'] = null
  /** Knowledge used (decision 65 ⑫); the tool loop keeps counting into it. */
  knowledge: KnowledgeSummary | null = null
  webSearch: WebSearchSummary | null = null
  /** Set when a streaming path owns the end of the exchange and will call finish() itself. */
  deferred = false
  private done = false
  private flowing = false

  constructor(
    private readonly req: Request,
    private readonly meta: RequestMeta | undefined,
    private readonly emit: ((r: RequestRecord) => void) | null,
    private readonly id: number,
    private readonly speed: SpeedMeter | null = null,
  ) {}

  /** The upstream answered: start live speed tracking (streaming requests only). */
  startFlow(): void {
    if (this.speed && this.stream && this.modelId && this.profile) {
      this.speed.begin(this.id, this.modelId, this.profile)
      this.flowing = true
    }
  }

  /** A response chunk: feeds the usage tail and the speed estimate. */
  chunk(value: Uint8Array): void {
    this.tap.push(value)
    if (this.flowing) this.speed!.chunk(this.id, value)
  }

  finish(status: number, outcome: RequestRecord['outcome'], error: string | null = null): void {
    if (this.done) return
    this.done = true
    const usage = this.tap.result()
    if (this.speed && this.modelId && this.profile) {
      const timings = { promptPerSecond: usage.promptPerSecond, predictedPerSecond: usage.predictedPerSecond }
      if (this.flowing) this.speed.end(this.id, timings)
      else this.speed.record(this.modelId, this.profile, timings)
    }
    if (!this.emit) return
    const { source, keyName } = sourceOf(this.meta)
    const { promptTokens, completionTokens } = usage
    try {
      this.emit({
        id: this.id, at: this.at, source, keyName, method: this.req.method, path: new URL(this.req.url).pathname,
        modelId: this.modelId, modelName: this.modelName, profile: this.profile, stream: this.stream,
        status, outcome, error, durationMs: Date.now() - this.at,
        promptTokens, completionTokens, images: this.images, ...(this.videos && { videos: this.videos }), params: this.params, knowledge: this.knowledge, webSearch: this.webSearch,
      })
    } catch { /* a broken listener must not affect the request */ }
  }
}

function routeErrorResponse(r: Extract<RouteResult, { ok: false }>): Response {
  switch (r.code) {
    case 'model-not-found': return errorResponse(404, 'model_not_found', fmt(t.api.modelNotFound, { name: r.name }))
    case 'profile-not-found': return errorResponse(404, 'profile_not_found', fmt(t.api.profileNotFound, { model: r.model, profile: r.profile }))
    case 'no-model': return errorResponse(400, 'no_model', t.api.noModel)
  }
}

/** Short reason key (see i18n loadError) for a load failure cause. */
export function loadFailureReason(cause: unknown): keyof typeof t.loadError {
  return diagnose(cause)?.kind ?? 'unknown'
}

const gib = (miB: number | null) => (miB === null ? '?' : `${(miB / 1024).toFixed(1)} GB`)

/** The reason of a refused load, in the language the server is answering in (decision 42): numbers
 * included, no paths or names beyond the model. */
export function noRoomText(d: NoRoomDetail | undefined, model: string): string {
  const vars = { model, estimate: gib(d?.estimateMiB ?? null), available: gib(d?.availableMiB ?? null), limit: String(d?.limit ?? ''), holder: d?.holder ?? '' }
  const reason = d?.reason ?? 'memory'
  const mac = process.platform === 'darwin'
  const template = mac && reason === 'unknown' ? t.platform.mac.apiNoRoomUnknown : mac && reason === 'watchdog' ? t.platform.mac.apiNoRoomWatchdog : t.api.noRoom[reason]
  return fmt(template, vars)
}

// ---------------------------------------------------------------------------------------
// Body / headers

export class BodyTooLarge extends Error {}

export async function readBodyLimited(req: Request, limit: number): Promise<Uint8Array<ArrayBuffer> | null> {
  const declared = Number(req.headers.get('content-length'))
  if (Number.isFinite(declared) && declared > limit) throw new BodyTooLarge()
  if (!req.body) return null
  const reader = req.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    total += value.byteLength
    if (total > limit) {
      reader.cancel().catch(() => {})
      throw new BodyTooLarge()
    }
    chunks.push(value)
  }
  const out = new Uint8Array(total)
  let off = 0
  for (const c of chunks) { out.set(c, off); off += c.byteLength }
  return out
}

const DROP_REQUEST = new Set([
  'host', 'connection', 'keep-alive', 'transfer-encoding', 'content-length', 'accept-encoding',
  'authorization', 'upgrade', 'te', 'trailer', 'proxy-authorization', 'proxy-connection',
])
const DROP_RESPONSE = new Set([
  'connection', 'keep-alive', 'transfer-encoding', 'content-length', 'content-encoding', 'upgrade', 'trailer',
])

export function forwardRequestHeaders(h: Headers): Headers {
  const out = new Headers()
  h.forEach((v, k) => {
    if (DROP_REQUEST.has(k) || k === 'origin' || k.startsWith('sec-fetch-') || k.startsWith('x-llama-web-')) return
    out.set(k, v)
  })
  return out
}

function forwardResponseHeaders(h: Headers): Headers {
  const out = new Headers()
  h.forEach((v, k) => { if (!DROP_RESPONSE.has(k)) out.append(k, v) })
  return out
}

const SSE_HEADERS = { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache', 'x-accel-buffering': 'no' }

// ---------------------------------------------------------------------------------------

interface UpstreamCall {
  lease: Lease
  req: Request
  path: string
  body: Uint8Array<ArrayBuffer> | null
  headers?: Headers
  /** Full URL instead of the leased llama-server's (external upstreams). */
  url?: string
  /** Response for a call that could not be made (external upstreams); default: the llama-server one. */
  failure?: (e: unknown) => Response
  /** An upstream key that must not reach the client: masked in the response headers and body (external upstreams). */
  secret?: string
}

/** How to reach the upstream for each round of the knowledge tool loop (everything but the body and the lease). */
interface RoundTarget {
  path: string
  headers: Headers
  url?: string
  failure?: (e: unknown) => Response
  secret?: string
}

/** A request that goes through the tool loop: the body (mutated between rounds) and the counters of the request record. */
interface ToolRun {
  responses?: boolean
  json: any
  /** The knowledge tool (`search_knowledge`) is part of this run (decision 65 ⑪); false for a run with only the web tool. */
  kb: boolean
  /** The web tool (`web_search`) is part of this run: its counters (decision 67). */
  web?: WebSearchSummary
  /** Which of the gateway's web tools were added to this body (`fetch_url` is left out when the client has its own). */
  webNames?: string[]
  /** The backends the model was allowed to name in this request. */
  webBackends?: BackendOption[]
  /** The guide must be read before the web tools work; `guideRead` flips when the model has read it in this request. */
  guideRequired?: boolean
  guideRead?: boolean
  guideContent?: string
  history?: ReturnType<ReturnType<typeof createToolHistory>>
  /** The round that read the guide does not count toward the cap (once). */
  freeRound?: boolean
  /** How many times a call of ours after the cap was answered with the limit text (then the turn is closed as text). */
  limitRounds?: number
  kbs: string[]
  topK: number
  /** The binding's tag filter (the ceiling for the model) and similarity floor. */
  tags: string[]
  minSimilarity: number | null
  /** Tags the model may pick from: the bound knowledge bases' tags, narrowed to the binding's tags when it has some. */
  available: string[]
  summary: KnowledgeSummary
}

const CHAT_PATH = /^\/v1\/chat\/completions\/?$/

export function createProxy(deps: ProxyDeps) {
  const limit = deps.maxBodyBytes ?? MAX_BODY_BYTES
  const host = deps.upstreamHost ?? '127.0.0.1'
  const enc = new TextEncoder()
  let requestSeq = 0

  const history = createToolHistory()
  const analysisCalls = new WeakSet<Request>()
  const videos = deps.videos && videoApi(deps.videos, {
    forward: (req, meta) => {
      analysisCalls.add(req)
      return handleV1(req, meta)
    },
    context: model => {
      if (externalOf(model)) return videoContext(deps.getSettings())
      const route = resolveTarget(deps.getModels(), model, deps.scheduler.snapshot().models)
      if (!route.ok) return routeErrorResponse(route)
      if (!route.model.mmproj) return errorResponse(400, 'video_without_mmproj', fmt(t.api.videoWithoutMmproj, { model }))
      return videoContext(deps.getSettings(), route.profile)
    },
    transcriber: model => !!externalOf(model),
    error: errorResponse,
  })

  // Run after image compression so JPEG frames are never compressed a second time.
  // Do this before acquiring a model lease or contacting the external service.
  async function prepareVideos(req: Request, trace: RequestTrace, json: unknown, meta?: RequestMeta, override?: VideoPreprocess['mode'] | 'inherit', profile?: Profile): Promise<Response | null> {
    if (!trace.videos) return null
    const global = deps.getSettings().preprocess.video ?? DEFAULT_VIDEO
    const mode = !override || override === 'inherit' ? global.mode : override
    if (mode === 'native' && !trace.videos.files) return null
    const timeout = AbortSignal.timeout(90_000)
    const signal = AbortSignal.any([req.signal, timeout])
    try {
      const context = videoContext(deps.getSettings(), profile, req.headers.get('x-llama-web-video-context'))
      const budget = frameBudget(json, global.quality, context)
      const result = await convertVideos(json, { mode, quality: global.quality }, signal, deps.sampleVideo,
        deps.videos ? (file, opts) => deps.videos!.read(file, meta, opts) : undefined, budget)
      signal.throwIfAborted()
      if (result.changed) trace.videos.frames = result.frames
      return null
    } catch (e) {
      // Child process output, file paths and request data must never appear in a response or event.
      if (req.signal.aborted) return errorResponse(499, 'cancelled', t.api.cancelled)
      return videoFailure(timeout.aborted ? new VideoSampleError('video_timeout') : e, errorResponse)
    }
  }

  /**
   * Start the upstream request. The returned controller aborts it; `cleanup` detaches the
   * abort listeners (call it when the exchange is over).
   */
  async function callUpstream(call: UpstreamCall): Promise<{ res: Response, ac: AbortController, cleanup: () => void }> {
    const ac = new AbortController()
    const onClient = () => ac.abort(call.req.signal.reason)
    const onLease = () => ac.abort(call.lease.signal.reason)
    const cleanup = () => {
      call.req.signal.removeEventListener('abort', onClient)
      call.lease.signal.removeEventListener('abort', onLease)
    }
    if (call.req.signal.aborted) ac.abort(call.req.signal.reason)
    if (call.lease.signal.aborted) ac.abort(call.lease.signal.reason)
    call.req.signal.addEventListener('abort', onClient, { once: true })
    call.lease.signal.addEventListener('abort', onLease, { once: true })
    try {
      const res = await (call.url ? (deps.fetchImpl ?? fetch) : fetch)(call.url ?? `http://${host}:${call.lease.port}${call.path}`, {
        method: call.req.method,
        headers: call.headers ?? forwardRequestHeaders(call.req.headers),
        body: call.body && call.req.method !== 'GET' && call.req.method !== 'HEAD' ? call.body : undefined,
        signal: ac.signal,
        redirect: 'manual',
      })
      return { res, ac, cleanup }
    } catch (e) {
      cleanup()
      throw e
    }
  }

  function upstreamFailure(e: unknown, lease: Lease, modelName: string): Response {
    deps.onEvent?.({ type: 'upstream-error', target: lease.target, error: e })
    if (lease.signal.aborted) return errorResponse(503, 'model_interrupted', fmt(t.api.interrupted, { model: modelName }))
    return errorResponse(502, 'upstream_unreachable', fmt(t.api.upstreamUnreachable, { model: modelName }))
  }

  /**
   * Answer a scheduler failure. A failure that is not a SchedulerError keeps its raw text on the
   * server side only - it is emitted as an `internal-error` proxy event, which the service logs
   * (`server/service/context.ts`) - while the client gets the dictionary text, because `/v1/*`
   * errors are read by third-party clients in the language of the settings (decision 18).
   */
  function schedulerErrorResponse(e: unknown, target: Target, modelName: string): Response {
    if (!(e instanceof SchedulerError)) {
      deps.onEvent?.({ type: 'internal-error', target, error: e })
      return errorResponse(500, 'internal_error', t.api.internalError)
    }
    switch (e.code) {
      case 'failed': {
        const reason = t.loadError[loadFailureReason(e.cause)]
        return errorResponse(503, 'model_load_failed', fmt(t.api.loadFailed, { model: modelName, reason }))
      }
      case 'stopped': return errorResponse(503, 'model_stopped', fmt(t.api.modelStopped, { model: modelName }))
      case 'shutdown': return errorResponse(503, 'shutting_down', t.api.shuttingDown)
      case 'cancelled': return errorResponse(499, 'cancelled', t.api.cancelled)
      case 'no-room': return errorResponse(503, (e.cause as NoRoomDetail | undefined)?.reason === 'exclusive' ? 'machine_exclusive' : 'insufficient_memory', noRoomText(e.cause as NoRoomDetail | undefined, modelName))
    }
  }

  /** Forward to the leased model and pass the response through; releases the lease. */
  async function forward(call: UpstreamCall, modelName: string, trace?: RequestTrace): Promise<Response> {
    if (trace) trace.deferred = true
    let up: Awaited<ReturnType<typeof callUpstream>>
    try {
      up = await callUpstream(call)
    } catch (e) {
      call.lease.release()
      const failure = call.failure ? call.failure(e) : upstreamFailure(e, call.lease, modelName)
      trace?.finish(failure.status, call.lease.signal.aborted || call.req.signal.aborted ? 'aborted' : 'error', codeOf(failure))
      return failure
    }
    const { res, ac, cleanup } = up
    trace?.startFlow()
    let finished = false
    const finish = (ok: boolean) => {
      if (finished) return
      finished = true
      cleanup()
      call.lease.release(ok && res.status < 500 ? 'ok' : undefined)
      trace?.finish(res.status, !ok ? 'aborted' : res.status >= 400 ? 'error' : 'ok')
    }
    // Client gone or model unloaded: release now, not at the next pull (which may never come
    // when nobody reads the body any more, e.g. under nuxt dev).
    ac.signal.addEventListener('abort', () => finish(false), { once: true })
    const secret = call.secret ?? ''
    const headers = redactHeaders(forwardResponseHeaders(res.headers), secret)
    const redactor = new StreamRedactor(secret)
    if (!res.body) {
      finish(true)
      return new Response(null, { status: res.status, headers })
    }
    const reader = res.body.getReader()
    const body = new ReadableStream<Uint8Array>({
      async pull(ctrl) {
        try {
          // A chunk that is only the start of the key yields nothing yet: read on until something can be sent.
          for (;;) {
            const { done, value } = await reader.read()
            if (done) {
              const tail = redactor.flush()
              if (tail.length) ctrl.enqueue(tail)
              finish(true)
              ctrl.close()
              return
            }
            trace?.chunk(value)
            const out = redactor.push(value)
            if (out.length) { ctrl.enqueue(out); return }
          }
        } catch (e) {
          finish(false)
          ctrl.error(e)
        }
      },
      cancel(reason) {
        // Client went away: stop the upstream generation and free the lease.
        // Abort through the fetch signal only: reader.cancel() on a fetch body from here
        // segfaults Bun 1.3.14 on Windows (reproduced); the abort tears the body down anyway.
        finish(false)
        ac.abort(reason)
      },
    }, { highWaterMark: 0 })
    return new Response(body, { status: res.status, headers })
  }

  /** Streaming request whose model is not ready: answer at once, heartbeat, then stream. */
  function streamWhileLoading(req: Request, target: Target, path: string, body: Uint8Array<ArrayBuffer> | null, modelName: string, trace: RequestTrace, tool?: { run: ToolRun, target: RoundTarget }): Response {
    trace.deferred = true
    const ts = new TransformStream<Uint8Array, Uint8Array>()
    const writer = ts.writable.getWriter()
    const gone = new AbortController()
    const onClient = () => gone.abort(req.signal.reason)
    req.signal.addEventListener('abort', onClient, { once: true })
    writer.closed.catch(() => gone.abort(new Error('client disconnected')))
    const send = (text: string) => writer.write(enc.encode(text))
    const heartbeatMs = deps.heartbeatMs ?? deps.getSettings().scheduler.heartbeatSec * 1000
    const finalEventMs = deps.finalEventTimeoutMs ?? 5000
    /**
     * Last event of the stream (an error), then close. Every ending path uses this: it never
     * waits forever for a client that stopped reading; on disconnect or timeout the response
     * is aborted instead.
     */
    const sendFinal = async (r: Response) => {
      const told = await bounded((async () => {
        await send(`data: ${await r.text()}\n\n`)
        await writer.close()
      })(), gone.signal, finalEventMs).then(() => true, () => false)
      if (!told) writer.abort().catch(() => {})
    }
    const beat = () => {
      const p = deps.progressOf?.(target)
      send(p == null ? ': loading\n\n' : `: loading ${Math.round(p)}%\n\n`).catch(() => {})
    }

    void (async () => {
      beat()
      const timer = setInterval(beat, heartbeatMs)
      let lease: Lease
      try {
        lease = await deps.scheduler.acquire(target, { signal: gone.signal })
      } catch (e) {
        clearInterval(timer)
        if (gone.signal.aborted) {
          trace.finish(200, 'aborted')
          writer.abort().catch(() => {})
        } else {
          const failure = schedulerErrorResponse(e, target, modelName)
          trace.finish(200, 'error', codeOf(failure))
          await sendFinal(failure)
        }
        req.signal.removeEventListener('abort', onClient)
        return
      }
      clearInterval(timer)

      // Knowledge tool mode (decision 65 ⑪): the rounds run in runToolStream, which owns the lease from here on.
      if (tool) {
        try {
          await runToolStream({ req, gone, writer, lease, target: tool.target, run: tool.run, modelName, trace, sendFinal })
        } finally {
          req.signal.removeEventListener('abort', onClient)
        }
        return
      }

      // From here on the lease must be released on every path. The client listener stays
      // attached: under nuxt dev req.signal is the only disconnect notice we get.
      const fakeReq = new Request(req.url, { method: req.method, headers: req.headers, signal: gone.signal })
      let up: Awaited<ReturnType<typeof callUpstream>>
      try {
        up = await callUpstream({ lease, req: fakeReq, path, body, headers: forwardRequestHeaders(req.headers) })
      } catch (e) {
        lease.release()
        if (gone.signal.aborted) {
          trace.finish(200, 'aborted')
          writer.abort().catch(() => {})
        } else {
          const failure = upstreamFailure(e, lease, modelName)
          trace.finish(200, lease.signal.aborted ? 'aborted' : 'error', codeOf(failure))
          await sendFinal(failure)
        }
        req.signal.removeEventListener('abort', onClient)
        return
      }
      const { res, ac, cleanup } = up
      trace.startFlow()
      let ok = false
      let released = false
      let upstreamStatus = 200
      const finish = () => {
        if (released) return
        released = true
        cleanup()
        lease.release(ok ? 'ok' : undefined)
        trace.finish(upstreamStatus, !ok ? 'aborted' : upstreamStatus >= 400 ? 'error' : 'ok')
      }
      // `ac` aborts when the client goes away (fakeReq carries gone.signal) or the model is
      // unloaded / crashes (lease.signal): release the lease at once, like forward().
      ac.signal.addEventListener('abort', finish, { once: true })
      try {
        if (!res.ok || !res.body) {
          // Headers are already sent as SSE; report the upstream error as an event. The upstream's
          // own body is relayed unchanged; when it sent none, the event is built from the dictionary
          // instead of the upstream's statusText, so the upstream's wording never reaches the client.
          const text = await res.text()
          const relayed = text || JSON.stringify({
            error: { message: fmt(t.api.upstreamStreamError, { status: res.status }), code: res.status },
          })
          await bounded(send(`data: ${relayed}\n\n`), ac.signal)
          upstreamStatus = res.status
          trace.chunk(enc.encode(text))
          ok = res.status < 500
        } else {
          const reader = res.body.getReader()
          for (;;) {
            const { done, value } = await reader.read()
            if (done) break
            trace.chunk(value)
            // Parked here when the client stopped reading; neither abort wakes these waits
            // by itself, so each one is bounded by `ac`.
            await bounded(writer.ready, ac.signal)
            await bounded(writer.write(value), ac.signal)
          }
          ok = true
        }
        await bounded(writer.close(), ac.signal)
      } catch (e) {
        ac.abort(e)
        if (!gone.signal.aborted && lease.signal.aborted) {
          // Model gone, client still connected: try to tell it (bounded, see sendFinal).
          await sendFinal(errorResponse(503, 'model_interrupted', fmt(t.api.interrupted, { model: modelName })))
        } else {
          writer.abort(e).catch(() => {})
        }
      } finally {
        req.signal.removeEventListener('abort', onClient)
        finish()
      }
    })()

    return new Response(ts.readable, { status: 200, headers: SSE_HEADERS })
  }

  // -------------------------------------------------------------------------------------
  // Knowledge for the chat models (decision 65 ⑨–⑫)

  /**
   * Resolve the knowledge this request uses (the request's `knowledge` field over `binding`), remove the field from the
   * body (always, so it never reaches an upstream) and apply it: inject mode puts the retrieved block into the system
   * message, tool mode adds `search_knowledge` and returns what the loop needs. Only chat completions and Responses with a JSON
   * object body; everything else is left alone. `changed` = the body was modified and has to be encoded again.
   */
  async function applyKnowledge(req: Request, trace: RequestTrace, json: any, path: string, binding: KnowledgeBinding | undefined, meta: RequestMeta | undefined): Promise<{ error: Response } | { changed: boolean, tool: ToolRun | null }> {
    const responses = responsesPath.test(path)
    if (req.method !== 'POST' || (!responses && !CHAT_PATH.test(path)) || !json || typeof json !== 'object' || Array.isArray(json)) return { changed: false, tool: null }
    const hadField = 'knowledge' in json
    const raw = json.knowledge
    delete json.knowledge
    const kn = deps.knowledge
    if (!kn) return { changed: hadField, tool: null }
    const bases = kn.list()
    const r = resolveKnowledge({ binding, raw, bases, allowed: kn.allowedKbs?.(meta) ?? null })
    if (!r.ok) {
      const text = r.code === 'kb_not_found' ? t.api.kbNotFound : r.code === 'kb_forbidden' ? t.api.kbForbidden : t.api.invalidKnowledge
      return { error: errorResponse(r.status, r.code, fmt(text, { name: r.name })) }
    }
    if (r.skipped.length) deps.onEvent?.({ type: 'kb-skipped', ids: r.skipped })
    const eff = r.effective
    const messages = responses ? inputMessages(json.input) : messagesOf(json)
    if (!eff || !messages) return { changed: hadField, tool: null }

    if (eff.mode === 'tool') {
      // The client's own tool of that name wins: nothing is added and the request passes through.
      if (hasToolNamed(json)) return { changed: hadField, tool: null }
      // The model may filter by the tags of the bound knowledge bases, narrowed to the binding's own tags when it has some.
      let counts: TagCount[] = []
      try { counts = (await bounded(kn.tags?.(eff.kbs) ?? Promise.resolve([]), req.signal)).filter(x => !eff.tags.length || eff.tags.includes(x.tag)) } catch (e) {
        if (req.signal.aborted) return { error: errorResponse(499, 'cancelled', t.api.cancelled) }
        deps.onEvent?.({ type: 'kb-error', error: e })
      }
      addTool(json, eff.kbs.map(id => bases.find(b => b.id === id)?.name ?? id), counts)
      if (responses) flattenTools(json, json.tools.length - 1)
      const summary: KnowledgeSummary = { mode: 'tool', kbs: eff.kbs, hits: 0, rounds: 0 }
      trace.knowledge = summary
      return { changed: true, tool: { json, responses, kb: true, kbs: eff.kbs, topK: eff.topK, tags: eff.tags, minSimilarity: eff.minSimilarity, available: counts.map(x => x.tag), summary } }
    }

    const summary: KnowledgeSummary = { mode: 'inject', kbs: eff.kbs, hits: 0, rounds: 0 }
    trace.knowledge = summary
    const query = queryOf({ messages })
    if (!query) return { changed: hadField, tool: null }
    try {
      const found = await bounded(kn.search(eff.kbs, query, { topK: eff.topK, tags: eff.tags, minSimilarity: eff.minSimilarity }), req.signal)
      summary.rounds = 1
      summary.hits = found.hits.length
      if (!found.hits.length) return { changed: hadField, tool: null }
      if (responses) json.instructions = [json.instructions, injectBlock(found.hits)].filter(Boolean).join('\n\n')
      else injectIntoSystem(json, injectBlock(found.hits))
      return { changed: true, tool: null }
    } catch (e) {
      // The client left while it waited: nothing to answer. Any other failure: the chat goes on without knowledge.
      if (req.signal.aborted) return { error: errorResponse(499, 'cancelled', t.api.cancelled) }
      deps.onEvent?.({ type: 'kb-error', error: e })
      return { changed: hadField, tool: null }
    }
  }

  /**
   * The tag filter of one tool call: the model's tags inside what the binding allows (its own tags, or every tag when it
   * has none). Nothing valid left = as if the model gave none: the binding's tags, which are always the ceiling.
   */
  function toolTags(run: ToolRun, asked: readonly string[] | undefined): string[] {
    const allowed = run.tags.length ? run.tags : run.available
    const picked = (asked ?? []).filter(x => allowed.includes(x))
    return picked.length ? picked : run.tags
  }

  /** Names of the tools this run answers itself. */
  function toolNames(run: ToolRun): string[] {
    return [...(run.kb ? [TOOL_NAME] : []), ...(run.web ? run.webNames ?? [WEB_TOOL_NAME] : [])]
  }

  function removeGatewayTools(run: ToolRun): void {
    const owned = toolNames(run)
    if (!Array.isArray(run.json.tools)) return
    run.json.tools = run.json.tools.filter((t: any) => !owned.includes(t?.function?.name ?? t?.name))
    if (!run.json.tools.length) delete run.json.tools
    if (run.responses && (owned.includes(run.json.tool_choice?.name) || (!run.json.tools && run.json.tool_choice === 'required'))) {
      delete run.json.tool_choice
    }
  }

  function rememberTurn(run: ToolRun, calls: ToolCall[], content: string | null) {
    const owned = toolNames(run)
    const client = calls.filter(c => !owned.includes(c.name))
    const kb = run.kb && usedRounds(run) < maxRounds(run) ? calls.filter(c => c.name === TOOL_NAME) : []
    run.history?.remember(content, client, kb, !!run.guideRead)
  }

  async function resumeKnowledge(run: ToolRun, signal: AbortSignal) {
    const calls = run.history?.resume
    if (!run.kb || !calls?.length) return
    const results = await runSearches(run, calls, signal)
    run.summary.rounds++
    if (run.responses) {
      const output = calls.map(c => ({ type: 'function_call', call_id: c.id, name: c.name, arguments: c.arguments }))
      respond(run.json, { output }, calls, results)
      return
    }
    run.json.messages.push(...followUp({ content: null }, calls, results))
  }

  /**
   * Add `web_search` (decision 67) when the switch that applies to this request is on, after the knowledge step: the tool
   * joins the run knowledge tool mode made, or starts a run of its own. Only chat completions and Responses with a JSON object
   * body that has messages; a client's own `web_search` wins by default.
   */
  function applyWebSearch(req: Request, trace: RequestTrace, json: any, path: string, enabled: boolean, tool: ToolRun | null, meta?: RequestMeta): { changed: boolean, tool: ToolRun | null } {
    const same = { changed: false, tool }
    const active = !analysisCalls.has(req) && enabled && deps.webSearch?.enabled()
    if (!active && !tool) return same
    const responses = responsesPath.test(path)
    if (req.method !== 'POST' || (!responses && !CHAT_PATH.test(path)) || !json || typeof json !== 'object' || Array.isArray(json)) return same
    const messages = responses ? inputMessages(json.input) : messagesOf(json)
    if (!messages) return same
    const binding = tool?.kb ? JSON.stringify([tool.kbs, tool.tags, tool.topK, tool.minSimilarity]) : ''
    const guide = active ? deps.webSearch?.guide() : undefined
    const content = guide ? guideText(guide.custom) : ''
    const turn = history(meta, [trace.modelId, json.model, responses], messages, content, binding)
    if (tool) tool.history = turn
    if (!guide || !deps.webSearch) return same
    const nativeSearch = (x: any) => responses && /^web_search(?:_preview)?(?:_\d{4}_\d{2}_\d{2})?$/.test(x?.type)
    if (hasWebTool(json) || (Array.isArray(json.tools) && json.tools.some(nativeSearch))) {
      if (!deps.webSearch.gatewayFirst?.()) return same
      dropClientSearch(json)
      if (responses) {
        json.tools = json.tools.filter((x: any) => !nativeSearch(x))
        if (nativeSearch(json.tool_choice)) json.tool_choice = { type: 'function', name: WEB_TOOL_NAME }
      }
    }
    const offer = deps.webSearch.offer()
    const backends = offerableBackends(json, offer.backends)
    const names = addWebTools(json, { needsGuide: guide.required && !turn.read, backends, autoPaid: offer.autoPaid })
    if (responses) flattenTools(json, json.tools.length - names.length)
    const web: WebSearchSummary = { searches: 0, fetches: 0, paid: 0, backends: [] }
    trace.webSearch = web
    const run: ToolRun = tool ?? { json, kb: false, kbs: [], topK: 0, tags: [], minSimilarity: null, available: [], summary: { mode: 'tool', kbs: [], hits: 0, rounds: 0 } }
    run.responses = responses
    run.web = web
    run.webNames = names
    run.webBackends = backends
    run.history = turn
    run.guideContent = content
    run.guideRequired = guide.required && !turn.read && names.includes(GUIDE_TOOL_NAME)
    return { changed: true, tool: run }
  }

  /** Tool rounds that count toward the cap: the one round that only read the usage guide is free. */
  const usedRounds = (run: ToolRun): number => run.summary.rounds - (run.freeRound ? 1 : 0)

  /** The cap: 3 for knowledge alone (decision 65 ⑪), more when the web tools are part of the request (decision 67). */
  const maxRounds = (run: ToolRun): number => (run.web ? MAX_WEB_ROUNDS : MAX_TOOL_ROUNDS)

  /** True when the model has to read the usage guide before this call may run. */
  const mustReadGuide = (run: ToolRun): boolean => !!run.guideRequired && !run.guideRead

  /** The tool result of one `web_search` call; a failed search becomes text for the model, never an error. */
  async function runWebSearch(run: ToolRun, call: ToolCall, signal: AbortSignal): Promise<string> {
    const args = parseWebArguments(call.arguments)
    if (!args) {
      run.web!.invalidQueries = (run.web!.invalidQueries ?? 0) + 1
      return t.webPrompt.invalidArguments
    }
    // A named backend must be one that was offered; a paid one needs the usage guide read first, whatever the guide setting says.
    let only: BackendId | undefined
    if (args.backend) {
      const option = run.webBackends?.find(b => b.id === args.backend)
      if (!option) return fmt(t.webPrompt.backendUnknown, { list: backendList(run.webBackends ?? []) })
      if (option.paid && !run.guideRead) return t.webPrompt.guideFirst
      only = option.id
    }
    try {
      const found = await bounded(deps.webSearch!.search(args.query, args.count, signal, only, attempt => {
        const attempts = run.web!.attempts ??= []
        if (attempts.length < 48) attempts.push(attempt)
      }), signal)
      const web = run.web!
      web.searches++
      if (BACKENDS[found.backend].needsKey) web.paid++
      if (!web.backends.includes(found.backend)) web.backends.push(found.backend)
      return found.hits.length ? formatWebResults(found.hits, found.backend) : t.webPrompt.noResults
    } catch (e) {
      if (signal.aborted) throw e
      if (!(e instanceof AllBackendsFailed)) deps.onEvent?.({ type: 'web-search-error', error: e })
      run.web!.searches++
      if (e instanceof AllBackendsFailed && e.noResults) return t.webPrompt.noResults
      return only ? fmt(t.webPrompt.backendFailed, { backend: backendLabel(only) }) : t.webPrompt.searchFailed
    }
  }

  /** The tool result of one `fetch_url` call; a failed read becomes text for the model, never an error. */
  async function runFetch(run: ToolRun, call: ToolCall, signal: AbortSignal): Promise<string> {
    const args = parseFetchArguments(call.arguments)
    if (!args) return t.webPrompt.invalidFetchArguments
    run.web!.fetches++
    try {
      return formatPage(await bounded(deps.webSearch!.fetchPage(args.url, args.maxChars, signal), signal))
    } catch (e) {
      if (signal.aborted) throw e
      return fetchFailureText(e)
    }
  }

  /** The tool results for our calls (one text each); a failed search becomes text for the model, never an error. */
  async function runSearches(run: ToolRun, calls: readonly ToolCall[], signal: AbortSignal): Promise<string[]> {
    const out: string[] = []
    for (const call of calls) {
      if (call.name === GUIDE_TOOL_NAME) {
        run.guideRead = true
        out.push(run.guideContent!)
        continue
      }
      if (call.name === WEB_TOOL_NAME || call.name === FETCH_TOOL_NAME) {
        if (mustReadGuide(run)) { out.push(t.webPrompt.guideFirst); continue }
        out.push(call.name === WEB_TOOL_NAME ? await runWebSearch(run, call, signal) : await runFetch(run, call, signal))
        continue
      }
      const args = parseSearchArguments(call.arguments)
      if (!args) { out.push(t.kbPrompt.invalidArguments); continue }
      try {
        const found = await bounded(deps.knowledge!.search(run.kbs, args.query, {
          topK: args.topK === undefined ? run.topK : clampTopK(args.topK),
          tags: toolTags(run, args.tags),
          minSimilarity: run.minSimilarity,
        }), signal)
        run.summary.hits += found.hits.length
        out.push(found.hits.length ? formatHits(found.hits) : t.kbPrompt.noResults)
      } catch (e) {
        if (signal.aborted) throw e
        deps.onEvent?.({ type: 'kb-error', error: e })
        out.push(t.kbPrompt.searchFailed)
      }
    }
    // A round of nothing but guide reads is free (once), so the guide does not eat into the searches the model may do.
    if (!run.freeRound && calls.length > 0 && calls.every(c => c.name === GUIDE_TOOL_NAME)) run.freeRound = true
    return out
  }

  /** Non-streaming tool mode: every round is buffered JSON, the client gets the last one; the lease is held throughout and released once. */
  async function toolBuffered(req: Request, lease: Lease, target: RoundTarget, run: ToolRun, modelName: string, trace: RequestTrace): Promise<Response> {
    trace.deferred = true
    const json = run.json
    const gone = new AbortController()
    const onClient = () => gone.abort(req.signal.reason)
    const onLease = () => gone.abort(lease.signal.reason)
    if (req.signal.aborted) onClient()
    req.signal.addEventListener('abort', onClient, { once: true })
    lease.signal.addEventListener('abort', onLease, { once: true })
    let released = false
    const finish = (status: number, outcome: RequestRecord['outcome'], code: string | null = null) => {
      if (released) return
      released = true
      req.signal.removeEventListener('abort', onClient)
      lease.signal.removeEventListener('abort', onLease)
      lease.release(outcome === 'ok' ? 'ok' : undefined)
      trace.finish(status, outcome, code)
    }
    let prior: Usage = noUsage()
    try {
      await resumeKnowledge(run, gone.signal)
      for (;;) {
        if (usedRounds(run) >= maxRounds(run)) removeGatewayTools(run)
        let res: Response
        let text: string
        try {
          const up = await callUpstream({ lease, req, path: target.path, body: enc.encode(JSON.stringify(json)), headers: target.headers, url: target.url, failure: target.failure, secret: target.secret })
          res = up.res
          // The body is read before the abort listeners come off: a client that leaves now still stops the read.
          try { text = await res.text() } finally { up.cleanup() }
        } catch (e) {
          const failure = target.failure ? target.failure(e) : upstreamFailure(e, lease, modelName)
          finish(failure.status, lease.signal.aborted || req.signal.aborted ? 'aborted' : 'error', codeOf(failure))
          return failure
        }
        let obj: any = null
        if (res.ok) { try { obj = JSON.parse(text) } catch { /* not JSON: relayed as it is */ } }
        const message = obj?.choices?.[0]?.message
        const calls = run.responses ? responseCalls(obj) : callsOfMessage(message)
        if (obj && usedRounds(run) < maxRounds(run) && allOurs(calls, toolNames(run))) {
          prior = addUsage(prior, obj.usage)
          run.summary.rounds++
          let results: string[]
          try {
            results = await runSearches(run, calls, gone.signal)
          } catch {
            finish(499, 'aborted')
            return errorResponse(499, 'cancelled', t.api.cancelled)
          }
          if (run.responses) respond(json, obj, calls, results)
          else json.messages.push(...followUp({ content: typeof message.content === 'string' ? message.content : null, extra: typeof message.reasoning_content === 'string' ? { reasoning_content: message.reasoning_content } : {} }, calls, results))
          continue
        }
        // Gateway calls never go to the client. Past the cap the model is told so (twice at most) and has to answer;
        // otherwise (a turn that also has the client's own tools, or a model that ignores the limit) our calls are cut out.
        const dropNames = toolNames(run)
        let stripped = false
        if (obj && calls.some(c => dropNames.includes(c.name))) {
          if (allOurs(calls, toolNames(run)) && (run.limitRounds ?? 0) < MAX_LIMIT_ROUNDS) {
            prior = addUsage(prior, obj.usage)
            run.limitRounds = (run.limitRounds ?? 0) + 1
            run.summary.rounds++
            if (run.responses) respond(json, obj, calls, calls.map(() => t.webPrompt.limitReached))
            else json.messages.push(...followUp({ content: typeof message.content === 'string' ? message.content : null, extra: typeof message.reasoning_content === 'string' ? { reasoning_content: message.reasoning_content } : {} }, calls, calls.map(() => t.webPrompt.limitReached)))
            continue
          }
          if (run.responses) stripResponse(obj, dropNames, t.webPrompt.limitReached)
          else stripCalls(obj, dropNames, t.webPrompt.limitReached)
          stripped = true
        }
        if (run.responses) rememberTurn(run, calls, responseText(obj))
        else if (message) rememberTurn(run, calls, message.content)
        let out = text
        if (obj && hasUsage(prior)) {
          if (run.responses) mergeResponseUsage(obj, prior)
          else obj.usage = { ...(obj.usage && typeof obj.usage === 'object' ? obj.usage : {}), ...addUsage(prior, obj.usage) }
          out = JSON.stringify(obj)
        } else if (stripped) out = JSON.stringify(obj)
        trace.chunk(enc.encode(out))
        const secret = target.secret ?? ''
        const headers = redactHeaders(forwardResponseHeaders(res.headers), secret)
        finish(res.status, res.status >= 400 ? 'error' : 'ok')
        return new Response(redactText(out, secret), { status: res.status, headers })
      }
    } catch (e) {
      deps.onEvent?.({ type: 'internal-error', target: lease.target, error: e })
      finish(500, 'error', 'internal_error')
      return errorResponse(500, 'internal_error', t.api.internalError)
    } finally {
      // Backstop: every path above has finished already (finish is idempotent); this only matters for a path added carelessly.
      finish(500, 'error', 'internal_error')
    }
  }

  /**
   * Streaming tool mode, after the lease is held: one SSE response for all rounds. Content / reasoning deltas go through at
   * once; tool-call events, the finish / usage events and `[DONE]` of a round are held until the round ends (StreamRound).
   * Gateway-only rounds run internally. Mixed rounds return only client calls and defer knowledge until the client
   * supplies its tool results. The lease is released exactly once, on
   * every path: normal end, upstream or search failure, client disconnect, model unloaded.
   */
  async function runToolStream(a: {
    req: Request
    gone: AbortController
    writer: WritableStreamDefaultWriter<Uint8Array>
    lease: Lease
    target: RoundTarget
    run: ToolRun
    modelName: string
    trace: RequestTrace
    sendFinal(r: Response): Promise<void>
  }): Promise<void> {
    const { gone, writer, lease, target, run, modelName, trace } = a
    const json = run.json
    const fakeReq = new Request(a.req.url, { method: a.req.method, headers: a.req.headers, signal: gone.signal })
    const secret = target.secret ?? ''
    const redactor = new StreamRedactor(secret)
    let ok = false
    let released = false
    let status = 200
    let result: { status: number, outcome: RequestRecord['outcome'], code: string | null } | null = null
    const finish = () => {
      if (released) return
      released = true
      lease.release(ok ? 'ok' : undefined)
      trace.finish(result?.status ?? status, result?.outcome ?? (!ok ? 'aborted' : status >= 400 ? 'error' : 'ok'), result?.code ?? null)
    }
    // Client gone or model unloaded: release at once, also while a search is running (like forward()).
    gone.signal.addEventListener('abort', finish, { once: true })
    lease.signal.addEventListener('abort', finish, { once: true })
    let current: AbortController | null = null
    const emit = async (text: string, signal: AbortSignal) => {
      if (!text) return
      const bytes = enc.encode(text)
      trace.chunk(bytes)
      const masked = redactor.push(bytes)
      if (!masked.length) return
      // Parked here when the client stopped reading; each wait is bounded by the abort signal (see streamWhileLoading).
      await bounded(writer.ready, signal)
      await bounded(writer.write(masked), signal)
    }
    let prior: Usage = noUsage()
    let first = true
    let visible = ''
    try {
      await resumeKnowledge(run, gone.signal)
      for (;;) {
        if (usedRounds(run) >= maxRounds(run)) removeGatewayTools(run)
        let up: Awaited<ReturnType<typeof callUpstream>>
        try {
          up = await callUpstream({ lease, req: fakeReq, path: target.path, body: enc.encode(JSON.stringify(json)), headers: target.headers, url: target.url, failure: target.failure, secret: target.secret })
        } catch (e) {
          if (gone.signal.aborted) {
            result = { status: 200, outcome: 'aborted', code: null }
            finish()
            writer.abort().catch(() => {})
          } else {
            const failure = target.failure ? target.failure(e) : upstreamFailure(e, lease, modelName)
            result = { status: 200, outcome: lease.signal.aborted ? 'aborted' : 'error', code: codeOf(failure) }
            finish()
            await a.sendFinal(failure)
          }
          return
        }
        const { res, ac, cleanup } = up
        current = ac
        if (first) { trace.startFlow(); first = false }
        let round!: StreamRound | ResponsesRound
        try {
          if (!res.ok || !res.body) {
            // Headers are already sent as SSE: the upstream's own body is relayed as an event, or one from the dictionary.
            const text = await res.text()
            const relayed = redactText(text, secret) || JSON.stringify({ error: { message: fmt(t.api.upstreamStreamError, { status: res.status }), code: res.status } })
            await bounded(writer.ready, ac.signal)
            await bounded(writer.write(enc.encode(`data: ${relayed}\n\n`)), ac.signal)
            status = res.status
            trace.chunk(enc.encode(text))
            ok = res.status < 500
            if (res.status >= 400) result = { status: res.status, outcome: 'error', code: null }
            break
          }
          const reader = res.body.getReader()
          const splitter = new SseSplitter()
          round = run.responses ? new ResponsesRound() : new StreamRound(run.summary.rounds > (run.history?.resume ? 1 : 0))
          for (;;) {
            const { done, value } = await reader.read()
            if (done) break
            for (const ev of splitter.push(value)) await emit(round.push(ev), ac.signal)
          }
          const rest = splitter.flush()
          if (rest.trim()) await emit(round.push(rest.endsWith('\n') ? rest : `${rest}\n\n`), ac.signal)
        } finally {
          cleanup()
        }
        visible += round.content
        const calls = round.calls()
        if (usedRounds(run) < maxRounds(run) && allOurs(calls, toolNames(run))) {
          // Ours: what was held is dropped, the client never sees these calls.
          prior = addUsage(prior, round.usage)
          run.summary.rounds++
          await emit(': knowledge search\n\n', gone.signal)
          const results = await runSearches(run, calls, gone.signal)
          if (round instanceof ResponsesRound) respond(json, round.response, calls, results)
          else json.messages.push(...followUp({ content: round.content || null, extra: round.reasoning ? { reasoning_content: round.reasoning } : {} }, calls, results))
          continue
        }
        // Same as in toolBuffered: only the client-owned calls leave the gateway.
        const dropNames = toolNames(run)
        if (calls.some(c => dropNames.includes(c.name))) {
          if (allOurs(calls, toolNames(run)) && (run.limitRounds ?? 0) < MAX_LIMIT_ROUNDS) {
            prior = addUsage(prior, round.usage)
            run.limitRounds = (run.limitRounds ?? 0) + 1
            run.summary.rounds++
            await emit(': web search limit\n\n', gone.signal)
            if (round instanceof ResponsesRound) respond(json, round.response, calls, calls.map(() => t.webPrompt.limitReached))
            else json.messages.push(...followUp({ content: round.content || null, extra: round.reasoning ? { reasoning_content: round.reasoning } : {} }, calls, calls.map(() => t.webPrompt.limitReached)))
            continue
          }
          await emit(round.flushWithout(prior, dropNames, t.webPrompt.limitReached), gone.signal)
        } else await emit(round.flush(prior), gone.signal)
        rememberTurn(run, calls, visible)
        // The request record reads the token counts from the last bytes sent; a round without a usage chunk of its own gets the sum.
        if (hasUsage(prior) && !round.usage) trace.tap.push(enc.encode(JSON.stringify({ usage: addUsage(prior, null) })))
        ok = true
        break
      }
      const tail = redactor.flush()
      if (tail.length) await bounded(writer.write(tail), gone.signal)
      await bounded(writer.close(), gone.signal)
    } catch (e) {
      current?.abort(e)
      if (!gone.signal.aborted && lease.signal.aborted) {
        // Model gone, client still connected: try to tell it (bounded, see streamWhileLoading's sendFinal).
        await a.sendFinal(errorResponse(503, 'model_interrupted', fmt(t.api.interrupted, { model: modelName })))
      } else {
        writer.abort(e).catch(() => {})
      }
    } finally {
      gone.signal.removeEventListener('abort', finish)
      lease.signal.removeEventListener('abort', finish)
      finish()
    }
  }

  /** Streaming tool mode with the lease already held (the model is ready, or an external upstream). */
  function streamTool(req: Request, lease: Lease, target: RoundTarget, run: ToolRun, modelName: string, trace: RequestTrace): Response {
    trace.deferred = true
    const ts = new TransformStream<Uint8Array, Uint8Array>()
    const writer = ts.writable.getWriter()
    const gone = new AbortController()
    const onClient = () => gone.abort(req.signal.reason)
    if (req.signal.aborted) onClient()
    req.signal.addEventListener('abort', onClient, { once: true })
    writer.closed.catch(() => gone.abort(new Error('client disconnected')))
    const finalEventMs = deps.finalEventTimeoutMs ?? 5000
    const sendFinal = async (r: Response) => {
      const told = await bounded((async () => {
        await writer.write(enc.encode(`data: ${await r.text()}\n\n`))
        await writer.close()
      })(), gone.signal, finalEventMs).then(() => true, () => false)
      if (!told) writer.abort().catch(() => {})
    }
    void runToolStream({ req, gone, writer, lease, target, run, modelName, trace, sendFinal }).finally(() => req.signal.removeEventListener('abort', onClient))
    return new Response(ts.readable, { status: 200, headers: SSE_HEADERS })
  }

  function modelsList(): Response {
    const created = Math.floor(Date.now() / 1000)
    const ext = deps.getUpstreams ? listExternalNames(deps.getUpstreams()) : []
    const emb = embeddingOf(deps.embedding?.routeName())
    const names = [...new Set([...listModelNames(deps.getModels()), ...(emb ? [emb] : []), ...ext])]
    const data = names.map(id => ({ id, object: 'model', created, owned_by: 'llama-web' }))
    return Response.json({ object: 'list', data })
  }

  async function handleV1(req: Request, meta?: RequestMeta): Promise<Response> {
    const url = new URL(req.url)
    // Capability IDs must never enter request paths in the logs.
    if (videos && (url.pathname === '/v1/video-files' || url.pathname.startsWith('/v1/video-files/'))) {
      try { return await videos(req, meta) }
      catch { return errorResponse(500, 'video_file_io', t.api.videoFile.io) }
    }
    // The knowledge base API answers before a request record is made: its calls are not model requests.
    if (deps.kbApi && (url.pathname === '/v1/mcp' || url.pathname === '/v1/kb' || url.pathname.startsWith('/v1/kb/'))) {
      try {
        return await deps.kbApi.handle(req, meta)
      } catch (e) {
        deps.onEvent?.({ type: 'internal-error', target: { modelId: '-', profile: '-' }, error: e })
        return errorResponse(500, 'internal_error', t.api.internalError)
      }
    }
    const quiet = req.method === 'GET' && url.pathname.startsWith('/v1/models')
    const trace = new RequestTrace(req, meta, quiet ? null : deps.onRequest ?? null, ++requestSeq, quiet ? null : deps.speed ?? null)
    let res: Response
    try {
      res = await handleV1Inner(req, trace, meta)
    } catch (e) {
      // Anything unforeseen (a body read, a bad path) is logged here and answered in the dictionary
      // language; the exception text never reaches the client.
      deps.onEvent?.({ type: 'internal-error', target: { modelId: '-', profile: '-' }, error: e })
      res = errorResponse(500, 'internal_error', t.api.internalError)
    }
    if (!trace.deferred) trace.finish(res.status, res.status >= 400 ? 'error' : 'ok', codeOf(res))
    return res
  }

  /**
   * `<prefix>-<id>` of an upstream, unless a local model of exactly that name exists (the local one is never shadowed).
   */
  function externalOf(field: unknown): ExternalRoute | null {
    const doc = deps.getUpstreams?.()
    const ext = findExternal(doc, field)
    if (!ext) return null
    return findModel(deps.getModels().models, ext.name) ? null : ext
  }

  /** The embedding engine's name when `field` is it (case-insensitive) and no local model has that name (decision 64). */
  function embeddingOf(field: unknown): string | null {
    const name = deps.embedding?.routeName()
    if (!name || typeof field !== 'string' || field.trim().toLowerCase() !== name.toLowerCase()) return null
    return findModel(deps.getModels().models, field.trim()) ? null : name
  }

  /** Forward to the embedding engine (decision 64): no scheduler, no preprocessing; the body goes as it is. */
  async function forwardEmbedding(req: Request, trace: RequestTrace, name: string, path: string, body: Uint8Array<ArrayBuffer> | null): Promise<Response> {
    trace.modelId = 'embedding'
    trace.modelName = name
    trace.profile = '-'
    let lease: Lease
    try {
      lease = await deps.embedding!.acquire(req.signal)
    } catch (e) {
      if (req.signal.aborted) return errorResponse(499, 'cancelled', t.api.cancelled)
      const code = (e as { code?: unknown })?.code
      deps.onEvent?.({ type: 'upstream-error', target: { modelId: 'embedding', profile: '-' }, error: e })
      return errorResponse(503, 'embedding_unavailable', fmt(t.api.embeddingUnavailable, { model: name, code: typeof code === 'string' ? code : 'error' }))
    }
    return forward({ lease, req, path, body }, name, trace)
  }

  /**
   * Forward to an external upstream (decision 56): same image compression (per upstream: follow the global switch / on /
   * off), no scheduler, no lease, no load. The client's own `Authorization` is dropped and replaced by the upstream's key.
   * A multipart body (`form`) gets its `model` field rewritten under a new boundary; no image compression there.
   */
  async function forwardExternal(req: Request, trace: RequestTrace, ext: ExternalRoute, raw: Uint8Array<ArrayBuffer> | null, json: any, url: URL, form: MultipartPart[] | null, meta: RequestMeta | undefined): Promise<Response> {
    const { upstream: u } = ext
    trace.modelId = `upstream:${u.id}`
    trace.modelName = ext.name
    let body = raw
    let tool: ToolRun | null = null
    if (json && typeof json === 'object') {
      // Knowledge first: a bad `knowledge` field is refused before any work, and the field never reaches the upstream.
      const kn = await applyKnowledge(req, trace, json, url.pathname, u.knowledge, meta)
      if ('error' in kn) return kn.error
      tool = kn.tool
      const web = applyWebSearch(req, trace, json, url.pathname, u.webSearch !== false, tool, meta)
      tool = web.tool
      const global = deps.getSettings().preprocess
      const image = { ...global.image, ...(u.imageCompress === 'inherit' ? {} : { enabled: u.imageCompress === 'on' }) }
      try {
        const result = await runPreprocess(json, { options: { image } })
        trace.images = summarizeImages(result.reports.image)
      } catch (e) {
        deps.onEvent?.({ type: 'internal-error', target: { modelId: trace.modelId ?? '-', profile: '-' }, error: e })
        return errorResponse(500, 'preprocess_failed', t.api.preprocessFailed)
      }
      const failure = await prepareVideos(req, trace, json, meta, u.videoMode)
      if (failure) return failure
      json.model = ext.modelId
      body = enc.encode(JSON.stringify(json))
      if (trace.videos?.frames && body.byteLength > limit) return errorResponse(413, 'video_too_large', t.api.videoLimit)
    }
    const headers = forwardRequestHeaders(req.headers)
    if (tool) {
      const { lease, round } = externalRound(trace, u, ext.name, headers, url)
      return json.stream === true ? streamTool(req, lease, round, tool, ext.name, trace) : toolBuffered(req, lease, round, tool, ext.name, trace)
    }
    if (form) {
      const rewritten = rewriteMultipartField(form, 'model', ext.modelId)
      body = rewritten.body
      headers.set('content-type', rewritten.contentType)
    }
    const res = await sendExternal(req, trace, u, ext.name, body, headers, url)
    const api = deps.jobs ? matchJobCreate(req.method, url.pathname) : null
    return api ? rememberJob(res, api, u, ext.name, meta) : res
  }

  /**
   * A successful create response of an async API (decision 59): read its JSON (small; capped), remember the top-level
   * `id` with this upstream and the caller, and answer with the same bytes. Anything else passes through untouched.
   */
  async function rememberJob(res: Response, api: AsyncJobApi, u: Upstream, model: string, meta: RequestMeta | undefined): Promise<Response> {
    if (!res.ok || !res.body || !(res.headers.get('content-type') ?? '').includes('json')) return res
    const reader = res.body.getReader()
    const chunks: Uint8Array[] = []
    let total = 0
    for (;;) {
      let r: Awaited<ReturnType<typeof reader.read>>
      try {
        r = await reader.read()
      } catch {
        // Upstream dropped or the client left mid-response (forward() has already logged and recorded it).
        return errorResponse(502, 'upstream_unreachable', fmt(t.api.externalUnreachable, { upstream: u.name }))
      }
      const { done, value } = r
      if (done) break
      chunks.push(value)
      total += value.byteLength
      if (total > JOB_RESPONSE_PEEK) {
        // Not a job object: hand back what was read, then the rest as it comes.
        const head = chunks.splice(0)
        const rest = new ReadableStream<Uint8Array>({
          start(ctrl) { for (const c of head) ctrl.enqueue(c) },
          async pull(ctrl) {
            try {
              const r = await reader.read()
              if (r.done) ctrl.close()
              else ctrl.enqueue(r.value)
            } catch (e) { ctrl.error(e) }
          },
          cancel(reason) { return reader.cancel(reason) },
        })
        return new Response(rest, { status: res.status, headers: res.headers })
      }
    }
    const bytes = new Uint8Array(total)
    let off = 0
    for (const c of chunks) { bytes.set(c, off); off += c.byteLength }
    try {
      const id = JSON.parse(new TextDecoder().decode(bytes))?.id
      if (isJobId(id)) deps.jobs!.record({ kind: api.kind, id, upstreamId: u.id, model, owner: jobOwnerOf(meta) })
    } catch { /* not JSON after all: nothing to remember */ }
    return new Response(bytes, { status: res.status, headers: res.headers })
  }

  /**
   * A follow-up of an async job (decision 59): no `model` needed, the id says where the job lives. Unknown, expired, or
   * created by another caller (see sameOwner) all answer the same 404, so ids of others cannot be probed.
   */
  async function forwardJobFollowUp(req: Request, trace: RequestTrace, kind: string, id: string, url: URL, meta: RequestMeta | undefined): Promise<Response> {
    const entry = deps.jobs!.lookup(kind, id)
    const u = entry && sameOwner(entry.owner, jobOwnerOf(meta)) ? deps.getUpstreams?.().upstreams.find(x => x.id === entry.upstreamId) : undefined
    if (!entry || !u) {
      req.body?.cancel().catch(() => {})
      return errorResponse(404, 'job_not_found', fmt(t.api.jobNotFound, { id }))
    }
    let raw: Uint8Array<ArrayBuffer> | null = null
    if (req.method === 'DELETE') {
      try {
        raw = await readBodyLimited(req, limit)
      } catch (e) {
        if (e instanceof BodyTooLarge) return errorResponse(413, 'body_too_large', fmt(t.api.bodyTooLarge, { limit: Math.round(limit / 1024 / 1024) }))
        throw e
      }
    }
    return sendExternal(req, trace, u, entry.model, raw, forwardRequestHeaders(req.headers), url)
  }

  /**
   * Send to an external upstream as it is: the path without `/v1`, the upstream's key instead of the client's, the key
   * masked in what comes back. The response body is streamed through (forward()), never buffered.
   */
  function sendExternal(req: Request, trace: RequestTrace, u: Upstream, modelName: string, body: Uint8Array<ArrayBuffer> | null, headers: Headers, url: URL): Promise<Response> {
    const { lease, round, key } = externalRound(trace, u, modelName, headers, url)
    return forward({ lease, req, path: round.path, body, headers, url: round.url, failure: round.failure, secret: key }, modelName, trace)
  }

  /** What a call to an external upstream needs: its own key instead of the client's, a lease that never aborts, the failure text. */
  function externalRound(trace: RequestTrace, u: Upstream, modelName: string, headers: Headers, url: URL): { lease: Lease, round: RoundTarget & { url: string, failure: (e: unknown) => Response }, key: string } {
    trace.modelId = `upstream:${u.id}`
    trace.modelName = modelName
    const key = deps.getUpstreamKey?.(u.id) ?? ''
    if (key) headers.set('authorization', `Bearer ${key}`)
    const idle = new AbortController() // never aborts: nothing here can unload an upstream
    const lease: Lease = { target: { modelId: `upstream:${u.id}`, profile: '-' }, port: 0, signal: idle.signal, release() {} }
    const failure = (e: unknown) => {
      // The raw text stays on the server (event -> log); the client reads the dictionary text only.
      const detail = redactText(String((e as Error)?.message ?? e), key)
      deps.onEvent?.({ type: 'upstream-error', target: lease.target, error: new Error(detail) })
      return errorResponse(502, 'upstream_unreachable', fmt(t.api.externalUnreachable, { upstream: u.name }))
    }
    const path = url.pathname.replace(/^\/v1(?=\/|$)/, '') + url.search
    return { lease, key, round: { path, headers, url: `${u.baseUrl}${path}`, failure, secret: key } }
  }

  async function handleV1Inner(req: Request, trace: RequestTrace, meta: RequestMeta | undefined): Promise<Response> {
    const url = new URL(req.url)
    const path = url.pathname
    if (req.method === 'GET' && (path === '/v1/models' || path === '/v1/models/')) return modelsList()
    const job = deps.jobs ? matchJobFollowUp(req.method, path) : null
    if (job) return forwardJobFollowUp(req, trace, job.api.kind, job.id, url, meta)
    if (req.method === 'GET' && path.startsWith('/v1/models/')) {
      const name = safeDecode(path.slice('/v1/models/'.length))
      if (!resolveTarget(deps.getModels(), name).ok && !externalOf(name) && !embeddingOf(name)) {
        return errorResponse(404, 'model_not_found', fmt(t.api.modelNotFound, { name }))
      }
      return Response.json({ id: name, object: 'model', created: Math.floor(Date.now() / 1000), owned_by: 'llama-web' })
    }

    let raw: Uint8Array<ArrayBuffer> | null
    try {
      raw = await readBodyLimited(req, limit)
    } catch (e) {
      if (e instanceof BodyTooLarge) return errorResponse(413, 'body_too_large', fmt(t.api.bodyTooLarge, { limit: Math.round(limit / 1024 / 1024) }))
      throw e
    }
    const ctype = req.headers.get('content-type') ?? ''
    let json: any = null
    if (raw && raw.byteLength > 0 && (ctype.includes('json') || ctype === '')) {
      try {
        json = JSON.parse(new TextDecoder().decode(raw))
      } catch {
        if (ctype.includes('json')) return errorResponse(400, 'invalid_json', t.api.badJson)
      }
    }

    // multipart/form-data (audio transcriptions, image edits): only the `model` text field is read; the
    // other fields and files are neither parsed nor recorded. A malformed body routes like one without a model.
    const boundary = !json && raw && raw.byteLength > 0 ? multipartBoundary(ctype) : null
    const form = boundary ? parseMultipart(raw!, boundary) : null
    const modelField: unknown = json && typeof json === 'object' ? json.model : form ? multipartField(form, 'model') : undefined

    trace.stream = !!json && typeof json === 'object' && json.stream === true
    trace.params = summarizeParams(json)
    if (CHAT_PATH.test(path)) trace.videos = summarizeVideos(json)
    const models = deps.getModels()
    const emb = embeddingOf(modelField)
    if (emb) return forwardEmbedding(req, trace, emb, path + url.search, raw)
    const ext = externalOf(modelField)
    if (ext) return forwardExternal(req, trace, ext, raw, json, url, form, meta)
    const route = resolveTarget(models, modelField, deps.scheduler.snapshot().models)
    if (!route.ok) return routeErrorResponse(route)
    const { target, model, profile } = route
    trace.modelId = model.id
    trace.modelName = model.name
    trace.profile = target.profile

    let body = raw
    let tool: ToolRun | null = null
    if (json && typeof json === 'object') {
      if (trace.videos && !model.mmproj) {
        return errorResponse(400, 'video_without_mmproj', fmt(t.api.videoWithoutMmproj, { model: model.name }))
      }
      if (hasImages(json) && !model.mmproj) {
        return errorResponse(400, 'image_without_mmproj', fmt(t.api.imageWithoutMmproj, { model: model.name }))
      }
      // Knowledge (decision 65 ⑨): the profile's binding (when it has one, even a disabled one) over the model's, and the request's own field; the field is removed from the body.
      const kn = await applyKnowledge(req, trace, json, path, profile.knowledge ?? model.knowledge, meta)
      if ('error' in kn) return kn.error
      tool = kn.tool
      // Gateway web search (decision 67): local models only follow the global switch.
      const web = applyWebSearch(req, trace, json, path, true, tool, meta)
      tool = web.tool
      try {
        const result = await runPreprocess(json, { options: resolvePreprocessOptions(deps.getSettings().preprocess, profile) })
        if (Object.keys(result.reports).length) deps.onEvent?.({ type: 'preprocess', target, result })
        trace.images = summarizeImages(result.reports.image)
        const failure = await prepareVideos(req, trace, json, meta, profile.preprocess?.videoMode, profile)
        if (failure) return failure
        // A profile with thinking off is a hard rule: the request cannot switch it back on.
        const thinkingForced = effectiveReasoning(deps.getSettings(), profile) === 'off' && forceThinkingOff(json)
        if (trace.videos?.frames || result.changed || thinkingForced || kn.changed || web.changed) {
          body = enc.encode(JSON.stringify(json))
          if (trace.videos?.frames && body.byteLength > limit) return errorResponse(413, 'video_too_large', t.api.videoLimit)
        }
      } catch (e) {
        deps.onEvent?.({ type: 'internal-error', target, error: e })
        return errorResponse(500, 'preprocess_failed', t.api.preprocessFailed)
      }
    }

    const upstreamPath = path + url.search
    const streaming = !!json && json.stream === true
    const round: RoundTarget = { path: upstreamPath, headers: forwardRequestHeaders(req.headers) }
    if (streaming && deps.scheduler.stateOf(target) !== 'ready') {
      return streamWhileLoading(req, target, upstreamPath, body, model.name, trace, tool ? { run: tool, target: round } : undefined)
    }
    let lease: Lease
    try {
      lease = await deps.scheduler.acquire(target, { signal: req.signal })
    } catch (e) {
      return schedulerErrorResponse(e, target, model.name)
    }
    if (tool) return streaming ? streamTool(req, lease, round, tool, model.name, trace) : toolBuffered(req, lease, round, tool, model.name, trace)
    return forward({ lease, req, path: upstreamPath, body }, model.name, trace)
  }

  async function handleUpstream(req: Request): Promise<Response> {
    const url = new URL(req.url)
    const m = /^\/upstream\/([^/]+)(\/.*)?$/.exec(url.pathname)
    if (!m) return errorResponse(404, 'not_found', fmt(t.api.notFound, { path: url.pathname }))
    if (m[2] === undefined) {
      // `/upstream/x` -> `/upstream/x/` so relative links in llama-server's pages resolve.
      return new Response(null, { status: 308, headers: { location: `${url.pathname}/${url.search}` } })
    }
    const name = safeDecode(m[1]!)
    const model = findModel(deps.getModels().models, name)
    if (!model) return errorResponse(404, 'model_not_found', fmt(t.api.modelNotFound, { name }))

    let raw: Uint8Array<ArrayBuffer> | null
    try {
      raw = await readBodyLimited(req, limit)
    } catch (e) {
      if (e instanceof BodyTooLarge) return errorResponse(413, 'body_too_large', fmt(t.api.bodyTooLarge, { limit: Math.round(limit / 1024 / 1024) }))
      throw e
    }
    // Never triggers a load: only a model that is ready right now is reachable here.
    const running = deps.scheduler.snapshot().models.find(s => s.modelId === model.id && s.state === 'ready')
    if (!running) return errorResponse(503, 'model_not_running', fmt(t.api.notRunning, { model: model.name }))
    let lease: Lease
    const target: Target = { modelId: running.modelId, profile: running.profile }
    try {
      lease = await deps.scheduler.acquire(target, { signal: req.signal })
    } catch (e) {
      return schedulerErrorResponse(e, target, model.name)
    }
    return forward({ lease, req, path: m[2] + url.search, body: raw }, model.name)
  }

  return { handleV1, handleUpstream }
}

export type Proxy = ReturnType<typeof createProxy>
