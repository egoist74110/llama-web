import { cleanUrl, decodeEntities, getText, SearchError, stripTags, type Backend, type SearchHit } from './common'

// Read just result headings. Never follow intermediate jump links or return their tracking parameters.
export function parseToutiao(html: string): SearchHit[] {
  const hits: SearchHit[] = []
  for (const a of html.matchAll(/<a\b([^>]*?\shref="([^"]+)"[^>]*)>([\s\S]*?)<\/a>/gi)) {
    if (!a[1]!.includes('text-underline-hover')) continue
    let url = cleanUrl(decodeEntities(a[2]!))
    for (let i = 0; i < 3 && url; i++) {
      const jump = new URL(url)
      if (jump.hostname !== 'sou.toutiao.com' || jump.pathname !== '/search/jump') break
      url = cleanUrl(jump.searchParams.get('url') ?? '')
    }
    if (!url) continue
    const parsed = new URL(url)
    if (parsed.username || parsed.password || parsed.hostname === 'sou.toutiao.com' || /\/sitemap.*\.xml$/i.test(parsed.pathname)) continue
    const title = stripTags(a[3]!).slice(0, 240)
    if (!title) continue
    const start = a.index! + a[0].length
    const block = html.slice(start, start + 5000).split(/cs-header/, 1)[0]!
    const raw = /<span class="text-underline-hover">([\s\S]*?)<\/span>/i.exec(block)?.[1]
    hits.push({ title, url: parsed.href, snippet: stripTags(raw ?? '').slice(0, 500) })
  }
  return hits
}

export const toutiao: Backend = {
  id: 'toutiao', needsKey: false,
  async search(query, opts) {
    const html = await getText(opts, 'https://www.toutiao.com/search?' + new URLSearchParams({ keyword: query }))
    const hits = parseToutiao(html)
    if (!hits.length && /captcha|安全验证|异常访问|访问过于频繁/i.test(html)) throw new SearchError('transient', 'challenge')
    if (!hits.length && !/头条搜索|没有找到/.test(html)) throw new SearchError('transient', 'format')
    return hits
  },
}
