# 网关联机搜索

通过 `/v1/chat/completions` 或 `/v1/responses` 转发时，模型调用 `web_search`。通常只传 `query`，让网关选来源。需要限制来源时才传 `backend`。如有阅读要求，先调用 `web_search_guide`。Desktop 的本地工具表不会列出网关转发时才加入的工具。

| 来源 | backend | 查询示例 |
|---|---|---|
| 头条搜索 | `toutiao` | 上海地铁线路图 |
| Yahoo! JAPAN | `yahoo` | Vue 中文文档 |
| GitHub 公开仓库 | `github` | ggml-org/llama.cpp latest release |
| Stack Exchange 技术问答 | `stackexchange` | Stack Overflow Python list comprehension |
| arXiv 论文 | `arxiv` | 1706.03762 |
| 维基百科 | `wikipedia` | 中国国家图书馆 |

自动选择会根据关键词优先检索专用来源，失败时再试网页和百科。中文网页优先头条搜索，含英文项目名的中文技术文档优先 Yahoo! JAPAN。手动指定只使用该来源。百科不能替代官网或实时信息，重要结论应打开原始链接核实。仅免费模式不提供付费后端，也拒绝点名付费调用。

## 专用查询

- [GitHub 仓库搜索](https://docs.github.com/en/rest/search/search)支持用项目名找公开仓库。用 `owner/repo` 获取详情，加 `latest release` 查[最新发行版](https://docs.github.com/en/rest/releases/releases)，加 `releases` 或 `tags` 查列表，加 `issue 123` 或 `PR 123` 查编号。项目重名时务必给出完整仓库名。网关不调用本机 gh，不支持私有仓库和需要登录的代码全文检索。
- [Stack Exchange](https://api.stackexchange.com/docs/advanced-search) 默认查 Stack Overflow，可在查询里写 ServerFault 或 SuperUser 切换站点。优先使用英文报错或关键词，返回问题链接和问题摘要。按[接口退避要求](https://api.stackexchange.com/docs/throttle)暂停请求。
- [arXiv](https://info.arxiv.org/help/api/user-manual.html) 支持编号、英文标题和关键词。多词标题优先完整短语，搜不到时尝试缩短关键词。网关串行访问并保留请求间隔。

## 诊断

同一免费结果最多缓存三分钟。请求记录里的 `webSearch.attempts` 按顺序列出尝试来源和结果码。例如 `challenge` 表示验证码，`irrelevant` 表示结果没有通过关键词过滤，`cache` 表示直接复用缓存。网页搜索结果会随网络出口、时间、来源页面结构而变化。
