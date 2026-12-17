# my-crawler-agent

数据爬虫课程项目：一个**多搜索引擎融合 + 网页正文抓取**的最小形态终端 Agent。

核心目标是三件事：`core` 里保持一个足够简单的 Agent 骨架，`tools` 里把 web-search / web-fetch 做扎实，`dsh` 提供命令行聊天形态。CLI 和评测入口（`runner.ts`）共用同一套 Agent 与工具，本地跑通的行为就是被评判的行为。

## 一、架构

```
                    ┌──────────────────────────────┐
   终端输入 ────────▶│  index.ts（命令行聊天 TUI）   │
                    └──────────────┬───────────────┘
                                   │
                    ┌──────────────▼───────────────┐
   评测输入 ────────▶│ core/agent.ts（MinimalAgent） │
   dsh/runner.ts    │  1. 模型自主检索（tool_calls） │
                    │  2. 模型 ⇄ 工具 循环           │
                    │  3. 时间预算 / 兜底作答        │
                    └──────┬───────────────┬───────┘
                           │               │
              ┌────────────▼───┐   ┌───────▼────────┐
              │ web_search     │   │ web_fetch      │
              │ 多后端并行检索 │   │ 正文抓取+清洗  │
              └────┬───────┬───┘   └───────┬────────┘
                   │       │               │
              ┌────▼──┐ ┌──▼───┐ ┌──▼───┐   ┌─────▼─────────────┐
              │ 百度  │ │ Bing │ │ 360  │   │ cheerio 正文打分   │
              └───────┘ └──────┘ └──────┘   │ 编码嗅探/去噪/截断 │
                   │        │        │      └───────────────────┘
                   └────────┴───┬────┘
                     RRF 融合 / 两级去重
```

## 二、模块职责

| 路径 | 作用 |
| --- | --- |
| `core/agent.ts` | 最小 Agent：工具注册表 + `tool_calls` 循环 + 时间预算 + 兜底作答，约 200 行 |
| `core/llm.ts` | Chat Completions 客户端，支持 `tools` / `tool_choice`，带超时与一次重试 |
| `core/trace.ts` | 运行轨迹记录，按平台校验规则输出 JSONL（`seq / turn / time / role`，工具记录带 `name / arguments / result`） |
| `core/log.ts` | 统一日志出口，CLI 走 stdout，评测走 stderr，避免污染结果块 |
| `tools/web-search.ts` | 多后端并行检索 + RRF 融合 + 缓存 + 后端状态报告 |
| `tools/web-fetch.ts` | 抓取网页、编码嗅探、去噪、正文容器打分、截断 |
| `tools/http.ts` | 请求公共层：浏览器 headers、重定向、GBK 解码、URL 规范化 |
| `index.ts` | 命令行聊天：`/help` `/clear` `/exit`，打印工具调用与来源 |
| `runner.ts` | 评测入口：`--baseurl / --key / prompt`，产出 `answer.txt` + `agent_trace.jsonl` + `<hb_result>` |
| `selftest.ts` | 爬虫链路自检，不调用大模型，现场演示用 |
| `scripts/check_trace.mjs` | 本地模拟平台校验轨迹文件，提交前自测 |

## 三、web-search：多后端融合

各后端只负责「关键词 → 若干条 `{标题, 链接, 摘要}`」，彼此独立、并行执行：

- **baidu**：`www.baidu.com/s`，补齐 `Sec-Fetch-*` 等浏览器头后解析 `div.result`，链接为 `baidu.com/link?url=`（302 可正常解析出真实 URL），过滤 `image / map / v / graph` 等站内聚合子域；
- **bing**：优先请求 `cn.bing.com/search?format=rss` 解析 `<item>`，RSS 为空时退回 `li.b_algo` HTML；
- **so360**：`www.so.com/s`，解析 `li.res-list`，站点名取 `cite`；
- **duckduckgo**（可选）：`html.duckduckgo.com`，解 `uddg` 跳转参数；
- **searxng**（可选）：自建实例 JSON API，通过 `SEARXNG_URL` 配置；
- **firecrawl**（可选，配了 `FIRECRAWL_API_KEY` 就自动加入）：走第三方索引（Google 系），权重 1.15，只对原始查询词跑一次以控制额度，本地引擎给不出结果的中文长尾、财报公告类查询主要靠它。

