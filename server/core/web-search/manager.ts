// Free-only is enforced both in tool discovery and at execution time.
import { setTimeout as delay } from 'node:timers/promises'
import { createHash } from 'node:crypto'
import { routes, subject } from './routing'
import { relevantHits, validQuery } from './relevance'
import { BACKENDS, SearchError, type BackendId, type SearchHit, type SearchOrder } from './backends'

export const COOLDOWN_MS = 60_000
export const DEFAULT_COUNT = 5
export const MAX_COUNT = 10
const SEARCH_TIMEOUT_MS = 12_000

const KEYED: BackendId[] = ['tavily', 'brave']
const FREE: BackendId[] = ['toutiao', 'yahoo', 'wikipedia', 'github', 'stackexchange', 'arxiv']

export interface WebSearchDeps {
  /** Keys by backend id ('' or absent = none). */
  getKeys(): Partial<Record<BackendId, string>>
  /** Which group is tried first; absent = free-only. */
  getOrder?(): SearchOrder
  fetchImpl?: typeof fetch
  now?: () => number
  timeoutMs?: number
}

export const CACHE_MS = 3 * 60_000
export interface SearchAttempt {
  backend: BackendId
  result: 'ok' | 'cache' | 'empty' | 'irrelevant' | 'disabled' | 'timeout' | 'rate-limit' | 'challenge' | 'auth' | 'http' | 'network' | 'format' | 'cooldown' | 'blocked' | 'no-key'
  status?: number
}
export type Reporter = (attempt: SearchAttempt) => void

export interface SearchOutcome {
  hits: SearchHit[]
  /** The backend that answered. */
  backend: BackendId
}

export class AllBackendsFailed extends Error {
  constructor(public readonly noResults = false) { super('no search backend answered'); this.name = 'AllBackendsFailed' }
}

export type BackendState = 'ready' | 'blocked' | 'cooldown' | 'no-key'

/** A backend that can be used right now, and whether it spends the user's quota. */
export interface BackendOption { id: BackendId, paid: boolean }
export interface BackendStatus { id: BackendId, needsKey: boolean, state: BackendState }

interface Health {
  /** The key this backend was blocked with; a different key clears the block. */
  blockedKey?: string
  cooldownUntil?: number
}

