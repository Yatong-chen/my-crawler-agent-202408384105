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
import { firecrawlMode, firecrawlSearch, hasFirecrawl } from "./firecrawl.ts";
import type { FirecrawlHit } from "./firecrawl.ts";

const SEARCH_TIMEOUT_MS = 9_000;
const RRF_K = 10;
/** Firecrawl 走第三方索引，命中质量稳定，融合时给略高的权重。 */
const FIRECRAWL_WEIGHT = 1.15;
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
  /** 题干关键词在前几条结果里的覆盖率（0–1）；用来判断“条数够但内容不对”。 */
  readonly coverage: number;
  /**
   * 转载站直链。榜单/名单题在原站（微博）被风控时，榜单截图只有转载页上有；
   * 这些直链单独拎出来，免得被融合列表里的搜索引擎跳转链（百度 /link、Bing /ck）挤掉。
   */
  readonly mirror?: readonly SearchHit[];
}

/** 一轮后端执行的结果（主后端与备用后端共用）。 */
interface WaveResult {
  readonly backend: Backend;
  readonly hits: readonly Citation[];
  readonly ms: number;
  readonly error?: string;
  /** 被“软截止”截断的请求：既不算成功也不算失败，不进熔断账本。 */
  readonly soft?: boolean;
}

function clip(text: string): string | null {
  const value = text.replace(/\s+/g, " ").trim();
  if (value.length === 0) return null;
  return value.length > SNIPPET_LIMIT ? `${value.slice(0, SNIPPET_LIMIT)}…` : value;
}

function stripTags(html: string): string {
  return cheerio.load(`<div>${html}</div>`)("div").text().replace(/\s+/g, " ").trim();
}

// ---------------------------------------------------------------- 风控识别

/**
 * 机房 IP 访问中文搜索引擎时，经常被跳到验证码页（百度 seccaptcha、360 qcaptcha）。
 * 这类响应 HTTP 状态是 200，但页面里一条结果都没有；如果当成“正常返回 0 条”，
 * 后端状态会显示成功，按需补检索也不会触发。所以这里显式识别并判失败。
 */
const BLOCK_PATTERN = /百度安全验证|wappass\.baidu\.com|seccaptcha|ds_svcp\.html|qcaptcha|请输入验证码|访问过于频繁|网络不给力|unusual traffic|are you a robot|verify you are (a )?human/i;
const BLOCK_HOST = /(^|\.)(captcha|seccaptcha|verify)\.|bioc-static\.cdn\.bcebos\.com$|qcaptcha\.so\.com$/i;

function assertNotBlocked(name: string, finalUrl: string, body: string): void {
  const host = hostOf(finalUrl) ?? "";
  if (BLOCK_HOST.test(host) || BLOCK_PATTERN.test(body)) {
    throw new Error(`${name} 返回验证码/风控页（机房 IP 常见），本次跳过`);
  }
}

/** 解析到 0 条同样算失败：报告里要能看出“这个后端这次没给出结果”。 */
function requireHits(name: string, hits: readonly Citation[]): Citation[] {
  if (hits.length === 0) throw new Error(`${name} 未解析到结果（被风控或页面结构变化）`);
  return [...hits];
}

// ---------------------------------------------------------------- 后端熔断

/**
 * 单次运行内的后端熔断。
 *
 * 背景：机房 IP 访问中文搜索引擎很容易连续撞验证码。以前每题 6 次检索、每次都要把
 * 三个后端挨个撞一遍，光等超时就能把 48s 预算烧掉一半，最后还没拿到材料。
 * 现在的规则很简单：同一个后端连续失败（风控/403/超时/0 结果）两次，本次运行里就不再选它，
 * 后面几次检索直接跳到还能用的通道（备用后端 → Firecrawl），把时间留给取证据。
 */
interface BreakerEntry {
  streak: number;
  blockedUntil: number;
  reason: string;
}

const breaker = new Map<string, BreakerEntry>();
const BREAKER_STREAK = 2;
/** 进程一般一题一个，8 分钟足够覆盖整题；跨题复用进程时也会自然过期。 */
const BREAKER_TTL_MS = 8 * 60_000;
/** 这些失败说明“再试也是一样的结果”，才值得熔断；偶发的解析异常不算。 */
const BREAKER_ERROR = /验证码|风控|captcha|seccaptcha|HTTP (403|429|412)|超时|timeout|abort|未解析到结果/i;

function blockedReason(name: string): string | null {
  const entry = breaker.get(name);
  if (entry === undefined) return null;
  if (entry.blockedUntil <= Date.now()) {
    breaker.delete(name);
    return null;
  }
  return entry.reason;
}

/** error 为 undefined 表示这次成功，顺手清掉失败计数。 */
function noteBackendOutcome(name: string, error?: string): void {
  if (error === undefined) {
    breaker.delete(name);
    return;
  }
  const entry = breaker.get(name) ?? { streak: 0, blockedUntil: 0, reason: "" };
  entry.streak += 1;
  if (entry.streak >= BREAKER_STREAK && BREAKER_ERROR.test(error)) {
    entry.blockedUntil = Date.now() + BREAKER_TTL_MS;
    entry.reason = `已熔断（连续 ${entry.streak} 次失败：${error.slice(0, 60)}）`;
    log(dim(`  [search] ${name} ${entry.reason}`));
  }
  breaker.set(name, entry);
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

  const { status, body, finalUrl } = await requestText(`${endpoint}?${params.toString()}`, {
    timeoutMs,
    signal,
    headers: browserHeaders(),
  });
  if (status !== 200) throw new Error(`HTTP ${status}`);
  assertNotBlocked("bing", finalUrl, body);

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

  return requireHits("bing", items);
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

  return requireHits("bing(html)", items);
}

// ---------------------------------------------------------------- 360

const so360: Backend = {
  name: "so360",
  weight: 0.92,
  async run(query, limit, timeoutMs, signal) {
    const params = new URLSearchParams({ q: query, pn: "1" });
    const { status, body, finalUrl } = await requestText(`https://www.so.com/s?${params.toString()}`, {
      timeoutMs,
      signal,
      headers: browserHeaders({ Referer: "https://www.so.com/" }),
    });
    if (status !== 200) throw new Error(`HTTP ${status}`);
    assertNotBlocked("so360", finalUrl, body);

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

    return requireHits("so360", items);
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
    const { status, body, finalUrl } = await requestText(`https://www.baidu.com/s?${params.toString()}`, {
      timeoutMs,
      signal,
      headers: browserHeaders({ Referer: "https://www.baidu.com/" }),
    });
    if (status !== 200) throw new Error(`HTTP ${status}`);
    assertNotBlocked("baidu", finalUrl, body);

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

    return requireHits("baidu", items);
  },
};