默认启用 `baidu,bing,so360` 三个后端（`SEARCH_BACKENDS` 可改）。百度中文召回最全但最慢，Bing 最快，360 用于补漏与交叉验证：某一条结果被两个以上后端同时命中，说明它更可能是权威页面。

融合分两步：

1. **查询变体**：原句 + 去掉「截止到 / 请问 / 一共 / 是多少」这类词的关键词串，两个变体各跑一遍，提升召回；
2. **RRF 融合**：`score = Σ weight / (10 + rank)`（权重 baidu 1.05、bing 1.00、so360 0.92、firecrawl 1.15），同一结果被多后端命中分数累加，另外给「多后端共识」再加 0.05；URL 与标题两级去重，同一篇文章优先保留真实站点链接而不是搜索跳转链接；
3. **降噪**：字典/字义站（汉典、国学大师等）权重 ×0.3，站点首页 ×0.7，站内搜索页、频道列表页、分页、Google/DDG 跳转壳直接丢掉——这些页面要么没答案，要么抓下来只有链接。

单个后端超时或反爬失败不会影响整体，`BackendReport` 会记录每个后端的命中数和耗时，CLI、`selftest` 与 trace 里都能看到，例如：

```
后端状态: baidu 20 条/5578ms · bing 20 条/761ms · so360 12 条/3062ms · 融合后 8 条
```

## 四、web-fetch：正文抓取

1. 浏览器化请求：真实 UA / `Accept-Language` / `Referer`，跟随 302，限制 3MB；
2. 编码嗅探：先看 `Content-Type`，再看 `<meta charset>`，`gb2312 / gbk / gb18030` 统一用 `gb18030` 解码，避免中文站乱码；
3. 去噪：删除 `script / style / nav / header / footer / aside` 及评论、分享、相关推荐等容器；
4. 正文打分：在 `article / main / [class*=article-content] / .rich_media_content` 等候选容器里按「字数 + 段落数 × 60」取最优块，不理想则退回全部 `<p>` 拼接；
5. 输出标题、落地 URL、发布时间、正文片段（默认 3000 字）。

部分站点（知乎、百度百科等）对非浏览器请求直接返回 403，此时工具会返回可读的失败原因，Agent 转而使用搜索摘要作答；也可以在 `.env` 里配置 `FETCH_PROXY_TEMPLATE` 接第三方阅读器兜底。

## 五、使用

```bash
npm install

# 命令行聊天
npm start

# 只跑爬虫链路（不消耗模型额度，演示/自检用）
npm run selftest
npm run selftest -- "知乎 赵泠 回答 数量"

# 类型检查
npm run typecheck
```

聊天示例：

```
你 › 截止到 2026 年 12 月 9 日，知乎大 V 赵泠一共回答了多少个问题？
  ✓ web_search {"query":"...","limit":8}
  ✓ web_fetch {"url":"https://..."}
Agent · 12.4s · 工具调用 3 次
...
◆ 参考来源 · 6 条
```

`selftest.ts` 不调用大模型，直接跑「多后端检索 → RRF 融合 → 抓前 3 条正文」，用于现场验证爬虫链路（真实输出）：

```
$ npm run selftest -- "minimax 2026 中期业绩 上市开支"
◆ 爬虫链路自检 · 检索词: minimax 2026 中期业绩 上市开支
  后端: baidu,bing,so360

1. 多后端检索 · 3998ms
   OK baidu      10 条 / 3996ms
   OK bing       10 条 / 684ms
   OK so360       6 条 / 2089ms

2. RRF 融合结果 · 8 条
   1. 文档中心 - MiniMax 开放平台
      score=0.127 · 命中=bing · platform.minimaxi.com

3. 正文抓取 · 前三名
   OK platform.minimaxi.com 1350 字 · 3001ms · direct
   OK 华尔街见闻 870 字 · 1905ms · direct
   OK minimax.io 1883 字 · 2309ms · direct

汇总 检索 8 条 · 抓取成功 3/3 · 总耗时 8297ms
```

评测入口（`dsh` 包装）：

```bash
./dsh --baseurl https://xxx/model/v1 --key <token> prompt "<题目>"
```

