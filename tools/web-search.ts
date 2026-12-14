/**
 * web_search：多搜索引擎并行检索 + RRF 融合。
 *
 * 设计要点（对应课程「多 search backend 融合」的要求）：
 *   1. 每个后端只负责「把关键词变成若干条 {标题, 链接, 摘要}」，互不依赖；
 *   2. 所有后端 × 所有查询变体并行执行，单个后端失败不影响整体；
 *   3. 结果用 Reciprocal Rank Fusion 融合：score = Σ weight / (k + rank)，
 *      同一页面被多个后端命中会累加得分，因此“共识结果”排前面；
 *   4. 按 URL / 标题做两级去重，再用查询关键词过滤掉跑题的广告页。
 *
 * 默认后端：bing（RSS 优先，失败退回 HTML）+ so360。
 * 通过 SEARCH_BACKENDS 可追加 duckduckgo、searxng。
 */

import * as cheerio from "cheerio";
import { dim, log } from "../core/log.ts";
import type { Citation, SearchHit, ToolDefinition } from "../core/types.ts";
import { browserHeaders, dateFrom, hostOf, normalizeUrl, requestText } from "./http.ts";
import { firecrawlSearch, hasFirecrawl } from "./firecrawl.ts";

const SEARCH_TIMEOUT_MS = 9_000;
const RRF_K = 10;
// 摘要给足，很多时候答案（数字、日期、人名）就在摘要里，不必再抓正文
const SNIPPET_LIMIT = 320;

interface Backend {
  readonly name: string;
  readonly weight: number;
  /** true 表示只对原始查询词跑一次，不跟变体一起重复消耗额度（Firecrawl 这种按次计费的后端用）。 */
  readonly onlyPrimaryVariant?: boolean;
  readonly run: (query: string, limit: number, timeoutMs: number, signal?: AbortSignal) => Promise<Citation[]>;
}

export interface BackendReport {
  readonly name: string;
  readonly ok: boolean;
  readonly count: number;
  readonly ms: number;
  readonly error?: string;
}

export interface SearchReport {
  readonly query: string;
  readonly queries: readonly string[];
  readonly hits: readonly SearchHit[];
  readonly backends: readonly BackendReport[];
}

function clip(text: string): string | null {
  const value = text.replace(/\s+/g, " ").trim();
  if (value.length === 0) return null;
  return value.length > SNIPPET_LIMIT ? `${value.slice(0, SNIPPET_LIMIT)}…` : value;
}

function stripTags(html: string): string {
  return cheerio.load(`<div>${html}</div>`)("div").text().replace(/\s+/g, " ").trim();
}

// ---------------------------------------------------------------- Bing

/**
 * Bing 的 RSS 出口（format=rss）返回干净的 XML，含标题、真实链接、描述，
 * 比直接解析结果页稳定得多；RSS 拿不到东西时再退回 HTML 结果页。
 */
const bing: Backend = {
  name: "bing",
  weight: 1.0,
  async run(query, limit, timeoutMs, signal) {
    try {
      const rss = await searchBingRss(query, limit, timeoutMs, signal);
      if (rss.length > 0) return rss;
    } catch {
      // 忽略，走 HTML 兜底
    }
    return searchBingHtml(query, limit, timeoutMs, signal);
  },
};

