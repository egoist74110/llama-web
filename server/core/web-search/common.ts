export interface SearchHit {
  title: string
  url: string
  snippet: string
}

/**
 * auth = key / permission refused (stays unusable until the key changes); transient = timeout, rate limit, server error,
 * blocked page (tried again after a pause); empty = it answered without a usable result (nothing remembered).
 */
export type SearchErrorKind = 'auth' | 'transient' | 'empty'

export class SearchError extends Error {
  constructor(public readonly kind: SearchErrorKind, message: string) {
    super(message)
    this.name = 'SearchError'
  }
}

export type BackendId = 'toutiao' | 'github' | 'stackexchange' | 'arxiv' | 'yahoo' | 'wikipedia' | 'tavily' | 'brave'
export const KEY_BACKENDS = ['tavily', 'brave'] as const
export type KeyBackendId = typeof KEY_BACKENDS[number]

/** Longest usage guide a user may save (characters). */
export const MAX_GUIDE = 8000

/**
 * What the gateway picks when the model names no backend. free-only (default): the keyless ones only, including explicitly named backends; free-first: keyless first, the keyed (paid) ones when those fail or find nothing;
 * keyed-first: the keyed ones first.
 */
export const SEARCH_ORDERS = ['free-only', 'free-first', 'keyed-first'] as const
export type SearchOrder = typeof SEARCH_ORDERS[number]

export interface SearchOptions {
  count: number
  signal: AbortSignal
  fetchImpl: typeof fetch
  pause?: (ms: number) => void
  key: string
}

export interface Backend {
  id: BackendId
  needsKey: boolean
  search(query: string, opts: SearchOptions): Promise<SearchHit[]>
}

const MAX_PAGE_BYTES = 2 * 1024 * 1024

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: '\'', nbsp: ' ', '#39': '\'' }

export function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
    if (e[0] === '#') {
      const code = e[1] === 'x' || e[1] === 'X' ? Number.parseInt(e.slice(2), 16) : Number.parseInt(e.slice(1), 10)
      return Number.isFinite(code) && code > 0 && code < 0x110000 ? String.fromCodePoint(code) : m
    }
    return ENTITIES[e.toLowerCase()] ?? m
  })
}

export const stripTags = (s: string): string => decodeEntities(s.replace(/<[^>]*>/g, '')).replace(/\s+/g, ' ').trim()

/** Only http(s) results are passed on. */
export function cleanUrl(u: string): string | null {
  try {
    const parsed = new URL(u)
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed.toString() : null
  } catch { return null }
}

export async function getText(opts: SearchOptions, url: string, init: RequestInit = {}): Promise<string> {
  let res: Response
  try {
    res = await opts.fetchImpl(url, { ...init, signal: opts.signal, redirect: 'follow' })
  } catch (e) {
    throw new SearchError('transient', e instanceof Error ? e.message : String(e))
  }
  if (res.status === 202) throw new SearchError('transient', 'challenge')
  if (res.status === 401 || res.status === 403) throw new SearchError('auth', `HTTP ${res.status}`)
  if (!res.ok) throw new SearchError('transient', `HTTP ${res.status}`)
  const reader = res.body?.getReader()
  if (!reader) return res.text()
  const dec = new TextDecoder()
  let out = ''
  let size = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    size += value.byteLength
    out += dec.decode(value, { stream: true })
    if (size > MAX_PAGE_BYTES) { await reader.cancel().catch(() => {}); break }
  }
  return out + dec.decode()
}

// ---------------------------------------------------------------------------------------
