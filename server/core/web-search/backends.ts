// Search backends of the gateway's `web_search` tool (decision 67 ③). Two need no key (Yahoo! JAPAN and Wikipedia,
// fetched and parsed here), two need one (Tavily, Brave). Each returns plain hits or throws a SearchError whose `kind`
// tells the manager what to remember about it.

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

export type BackendId = 'yahoo' | 'wikipedia' | 'tavily' | 'brave'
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
function cleanUrl(u: string): string | null {
  try {
    const parsed = new URL(u)
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed.toString() : null
  } catch { return null }
}

async function getText(opts: SearchOptions, url: string, init: RequestInit = {}): Promise<string> {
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
// Yahoo! JAPAN returns an ordered list of organic results. Ignore navigation,
// related searches, advertising sections and non-HTTP links.
export function parseYahoo(html: string): SearchHit[] {
  const web = html.split(/<div\s+id=["']web["'][^>]*>/i, 2)[1]?.split(/<\/ol>/i, 1)[0] ?? ''
  const hits: SearchHit[] = []
  for (const item of web.split(/<li\b[^>]*>/i).slice(1)) {
    const link = /<a\b[^>]*\shref="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i.exec(item)
    if (!link) continue
    const url = cleanUrl(decodeEntities(link[1]!))
    const title = stripTags(link[2]!)
    const snippet = stripTags(/<div\b[^>]*>([\s\S]*?)<\/div>/i.exec(item)?.[1] ?? '')
    if (url && title) hits.push({ url, title, snippet })
  }
  return hits
}

const yahoo: Backend = {
  id: 'yahoo',
  needsKey: false,
  async search(query, opts) {
    const html = await getText(opts, 'https://search.yahoo.co.jp/search?' + new URLSearchParams({ p: query }))
    const hits = parseYahoo(html)
    if (!hits.length && /captcha|challenge-form|ロボットによる|不正なアクセス|画像認証/i.test(html)) throw new SearchError('transient', 'challenge')
    if (!hits.length && !/id="web"|一致する情報は見つかりません|検索結果がありません/.test(html)) throw new SearchError('transient', 'format')
    return hits
  },
}

const wikipedia: Backend = {
  id: 'wikipedia',
  needsKey: false,
  async search(query, opts) {
    const lang = /[\p{Script=Hiragana}\p{Script=Katakana}]/u.test(query) ? 'ja' : /\p{Script=Han}/u.test(query) ? 'zh' : 'en'
    const base = 'https://' + lang + '.wikipedia.org'
    const params = new URLSearchParams({ q: query, limit: '10' })
    const text = await getText(opts, base + '/w/rest.php/v1/search/page?' + params, {
      headers: { 'User-Agent': 'llama-web/1.7 (https://github.com/egoist74110/llama-web)' },
    })
    let data
    try { data = JSON.parse(text) } catch { throw new SearchError('transient', 'format') }
    if (!Array.isArray(data?.pages)) throw new SearchError('transient', 'format')
    const hits: SearchHit[] = []
    for (const page of data.pages) {
      if (typeof page?.key !== 'string' || typeof page.title !== 'string' || !page.title || !page.key) continue
      hits.push({ title: page.title, url: base + '/wiki/' + encodeURIComponent(page.key), snippet: stripTags(typeof page.excerpt === 'string' ? page.excerpt : '') })
    }
    return hits
  },
}

// Tavily and Brave (key)

const tavily: Backend = {
  id: 'tavily',
  needsKey: true,
  async search(query, opts) {
    const text = await getText(opts, 'https://api.tavily.com/search', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${opts.key}` },
      body: JSON.stringify({ query, max_results: opts.count }),
    })
    let obj: any
    try { obj = JSON.parse(text) } catch { throw new SearchError('transient', 'bad response') }
    const list: any[] = Array.isArray(obj?.results) ? obj.results : []
    return list.flatMap((r) => {
      const url = typeof r?.url === 'string' ? cleanUrl(r.url) : null
      const title = typeof r?.title === 'string' ? r.title.trim() : ''
      return url && title ? [{ title, url, snippet: typeof r.content === 'string' ? r.content.replace(/\s+/g, ' ').trim() : '' }] : []
    }).slice(0, opts.count)
  },
}

const brave: Backend = {
  id: 'brave',
  needsKey: true,
  async search(query, opts) {
    const text = await getText(opts, `https://api.search.brave.com/res/v1/web/search?${new URLSearchParams({ q: query, count: String(Math.min(opts.count, 20)) })}`, {
      headers: { accept: 'application/json', 'x-subscription-token': opts.key },
    })
    let obj: any
    try { obj = JSON.parse(text) } catch { throw new SearchError('transient', 'bad response') }
    const list: any[] = Array.isArray(obj?.web?.results) ? obj.web.results : []
    return list.flatMap((r) => {
      const url = typeof r?.url === 'string' ? cleanUrl(r.url) : null
      const title = typeof r?.title === 'string' ? stripTags(r.title) : ''
      return url && title ? [{ title, url, snippet: typeof r.description === 'string' ? stripTags(r.description) : '' }] : []
    }).slice(0, opts.count)
  },
}

export const BACKENDS: Record<BackendId, Backend> = { yahoo, wikipedia, tavily, brave }
