import { cleanUrl, decodeEntities, getText, SearchError, stripTags, type Backend, type SearchHit, type SearchOptions } from './common'
import { repoName, subject } from './routing'

const headers = { 'User-Agent': 'llama-web/1.7 (https://github.com/egoist74110/llama-web)' }
async function json(url: string, opts: SearchOptions) {
  const text = await getText(opts, url, { headers })
  try { return JSON.parse(text) } catch { throw new SearchError('transient', 'format') }
}

function hit(title: string, url: string, snippet: string): SearchHit[] {
  const link = cleanUrl(url)
  return title && link ? [{ title: title.slice(0, 240), url: link, snippet: snippet.replace(/\s+/g, ' ').trim().slice(0, 500) }] : []
}

// Public endpoints only. No local gh credentials or private repository access.
export const github: Backend = {
  id: 'github', needsKey: false,
  async search(query, opts) {
    const api = 'https://api.github.com'
    const release = /\breleases?\b|最新版本?|发布版|发行版/i.test(query)
    const tags = /\btags?\b|版本标签/i.test(query)
    const issue = /(?:issues?|pulls?|pr)\s*[/#]?\s*(\d+)\b/i.exec(query)
    let name = repoName(query)
    const q = subject('github', query)
    if (!q || (name && /\/\.{1,2}$/.test(name))) return []
    if (!name) {
      const params = new URLSearchParams({ q, per_page: '10' })
      const data = await json(api + '/search/repositories?' + params, opts)
      if (!Array.isArray(data?.items)) throw new SearchError('transient', 'format')
      if (!release && !tags) return data.items.flatMap(repoHit)
      name = data.items.find((x: any) => x.name?.toLowerCase() === q.toLowerCase())?.full_name
      if (!name || repoName(name) !== name) return []
    }
    const base = api + '/repos/' + name
    if (issue) {
      const item = await json(base + '/issues/' + issue[1], opts)
      return hit(name + ' #' + item.number + ' ' + item.title, item.html_url, item.state + ' ' + (item.body ?? ''))
    }
    if (tags) {
      const list = await json(base + '/tags?per_page=' + opts.count, opts)
      return list.flatMap((x: any) => hit(name + ' ' + x.name, 'https://github.com/' + name + '/tree/' + encodeURIComponent(x.name), x.commit?.sha ?? ''))
    }
    if (release) {
      const latest = /\blatest\b|最新/i.test(query)
      const data = await json(base + (latest ? '/releases/latest' : '/releases?per_page=' + opts.count), opts)
      return (latest ? [data] : data).flatMap((x: any) => hit(name + ' ' + x.tag_name + ' ' + (x.name ?? ''), x.html_url, (x.published_at ?? '') + ' ' + (x.body ?? '')))
    }
    return repoHit(await json(base, opts))
  },
}

function repoHit(x: any): SearchHit[] {
  return hit(x.full_name, x.html_url, [x.description, x.language, '★ ' + x.stargazers_count, x.updated_at].filter(Boolean).join(' · '))
}

export const stackexchange: Backend = {
  id: 'stackexchange', needsKey: false,
  async search(query, opts) {
    const site = /\bserverfault\b/i.test(query) ? 'serverfault' : /\bsuperuser\b/i.test(query) ? 'superuser' : 'stackoverflow'
    const q = subject('stackexchange', query)
    if (!q) return []
    const params = new URLSearchParams({ site, q, sort: 'relevance', order: 'desc', pagesize: '10', filter: 'withbody' })
    const data = await json('https://api.stackexchange.com/2.3/search/advanced?' + params, opts)
    if (data?.backoff > 0) opts.pause?.(data.backoff * 1000)
    if (!Array.isArray(data?.items)) throw new SearchError('transient', 'format')
    return data.items.flatMap((x: any) => hit(decodeEntities(x.title), x.link, stripTags(x.body ?? '') || (x.tags ?? []).join(' ')))
  },
}

export function parseArxiv(feed: string): SearchHit[] {
  if (!/<feed\b/.test(feed)) throw new SearchError('transient', 'format')
  const hits: SearchHit[] = []
  for (const match of feed.matchAll(/<entry>([\s\S]*?)<\/entry>/g)) {
    const entry = match[1]!
    const id = /<id>https?:\/\/arxiv\.org\/abs\/([\w./-]+)<\/id>/.exec(entry)?.[1]
    if (!id) continue
    const title = stripTags(/<title[^>]*>([\s\S]*?)<\/title>/.exec(entry)?.[1] ?? '')
    const summary = stripTags(/<summary[^>]*>([\s\S]*?)<\/summary>/.exec(entry)?.[1] ?? '')
    const date = /<published>([\d-]+)/.exec(entry)?.[1] ?? ''
    hits.push(...hit(title, 'https://arxiv.org/abs/' + id, date + ' ' + summary))
  }
  return hits
}

export const arxiv: Backend = {
  id: 'arxiv', needsKey: false,
  async search(query, opts) {
    const q = subject('arxiv', query).replace(/"/g, '').trim()
    if (!q) return []
    const params = new URLSearchParams({ max_results: '25', sortBy: 'relevance' })
    if (/^\d{4}\.\d{4,5}(v\d+)?$/.test(q)) params.set('id_list', q)
    else {
      const terms = q.split(/\s+/).slice(0, 12)
      const words = terms.map(w => 'all:"' + w + '"').join(' AND ')
      const phrase = terms.length >= 5 || query.includes('"')
      params.set('search_query', phrase ? 'all:"' + terms.join(' ') + '"' : words)
    }
    const hits = parseArxiv(await getText(opts, 'https://export.arxiv.org/api/query?' + params, { headers }))
    const exact = (hit: SearchHit) => Number(hit.title.toLowerCase() === q.toLowerCase())
    return hits.sort((a, b) => exact(b) - exact(a))
  },
}