export function createWebSearch(deps: WebSearchDeps) {
  const fetchImpl = deps.fetchImpl ?? fetch
  const now = deps.now ?? Date.now
  const health = new Map<BackendId, Health>()

  function stateOf(id: BackendId, key: string): BackendState {
    if (BACKENDS[id].needsKey && !key) return 'no-key'
    const h = health.get(id)
    if (h?.blockedKey !== undefined) {
      if (h.blockedKey === key) return 'blocked'
      health.delete(id)
      return 'ready'
    }
    if (h?.cooldownUntil !== undefined && h.cooldownUntil > now()) return 'cooldown'
    return 'ready'
  }

  /** Backends in the order they are tried, with their keys: just `only` when the model named one. */
  function plan(only?: BackendId, free = FREE): Array<{ id: BackendId, key: string, state: BackendState }> {
    const keys = deps.getKeys()
    const mode = deps.getOrder?.() ?? 'free-only'
    const order = only ? [only] : mode === 'keyed-first' ? [...KEYED, ...free] : mode === 'free-only' ? free : [...free, ...KEYED]
    return order.map(id => ({ id, key: keys[id] ?? '', state: stateOf(id, keys[id] ?? '') }))
  }

  // Keep one request in flight to arXiv and leave a gap after the previous one.
  let arxivBusy = false
  let arxivAfter = 0
  // Never retain queries in the cache or request log. Cache only successful free results.
  const cache = new Map<string, { until: number, hits: SearchHit[] }>()
  async function search(query: string, count: number, signal: AbortSignal, only?: BackendId, report?: Reporter): Promise<SearchOutcome> {
    signal.throwIfAborted()
    query = query.trim().slice(0, 400)
    if (!validQuery(query)) throw new AllBackendsFailed()
    const n = Math.max(1, Math.min(MAX_COUNT, Math.floor(count) || DEFAULT_COUNT))
    const mode = deps.getOrder?.() ?? 'free-only'
    if (only && mode === 'free-only' && !FREE.includes(only)) {
      report?.({ backend: only, result: 'disabled' })
      throw new AllBackendsFailed()
    }
    const candidates = plan(only, routes(query))
    const cacheId = (id: BackendId) => createHash('sha256').update(JSON.stringify([id, query, n])).digest('hex')
    const firstFree = candidates.find(c => FREE.includes(c.id))
    let answered = false
    for (const { id, key, state } of candidates) {
      signal.throwIfAborted()
      // Check the whole free group before hitting an empty primary again.
      if (id === firstFree?.id) {
        for (const candidate of candidates) {
          if (!FREE.includes(candidate.id)) continue
          const cached = cache.get(cacheId(candidate.id))
          if (cached && cached.until > now()) {
            report?.({ backend: candidate.id, result: 'cache' })
            return { backend: candidate.id, hits: cached.hits }
          }
        }
      }
      if (state !== 'ready') {
        report?.({ backend: id, result: state })
        continue
      }
      if (id === 'arxiv' && arxivBusy) {
        report?.({ backend: id, result: 'cooldown' })
        continue
      }
      const own = new AbortController()
      const onAbort = () => own.abort(signal.reason)
      signal.addEventListener('abort', onAbort, { once: true })
      const timer = setTimeout(() => own.abort(new Error('timeout')), deps.timeoutMs ?? SEARCH_TIMEOUT_MS)
      try {
        if (id === 'arxiv') {
          arxivBusy = true
          const wait = arxivAfter - now()
          if (wait > 0) await delay(wait, undefined, { signal: own.signal })
        }
        let pause = 0
        const raw = await BACKENDS[id].search(query, { count: n, signal: own.signal, fetchImpl, key, pause: ms => { pause = ms } })
        if (pause > 0) health.set(id, { cooldownUntil: now() + pause })
        else health.delete(id)
        own.signal.throwIfAborted()
        const hits = relevantHits(subject(id, query) || query, raw).slice(0, n)
        if (!hits.length) {
          answered = true
          report?.({ backend: id, result: raw.length ? 'irrelevant' : 'empty' })
          continue
        }
        if (FREE.includes(id) && JSON.stringify(hits).length <= 32768) {
          const cacheKey = cacheId(id)
          cache.delete(cacheKey)
          if (cache.size >= 128) cache.delete(cache.keys().next().value!)
          cache.set(cacheKey, { until: now() + CACHE_MS, hits })
        }
        report?.({ backend: id, result: 'ok' })
        return { hits, backend: id }
      } catch (e) {
        if (signal.aborted) throw signal.reason ?? e
        const status = e instanceof SearchError ? Number(/^HTTP (\d{3})$/.exec(e.message)?.[1]) : 0
        const auth = e instanceof SearchError && e.kind === 'auth' && BACKENDS[id].needsKey
        const result = own.signal.aborted ? 'timeout' : status === 429 ? 'rate-limit' : auth ? 'auth'
          : e instanceof SearchError && e.message === 'challenge' ? 'challenge'
          : e instanceof SearchError && ['format', 'bad response'].includes(e.message) ? 'format'
          : status ? 'http' : 'network'
        report?.({ backend: id, result, ...(status ? { status } : {}) })
        if (status === 404 || status === 422) continue
        if (auth) health.set(id, { blockedKey: key })
        else health.set(id, { cooldownUntil: now() + COOLDOWN_MS })
      } finally {
        if (id === 'arxiv') {
          arxivBusy = false
          arxivAfter = now() + 3100
        }
        clearTimeout(timer)
        signal.removeEventListener('abort', onAbort)
      }
    }
    throw new AllBackendsFailed(answered)
  }

  /** Backends that can answer right now (free ones first), subject to the selected spending policy. */
  function available(): BackendOption[] {
    const keys = deps.getKeys()
    const ids = (deps.getOrder?.() ?? 'free-only') === 'free-only' ? FREE : [...FREE, ...KEYED]
    return ids
      .filter(id => stateOf(id, keys[id] ?? '') === 'ready')
      .map(id => ({ id, paid: BACKENDS[id].needsKey }))
  }

  function status(): BackendStatus[] {
    return plan().map(p => ({ id: p.id, needsKey: BACKENDS[p.id].needsKey, state: p.state }))
  }

  return { search, status, available }
}

export type WebSearch = ReturnType<typeof createWebSearch>
