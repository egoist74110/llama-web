import type { BackendId } from './common'

const github = /\bgithub\b|开源仓库|开源项目|代码仓库|\breleases?\b|最新发布版|最新版本/i
const repo = /(?:^|\s|github\.com\/|repo:)([a-z\d][a-z\d-]{0,38}\/[\w.-]+)(?=$|[\s/#])/i
const stack = /\bstack\s*(?:overflow|exchange)\b|\bserverfault\b|\bsuperuser\b|\b(?:TypeError|ValueError|ImportError|ModuleNotFoundError|SyntaxError|NullPointerException)\b|编程问答/i
const paper = /\barxiv\b|论文|预印本|学术文献|\bpreprint\b/i
export const repoName = (q: string) => repo.exec(q)?.[1]?.replace(/\.git$/i, '')

export function routes(query: string): BackendId[] {
  const web: BackendId[] = /\p{Script=Han}/u.test(query) && !/[\p{Script=Hiragana}\p{Script=Katakana}]/u.test(query)
    ? ['toutiao', 'yahoo', 'wikipedia'] : ['yahoo', 'wikipedia']
  // Prefer the web index that returns upstream documentation over tutorial mirrors.
  if (web[0] === 'toutiao' && /[a-z]/i.test(query) && /中文文档|官方文档|参考手册/.test(query)) {
    web.splice(0, 2, 'yahoo', 'toutiao')
  }
  if (paper.test(query) || /^\d{4}\.\d{4,5}(v\d+)?$/i.test(query)) return ['arxiv', ...web]
  if (github.test(query) || repoName(query)) return ['github', ...web]
  if (stack.test(query)) return ['stackexchange', ...web]
  if (/维基百科|\bwikipedia\b/i.test(query)) return ['wikipedia', ...web.slice(0, -1)]
  return web
}

// Strip routing hints before querying specialized APIs and scoring their results.
export function subject(id: BackendId, q: string): string {
  if (id === 'github') return repoName(q) ?? q.replace(/\b(?:github|latest|releases?|tags?)\b|最新版本?|最新|开源仓库|开源项目|代码仓库|仓库|发布版/gi, ' ').trim()
  if (id === 'arxiv') return q.replace(/\barxiv(?:\.org\/abs\/)?\b\s*:?|论文|预印本|学术文献|\bpreprint\b/gi, ' ').trim()
  if (id === 'stackexchange') return q.replace(/\bstack\s*(?:overflow|exchange)\b|\bserverfault\b|\bsuperuser\b|编程问答/gi, ' ').trim()
  if (id === 'wikipedia') return q.replace(/维基百科|\bwikipedia\b/gi, ' ').trim()
  return q
}