async function searchBingRss(
  query: string,
  limit: number,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<Citation[]> {
  const chinese = /[\u4e00-\u9fa5]/.test(query);
  const endpoint = chinese ? "https://cn.bing.com/search" : "https://www.bing.com/search";
  const params = new URLSearchParams({ q: query, format: "rss", count: "20" });
  if (chinese) params.set("setlang", "zh-CN");
  else params.set("mkt", "en-US");

  const { status, body } = await requestText(`${endpoint}?${params.toString()}`, {
    timeoutMs,
    signal,
    headers: browserHeaders(),
  });
  if (status !== 200) throw new Error(`HTTP ${status}`);

  const $ = cheerio.load(body, { xmlMode: true });
  const items: Citation[] = [];

  $("item").each((_, element) => {
    if (items.length >= limit) return;
    const node = $(element);
    const url = normalizeUrl(node.find("link").first().text().trim());
    const title = node.find("title").first().text().trim();
    if (url === null || title.length < 4) return;

    const description = stripTags(node.find("description").first().text());
    items.push({
      title,
      url,
      siteName: hostOf(url),
      snippet: clip(description),
      publishedAt: dateFrom(`${description} ${title}`),
    });
  });

  return items;
}

async function searchBingHtml(
  query: string,
  limit: number,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<Citation[]> {
  const chinese = /[\u4e00-\u9fa5]/.test(query);
  const endpoint = chinese ? "https://cn.bing.com/search" : "https://www.bing.com/search";
  const params = new URLSearchParams({ q: query, count: "20" });
  if (chinese) {
    params.set("setlang", "zh-CN");
    params.set("ensearch", "0");
  } else {
    params.set("mkt", "en-US");
  }

  const { status, body } = await requestText(`${endpoint}?${params.toString()}`, {
    timeoutMs,
    signal,
    headers: browserHeaders(),
  });
  if (status !== 200) throw new Error(`HTTP ${status}`);

  const $ = cheerio.load(body);
  const items: Citation[] = [];

  $("li.b_algo").each((_, element) => {
    if (items.length >= limit) return;
    const node = $(element);
    const anchor = node.find("h2 a").first();
    const url = normalizeUrl(anchor.attr("href") ?? "");
    const title = anchor.text().replace(/\s+/g, " ").trim();
    if (url === null || title.length < 4) return;

    const snippet = node.find(".b_caption p, .b_lineclamp2, .b_lineclamp3, .b_lineclamp4, p").first().text();
    items.push({
      title,
      url,
      siteName: hostOf(url),
      snippet: clip(snippet),
      publishedAt: dateFrom(node.text()),
    });
  });

  return items;
}

// ---------------------------------------------------------------- 360

const so360: Backend = {
  name: "so360",
  weight: 0.92,
  async run(query, limit, timeoutMs, signal) {
    const params = new URLSearchParams({ q: query, pn: "1" });
    const { status, body } = await requestText(`https://www.so.com/s?${params.toString()}`, {
      timeoutMs,
      signal,
      headers: browserHeaders({ Referer: "https://www.so.com/" }),
    });
    if (status !== 200) throw new Error(`HTTP ${status}`);

    const $ = cheerio.load(body);
    const items: Citation[] = [];

    $("li.res-list").each((_, element) => {
      if (items.length >= limit) return;
      const node = $(element);
      const anchor = node.find("h3 a").first();
      const raw = anchor.attr("href") ?? "";
      const url = normalizeUrl(raw.startsWith("/") ? `https://www.so.com${raw}` : raw);
      const title = anchor.text().replace(/\s+/g, " ").trim();
      if (url === null || title.length < 4) return;

      const snippet = node.find(".res-desc, .res-comm-con").first().text();
      const siteName = (node.find(".res-linkinfo cite").first().text().trim() || hostOf(url) || "").trim();
      items.push({
        title,
        url,
        siteName: siteName.length > 0 ? siteName : null,
        snippet: clip(snippet),
        publishedAt: dateFrom(node.text()),
      });
    });

    return items;
  },
};

// ---------------------------------------------------------------- 百度

/**
 * 百度对请求头很敏感，带上完整的 Sec-Fetch-* 才会返回结果页。
 * 结果链接是 /link?url=... 的 302 跳转，web_fetch 会跟到真实地址。
 */
const baidu: Backend = {
  name: "baidu",
  weight: 1.05,
  async run(query, limit, timeoutMs, signal) {
    const params = new URLSearchParams({ wd: query, rn: "20" });
    const { status, body } = await requestText(`https://www.baidu.com/s?${params.toString()}`, {
      timeoutMs,
      signal,
      headers: browserHeaders({ Referer: "https://www.baidu.com/" }),
    });
    if (status !== 200) throw new Error(`HTTP ${status}`);
    if (body.includes("百度安全验证") || body.includes("wappass.baidu.com")) {
      throw new Error("触发百度安全验证，稍后重试");
    }

    const $ = cheerio.load(body);
    const items: Citation[] = [];
    const seen = new Set<string>();

    $("div.result, div.result-molecule, div.result-op").each((_, element) => {
      if (items.length >= limit) return;
      const node = $(element);
      const anchor = node.find("h3 a").first();
      const title = anchor.text().replace(/\s+/g, " ").trim();
      const raw = anchor.attr("href") ?? "";
      const url = normalizeUrl(raw.startsWith("http://") ? `https://${raw.slice(7)}` : raw);
      if (url === null || title.length < 4) return;
      // 过滤图片/地图/视频等站内聚合页，它们不是可引用的网页内容
      if (/^https:\/\/(image|map|v|graph)\.baidu\.com\//.test(url)) return;
      if (/^https:\/\/www\.baidu\.com\/s\?/.test(url)) return;

      const key = titleKey(title);
      if (seen.has(key)) return;
      seen.add(key);

      // 站点名：避开“查看此网页的中文翻译”这类提示文字
      let label = "";
      node.find(".c-color-gray, [class*=source], [class*=site]").each((__, candidate) => {
        if (label.length > 0) return;
        const text = $(candidate).text().trim();
        if (text.length === 0 || text.length > 14) return;
        if (/(翻译|网页|快照|广告|举报|更多)/.test(text)) return;
        label = text;
      });

      const snippet = node.text().replace(title, " ").replace(/\s+/g, " ").trim();
      items.push({
        title,
        url,
        siteName: label.length > 0 ? label : hostOf(url),
        snippet: clip(snippet),
        publishedAt: dateFrom(snippet),
      });
    });

    return items;
  },
};

// ---------------------------------------------------------------- DuckDuckGo（可选）

const duckduckgo: Backend = {
  name: "duckduckgo",
  weight: 0.8,
  async run(query, limit, timeoutMs, signal) {
    const params = new URLSearchParams({ q: query, kl: "cn-zh" });
    const { status, body } = await requestText(`https://html.duckduckgo.com/html/?${params.toString()}`, {
      timeoutMs,
      signal,
      headers: browserHeaders(),
    });
    if (status !== 200) throw new Error(`HTTP ${status}`);

    const $ = cheerio.load(body);
    const items: Citation[] = [];

    $(".result").each((_, element) => {
      if (items.length >= limit) return;
      const node = $(element);
      const anchor = node.find("a.result__a").first();
      let url = anchor.attr("href") ?? "";
      const wrapped = /[?&]uddg=([^&]+)/.exec(url);
      if (wrapped !== null) url = decodeURIComponent(wrapped[1]);
      const normalized = normalizeUrl(url);
      const title = anchor.text().replace(/\s+/g, " ").trim();
      if (normalized === null || title.length < 4) return;

      items.push({
        title,
        url: normalized,
        siteName: hostOf(normalized),
        snippet: clip(node.find(".result__snippet").text()),
        publishedAt: null,
      });
    });

    return items;
  },
};

// ---------------------------------------------------------------- SearXNG（可选）

const searxng: Backend = {
  name: "searxng",
  weight: 0.85,
  async run(query, limit, timeoutMs, signal) {
    const base = process.env.SEARXNG_URL?.trim();
    if (base === undefined || base.length === 0) throw new Error("未配置 SEARXNG_URL");

    const params = new URLSearchParams({ q: query, format: "json", language: "zh-CN" });
    const { status, body } = await requestText(`${base.replace(/\/+$/, "")}/search?${params.toString()}`, {
      timeoutMs,
      signal,
      headers: browserHeaders({ Accept: "application/json" }),
    });
    if (status !== 200) throw new Error(`HTTP ${status}`);

    const payload = JSON.parse(body) as { results?: readonly Record<string, unknown>[] };
    const items: Citation[] = [];

    for (const row of payload.results ?? []) {
      if (items.length >= limit) break;
      const url = normalizeUrl(typeof row.url === "string" ? row.url : "");
      const title = typeof row.title === "string" ? row.title.trim() : "";
      if (url === null || title.length < 4) continue;
      items.push({
        title,
        url,
        siteName: hostOf(url),
        snippet: clip(typeof row.content === "string" ? row.content : ""),
        publishedAt: typeof row.publishedDate === "string" ? row.publishedDate.slice(0, 10) : null,
      });
    }

    return items;
  },
};

/**
 * Firecrawl 搜索：走第三方索引（Google 系），中文长尾、财报公告这类
 * 本地引擎经常给不出结果的查询，它能直接命中正文摘要。
 * 未配置 key 时后端列表里不会出现它；FIRECRAWL_SEARCH=0 可关闭。
 * 只对原始查询词跑一次（不跑变体），控制额度消耗。
 */
const firecrawl: Backend = {
  name: "firecrawl",
  weight: 1.15,
  onlyPrimaryVariant: true,
  async run(query, limit, timeoutMs) {
    const result = await firecrawlSearch(query, Math.max(limit, 8), Math.min(timeoutMs, 12_000));
    if (!result.ok) throw new Error(result.error ?? "firecrawl 搜索失败");
    return result.hits.map((hit) => ({
      title: hit.title.length > 0 ? hit.title : hit.url,
      url: hit.url,
      siteName: hostOf(hit.url),
      snippet: clip(hit.snippet),
      publishedAt: dateFrom(`${hit.title} ${hit.snippet}`),
    }));
  },
};

const ALL_BACKENDS: Readonly<Record<string, Backend>> = { baidu, bing, so360, duckduckgo, searxng, firecrawl };

/** 读取 SEARCH_BACKENDS（逗号分隔），默认 baidu + bing + so360；配了 Firecrawl key 就自动带上它。 */
export function enabledBackends(): Backend[] {
  const raw = (process.env.SEARCH_BACKENDS ?? "baidu,bing,so360")
    .split(",")
    .map((name) => name.trim().toLowerCase())
    .filter((name) => name.length > 0);

  const picked = raw
    .map((name) => ALL_BACKENDS[name])
    .filter((backend): backend is Backend => backend !== undefined);

  const base = picked.length > 0 ? picked : [baidu, bing, so360];
  const withFirecrawl =
    hasFirecrawl() && process.env.FIRECRAWL_SEARCH !== "0" && !base.some((item) => item.name === "firecrawl")
      ? [...base, firecrawl]
      : base;
  return withFirecrawl;
}

/** 题型识别：不同题型适合的检索补充词不一样，这里只做“通用题型 → 补充词”，不绑定任何具体题目。 */
const PATTERNS = {
  /** 数量/金额/比例类，答案是一个精确值 */
  numeric: /多少|几个|几家|几次|数量|总数|金额|开支|收入|营收|利润|亏损|市值|占比|比例|增长率|单价|费用/,
  /** 财报/业绩/招股书，答案多数躺在 PDF 公告里 */
  finance: /财报|年报|季报|中期业绩|业绩|营收|净利|招股书|上市|公告|财报|财年/,
  /** 溯源类：先找“谁说的”，再查这个人的属性 */
  attribution: /提出|最早|出处|来源|谁说的|创始人|发明|首先|创始人|首创/,
  /** 人物属性类 */
  person: /学历|毕业|院校|出生|年龄|籍贯|职务|简历|经历/,
} as const;

function supplementFor(query: string): string[] {
  const extras: string[] = [];
  if (PATTERNS.finance.test(query)) extras.push("公告 pdf");
  if (PATTERNS.attribution.test(query)) extras.push("是谁 出处");
  if (PATTERNS.person.test(query) && PATTERNS.attribution.test(query)) extras.push("个人资料");
  if (extras.length === 0 && PATTERNS.numeric.test(query)) extras.push("数据 统计");
  return extras;
}

/**
 * 查询变体：原句 + 去掉疑问/客套词后的关键词串 + 一个按题型补充的检索式。
 * 中文问法经常带“截止到…、一共、是多少”，直接搜会稀释关键词；
 * 财报类补“公告 pdf”、溯源类补“是谁 出处”，能显著提高召回质量。
 */
export function variantQueries(query: string): string[] {
  const base = query.trim();
  const list = [base];
  const stripped = base
    .replace(/(截止到?|截至|请问|帮我|帮忙|查一下|查询一下|告诉我|我想知道|一共|总共|大概)/g, " ")
    .replace(/[？?！!。，,、\s]+/g, " ")
    .trim();
  if (stripped.length >= 4 && stripped !== base) list.push(stripped);

  const seed = stripped.length >= 4 ? stripped : base;
  for (const extra of supplementFor(base)) {
    const variant = `${seed} ${extra}`.trim();
    if (!list.includes(variant)) list.push(variant);
  }
  return list.slice(0, 3);
}

/** 检索里没有信息量的词，留着只会让相关性打分失真。 */
const STOPWORDS = new Set([
  "多少", "几个", "几家", "几次", "什么", "怎么", "如何", "哪些", "哪个", "是否",
  "请问", "截止", "截至", "一共", "共计", "总共", "大概", "分别", "以及", "并且",
  "还是", "可以", "我们", "你们", "他们", "这个", "那个", "这样", "那样", "的是",
  "是多", "少个", "问题", "答案", "告诉", "知道", "一下", "帮我", "查询", "统计",
]);

/** 查询关键词，用于过滤跑题结果与挑抓取目标。中文按二元组切，过滤停用词。 */
export function queryTokens(query: string): string[] {
  const cleaned = query
    .replace(/[？?！!。，,、：:；;""''（）()《》【】[\]]/g, " ")
    .replace(/\s+/g, " ")
    .trim();

  const tokens = new Set<string>();
  for (const word of cleaned.match(/[A-Za-z0-9][A-Za-z0-9.\-]{1,}/g) ?? []) {
    if (word.length >= 2) tokens.add(word.toLowerCase());
  }
  for (const run of cleaned.match(/[\u4e00-\u9fa5]{2,}/g) ?? []) {
    if (run.length === 2) {
      if (!STOPWORDS.has(run)) tokens.add(run);
      continue;
    }
    for (let i = 0; i + 1 < run.length; i += 1) {
      const bigram = run.slice(i, i + 2);
      if (!STOPWORDS.has(bigram)) tokens.add(bigram);
    }
  }
  return [...tokens];
}

function isRelevant(hit: Citation, tokens: readonly string[]): boolean {
  if (tokens.length === 0) return true;
  const text = `${hit.title} ${hit.snippet ?? ""}`.toLowerCase();
  const matched = tokens.filter((token) => text.includes(token.toLowerCase())).length;
  // 命中的词太少说明只是“擦边”结果（比如查词义/字义时命中单个汉字），
  // 关键词有两个以上时要求至少命中 2 个
  return matched >= Math.min(2, tokens.length);
}

/** 只会给出字义、拼音、笔顺的字典站，答案类问题里基本没用，压低排序。 */
const DICTIONARY_HOSTS = /(zdic\.net|hanyuguoxue\.com|hgcha\.com|zd\.iciba\.com|dict\.youdao\.com|cidian\.|zidian\.|hanyu\.baidu\.com|guoxuedashi\.)/i;

/** 站内搜索页 / 频道列表页 / 分页：只有链接没有答案。 */
function isListingUrl(url: string): boolean {
  return /(\/search|\/titlesearch|\/so\?|\/s\?|[?&](q|query|keyword|kw|wd)=|\/list(?:[/?#]|$)|\/page\/\d+)/i.test(url);
}

function titleKey(title: string): string {
  return title.replace(/[^\u4e00-\u9fa5a-zA-Z0-9]/g, "").toLowerCase();
}

function urlKey(url: string): string {
  return url.replace(/^https?:\/\//, "").replace(/^www\./, "").replace(/\/+$/, "");
}

/** 搜索引擎自己的跳转链接（360 的 /link、Bing 的 /ck）。 */
function isRedirectUrl(url: string): boolean {
  return /(so\.com\/link|bing\.com\/ck|duckduckgo\.com\/l)/.test(url);
}

interface Accumulator {
  title: string;
  url: string;
  siteName: string | null;
  snippet: string | null;
  publishedAt: string | null;
  score: number;
  backends: Set<string>;
}

/** RRF 融合 + 两级去重 + 关键词相关性过滤。 */
export function fuse(
  contributions: readonly { readonly backend: string; readonly weight: number; readonly hits: readonly Citation[] }[],
  limit: number,
  query = "",
): SearchHit[] {
  const buckets = new Map<string, Accumulator>();

  for (const contribution of contributions) {
    contribution.hits.forEach((hit, index) => {
      const byTitle = titleKey(hit.title);
      const key = byTitle.length >= 6 ? `t:${byTitle}` : `u:${urlKey(hit.url)}`;
      const score = contribution.weight / (RRF_K + index + 1);

      const current = buckets.get(key);
      if (current === undefined) {
        buckets.set(key, {
          title: hit.title,
          url: hit.url,
          siteName: hit.siteName,
          snippet: hit.snippet,
          publishedAt: hit.publishedAt,
          score,
          backends: new Set([contribution.backend]),
        });
        return;
      }

      current.score += score;
      current.backends.add(contribution.backend);
      if (current.snippet === null && hit.snippet !== null) current.snippet = hit.snippet;
      if (current.publishedAt === null && hit.publishedAt !== null) current.publishedAt = hit.publishedAt;
      // 同一篇文章：优先保留可直接抓取的真实链接
      if (isRedirectUrl(current.url) && !isRedirectUrl(hit.url)) {
        current.url = hit.url;
        current.siteName = hit.siteName;
      }
    });
  }

  const tokens = queryTokens(query);
  const scored = [...buckets.values()]
    .map((item) => {
      let score = item.score + (item.backends.size - 1) * 0.05;
      // 字典站给不了事实答案；站点首页里通常也没有具体数据
      if (DICTIONARY_HOSTS.test(item.url)) score *= 0.3;
      try {
        if (new URL(item.url).pathname.replace(/\/+$/, "") === "") score *= 0.7;
      } catch {
        // 解析不了的链接保持原分值
      }
      return {
        title: item.title,
        url: item.url,
        siteName: item.siteName,
        snippet: item.snippet,
        publishedAt: item.publishedAt,
        score,
        backends: [...item.backends],
      };
    })
    // 过滤搜索引擎自身的广告中转页（可用的 /link 跳转除外）与站内列表页
    .filter((item) => {
      try {
        const parsed = new URL(item.url);
        const host = parsed.hostname.replace(/^www\./, "");
        if (host === "bing.com" || host === "so.com") return parsed.pathname.startsWith("/link");
        // 搜索引擎自己的跳转壳（Google 的 /goto、/url，DDG 的 /l），抓不到真页面
        if (/(^|\.)google\.[a-z.]+$/.test(host) || /(^|\.)googleusercontent\.com$/.test(host)) return false;
        if (host === "duckduckgo.com" && parsed.pathname.startsWith("/l")) return false;
        return !isListingUrl(item.url);
      } catch {
        return false;
      }
    })
    .sort((a, b) => b.score - a.score);

  const relevant = scored.filter((hit) => isRelevant(hit, tokens));
  // 相关结果太少说明过滤过严，退回完整列表，避免把有效信息丢掉
  return (relevant.length >= 3 ? relevant : scored).slice(0, limit);
}

interface CacheEntry {
  readonly at: number;
  readonly report: SearchReport;
}

const cache = new Map<string, CacheEntry>();
const CACHE_TTL_MS = 120_000;

export interface MultiSearchOptions {
  readonly limit?: number;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
  readonly useCache?: boolean;
}

/** 多后端并行检索 + 融合。 */
export async function multiSearch(query: string, options: MultiSearchOptions = {}): Promise<SearchReport> {
  const limit = options.limit ?? 8;
  const timeoutMs = options.timeoutMs ?? SEARCH_TIMEOUT_MS;
  const queries = variantQueries(query);
  const backends = enabledBackends();
  const cacheKey = `${queries.join("|")}::${limit}::${backends.map((backend) => backend.name).join(",")}`;

  if (options.useCache !== false) {
    const cached = cache.get(cacheKey);
    if (cached !== undefined && Date.now() - cached.at < CACHE_TTL_MS) {
      log(dim("  [search] 命中缓存"));
      return cached.report;
    }
  }

  const tasks: Promise<{ backend: Backend; hits: Citation[]; ms: number; error?: string }>[] = [];
  for (const backend of backends) {
    for (const [index, variant] of queries.entries()) {
      if (backend.onlyPrimaryVariant === true && index > 0) continue;
      const startedAt = Date.now();
      tasks.push(
        backend.run(variant, 10, timeoutMs, options.signal)
          .then((hits) => ({ backend, hits, ms: Date.now() - startedAt }))
          .catch((error: unknown) => ({
            backend,
            hits: [] as Citation[],
            ms: Date.now() - startedAt,
            error: error instanceof Error ? error.message : String(error),
          })),
      );
    }
  }

  const settled = await Promise.all(tasks);

  const contributions: { backend: string; weight: number; hits: readonly Citation[] }[] = [];
  const reports = new Map<string, { ok: boolean; count: number; ms: number; error?: string }>();

  for (const item of settled) {
    contributions.push({ backend: item.backend.name, weight: item.backend.weight, hits: item.hits });
    const previous = reports.get(item.backend.name);
    reports.set(item.backend.name, {
      ok: (previous?.ok ?? false) || item.error === undefined,
      count: (previous?.count ?? 0) + item.hits.length,
      ms: Math.max(previous?.ms ?? 0, item.ms),
      error: item.error ?? previous?.error,
    });
  }

  // 本地后端全挂时不再单独补 Firecrawl：它已经是常规后端之一
  const hits = fuse(contributions, limit, query);
  const report: SearchReport = {
    query,
    queries,
    hits,
    backends: [...reports.entries()].map(([name, value]) => ({ name, ...value })),
  };

  if (cache.size > 50) cache.clear();
  cache.set(cacheKey, { at: Date.now(), report });

  return report;
}

/** 后端状态的一行摘要，便于 CLI / trace 复盘。 */
export function describeBackends(report: SearchReport): string {
  return report.backends
    .map((item) => (item.ok ? `${item.name} ${item.count} 条/${item.ms}ms` : `${item.name} 失败(${item.error ?? "unknown"})`))
    .join(" · ");
}

/** 把融合结果渲染成给模型看的文本。 */
export function renderHits(report: SearchReport): string {
  if (report.hits.length === 0) {
    return `检索式「${report.query}」没有返回结果（后端状态：${describeBackends(report)}）。`;
  }

  const lines = report.hits.map((hit, index) => {
    const meta = [hit.siteName ?? hostOf(hit.url) ?? "", hit.publishedAt ?? "", `命中:${hit.backends.join("/")}`]
      .filter((part) => part.length > 0)
      .join(" · ");
    return [
      `[${index + 1}] ${hit.title}`,
      `URL: ${hit.url}`,
      `来源: ${meta}`,
      `摘要: ${hit.snippet ?? "（无摘要）"}`,
    ].join("\n");
  });

  return [
    `检索式: ${report.queries.join(" | ")}`,
    `后端状态: ${describeBackends(report)}`,
    "",
    lines.join("\n\n"),
  ].join("\n");
}

export const webSearchTool: ToolDefinition = {
  name: "web_search",
  description: "多搜索引擎（Bing、360 等）并行检索并按 RRF 融合，返回标题、链接、摘要。适合查最新事实、数字、新闻。",
  parameters: {
    type: "object",
    properties: {
      query: { type: "string", description: "检索关键词，尽量具体，可包含人名、年份、机构名" },
      limit: { type: "number", description: "返回条数，默认 8，最大 15" },
    },
    required: ["query"],
    additionalProperties: false,
  },
  async handler(args, ctx) {
    const query = String(args.query ?? "").trim();
    if (query.length === 0) throw new Error("query 不能为空");
    const requested = Number(args.limit ?? 8);
    const limit = Number.isFinite(requested) ? Math.min(Math.max(Math.trunc(requested), 3), 15) : 8;

    const report = await multiSearch(query, {
      limit,
      timeoutMs: Math.max(4_000, Math.min(SEARCH_TIMEOUT_MS, ctx.deadline - Date.now() - 1_000)),
      signal: ctx.signal,
    });

    ctx.log(`  后端状态: ${describeBackends(report)} · 融合后 ${report.hits.length} 条`);

    return {
      text: renderHits(report),
      citations: report.hits.map((hit) => ({
        title: hit.title,
        url: hit.url,
        siteName: hit.siteName,
        snippet: hit.snippet,
        publishedAt: hit.publishedAt,
      })),
      meta: {
        queries: report.queries,
        backends: report.backends,
        hits: report.hits.length,
      },
    };
  },
};