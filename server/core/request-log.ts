// Request records (data/logs/requests): who asked, for which model, how long it took, how many
// tokens, what the image step did and a short parameter summary. Conversation content never
// goes in: parameters are picked from an allow-list of scalar sampling options, the
// Authorization header is never read, and message / prompt text is only counted.
import { networkInterfaces } from 'node:os'
import type { ImageReport } from './preprocess/image'

export type RequestSource = 'local' | 'lan' | 'public'

export interface RequestMeta {
  /** Client address as seen by the server socket (null / missing = unknown, treated as local). */
  ip?: string | null
  /** Name of the API key that authenticated the request (set by the public entry; makes the source `public`). */
  keyName?: string | null
  /** Id of that API key (set by the public entry); the knowledge base permissions are looked up by it on every request. */
  keyId?: string | null
}

export interface RequestRecord {
  id: number
  /** Epoch ms when the request arrived. */
  at: number
  source: RequestSource
  /** API key name for `public` requests. */
  keyName: string | null
  method: string
  path: string
  /** Model as configured (null when the request did not resolve to one). */
  modelId: string | null
  modelName: string | null
  profile: string | null
  stream: boolean
  /** HTTP status of the response (the upstream status when a stream had to relay an error). */
  status: number
  /** `ok`: finished normally; `error`: HTTP error or upstream failure; `aborted`: client left or model unloaded mid-way. */
  outcome: 'ok' | 'error' | 'aborted'
  /** Error code of an error response (`model_load_failed`, ...). */
  error: string | null
  durationMs: number
  promptTokens: number | null
  completionTokens: number | null
  images: ImageSummary | null
  videos?: { count: number, inlineBytes: number, unknown: number, files?: number, frames?: number }
  /** Allow-listed request parameters (reasoning, sampling, limits), plus `messages` / `tools` counts. */
  params: Record<string, string | number | boolean>
  /**
   * Knowledge used for this request (decision 65 ⑫): the mode, the knowledge base ids, how many hits were handed to the
   * model and how many search rounds ran. Never the query or any hit text. Missing / null = none.
   */
  knowledge?: KnowledgeSummary | null
  /** Web searches the gateway ran for this request (decision 67 ④): how many and which backends answered; never the queries. */
  webSearch?: WebSearchSummary | null
}

export interface WebSearchSummary {
  searches: number
  /** Pages read with `fetch_url`. */
  fetches: number
  /** Searches a paid backend answered (the model asked for it by name). */
  paid: number
  backends: string[]
  attempts?: import('./web-search/manager').SearchAttempt[]
  invalidQueries?: number
}

export interface KnowledgeSummary {
  mode: 'inject' | 'tool'
  kbs: string[]
  hits: number
  rounds: number
}

export interface ImageSummary {
  count: number
  /** Total bytes before / after the image step (only images that were looked at). */
  beforeBytes: number
  afterBytes: number
  /** Images that were actually recompressed / resized. */
  compressed: number
  /** Largest edge before and after, over all images (px; 0 when unknown). */
  maxEdgeBefore: number
  maxEdgeAfter: number
}

// ---------------------------------------------------------------------------------------
// Source

const LOOPBACK = /^(?:127\.\d+\.\d+\.\d+|::1|::ffff:127\.\d+\.\d+\.\d+|localhost)$/i

function ownAddresses(): Set<string> {
  const out = new Set<string>()
  try {
    for (const list of Object.values(networkInterfaces())) {
      for (const a of list ?? []) out.add(a.address.toLowerCase())
    }
  } catch { /* no interface info */ }
  return out
}

/** True for loopback addresses and for this machine's own LAN addresses. */
export function isLocalAddress(ip: string, own: () => Set<string> = ownAddresses): boolean {
  const a = ip.trim().replace(/^\[|\]$/g, '').replace(/%.*$/, '').toLowerCase()
  if (LOOPBACK.test(a)) return true
  const v4 = a.startsWith('::ffff:') ? a.slice(7) : a
  return own().has(a) || own().has(v4)
}

export function sourceOf(meta: RequestMeta | undefined): { source: RequestSource, keyName: string | null } {
  if (meta?.keyName) return { source: 'public', keyName: meta.keyName }
  if (meta?.ip && !isLocalAddress(meta.ip)) return { source: 'lan', keyName: null }
  return { source: 'local', keyName: null }
}

// ---------------------------------------------------------------------------------------
// Parameters

/** Scalar request options worth showing. Nothing here can carry conversation text. */
const PARAM_KEYS = [
  'temperature', 'top_p', 'top_k', 'min_p', 'typical_p', 'repeat_penalty', 'presence_penalty', 'frequency_penalty',
  'max_tokens', 'max_completion_tokens', 'n_predict', 'n', 'seed',
  'reasoning_effort', 'reasoning_format', 'reasoning', 'thinking', 'enable_thinking',
  'stream', 'parallel_tool_calls',
] as const

const SHORT_TEXT = /^[\w.:-]{1,32}$/

function scalar(v: unknown): string | number | boolean | undefined {
  if (typeof v === 'number' && Number.isFinite(v)) return v
  if (typeof v === 'boolean') return v
  if (typeof v === 'string' && SHORT_TEXT.test(v)) return v
  return undefined
}

