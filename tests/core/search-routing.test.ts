import { describe, expect, test } from 'bun:test'
import { routes } from '../../server/core/web-search/routing'
import { parseToutiao } from '../../server/core/web-search/toutiao'
import { AllBackendsFailed, createWebSearch, type SearchAttempt } from '../../server/core/web-search/manager'

const signal = new AbortController().signal
function fixture(handler: (url: URL) => Response) {
  const calls: URL[] = []
  const ws = createWebSearch({
    getKeys: () => ({ tavily: 'unused', brave: 'unused' }),
    getOrder: () => 'free-only',
    fetchImpl: (async (input: any, init?: RequestInit) => {
      const url = new URL(input)
      calls.push(url)
      expect(new Headers(init?.headers).has('authorization')).toBe(false)
      return handler(url)
    }) as typeof fetch,
  })
  return { ws, calls }
}

describe('free search routing', () => {
  test('choose by intent and preserve general web fallback', () => {
    for (const [q, id] of [
      ['上海地铁线路图', 'toutiao'], ['Python 官方文档', 'yahoo'], ['Vue 中文文档', 'yahoo'],
      ['llama.cpp 最新 release', 'github'], ['ggml-org/llama.cpp', 'github'],
      ['Stack Overflow pandas join', 'stackexchange'], ['Python TypeError', 'stackexchange'],
      ['arXiv:1706.03762', 'arxiv'], ['1706.03762', 'arxiv'], ['Transformer 论文', 'arxiv'],
      ['维基百科 上海', 'wikipedia'], ['world news', 'yahoo'],
    ] as const) expect(routes(q)[0]).toBe(id)
    expect(routes('国家图书馆')).toEqual(['toutiao', 'yahoo', 'wikipedia'])
  })

  test('Toutiao decodes nested jumps, keeps snippets, rejects non-web links and unrelated anchors', () => {
    const jump = (url: string) => 'https://sou.toutiao.com/search/jump?url=' + encodeURIComponent(url)
    const title = (url: string) => '<a class="text-ellipsis text-underline-hover" href="' + url + '"><em>故宫</em>博物院</a>'
    const raw = title(jump(jump('https://www.dpm.org.cn/'))) + '<span class="text-underline-hover">博物院简介</span>' +
      title(jump('javascript:alert(1)')) + title('https://user:password@example.org/') + '<a href="https://other.example/">next</a>'
    expect(parseToutiao(raw)).toEqual([{ title: '故宫博物院', url: 'https://www.dpm.org.cn/', snippet: '博物院简介' }])
  })

  test('Chinese challenge falls back only to a free web provider', async () => {
    const { ws, calls } = fixture(u => u.hostname === 'www.toutiao.com' ? new Response('安全验证') :
      new Response('<div id="web"><ol><li><a href="https://www.nlc.cn/">中国国家图书馆</a></li></ol>'))
    const attempts: SearchAttempt[] = []
    expect((await ws.search('中国国家图书馆', 5, signal, undefined, x => attempts.push(x))).backend).toBe('yahoo')
    expect(attempts.map(a => a.result)).toEqual(['challenge', 'ok'])
    expect(calls.map(u => u.hostname)).toEqual(['www.toutiao.com', 'search.yahoo.co.jp'])
  })

  test('GitHub resolves a project name to an exact repository before fetching a release', async () => {
    const { ws, calls } = fixture(u => u.pathname === '/search/repositories'
      ? Response.json({ items: [{ name: 'llama.cpp', full_name: 'ggml-org/llama.cpp' }] })
      : Response.json({ tag_name: 'v1', html_url: 'https://github.com/ggml-org/llama.cpp/releases/tag/v1' }))
    expect((await ws.search('llama.cpp 最新 release', 5, signal)).hits[0]?.title).toContain('v1')
    expect(calls.map(x => x.pathname)).toEqual(['/search/repositories', '/repos/ggml-org/llama.cpp/releases/latest'])
    expect(calls[0]?.searchParams.get('q')).toBe('llama.cpp')
  })

  test('repository, tags and PR by number use only the public GitHub API', async () => {
    const { ws, calls } = fixture(u => u.pathname.endsWith('/tags') ? Response.json([{ name: 'v1' }])
      : Response.json({ full_name: 'owner/demo', html_url: 'https://github.com/owner/demo', number: 1, title: 'fix' }))
    for (const q of ['owner/demo', 'owner/demo tags', 'owner/demo PR 1']) await ws.search(q, 5, signal, 'github')
    expect(calls.map(x => x.pathname)).toEqual(['/repos/owner/demo', '/repos/owner/demo/tags', '/repos/owner/demo/issues/1'])
    expect(calls.every(x => x.hostname === 'api.github.com')).toBe(true)
  })

  test('Stack Exchange respects backoff and strips markup', async () => {
    const { ws, calls } = fixture(() => Response.json({ backoff: 30, items: [{ title: 'Python &amp; lists', link: 'https://stackoverflow.com/questions/1', body: '<p>Python list</p>' }] }))
    const result = await ws.search('Stack Overflow Python lists', 5, signal)
    expect(result.hits[0]?.title).toBe('Python & lists')
    expect(calls[0]?.searchParams.get('site')).toBe('stackoverflow')
    await expect(ws.search('list', 5, signal, 'stackexchange')).rejects.toBeInstanceOf(AllBackendsFailed)
    expect(calls).toHaveLength(1)
  })

  test('arXiv promotes exact titles and normalizes abstract URLs', async () => {
    const { ws } = fixture(() => new Response('<feed><entry><id>http://arxiv.org/abs/2501.12345</id><title>More Attention Is All You Need</title></entry><entry><id>http://arxiv.org/abs/1706.03762v7</id><title>Attention Is All You Need</title></entry></feed>'))
    expect((await ws.search('arXiv Attention Is All You Need', 5, signal)).hits[0]?.url).toBe('https://arxiv.org/abs/1706.03762v7')
  })
})