// ---------------------------------------------------------------- DuckDuckGo（可选）

const duckduckgo: Backend = {
  name: "duckduckgo",
  weight: 0.8,
  async run(query, limit, timeoutMs, signal) {
    const params = new URLSearchParams({ q: query, kl: "cn-zh" });
    const { status, body, finalUrl } = await requestText(`https://html.duckduckgo.com/html/?${params.toString()}`, {
      timeoutMs,
      signal,
      headers: browserHeaders(),
    });
    if (status !== 200) throw new Error(`HTTP ${status}`);
    assertNotBlocked("duckduckgo", finalUrl, body);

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

    return requireHits("duckduckgo", items);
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

    return requireHits("searxng", items);
  },
};

/** Firecrawl 命中 → 统一的 Citation 形态（并行模式与按需补充共用）。 */
function firecrawlCitations(hits: readonly FirecrawlHit[]): Citation[] {
  return hits.map((hit) => ({
    title: hit.title.length > 0 ? hit.title : hit.url,
    url: hit.url,
    siteName: hostOf(hit.url),
    snippet: clip(hit.snippet),
    publishedAt: dateFrom(`${hit.title} ${hit.snippet}`),
  }));
}

/** 只在 parallel 模式下作为普通后端参与融合，且只跑原始查询词（控制额度）。 */
const firecrawl: Backend = {
  name: "firecrawl",
  weight: FIRECRAWL_WEIGHT,
  onlyPrimaryVariant: true,
  async run(query, limit, timeoutMs) {
    const result = await firecrawlSearch(query, Math.max(limit, 8), Math.min(timeoutMs, 12_000));
    if (!result.ok) throw new Error(result.error ?? "firecrawl 搜索失败");
    return firecrawlCitations(result.hits);
  },
};

/** 自研本地后端；Firecrawl 需要显式配置才参与，见 searchMode()。 */
const LOCAL_BACKENDS: Readonly<Record<string, Backend>> = { baidu, bing, so360, duckduckgo, searxng };

const DEFAULT_BACKENDS = "baidu,bing,so360";
/** 主后端被风控/结果太少时启用的备用后端：不烧额度，代价只是多几秒。 */
const DEFAULT_FALLBACK_BACKENDS = "duckduckgo";

/**
 * 读取 SEARCH_BACKENDS（逗号分隔），默认 baidu + bing + so360。
 * Firecrawl 不再因为“配了 key”就无条件并跑——是并行还是按需补充，由 FIRECRAWL_SEARCH_MODE 决定，
 * 避免不管题目难不难都先烧一次额度。
 */
export function enabledBackends(): Backend[] {
  const names = (process.env.SEARCH_BACKENDS ?? DEFAULT_BACKENDS)
    .split(",")
    .map((name) => name.trim().toLowerCase())
    .filter((name) => name.length > 0);

  const picked = names
    .map((name) => LOCAL_BACKENDS[name] ?? (name === "firecrawl" ? firecrawl : undefined))
    .filter((backend): backend is Backend => backend !== undefined);

  return picked.length > 0 ? picked : [baidu, bing, so360];
}

/**
 * 备用后端：主后端被验证码按住时的第二条路。
 * 只挑没跑过的后端，避免把同一批被风控的源再打一遍。
 */
export function fallbackBackends(used: readonly string[]): Backend[] {
  const names = (process.env.SEARCH_FALLBACK_BACKENDS ?? DEFAULT_FALLBACK_BACKENDS)
    .split(",")
    .map((name) => name.trim().toLowerCase())
    .filter((name) => name.length > 0 && name !== "firecrawl" && !used.includes(name))
    // 已被熔断的后端不再当备用：备用通道的意义是“换一条路”，不是再撞一次墙
    .filter((name) => blockedReason(name) === null);

  return names
    .map((name) => LOCAL_BACKENDS[name])
    .filter((backend): backend is Backend => backend !== undefined);
}

/** 生效的检索模式：没 key / 关掉了 → off；显式列了 firecrawl → 并行；否则按需补一次。 */
export function searchMode(backends: readonly Backend[] = enabledBackends()): "off" | "on_demand" | "parallel" {
  if (!hasFirecrawl()) return "off";
  const mode = firecrawlMode();
  if (mode === "off") return "off";
  if (mode === "parallel" || backends.some((backend) => backend.name === "firecrawl")) return "parallel";
  return "on_demand";
}

/**
 * 查询变体：原句 + 去掉疑问/客套词后的关键词串。
 * 这里只做与题目内容无关的机械处理：中文问法常带“截止到…、一共、是多少”，直接搜会稀释关键词，
 * 去掉这些词是为了让检索词更“干净”。
 *
 * 注意：这里**不按题型追加**“公告 pdf”“是谁 出处”“个人资料”这类补词。
 * 补什么、换什么角度，是模型看完结果后的判断，代码不该替它决定。
 */
export function variantQueries(query: string): string[] {
  const base = query.trim();
  const list = [base];
  const stripped = base
    .replace(/(截止到?|截至|请问|帮我|帮忙|查一下|查询一下|告诉我|我想知道|一共|总共|大概)/g, " ")
    .replace(/[？?！!。，,、\s]+/g, " ")
    .trim();
  if (stripped.length >= 4 && stripped !== base) list.push(stripped);
  return list.slice(0, 2);
}

/** 榜单/名单类对象词：题目点到这些词时，答案通常在“一张排名截图”里。 */
const LIST_WORD = /互动榜|粉丝榜|榜单|排行榜|排名榜|获奖名单|名单|排行|排名|TOP\s*\d+/i;

/**
 * 榜单/名单题的「转载站」检索式。
 *
 * 起因：这类题的原始证据是微博里的一张榜单截图，而微博原站对机房 IP 一律风控
 * （移动 API 432、首页 302），榜单截图却在 sina.cn 这类转载站被整张搬了过来，
 * 正文和配图都能直接抓。所以在“榜单/名单 + 年月（或微博这类站内载体）”这种题形上，
 * 额外补一条带 site: 限定的检索式，命中率比在原站硬撞高得多。
 *
 * 这里只做字形拼接（实体名 + 月 + 榜单类词），不写死任何账号、URL 或答案；
 * 拼不出实体名（题面没用「」/“”/ @ 点名）时返回 null，让模型按原路径走。
 */
