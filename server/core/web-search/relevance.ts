import type { SearchHit } from './backends'

export function validQuery(query: string): boolean {
  return /[\p{L}\p{N}]/u.test(query) && !/^(?:null|undefined|nan|\[object Object\])$/i.test(query.trim())
}

// Match distinctive terms, not generic words such as "official" or "docs".
// Use overlapping Han pairs so a Chinese phrase need not be space-separated.
function terms(text: string): string[] {
  const words = text.match(/\p{Script=Han}+|(?:(?!\p{Script=Han})[\p{L}\p{N}])+/gu) ?? []
  return [...new Set(words.flatMap(w => /\p{Script=Han}/u.test(w) && w.length > 1
    ? Array.from({ length: w.length - 1 }, (_, i) => w.slice(i, i + 2)) : [w]))]
}

const generic = /^(?:a|an|the|to|of|in|on|for|how|what|is|and|official|docs?|documentation|latest|website|官网|官方|方文|文档|最新|网站|下载|教程|怎么|如何)$/
const normalize = (s: string) => s.normalize('NFKC').toLowerCase()

export function relevantHits(query: string, hits: SearchHit[]): SearchHit[] {
  const q = normalize(query)
  const site = /(?:^|\s)site:([a-z0-9.-]+)/.exec(q)?.[1]
  const all = terms(q.replace(/(?:^|\s)site:\S+/g, '')).slice(0, 48)
  const focus = all.filter(w => !generic.test(w))
  const tokens = focus.length ? focus : all
  const seen = new Set<string>()
  return hits.filter(hit => {
    let url: URL
    try { url = new URL(hit.url) } catch { return false }
    if (site && url.hostname !== site && !url.hostname.endsWith('.' + site)) return false
    url.hash = ''
    if (seen.has(url.href)) return false
    const text = normalize(hit.title + ' ' + hit.snippet + ' ' + url.hostname + ' ' + url.pathname)
    const words = new Set(terms(text))
    const matches = tokens.filter(w => words.has(w) || (w.length >= 4 && text.includes(w))).length
    if (!tokens.length ? !site : matches < Math.ceil(tokens.length * 0.4)) return false
    seen.add(url.href)
    return true
  })
}