`runner.ts` 会走完整的 MinimalAgent 流程（模型自主检索 → 工具循环 → 作答），把过程写进启动目录下的 `agent_trace.jsonl`（绝对路径，`HB_TRACE_PATH` 可覆盖），并输出：

```
<hb_result>
{"answer":"...","outputs":[{"path":"answer.txt","content":"最终答案，共 768 字"}],"trace":"/root/my-crawler-agent/agent_trace.jsonl"}
</hb_result>
```

提交前可以先用 `node scripts/check_trace.mjs agent_trace.jsonl` 按平台规则自查：seq 是否从 0 连续、role 是否合法、tool 记录是否只带 `name/arguments/result`、有没有空行或多余字段。

## 六、环境变量

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `DEEPSEEK_API_KEY` | 无 | 本地聊天用 |
| `HB_BASE_URL` / `HB_API_KEY` | 无 | 评测平台注入，优先于 `.env` |
| `HB_MODEL` | `deepseek-chat`（本地）/ `deepseek-flash`（平台） | 模型名 |
| `SEARCH_BACKENDS` | `baidu,bing,so360` | 启用的搜索后端 |
| `SEARXNG_URL` | 无 | 自建 SearXNG 实例 |
| `FIRECRAWL_API_KEY` | 无 | Firecrawl key；配置后自动成为检索后端之一，并作为抓取失败时的兜底通道 |
| `FIRECRAWL_SEARCH` | 无 | 设为 `0` 可关掉「Firecrawl 参与检索」，只保留它做抓取兜底 |
| `FETCH_PROXY_TEMPLATE` | 无 | 抓取兜底代理，`{}` 为占位符 |
| `AGENT_BUDGET_MS` | `48000` | 评测链路的时间预算 |
| `HTTPS_PROXY` / `HTTP_PROXY` | 无 | 平台预检注入的临时代理；模型请求会自动走它（Node 原生 fetch 不读这个变量，这里用 undici 的 `EnvHttpProxyAgent`） |
| `LLM_NO_PROXY` | 无 | 设为 `1` 可强制模型请求直连（默认走代理） |
| `LLM_INSECURE` | 无 | 设为 `1` 时放宽代理证书校验；默认只在证书确实校验失败时才自动降级重试一次 |

## 七、已知限制与后续计划

- 知乎、百度百科等强反爬站点目前只能拿到搜索摘要，后续计划接无头浏览器或登录 Cookie；
- 360 的搜索结果链接是跳转链接，抓取时会自动落回真实 URL，但引用里偶尔仍显示跳转地址；
- 目前默认三个后端：百度（召回最全、最慢）、Bing（最快）、360（补漏），DDG 与 SearXNG 需要可用的网络出口或自建实例；
- 后续计划：结果页截图、抓取结果落库（SQLite）、按域名限速与 robots 协议检查。

## 八、设计原则：能力抽象，不对着题目写死

这三条是这套代码的边界，也是评审时最好核对的地方：

1. **工具只提供能力，不知道题目**  
   `web_search` 负责「关键词 → 候选链接 + 摘要」，`web_fetch` 负责「URL → 正文」。两者都不含任何题目、实体、数值或答案。

2. **Agent 只做调度，检索由模型决定**  
   `core/agent.ts` 做的是：注册工具、调模型、执行模型返回的 `tool_calls`、回灌结果、按预算收口。  
   搜什么词、抓哪个链接、什么时候停，全部由模型判断；代码不预跑检索、不预注入材料。  
   判题链路上第一轮用 `tool_choice=required`，是为了让「模型自己发起工具调用」这件事稳定发生，而不是让代码替模型跑。

3. **提示词只写通用方法，答案后处理只做机械归一**  
   系统提示里只有「怎么组织检索词、怎么读表格单位、怎么收敛答案」这类方法论，不出现任何具体题目、实体、数值，也没有「某类题就答某个值」的映射。  
   答案后处理只做与题目无关的机械工作：去 Markdown/引用编号、压成一行、按题干单位换算量级、校验数值是否真的在材料里出现过（防编造）。

判断一段代码是否越界，用一句话就行：**换个完全陌生的问题，它还能不能work？** 能，就属于通用能力；不能，就不该进这个仓库。