interface MirrorParts {
  /** 题面点名的账号/品牌。 */
  readonly entity: string;
  /** 榜单所属月份；题面没写月份时为 null。 */
  readonly month: number | null;
  readonly listWord: string;
}

/** 从题面抽出“实体名 + 月份 + 榜单类词”，抽不出就返回 null。 */
function mirrorParts(query: string): MirrorParts | null {
  const text = query.replace(/\s+/g, " ").trim();
  // 已经是带 site: 限定的检索式，不必再补一条同样限定的
  if (/\bsite:/i.test(text)) return null;
  if (!LIST_WORD.test(text)) return null;
  const month = text.match(/(\d{1,2})\s*月/);
  // 至少要有“月份”或“微博/超话”这类站内线索，否则转载站未必收录这张图
  if (month === null && !/微博|超话|weibo\.com/i.test(text)) return null;

  const quoted = text.match(/[「“"]([^」”"]{2,20})[」”"]/);
  const handle = text.match(/@([^\s，。、）)]{2,20})/);
  // 题面没加引号时（“BILE比乐宠食 2026年9月 粉丝互动榜”），取月份之前的那一段，
  // 再去掉“微博/博主/公布的/粉丝/榜单”这类通用词，剩下的就是账号或品牌名。
  const head = text.split(/(?:\d{4}\s*年)?\s*\d{1,2}\s*月/)[0] ?? text;
  const fromHead = head
    .replace(/微博|博主|账号|官方|公布|发布|粉丝|互动|超话|榜单|排行榜|排名|榜|中|的|在/g, " ")
    .replace(/[「」“”"'《》【】（）()、，,。；;：:]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  const entity = (quoted?.[1] ?? handle?.[1] ?? fromHead).trim();
  if (entity.length < 2 || entity.length > 20) return null;

  return {
    entity,
    month: month === null ? null : Number(month[1]),
    listWord: LIST_WORD.exec(text)?.[0] ?? "榜单",
  };
}

export function mirrorSiteQuery(query: string): string | null {
  const parts = mirrorParts(query);
  if (parts === null) return null;
  const tail = [parts.month === null ? null : `${parts.month}月`, parts.listWord]
    .filter((item): item is string => item !== null);
  return `site:sina.cn ${[parts.entity, ...tail].join(" ")}`;
}

/**
 * 榜单题的转载站检索式，最多两条。
 *
 * 起因：这类帖子的标题几乎都是「9月互动榜新鲜出炉」「11月粉丝互动榜单公布」这种固定搭配。
 * 裸词检索时，搜索引擎会把“最新一期”和“账号聚合页”排在前面，当期那篇排不进前几条；
 * 把「月 + 榜单类词」整体加引号后，当期详情页就能顶到前三位。
 * 第二条只在题面给了月份时生成，加引号的只是题面自己的词，不含任何写死的标题。
 */
export function mirrorSiteQueries(query: string): string[] {
  const parts = mirrorParts(query);
  const base = mirrorSiteQuery(query);
  if (parts === null || base === null) return [];
  const list = [base];
  if (parts.month !== null) list.push(`site:sina.cn ${parts.entity} "${parts.month}月${parts.listWord}"`);
  return list;
}

/** 转载页排序：详情页在前，账号聚合页（/media/…、/u/…）在后——聚合页只有帖子链接和头像，没有榜单图。 */
function mirrorRank(url: string): number {
  return /\/media\/|\/u\/|profile|\/user\/|\/search|\/tags?\//i.test(url) ? 2 : 1;
}

/** 转载站命中 → 单独一列直链（去重、详情页优先、最多 6 条）。 */
function mirrorHitsOf(citations: readonly Citation[]): SearchHit[] {
  const seen = new Set<string>();
  const items: SearchHit[] = [];
  for (const citation of citations) {
    const key = urlKey(citation.url);
    if (seen.has(key)) continue;
    seen.add(key);
    items.push({ ...citation, score: 0, backends: ["firecrawl"] });
  }
  return items.sort((a, b) => mirrorRank(a.url) - mirrorRank(b.url)).slice(0, 6);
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

/**
 * 词条/百科/问答/聚合入口：页面主体是“关于这个词的摘要”，正文薄、时效差。
 * 不丢弃（有些题答案就写在词条或问答里），只压低排序，让单篇报道先上桌。
 * 另一个原因来自实测：这类站点常拒绝匿名抓取，词条页回几百字壳，
 * 模型按原顺序一条条点过去，一次正文都读不到。
 */
const REFERENCE_ENTRY = /(\/item\/|\/wiki\/|\/lemma\/|\/baike\/|\/question\/|\/answer\/|\/zhidao\/|\/wenda\/|\/tag\/)/i;

/** 单篇正文形态：年月日目录、长编号、article/news/detail 段——通常就是一篇可当证据的文章。 */
const ARTICLE_DETAIL = /(\/(?:19|20)\d{2}\/|\/\d{6,}|\/(?:article|news|content|detail|post|info)\/)/i;

/** 站内搜索页：只有一堆链接、没有正文，抓下来纯浪费一次调用。 */
function isSiteSearchUrl(url: string): boolean {
  return /(\/search|\/titlesearch|\/so\?|\/s\?|[?&](q|query|keyword|kw|wd)=)/i.test(url);
}

/**
 * 栏目列表页 / 分页：这类页面本身可能就是证据
 * （数某时间段的通知条数时，答案就在列表页上），所以不丢弃，只降权，
 * 让正文页排在前面，模型需要时还能看到栏目入口。
 */
function isColumnListingUrl(url: string): boolean {
  return /(\/list(?:[/?#]|$)|list\.(?:htm|html|jsp|php)|[?&]page=\d+|\/page\/\d+|\/index\.(?:htm|html))/i.test(url);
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
      // 词面覆盖：命中的题干词越多，越可能是真正的目标页。
      // 中文查询里 Bing 常把“盛胜利”退回成“盛（汉字）”“盛姓”这类单字词条，
      // 而 360 给的「盛胜利_360百科」词面覆盖更高——这一步就是把后者顶上来。
      if (tokens.length > 0) {
        const text = `${item.title} ${item.snippet ?? ""}`.toLowerCase();
        const matched = tokens.filter((token) => text.includes(token.toLowerCase())).length;
        score += (matched / tokens.length) * 0.05;
        // 两个词以上却只命中一个，基本是同音字/单字擦边结果
        if (tokens.length >= 2 && matched <= 1) score *= 0.5;
      }
      // 字典站给不了事实答案；站点首页里通常也没有具体数据
      if (DICTIONARY_HOSTS.test(item.url)) score *= 0.3;
      // 栏目列表页保留但降权：正文页优先，需要数条数时模型仍能拿到栏目入口
      if (isColumnListingUrl(item.url)) score *= 0.6;
      try {
        const path = new URL(item.url).pathname;
        // 词条/问答/聚合入口：降权但不丢，让单篇报道先上桌
        if (REFERENCE_ENTRY.test(path)) score *= 0.75;
        // 单篇正文形态：带年月日目录、长编号、article/news/detail 段
        else if (ARTICLE_DETAIL.test(path)) score *= 1.15;
        if (path.replace(/\/+$/, "") === "") score *= 0.7;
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
    // 过滤搜索引擎自身的跳转壳与站内搜索页
    .filter((item) => {
      try {
        const parsed = new URL(item.url);
        const host = parsed.hostname.replace(/^www\./, "");
        // 搜索引擎的跳转壳一律丢弃：360 的 so.com/link?m= 是加密跳转（服务端会落到 hao.360.com），
        // bing 的 /link 也常带 cookie 校验。抓不到真页面的链接留在结果里，
        // 只会让模型把有限预算反复撞在同一堵墙上（web_fetch 那边本来就是直接拒绝）。
        if (host === "bing.com" || host === "so.com") return false;
        // 搜索引擎自己的跳转壳（Google 的 /goto、/url，DDG 的 /l），抓不到真页面
        if (/(^|\.)google\.[a-z.]+$/.test(host) || /(^|\.)googleusercontent\.com$/.test(host)) return false;
        if (host === "duckduckgo.com" && parsed.pathname.startsWith("/l")) return false;
        // 站内搜索页没有正文；栏目列表页保留（见 isColumnListingUrl 的降权）
        return !isSiteSearchUrl(item.url);
      } catch {
        return false;
      }
    })
    .sort((a, b) => b.score - a.score);

  const relevant = scored.filter((hit) => isRelevant(hit, tokens));
  // 相关结果少的时候也不要整盘换成擦边结果：把相关的排在最前，剩下的当补充。
  // 以前“不足 3 条就退回完整列表”，结果「盛（汉字）_百度百科」这类页面排在第一，
  // 模型照着它去抓，一条正文都没读到。
  if (relevant.length === 0) return scored.slice(0, limit);
  const rest = scored.filter((hit) => !relevant.includes(hit));
  return [...relevant, ...rest].slice(0, limit);
}

interface CacheEntry {
  readonly at: number;
  readonly report: SearchReport;
}

const cache = new Map<string, CacheEntry>();
const CACHE_TTL_MS = 120_000;

/**
 * Firecrawl 按次计费，“相关性低就补一次”的触发面比原来宽，必须给个上限：
 * 一道题里补太多次，额度会被同一题吃光。
 */
const SPREAD_MAX = Number(process.env.FIRECRAWL_SPREAD_MAX ?? 4);
let spreadUsed = 0;

function spreadBudgetLeft(): boolean {
  const cap = Number.isFinite(SPREAD_MAX) && SPREAD_MAX > 0 ? Math.trunc(SPREAD_MAX) : 4;
  return spreadUsed < cap;
}

function noteSpreadUsed(): void {
  spreadUsed += 1;
}

export interface MultiSearchOptions {
  readonly limit?: number;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
  readonly useCache?: boolean;
}

/** 相关度门槛：前几条结果对题干关键词的覆盖率低于这个值，就认为“条数够、内容不对”。 */
const MIN_COVERAGE = 0.45;
/** 覆盖率只看前几条，够用且不受长尾噪声影响。 */
const COVERAGE_SAMPLE = 5;
/** 覆盖率统计最多用几个关键词，避免超长题干把分母拉爆。 */
const COVERAGE_TOKENS = 14;

/**
 * 关键词覆盖率：题干里的关键词有多少在前几条结果的标题/摘要里出现过。
 * 存在的意义是识别“返回了 10 条、但全是品牌首页/百科”的情况——
 * 这类结果条数够、却不是题目要的那篇文章，只数条数会漏掉。
 */
export function keywordCoverage(hits: readonly SearchHit[], query: string): number {
  const tokens = queryTokens(query).slice(0, COVERAGE_TOKENS);
  if (tokens.length < 3) return 1;
  if (hits.length === 0) return 0;
  const text = hits
    .slice(0, COVERAGE_SAMPLE)
    .map((hit) => `${hit.title} ${hit.snippet ?? ""}`)
    .join(" ")
    .toLowerCase();
  const matched = tokens.filter((token) => text.includes(token.toLowerCase())).length;
  return matched / tokens.length;
}

/**
 * 本地结果够不够用？不够才值得花一次 Firecrawl 额度。
 * 除了“条数太少/后端全挂”，还要看“条数够但对不上题干”——
 * 机房 IP 下 bing 经常把长尾问题退化成品牌页（Anthropic 官网、百科），
 * 十条都不含题目要的那篇文章，此时靠换词是换不出来的，必须换索引源。
 */
function needsSupplement(
  localHits: number,
  fused: readonly SearchHit[],
  reports: ReadonlyMap<string, { readonly ok: boolean }>,
  query: string,
): boolean {
  if (localHits === 0) return true;
  if (reports.size > 0 && [...reports.values()].every((item) => !item.ok)) return true;
  if (fused.length < 3) return true;
  return keywordCoverage(fused, query) < MIN_COVERAGE;
}

/** 把外部（工具级 deadline）信号转发到本次检索自己的 controller 上。 */
function linkAbort(controller: AbortController, external?: AbortSignal): AbortSignal {
  if (external !== undefined) {
    if (external.aborted) controller.abort();
    else external.addEventListener("abort", () => controller.abort(), { once: true });
  }
  return controller.signal;
}

/**
 * 等一批请求，但最多等 capMs。
 * 到点后调用 onExpire（中止剩下的请求），把已经回来的结果原样返回，
 * 未回来/被中止的不出现在结果里——它们既不算成功也不算失败。
 */
async function settleWithSoftCap(
  tasks: readonly Promise<WaveResult>[],
  capMs: number,
  onExpire: () => void,
): Promise<WaveResult[]> {
  if (tasks.length === 0) return [];
  const outcomes: (WaveResult | undefined)[] = new Array<WaveResult | undefined>(tasks.length).fill(undefined);
  const trackers = tasks.map((task, index) => task.then((value) => { outcomes[index] = value; }));

  let timer: ReturnType<typeof setTimeout> | undefined;
  const cap = new Promise<void>((resolve) => {
    timer = setTimeout(() => {
      onExpire();
      resolve();
    }, capMs);
  });

  await Promise.race([Promise.all(trackers), cap]);
  if (timer !== undefined) clearTimeout(timer);
  // 被中止的请求还需要一小会儿把 catch 回调跑完，结果才齐
  await Promise.allSettled(trackers);
  return outcomes.filter((item): item is WaveResult => item !== undefined);
}

/** 多后端并行检索 + 融合；Firecrawl 按 FIRECRAWL_SEARCH_MODE 决定是否参与。 */
export async function multiSearch(query: string, options: MultiSearchOptions = {}): Promise<SearchReport> {
  const limit = options.limit ?? 8;
  const timeoutMs = options.timeoutMs ?? SEARCH_TIMEOUT_MS;
  const queries = variantQueries(query);
  const configured = enabledBackends();
  // 熔断过的后端这次不跑：既不浪费时间等超时，也免得把风控打得更死
  const backends = configured.filter((backend) => blockedReason(backend.name) === null);
  const mode = searchMode(configured);
  const cacheKey = `${queries.join("|")}::${limit}::${backends.map((backend) => backend.name).join(",")}::${mode}`;

  if (options.useCache !== false) {
    const cached = cache.get(cacheKey);
    if (cached !== undefined && Date.now() - cached.at < CACHE_TTL_MS) {
      log(dim("  [search] 命中缓存"));
      return cached.report;
    }
  }

  const tasks: Promise<WaveResult>[] = [];
  /**
   * 软截止：一次检索是“所有后端都回来才算完”，而百度遇到风控页经常要 9s，
   * 整次检索就被最慢的那个后端拖住——单题只有 30 多秒，这几乎等于少做一轮取证。
   * 所以给它一个软上限：到点就用已经回来的结果融合，剩下的请求直接中止、且不计入熔断账本。
   */
  const softCapMs = Math.max(3_000, Math.min(timeoutMs, 6_000));
  const softCtl = new AbortController();
  const linkedSignal = linkAbort(softCtl, options.signal);
  let softExpired = false;

  for (const backend of backends) {
    for (const [index, variant] of queries.entries()) {
      if (backend.onlyPrimaryVariant === true && index > 0) continue;
      const startedAt = Date.now();
      tasks.push(
        backend.run(variant, 10, timeoutMs, linkedSignal)
          .then((hits) => ({ backend, hits, ms: Date.now() - startedAt }))
          .catch((error: unknown) => ({
            backend,
            hits: [] as Citation[],
            ms: Date.now() - startedAt,
            error: error instanceof Error ? error.message : String(error),
            // 软截止掐掉的请求不是“后端坏了”，不能记进熔断
            soft: softExpired,
          })),
      );
    }
  }

  const settled = await settleWithSoftCap(tasks, softCapMs, () => {
    softExpired = true;
    softCtl.abort();
    log(dim(`  [search] 软截止 ${softCapMs}ms：最慢的后端先不等了`));
  });

  const contributions: { backend: string; weight: number; hits: readonly Citation[] }[] = [];
  const reports = new Map<string, { ok: boolean; count: number; ms: number; error?: string }>();

  for (const item of settled) {
    // 被软截止掐断的请求既不进贡献池也不进熔断账本：它只是“慢”，不是“坏”
    if (item.soft === true && item.hits.length === 0) continue;
    contributions.push({ backend: item.backend.name, weight: item.backend.weight, hits: item.hits });
    const previous = reports.get(item.backend.name);
    reports.set(item.backend.name, {
      ok: (previous?.ok ?? false) || item.error === undefined,
      count: (previous?.count ?? 0) + item.hits.length,
      ms: Math.max(previous?.ms ?? 0, item.ms),
      error: item.error ?? previous?.error,
    });
  }

  // 记录每个后端这次的结果：连续失败（风控/超时/0 结果）累计两次就熔断，后续检索不再选它
  for (const [name, value] of reports) noteBackendOutcome(name, value.ok ? undefined : value.error);
  // 因熔断被跳过的后端也写进报告：模型要能看出“这次没结果是因为通道被封”，而不是“网上没有”
  for (const backend of configured) {
    const reason = blockedReason(backend.name);
    if (reason !== null && !reports.has(backend.name)) {
      reports.set(backend.name, { ok: false, count: 0, ms: 0, error: reason });
    }
  }

  // 榜单/名单题：原站（微博）对机房 IP 风控，转载页的正文 + 榜单截图才是能读的证据。
  // 只对 Firecrawl 生效、只在这种题形上触发，普通题不多花额度。
  const mirrorQueries = mirrorSiteQueries(query);
  let mirror: SearchHit[] = [];
  if (mirrorQueries.length > 0 && hasFirecrawl() && firecrawlMode() !== "off" && spreadBudgetLeft()) {
    const collected: Citation[] = [];
    for (const variant of mirrorQueries) {
      if (!spreadBudgetLeft()) break;
      const startedAt = Date.now();
      const extra = await firecrawlSearch(variant, Math.max(limit, 8), Math.min(timeoutMs, 12_000));
      noteSpreadUsed();
      const ms = Date.now() - startedAt;
      const citations = extra.ok ? firecrawlCitations(extra.hits) : [];
      if (citations.length === 0) continue;
      log(dim(`  [search] 转载站补路 ${citations.length} 条 · ${variant} · ${ms}ms`));
      collected.push(...citations);
      contributions.push({ backend: "firecrawl", weight: FIRECRAWL_WEIGHT, hits: citations });
      const previous = reports.get("firecrawl");
      reports.set("firecrawl", {
        ok: true,
        count: (previous?.count ?? 0) + citations.length,
        ms: Math.max(previous?.ms ?? 0, ms),
      });
    }
    // 直链单独留一份：融合排序会被百度/Bing 的跳转链挤占，不能靠它保证当期转载页排在前面
    mirror = mirrorHitsOf(collected);
  }

  let hits = fuse(contributions, limit, query);

  // 一级兜底：主后端全被风控、或者结果太少时，换备用后端再跑一轮（本地后端，不烧 Firecrawl 额度）。
  // 只有真的“不行”才触发，正常题目不会多花这几秒。
  const allPrimaryFailed = reports.size > 0 && [...reports.values()].every((item) => !item.ok);
  if (allPrimaryFailed || hits.length < 3) {
    const backups = fallbackBackends(configured.map((backend) => backend.name));
    if (backups.length > 0) {
      const backupTimeout = Math.max(4_000, Math.min(timeoutMs, 7_000));
      const settledBackups = await Promise.all(
        backups.flatMap((backend) => queries.map(async (variant): Promise<WaveResult> => {
          const startedAt = Date.now();
          try {
            const list = await backend.run(variant, 10, backupTimeout, options.signal);
            return { backend, hits: list, ms: Date.now() - startedAt };
          } catch (error: unknown) {
            return {
              backend,
              hits: [],
              ms: Date.now() - startedAt,
              error: error instanceof Error ? error.message : String(error),
            };
          }
        })),
      );
      for (const item of settledBackups) {
        contributions.push({ backend: item.backend.name, weight: item.backend.weight, hits: item.hits });
        const previous = reports.get(item.backend.name);
        reports.set(item.backend.name, {
          ok: (previous?.ok ?? false) || item.error === undefined,
          count: (previous?.count ?? 0) + item.hits.length,
          ms: Math.max(previous?.ms ?? 0, item.ms),
          error: item.error ?? previous?.error,
        });
      }
      const after = fuse(contributions, limit, query);
      if (after.length > 0) hits = after;
      // 备用后端的结果同样要进熔断账本：被打住的备用通道不该在下次检索里再撞一遍
      for (const backend of backups) {
        const stats = reports.get(backend.name);
        if (stats !== undefined) noteBackendOutcome(backend.name, stats.ok ? undefined : stats.error);
      }
      log(dim(`  [search] 主后端不给力，备用后端 ${backups.map((item) => item.name).join("/")} 补到 ${after.length} 条`));
    }
  }

  // 二级兜底：on_demand 模式下本地后端仍没给出像样的结果时，才向 Firecrawl 补一次。
  // 这里不预取、不批量补，也不在失败后重试——额度要留给真正需要的题。
  if (mode === "on_demand") {
    const localHits = contributions.reduce((sum, item) => sum + item.hits.length, 0);
    if (needsSupplement(localHits, hits, reports, query) && spreadBudgetLeft()) {
      const startedAt = Date.now();
      const extra = await firecrawlSearch(queries[0], Math.max(limit, 8), Math.min(timeoutMs, 12_000));
      noteSpreadUsed();
      const ms = Date.now() - startedAt;
      const citations = extra.ok ? firecrawlCitations(extra.hits) : [];
      if (citations.length > 0) {
        log(dim(`  [search] 本地结果不足，Firecrawl 补 ${citations.length} 条 · ${ms}ms`));
        contributions.push({ backend: "firecrawl", weight: FIRECRAWL_WEIGHT, hits: citations });
        reports.set("firecrawl", { ok: true, count: citations.length, ms });
        hits = fuse(contributions, limit, query);
      } else {
        reports.set("firecrawl", { ok: false, count: 0, ms, error: extra.error ?? "无结果" });
      }
    }
  }

  const report: SearchReport = {
    query,
    // 转载站那几条检索式也列出来：模型能看出“这一轮多了条站内转载路”，不会把它当成自己没搜过的结果
    queries: [...queries, ...mirrorQueries],
    hits,
    backends: [...reports.entries()].map(([name, value]) => ({ name, ...value })),
    coverage: keywordCoverage(hits, query),
    ...(mirror.length > 0 ? { mirror } : {}),
  };

  if (cache.size > 50) cache.clear();
  // 空结果不进缓存：否则同一题里后续检索会一直拿到“那次全网都不行”的旧报告
  if (hits.length > 0) cache.set(cacheKey, { at: Date.now(), report });

  return report;
}

/** 后端状态的一行摘要，便于 CLI / trace 复盘。 */
export function describeBackends(report: SearchReport): string {
  return report.backends
    .map((item) => (item.ok ? `${item.name} ${item.count} 条/${item.ms}ms` : `${item.name} 失败(${item.error ?? "unknown"})`))
    .join(" · ");
}

/** 检索全砸了时给模型的换路建议：重点是“换一条路”，不是“再搜一遍同一句”。 */
const NO_RESULT_ADVICE = [
  "换路建议（不要重复同一个检索词）：",
  "① 用 site:域名 限定到机构官网/期刊/学校；",
  "② 直接抓该站的通知公告栏目、栏目分页或站内检索页；",
  "③ 换英文关键词或机构英文名再检索；",
  "④ 论文/期刊类问题可直接抓 Crossref（api.crossref.org/works?query.bibliographic=…）或 OpenAlex（api.openalex.org/works?search=…）的 JSON；",
  "⑤ 抖音/知乎/公众号这类平台内容，改用第三方汇总文章或百科。",
].join("\n");

/** 所有本地搜索引擎都被验证码/风控按住时的说明：让模型别再换词，直接换通道。 */
const ALL_BLOCKED_ADVICE = [
  "所有本地搜索引擎都被验证码/风控拦截（后端状态见上），再换检索词大概率还是同一道墙。",
  "现在请改为“直接抓取”模式：",
  "① 抓你已经知道的页面（官网栏目页、机构通知页、百科词条、新闻正文）；",
  "② 抓搜索引擎结果页或第三方阅读器代理（如 https://r.jina.ai/原链接）；",
  "③ 平台内容（知乎/抖音/小红书）直接找转载、汇总文章或百科；",
  "④ 已经有两三个可靠页面时，直接据此作答，不要继续耗检索额度。",
].join("\n");

/** 转载站直链单列一段：这些链接不经搜索引擎跳转，正文和榜单截图都在这儿。 */
function renderMirror(report: SearchReport): string {
  const mirror = report.mirror;
  if (mirror === undefined || mirror.length === 0) return "";
  return [
    "站内转载直链（原站被风控时的替代入口，榜单截图/正文就在这些页里）：",
    "先抓这几条，不要去抓上面列表里的搜索跳转链（xxx/link?url=…、xxx/ck/a…），跳转链大多落到百科/投诉页或直接 404。",
    ...mirror.map((hit, index) => `M${index + 1}. ${hit.title}\n    ${hit.url}`),
  ].join("\n");
}

/** 把融合结果渲染成给模型看的文本。 */
export function renderHits(report: SearchReport): string {
  const mirrorBlock = renderMirror(report);
  if (report.hits.length === 0) {
    const allFailed = report.backends.length > 0 && report.backends.every((item) => !item.ok);
    return [
      `检索式「${report.query}」没有返回结果（后端状态：${describeBackends(report)}）。`,
      ...(mirrorBlock.length > 0 ? ["", mirrorBlock] : []),
      allFailed ? ALL_BLOCKED_ADVICE : NO_RESULT_ADVICE,
    ].join("\n");
  }

  const degenerate = isDegenerateClusters(report.hits, report.query);
  // 退化簇与门面簇互斥：前者是“词一个都没命中”，后者是“词命中了但落点全是门面页”
  const entityHome = !degenerate && isEntityHomeClusters(report.hits, report.query);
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
    ...(mirrorBlock.length > 0 ? [mirrorBlock, ""] : []),
    lines.join("\n\n"),
    "",
    "摘要用法：标题/摘要里出现的完整日期（年月日）、带单位的精确数值就是页面原文片段，可以直接当答案用；",
    "只有残缺值（约/多所/近期/2017年这类）或与题干里的对象对不上时，才需要打开正文页核对。",
    ...(degenerate
      ? ["", DEGENERATE_ADVICE]
      : entityHome
        ? ["", entityHomeAdvice(report.hits, report.query)]
        : report.coverage < MIN_COVERAGE ? ["", lowCoverageAdvice(report.coverage)] : []),
  ].join("\n");
}

/**
 * 检索结果“退化成一簇单字词条”的检测。
 *
 * 实测（机房 IP + cn.bing.com）：检索「赵丽颖 红果 纠纷 进展」「王武帝 知乎 获赞」这类
 * 以人名/称谓开头的检索式，返回的十条全是「赵（汉语汉字）_百度百科」「汉典」「赵姓」——
 * 引擎把主体拆成了单个汉字，结果与题目毫无关系；而「红果短剧 最热」「minimax 上市 开支」
 * 这种不以单字姓氏开头的检索式又完全正常。
 * 判定只用“检索词里的词有没有出现在结果里”，不看站点、不认题目：
 * 两字以上的中文词一个都没命中，就是退化簇，抓这些链接纯属浪费预算。
 */
export function isDegenerateClusters(hits: readonly SearchHit[], query: string): boolean {
  if (hits.length < 3) return false;
  const tokens = queryTokens(query).filter((token) => /[\u4e00-\u9fa5]/.test(token));
  if (tokens.length < 2) return false;
  const text = hits.map((hit) => `${hit.title} ${hit.snippet ?? ""}`).join(" ").toLowerCase();
  const matched = tokens.filter((token) => text.includes(token.toLowerCase())).length;
  return matched === 0;
}

/** 退化簇的说明：这时的正确动作是改检索式，不是抓这些链接。 */
const DEGENERATE_ADVICE = [
  "检索退化提示：这批结果里，检索词中的词一个都没出现在标题/摘要里——",
  "引擎把检索式拆成了单字词条（「赵」「王」这类汉字/姓氏页），这些链接与本条题目无关，不要抓。",
  "改法（换个写法再搜一次，不要重复同一句）：",
  "① 把真正的对象放在最前面，别让检索式以单字姓氏开头（如「红果短剧 赵丽颖 纠纷」）；",
  "② 给对象加英文双引号，逼引擎按整串匹配（\"赵丽颖\" \"红果\"）；",
  "③ 换用更具体的机构/栏目名（公司全名、平台全名、栏目名）。",
].join("\n");

/**
 * 门面页形态：站点根、一级栏目、应用商店/下载页。
 * 这类页面没有可当证据的正文——抓下来只会读到“官方版下载”“某某官网首页”。
 */
export function isFacadeUrl(url: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  const host = parsed.hostname.replace(/^www\./, "");
  const path = parsed.pathname.replace(/\/+$/, "");
  // 应用商店/下载站的详情页：整页是版本号、截图和“立即下载”，从来没有正文
  if (/^(\/app|\/apps|\/download|\/store|\/soft|\/android|\/ios)(\/|$)/i.test(path)) return true;
  if (/(^|\.)(apps\.apple\.com|play\.google\.com|appgallery\.huawei\.com|app\.mi\.com)$/.test(host)) return true;
  if (/\/(appstore|app-detail|appdetail)\//i.test(path)) return true;
  /**
   * 商店的详情地址（apps.microsoft.com/detail/xxx 这类）：`/detail/` 本来是正文形态，
   * 但挂在 apps./play./store. 这类商店子域下时，它就是“下载页”。不单列这一条，
   * 它会被正文守卫当成正文页，把整批门面簇的判定拦掉（实测红果那道题就是这样漏掉的）。
   */
  if (/^(apps|play|store|market)\./i.test(host) && /\/(detail|details)\//i.test(path)) return true;
  const segments = path.split("/").filter((segment) => segment.length > 0);
  // 站点根
  if (segments.length === 0) return true;
  /**
   * 一级栏目（/news、/channel/1 之外的单段路径）：只有“很短的一段、且不是长编号/静态页”
   * 才算门面页。/item/%E8%B5%B5… 这类词条地址段很长（编码后十几个字符），仍按内容页对待。
   */
  if (segments.length === 1 && segments[0].length < 8 && !/\d{4,}/.test(path) && !/\.(?:s?html?|php|jsp|aspx?)$/i.test(path)) {
    return true;
  }
  return false;
}

/**
 * “实体主页簇”检测：条数够、检索词也命中了，但地址形态全是主体自己的门面页。
 *
 * 与退化簇的分工：退化簇是“一个检索词都没命中”（引擎把主体拆成了单字词条）；
 * 这里是“词命中了，可命中的是主体自己的门面”——实测检索「红果短剧 赵丽颖 纠纷」
 * 与「红果短剧 最热」，bing 回的十条几乎全是红果官网首页和各大应用商店详情页，
 * 一条报道都没有。抓这些页只会读到“官方版下载”“官网首页”，两次抓取就烧完了抓取预算。
 *
 * 判据只看地址形态与词面命中，不认站点、不认题目：论“这批链接里还有没有正文页”，
 * 有正文形态（年月日目录/长编号/article 段）就一律不判。
 */
export function isEntityHomeClusters(hits: readonly SearchHit[], query: string): boolean {
  if (hits.length < 3) return false;
  const tokens = queryTokens(query).filter((token) => /[\u4e00-\u9fa5]/.test(token) || /^[a-z]{3,}$/i.test(token));
  if (tokens.length < 2) return false;
  const text = hits.map((hit) => `${hit.title} ${hit.snippet ?? ""}`).join(" ").toLowerCase();
  // 一个词都没命中：那是退化簇，交给另一条判据，别在这里重复报
  if (tokens.filter((token) => text.includes(token.toLowerCase())).length === 0) return false;
  const top = hits.slice(0, 5);
  /**
   * 只要还有一条“像正文页、又不是门面页”的链接，就不能说“整批都是门面”，
   * 否则会把该抓的那篇也一起劝退。两个判据必须一起看：商店的 /detail/ 地址
   * 同时长得像正文页和下载页，单看正文形态会把整批判定拦掉。
   */
  if (top.some((hit) => {
    if (isFacadeUrl(hit.url)) return false;
    try {
      return ARTICLE_DETAIL.test(new URL(hit.url).pathname);
    } catch {
      return false;
    }
  })) return false;
  const facade = top.filter((hit) => isFacadeUrl(hit.url)).length;
  return facade >= Math.max(2, Math.ceil(top.length * 0.6));
}

/**
 * 门面簇的换路建议：这次的重点是“换落点”，不是换同义词。
 * 主体是产品/品牌时，搜索结果天然被官网与下载页占满，事件类正文只写在第三方报道里。
 */
export function entityHomeAdvice(hits: readonly SearchHit[], query: string): string {
  const hosts = new Map<string, number>();
  for (const hit of hits.slice(0, 5)) {
    const host = hostOf(hit.url);
    if (host === null || host.length === 0) continue;
    hosts.set(host, (hosts.get(host) ?? 0) + 1);
  }
  const topHost = [...hosts.entries()].sort((left, right) => right[1] - left[1])[0]?.[0] ?? "";
  /**
   * 取词按“原检索式的词”来，不用 queryTokens：后者对中文只产二元切片，
   * 拿来拼 site: 检索式会变成「红果 果短 短剧」——同一个词查三遍、还多两个噪声词。
   * 这里按空白与标点切出整词，丢掉停用词，被更长的词包含的也丢掉。
   */
  const segWords = query
    .split(/[\s,，、;；:：/|()+（）"'“”‘’《》【】[\]]+/)
    .map((word) => word.trim())
    .filter((word) => word.length >= 2 && word.length <= 12 && !STOPWORDS.has(word));
  const words: string[] = [];
  for (const word of segWords) {
    if (words.includes(word)) continue;
    if (words.some((chosen) => chosen.includes(word))) continue;
    // 新的词把已选词包含住了：用它替换掉短的那个
    for (let index = words.length - 1; index >= 0; index -= 1) {
      if (word.includes(words[index])) words.splice(index, 1);
    }
    words.push(word);
    if (words.length >= 3) break;
  }
  // 检索式是一整串没有空白的汉字（模型偶尔这么写）：退回二元切片，至少给出可用的关键词
  if (words.length === 0) {
    words.push(...queryTokens(query).filter((token) => /[\u4e00-\u9fa5]{2}/.test(token)).slice(0, 2));
  }
  const siteQuery = topHost.length > 0 ? `site:${topHost} ${words.join(" ")}`.trim() : "";
  return [
    `检索落点提示：这批结果里有 ${hits.slice(0, 5).filter((hit) => isFacadeUrl(hit.url)).length} 条是主体自己的门面页`
      + "（站点首页 / 栏目首页 / 应用商店下载页），这类页面没有可当证据的正文——抓它只会读到“官方版下载”“官网首页”。",
    "改法（换落点，不是换同义词）：",
    "① 检索式加上“事件/动作”词，主体是产品/品牌时尤其要加：起诉、回应、声明、通报、进展、曝光、处罚；",
    "② 用 site: 把范围收到会写正文的站点（新闻站、政府/学校官网、期刊、企业公告页）；",
    ...(siteQuery.length > 0 ? [`   现成的一条：${siteQuery}`] : []),
    "③ 确实只能在该站里找，就抓该站首页，从结果里的「栏目入口」进通知公告/新闻栏目，再按年份挑条目；",
    "④ 单个主体查不到时，改查它的上级（公司全名、平台全名、节目全名）——报道里通常写的是全名。",
  ].join("\n");
}

/**
 * 覆盖率过低时的换路建议。
 * 这时的典型症状是“返回了十条、都是同名品牌页/百科/首页”，说明索引里根本没有题目要的那篇文章，
 * 再在同一个索引里换词是无用功，得换索引源或换语言。
 */
function lowCoverageAdvice(coverage: number): string {
  return [
    `相关性提示：这些结果与题干关键词的重合度只有 ${Math.round(coverage * 100)}%（多数是品牌首页/百科/同名报道），`
      + "大概率不是题目要的那篇文章，别按“最新一篇”挑一篇顶替。",
    "换路建议：",
    "① 把关键概念换成英文（原文常是英文文章/研究博客，中文检索词命中率很低）；",
    "② 用 site: 限定到发布方域名，或直接抓发布方的博客/研究栏目列表页；",
    "③ 官方内容常不在新闻站：公司博客、研究博客、子域（如 xxx.example.com）都要试；",
    "④ 已有多篇二手报道讲了同一件事时，抓其中一篇正文即可，不必非找到官方原文。",
  ].join("\n");
}

export const webSearchTool: ToolDefinition = {
  name: "web_search",
  description: "多搜索引擎（Bing、360 等）并行检索并按 RRF 融合，返回标题、链接、摘要。适合查最新事实、数字、新闻。某个后端被验证码/风控按住时会自动熔断并换备用通道（含 Firecrawl）；如果返回“所有后端都被拦截”，说明这条路暂时走不通，请改为直接抓已知页面（官网栏目页/百科/新闻），不要重复同一个检索词。",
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

    const okBackends = report.backends.filter((backend) => backend.ok).length;
    // usable=false 表示这次检索没换来任何可用结果（全被风控/0 命中），
    // 上层据此退还检索额度，并触发“换来源”的自检提示
    const usable = report.hits.length > 0 && okBackends > 0;
    // 退化簇：条数够、但一条都没命中检索词（引擎把主体拆成了单字词条）。
    // 上层据此退还额度、不登记候选，让模型换写法重搜，而不是去抓这些无关页面。
    const offSubject = isDegenerateClusters(report.hits, query);
    // 门面簇：词命中了，但落点全是首页/应用商店页。上层据此不登记候选、退还额度，
    // 让模型换落点重搜，而不是逐条去抓“官方版下载”页。
    const entityHome = !offSubject && isEntityHomeClusters(report.hits, query);
    // 全部通道都失败：上层可以据此提前切到“直接抓取/材料作答”，不再空耗检索额度
    const allBackendsFailed = report.backends.length > 0 && report.backends.every((backend) => !backend.ok);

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
        mirror: report.mirror?.length ?? 0,
        okBackends,
        usable,
        allBackendsFailed,
        offSubject,
        entityHome,
      },
    };
  },
};