/** Parameter summary of a parsed request body. */
export function summarizeParams(body: unknown): RequestRecord['params'] {
  const out: RequestRecord['params'] = {}
  if (!body || typeof body !== 'object' || Array.isArray(body)) return out
  const b = body as Record<string, unknown>
  for (const k of PARAM_KEYS) {
    const v = scalar(b[k])
    if (v !== undefined) out[k] = v
  }
  // `thinking: { type: 'enabled' }`, `reasoning: { effort: 'high' }`, `chat_template_kwargs: { enable_thinking: false }`.
  for (const k of ['thinking', 'reasoning', 'chat_template_kwargs'] as const) {
    const o = b[k]
    if (!o || typeof o !== 'object' || Array.isArray(o)) continue
    for (const [kk, vv] of Object.entries(o as Record<string, unknown>)) {
      const v = typeof vv === 'string' ? (SHORT_TEXT.test(vv) ? vv : undefined) : scalar(vv)
      if (v !== undefined && /^[\w-]{1,32}$/.test(kk)) out[`${k}.${kk}`] = v
    }
  }
  if (Array.isArray(b.messages)) out.messages = b.messages.length
  if (Array.isArray(b.tools)) out.tools = b.tools.length
  return out
}

export function summarizeImages(reports: ImageReport[] | undefined): ImageSummary | null {
  if (!reports?.length) return null
  const s: ImageSummary = { count: reports.length, beforeBytes: 0, afterBytes: 0, compressed: 0, maxEdgeBefore: 0, maxEdgeAfter: 0 }
  for (const r of reports) {
    const before = r.before
    const after = r.after ?? r.before
    if (before) {
      s.beforeBytes += before.bytes
      s.maxEdgeBefore = Math.max(s.maxEdgeBefore, before.width, before.height)
    }
    if (after) {
      s.afterBytes += after.bytes
      s.maxEdgeAfter = Math.max(s.maxEdgeAfter, after.width, after.height)
    }
    if (r.action === 'compressed') s.compressed++
  }
  return s
}

// ---------------------------------------------------------------------------------------
// Token usage

/**
 * Keeps the last bytes of a response (non-stream JSON or an SSE stream) so the token usage can
 * be read at the end without decoding every chunk while it streams. The first bytes are kept too:
 * llama-server puts `usage` before the (large) `data` array of an embeddings response.
 */
export class UsageTap {
  private chunks: Uint8Array[] = []
  private held = 0
  private head = new Uint8Array(0)

  constructor(private readonly keep = 16 * 1024, private readonly keepHead = 4 * 1024) {}

  push(chunk: Uint8Array): void {
    if (this.head.byteLength < this.keepHead) {
      const take = chunk.subarray(0, this.keepHead - this.head.byteLength)
      const next = new Uint8Array(this.head.byteLength + take.byteLength)
      next.set(this.head)
      next.set(take, this.head.byteLength)
      this.head = next
    }
    // A single oversized chunk is cut to its tail right away (copied, so the big buffer is not kept alive).
    if (chunk.byteLength > this.keep) chunk = chunk.slice(chunk.byteLength - this.keep)
    this.chunks.push(chunk)
    this.held += chunk.byteLength
    // Drop whole chunks that are no longer needed to cover `keep` bytes.
    while (this.chunks.length > 1 && this.held - this.chunks[0]!.byteLength >= this.keep) {
      this.held -= this.chunks.shift()!.byteLength
    }
  }

  result(): {
    promptTokens: number | null
    completionTokens: number | null
    /** llama-server's own speeds (`timings` object), when the response has them. */
    promptPerSecond: number | null
    predictedPerSecond: number | null
  } {
    if (!this.chunks.length) return { promptTokens: null, completionTokens: null, promptPerSecond: null, predictedPerSecond: null }
    const all = new Uint8Array(this.held)
    let off = 0
    for (const c of this.chunks) { all.set(c, off); off += c.byteLength }
    const text = new TextDecoder().decode(all.subarray(Math.max(0, all.byteLength - this.keep)))
    const head = () => new TextDecoder().decode(this.head)
    return {
      promptTokens: lastNumber(text, 'prompt_tokens') ?? lastNumber(head(), 'prompt_tokens') ?? lastNumber(text, 'input_tokens'),
      completionTokens: lastNumber(text, 'completion_tokens') ?? lastNumber(text, 'output_tokens'),
      promptPerSecond: lastNumber(text, 'prompt_per_second'),
      predictedPerSecond: lastNumber(text, 'predicted_per_second'),
    }
  }
}

function lastNumber(text: string, key: string): number | null {
  const re = new RegExp(`"${key}"\\s*:\\s*(\\d+(?:\\.\\d+)?)`, 'g')
  let last: number | null = null
  for (let m = re.exec(text); m; m = re.exec(text)) last = Number(m[1])
  return last
}

/** Count chat attachments only. Never fetch, decode, or retain a URL or its payload. */
export function summarizeVideos(body: unknown): RequestRecord['videos'] {
  const messages = (body as { messages?: unknown } | null)?.messages
  if (!Array.isArray(messages)) return
  let files = 0
  let count = 0
  let inlineBytes = 0
  let unknown = 0
  for (const message of messages) {
    if (!Array.isArray(message?.content)) continue
    for (const part of message.content) {
      if (part?.type === 'video_file') { count++; files++; unknown++; continue }
      if (part?.type !== 'video_url' && part?.type !== 'input_video') continue
      count++
      const media = part[part.type]
      const value = typeof media === 'string' ? media : media?.data ?? media?.url
      if (typeof value !== 'string') { unknown++; continue }
      const prefix = /^data:video\/[^,;]+;base64,/i.exec(value)?.[0]
      if (!prefix && typeof media?.data !== 'string') { unknown++; continue }
      const data = value.slice(prefix?.length ?? 0)
      const padding = data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0
      if (!data || data.length % 4 || /[^a-zA-Z0-9+/]/.test(data.slice(0, data.length - padding))) { unknown++; continue }
      inlineBytes += data.length / 4 * 3 - padding
    }
  }
  return count ? { count, inlineBytes, unknown, ...(files ? { files } : {}) } : undefined
}
