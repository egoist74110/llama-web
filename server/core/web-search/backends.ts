import { cleanUrl, decodeEntities, getText, SearchError, stripTags, type Backend, type BackendId, type SearchHit } from './common'
import { subject } from './routing'
import { toutiao } from './toutiao'
import { arxiv, github, stackexchange } from './specialized'
export * from './common'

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
    query = subject('wikipedia', query)
    if (!query) return []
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

export const BACKENDS: Record<BackendId, Backend> = { toutiao, yahoo, wikipedia, github, stackexchange, arxiv, tavily, brave }
