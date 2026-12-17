/**
 * web_fetch：抓取网页并抽正文。
 *
 * 处理链条：
 *   1. 浏览器化请求：真实 UA / Accept-Language / Referer，跟随 302；
 *   2. 编码嗅探：看 Content-Type 与 <meta charset>，GBK/GB2312 统一走 gb18030；
 *   3. 去噪：脚本、样式、导航、页脚、评论、分享、相关推荐一律删掉；
 *   4. 正文打分：在 article / main / 常见正文容器里按「字数 + 段落数」选最优块，
 *      都不理想就退回所有 <p> 拼接（对新闻、公众号文章比较稳）；
 *   5. PDF（财报、公告、年报）走单独的文本抽取通道；
 *   6. 输出标题、落地 URL、发布时间、正文片段，供模型引用。
 */

import * as cheerio from "cheerio";
import type { ToolDefinition } from "../core/types.ts";
import { focusExcerpt } from "../core/excerpt.ts";
import {
  browserHeaders,
  dateFrom,
  decodeBody,
  hostOf,
  normalizeUrl,
  requestBinary,
  requestText,
} from "./http.ts";
import { extractPdfText } from "./pdf.ts";
import { firecrawlMode, firecrawlScrape, hasFirecrawl, markdownToText } from "./firecrawl.ts";

const DEFAULT_TIMEOUT_MS = 8_000;
const DEFAULT_MAX_CHARS = 3_000;

const NOISE_SELECTOR = [
  "script", "style", "noscript", "iframe", "svg", "canvas", "form",
  "nav", "header", "footer", "aside",
  "[class*=comment]", "[id*=comment]", "[class*=share]", "[class*=related]",
  "[class*=recommend]", "[class*=advert]", "[class*=sidebar]", "[class*=footer]",
  // 注意不要写成 [class*=nav]：它会连带匹配 navigation / canvas 里的容器类名，
  // 把整页正文容器一起删掉（quarto、部分博客上正文会直接变成 0 字）
  "[class*=navigation]", "[class*=navbar]", "[class*=breadcrumb]", "[class*=copyright]",
].join(",");

const CANDIDATE_SELECTORS = [
  "article", "main",
  "[class*=article-content]", "[class*=articleContent]", "[class*=artical-content]",
  "[class*=post-content]", "[class*=entry-content]", "[class*=rich_media_content]",
  "[class*=RichText]", "[class*=answer-content]", "[class*=content_body]",
  "#content", "#article", ".content", ".article",
];

const BOILERPLATE = /^(责任编辑|来源[:：]|编辑[:：]|作者[:：]|版权声明|免责声明|上一篇|下一篇|相关阅读|相关推荐|扫码|关注我们|返回顶部|分享到|原标题)/;

/**
 * 已知登录墙/强反爬站点：直接抓只会拿到 403 或空壳，
 * 提前失败并提示换来源，别把时间预算耗在必然失败的一次请求上。
 */
const LOGIN_WALL_HOSTS: readonly RegExp[] = [
  /(^|\.)zhihu\.com$/, /(^|\.)zhuanlan\.zhihu\.com$/,
  /(^|\.)baike\.baidu\.com$/, /(^|\.)zhidao\.baidu\.com$/,
  /(^|\.)weibo\.(com|cn)$/, /(^|\.)xiaohongshu\.com$/,
  /(^|\.)douban\.com$/, /(^|\.)wenku\.baidu\.com$/,
  /(^|\.)wenku\.so\.com$/,
];

function isLoginWall(url: string): boolean {
  try {
    const host = new URL(url).hostname.replace(/^www\./, "");
    return LOGIN_WALL_HOSTS.some((pattern) => pattern.test(host));
  } catch {
    return false;
  }
}

/**
 * 站内搜索页：这些页面只有一堆链接，没有答案，抓下来纯浪费时间和额度，
 * 直接提示模型去抓具体的详情页。
 *
 * 注意：栏目列表页（/list、/page/2）不再拦截——统计条数、列出某时间段全部
 * 通知这类题，答案就在列表页本身，结构抽取会把它整理成“日期 + 标题 + 链接”。
 */
const SEARCH_PAGE_PATTERNS: readonly RegExp[] = [
  /\/search(?:[/?#]|$)/i,
  /\/titlesearch/i,
  /\/so\?/i,
  /\/s\?[^#]*\bq=/i,
  /[?&](?:q|query|keyword|kw|wd|searchword)=/i,
];

/** 列表页里的一条：标题 + 绝对链接 + 容器里的日期（有就带上）。 */
export interface ListItem {
  readonly title: string;
  readonly url: string;
  readonly date: string | null;
}

/** 分页链接：label 是页面上的文字（下一页/尾页/2），url 是绝对地址。 */
export interface PaginationLink {
  readonly label: string;
  readonly url: string;
}

/** 页面自己声明的总数与页数：计数题里这是最硬的线索（“共 16 条”“共 2 页”）。 */
export interface DeclaredTotals {
  readonly total: number | null;
  readonly totalUnit: string | null;
  readonly pages: number | null;
  /** 原文片段，保留给模型核对口径（避免把别的栏目的“共 N 条”当成本栏目）。 */
  readonly sample: string | null;
}

/** 页面结构：列表项、分页线索、文献元数据。用来支撑“数条数/查作者/翻页”这类题。 */
export interface PageStructure {
  readonly items: readonly ListItem[];
  /** 页面上指向栏目的入口（院系首页 → “本科生通知”这类），用来换到真正的列表页。 */
  readonly sections: readonly ListItem[];
  readonly nextPage: string | null;
  readonly pagination: readonly PaginationLink[];
  readonly links: number;
  readonly citationTitle: string | null;
  readonly citationAuthors: readonly string[];
  /** 页面自报的总条数/总页数。 */
  readonly declared: DeclaredTotals;
}

function isSearchPage(url: string): boolean {
  try {
    return SEARCH_PAGE_PATTERNS.some((pattern) => pattern.test(url));
  } catch {
    return false;
  }
}

export interface FetchOutcome {
  readonly ok: boolean;
  readonly url: string;
  readonly finalUrl: string;
  readonly status: number;
  readonly title: string;
  readonly siteName: string | null;
  readonly publishedAt: string | null;
  /** 正文里“报告时间/活动时间/会议时间”这类实际举行时间（与发布时间分开）。 */
  readonly eventDate: string | null;
  readonly text: string;
  readonly chars: number;
  readonly via: "direct" | "firecrawl" | "proxy" | "none";
  /** 页面结构（列表项/分页/文献元数据），列表页与论文页才有内容。 */
  readonly structure?: PageStructure;
  /** 页面内嵌的结构化数据（ld+json / __NEXT_DATA__）里抽出的键值，动态页常靠它给数据。 */
  readonly facts?: readonly string[];
  /** 页面里像图表/截图的图片（按面积与位置排序）。图表题的答案只在图片像素里。 */
  readonly images?: readonly PageImage[];
  /** 页面里指向原始数据文件的链接（.ipynb/.csv/.json）：比读图更可靠的兜底。 */
  readonly dataLinks?: readonly DataLink[];
  readonly error?: string;
}

/** 网页里的一张图片。 */
export interface PageImage {
  readonly url: string;
  readonly alt: string;
  readonly width: number | null;
  readonly height: number | null;
}

/** 网页里指向原始数据的链接。 */
export interface DataLink {
  readonly url: string;
  readonly label: string;
}

export interface FetchOptions {
  readonly timeoutMs?: number;
  readonly maxChars?: number;
  readonly signal?: AbortSignal;
}

/** 抓取单个页面。失败时返回 ok=false 和可读的原因，不抛异常。 */
export async function fetchPage(rawUrl: string, options: FetchOptions = {}): Promise<FetchOutcome> {
  const url = normalizeUrl(rawUrl);
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxChars = options.maxChars ?? DEFAULT_MAX_CHARS;

  if (url === null) {
    return emptyOutcome(rawUrl, "URL 不合法，只支持 http/https");
  }

  if (isLoginWall(url)) {
    // 登录墙站点也先让 Firecrawl 试一次（它带渲染与住宅出口，偶尔能拿到公开可见部分）
    const rescued = await rescue(url, maxChars, options);
    if (rescued !== null) return rescued;
    return emptyOutcome(url, "该站点需要登录才能看内容（匿名访问必被拦），请改用搜索结果摘要或换其他来源站点");
  }

  if (isSearchPage(url)) {
    return emptyOutcome(url, "这是站内搜索页/列表页，里面只有链接没有答案。请改成抓取搜索结果里的具体详情页（公告正文、新闻正文、词条页）。");
  }

  // PDF 走二进制通道 + 文本抽取，否则按 HTML 解析只会得到乱码
  if (/\.pdf(?:$|[?#])/i.test(url)) {
    const pdf = await fetchPdf(url, timeoutMs, options);
    if (pdf !== null) return pdf;
  }

  try {
    let response = await requestBinary(url, {
      timeoutMs,
      signal: options.signal,
      headers: browserHeaders({ Referer: safeOrigin(url) }),
      maxBytes: 6_000_000,
    });

    // 有些站点会拒掉“太像浏览器”的指纹头（Sec-Fetch / chrome 版本号），换个朴素 UA 再试一次
    if (response.status === 403 || response.status === 406 || response.status === 429) {
      const retry = await requestBinary(url, {
        timeoutMs,
        signal: options.signal,
        headers: { "User-Agent": "Mozilla/5.0", "Accept": "*/*", "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8" },
        maxBytes: 6_000_000,
      });
      if (retry.status < 400) response = retry;
    }

    if (response.status >= 400) {
      const hint = response.status === 403 || response.status === 412
        ? "站点拒绝非浏览器请求（可能需要登录 Cookie 或 JS 渲染）"
        : `HTTP ${response.status}`;
      const rescued = await rescue(url, maxChars, options);
      if (rescued !== null) return rescued;
      return {
        ...emptyOutcome(url, hint),
        status: response.status,
        finalUrl: response.finalUrl,
      };
    }

    // 链接没写 .pdf 但服务器返回的是 PDF（港股公告常见）
    if (isPdfPayload(response.contentType, response.buffer)) {
      return await pdfOutcome(url, response.finalUrl, response.status, response.buffer, maxChars);
    }

    const body = decodeBody(response.buffer, response.contentType);
    // 学术/开放数据接口直接返回 JSON（Crossref、OpenAlex）：按结构化字段整理，比抽正文有用得多
    const scholarly = scholarOutcome(url, response.finalUrl, response.status, body, response.contentType, maxChars);
    if (scholarly !== null) return scholarly;

    const extracted = extract(body, response.finalUrl);
    // 栏目列表页的段落正文常常只有一百来字，但列表项才是真正的内容：
    // 只要抽到成规模的列表结构，就不算“正文过短”
    const hasList = extracted.structure.items.length >= 5;
    if (extracted.text.length < 120 && !hasList) {
      const rescued = await rescue(url, maxChars, options);
      // 救援拿的是渲染后的文字，原文里的图片/数据链接不能一起丢掉：
      // 图表题的图往往只在这份 HTML 里能定位到
      if (rescued !== null) return withPageAssets(rescued, extracted.images, extracted.dataLinks);
      return {
        ...emptyOutcome(url, "正文过短，可能是 JS 渲染页或反爬拦截页"),
        status: response.status,
        finalUrl: response.finalUrl,
        images: extracted.images,
      };
    }

    return {
      ok: true,
      url,
      finalUrl: response.finalUrl,
      status: response.status,
      title: extracted.title,
      siteName: hostOf(response.finalUrl),
      publishedAt: extracted.publishedAt,
      eventDate: extracted.eventDate,
      text: truncate(extracted.text, maxChars),
      chars: extracted.text.length,
      via: "direct",
      structure: extracted.structure,
      facts: extracted.facts,
      images: extracted.images,
      dataLinks: extracted.dataLinks,
    };
  } catch (error) {
    const rescued = await rescue(url, maxChars, options);
    if (rescued !== null) return rescued;
    return emptyOutcome(url, describe(error));
  }
}

/**
 * 抓取救援：原生请求拿不到正文时的两级兜底。
 *   1. Firecrawl 渲染（对付 403 / JS 空壳最有效，需要 FIRECRAWL_API_KEY）
 *   2. 可选的第三方阅读器（FETCH_PROXY_TEMPLATE）
 * 都没配/都失败返回 null，由调用方给出可读失败原因。
 *
 * 额度控制全部收在 firecrawlScrape 内部：模式为 off、超过单题/单日上限、或已熔断时，
 * 它会立刻返回失败原因而不发请求，所以这里的调用不会偷偷烧额度。
 */
async function rescue(
  url: string,
  maxChars: number,
  options: FetchOptions,
): Promise<FetchOutcome | null> {
  if (hasFirecrawl() && firecrawlMode() !== "off") {
    const scraped = await firecrawlScrape(url, 12_000);
    if (scraped.ok) {
      const text = markdownToText(scraped.markdown);
      if (text.length >= 120) {
        return {
          ok: true,
          url,
          finalUrl: url,
          status: 200,
          title: scraped.title.length > 0 ? scraped.title : hostOf(url) ?? url,
          siteName: hostOf(url),
          publishedAt: scraped.publishedAt,
          eventDate: eventDateFrom(text),
          text: truncate(text, Math.max(maxChars, 4_000)),
          chars: text.length,
          via: "firecrawl",
          // 渲染后的 markdown 里保留了图片语法，图片地址要从这里捞，否则图表题直接断粮
          images: imagesFromMarkdown(scraped.markdown, url),
        };
      }
    }
  }

  return tryProxy(url, options);
}

/** 把救援结果和原生 HTML 里抽到的图片/数据链接合到一起（HTML 抽到的优先）。 */
function withPageAssets(
  outcome: FetchOutcome,
  images: readonly PageImage[],
  dataLinks: readonly DataLink[],
): FetchOutcome {
  if (images.length === 0 && dataLinks.length === 0) return outcome;
  const seen = new Set<string>();
  const merged: PageImage[] = [];
  for (const image of [...images, ...(outcome.images ?? [])]) {
    if (seen.has(image.url) || merged.length >= 8) continue;
    seen.add(image.url);
    merged.push(image);
  }
  return {
    ...outcome,
    images: merged,
    dataLinks: (outcome.dataLinks ?? []).length > 0 ? outcome.dataLinks : dataLinks,
  };
}

/** 从 markdown 里抽 `![alt](url)` 的图片地址（Firecrawl 渲染后的正文用的就是这种格式）。 */
export function imagesFromMarkdown(markdown: string, baseUrl: string): PageImage[] {
  const result: PageImage[] = [];
  const seen = new Set<string>();
  const pattern = /!\[([^\]]*)\]\(\s*([^)\s]+)[^)]*\)/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(markdown)) !== null) {
    const alt = (match[1] ?? "").trim().slice(0, 80);
    const raw = (match[2] ?? "").trim();
    if (raw.length === 0 || raw.startsWith("data:")) continue;
    let absolute = "";
    try {
      absolute = new URL(raw, baseUrl).toString();
    } catch {
      continue;
    }
    if (!/^https?:/i.test(absolute) || seen.has(absolute)) continue;
    if (IMAGE_NOISE.test(absolute) || /\.svg(?:$|[?#])/i.test(absolute)) continue;
    seen.add(absolute);
    result.push({ url: absolute, alt, width: null, height: null });
    if (result.length >= 8) break;
  }
  return result;
}

/** 判断响应体是不是 PDF：看 Content-Type 或文件头 %PDF。 */
function isPdfPayload(contentType: string, buffer: ArrayBuffer): boolean {
  if (contentType.includes("pdf")) return true;
  const head = new Uint8Array(buffer.slice(0, 5));
  return head[0] === 0x25 && head[1] === 0x50 && head[2] === 0x44 && head[3] === 0x46;
}

/** 把 PDF 字节转成正文文本。抽取失败返回 ok=false，交给上层继续走 HTML 或代理。 */
async function pdfOutcome(
  url: string,
  finalUrl: string,
  status: number,
  buffer: ArrayBuffer,
  maxChars: number,
): Promise<FetchOutcome> {
  try {
    const { text, pages } = await extractPdfText(buffer, { maxPages: 15, maxChars: 80_000 });
    if (text.length < 80) {
      return { ...emptyOutcome(url, `PDF 共 ${pages} 页但没有可提取的文字（可能是扫描件）`), status, finalUrl };
    }
    const limit = Math.max(maxChars, 6_000);
    return {
      ok: true,
      url,
      finalUrl,
      status,
      title: pdfTitle(text, finalUrl),
      siteName: hostOf(finalUrl),
      publishedAt: dateFrom(text.slice(0, 2_000)),
      eventDate: eventDateFrom(text),
      text: truncate(text, limit),
      chars: text.length,
      via: "direct",
    };
  } catch (error) {
    return { ...emptyOutcome(url, `PDF 解析失败：${describe(error)}`), status, finalUrl };
  }
}

/** 按 URL 直接抓 PDF。失败返回 null，让主流程继续按 HTML 试一次。 */
async function fetchPdf(
  url: string,
  timeoutMs: number,
  options: FetchOptions,
): Promise<FetchOutcome | null> {
  try {
    const response = await requestBinary(url, {
      timeoutMs: Math.min(timeoutMs * 2, 15_000),
      signal: options.signal,
      headers: browserHeaders({ Referer: safeOrigin(url) }),
      maxBytes: 8_000_000,
    });
    if (response.status >= 400) return null;
    if (!isPdfPayload(response.contentType, response.buffer)) return null;

    const outcome = await pdfOutcome(
      url,
      response.finalUrl,
      response.status,
      response.buffer,
      options.maxChars ?? DEFAULT_MAX_CHARS,
    );
    return outcome;
  } catch {
    return null;
  }
}

/** PDF 没有 <title>，用文件名兜底，文件名也不像话就用正文首行。 */
function pdfTitle(text: string, finalUrl: string): string {
  try {
    const name = decodeURIComponent(new URL(finalUrl).pathname.split("/").pop() ?? "");
    const cleaned = name.replace(/\.pdf$/i, "").replace(/[_+]+/g, " ").trim();
    if (cleaned.length >= 4) return cleaned;
  } catch {
    // 忽略，走正文首行
  }
  const first = text.split(/\n+/).find((line) => line.trim().length >= 4)?.trim() ?? "PDF 文档";
  return first.slice(0, 80);
}

/** 可选兜底：配置 FETCH_PROXY_TEMPLATE（如 https://r.jina.ai/{}）后走第三方阅读器。 */
async function tryProxy(url: string, options: FetchOptions): Promise<FetchOutcome | null> {
  const template = process.env.FETCH_PROXY_TEMPLATE?.trim();
  if (template === undefined || template.length === 0 || !template.includes("{}")) return null;

  try {
    const proxied = template.replace("{}", encodeURIComponent(url));
    const response = await requestText(proxied, {
      timeoutMs: Math.min(options.timeoutMs ?? DEFAULT_TIMEOUT_MS, 10_000),
      signal: options.signal,
      headers: { "User-Agent": "curl/8.4.0", Accept: "text/plain" },
    });
    const text = response.body.replace(/\r\n?/g, "\n").trim();
    if (response.status !== 200 || text.length < 80) return null;

    return {
      ok: true,
      url,
      finalUrl: url,
      status: 200,
      title: text.split("\n")[0].slice(0, 80),
      siteName: hostOf(url),
      publishedAt: dateFrom(text.slice(0, 2_000)),
      eventDate: eventDateFrom(text),
      text: truncate(text, options.maxChars ?? DEFAULT_MAX_CHARS),
      chars: text.length,
      via: "proxy",
    };
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------- 学术接口 JSON

/**
 * Crossref / OpenAlex 这类接口返回的是结构化 JSON，按 HTML 抽正文只会得到一团字段。
 * 这里把「题名 + 作者（按署名顺序）+ 期刊 + 年份 + DOI」挑出来，
 * 论文作者类题目就不用去爬知网/期刊页（那些基本都要登录）。
 */
const SCHOLAR_HOSTS = /(^|\.)(api\.crossref\.org|api\.openalex\.org|api\.semanticscholar\.org|export\.arxiv\.org)$/i;

interface ScholarRecord {
  readonly title: string;
  readonly authors: readonly string[];
  readonly venue: string | null;
  readonly year: string | null;
  readonly doi: string | null;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function firstString(value: unknown): string | null {
  if (typeof value === "string") {
    const text = value.trim();
    return text.length > 0 ? text : null;
  }
  // publication_year 这类字段是数字，别当成“没有”
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  if (Array.isArray(value)) {
    for (const item of value) {
      const text = firstString(item);
      if (text !== null) return text;
    }
  }
  return null;
}

/** 作者名：OpenAlex 是 author.display_name，Crossref 是 family + given。 */
function authorNames(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const names: string[] = [];
  for (const entry of value) {
    const node = asRecord(entry);
    if (node === null) continue;
    const author = asRecord(node.author) ?? node;
    const display = firstString(author.display_name) ?? firstString(author.name);
    if (display !== null) {
      names.push(display);
      continue;
    }
    const family = firstString(author.family) ?? "";
    const given = firstString(author.given) ?? "";
    const joined = [family, given].filter((part) => part.length > 0).join(" ");
    if (joined.length > 0) names.push(joined);
  }
  return names;
}

function scholarYear(node: Record<string, unknown>): string | null {
  const direct = firstString(node.publication_year);
  if (direct !== null) return direct;

  const issued = asRecord(node.issued) ?? asRecord(node.published);
  const parts = issued?.["date-parts"];
  if (Array.isArray(parts) && Array.isArray(parts[0]) && parts[0].length > 0) {
    const value: unknown = parts[0][0];
    if (typeof value === "number") return String(value);
    if (typeof value === "string" && value.length > 0) return value;
  }
  return null;
}

function scholarVenue(node: Record<string, unknown>): string | null {
  const container = firstString(node["container-title"]);
  if (container !== null) return container;

  const source = asRecord(asRecord(node.primary_location)?.source);
  return source === null ? null : firstString(source.display_name);
}

function scholarRecords(payload: unknown): ScholarRecord[] {
  const roots: unknown[] = [];
  const root = asRecord(payload);
  if (root !== null) {
    const message = asRecord(root.message);
    if (message !== null) {
      if (Array.isArray(message.items)) roots.push(...message.items);
      else roots.push(message);
    }
    if (Array.isArray(root.results)) roots.push(...root.results);
    if (Array.isArray(root.data)) roots.push(...root.data);
  }
  if (Array.isArray(payload)) roots.push(...payload);

  const records: ScholarRecord[] = [];
  for (const raw of roots.slice(0, 10)) {
    const node = asRecord(raw);
    if (node === null) continue;
    const title = firstString(node.title) ?? firstString(node.display_name);
    if (title === null) continue;
    records.push({
      title,
      authors: authorNames(node.author ?? node.authorships ?? node.authors),
      venue: scholarVenue(node),
      year: scholarYear(node),
      doi: (firstString(node.DOI) ?? firstString(node.doi))?.replace(/^https?:\/\/(dx\.)?doi\.org\//i, "") ?? null,
    });
  }
  return records;
}

/** 命中学术接口时返回结构化结果；不是 JSON 就返回 null，继续按 HTML 处理。 */
function scholarOutcome(
  url: string,
  finalUrl: string,
  status: number,
  body: string,
  contentType: string,
  maxChars: number,
): FetchOutcome | null {
  const trimmed = body.trim();
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return null;

  const host = hostOf(finalUrl) ?? "";
  if (!SCHOLAR_HOSTS.test(host) && !/json/i.test(contentType)) return null;

  let payload: unknown;
  try {
    payload = JSON.parse(trimmed);
  } catch {
    return null;
  }

  const records = scholarRecords(payload);
  if (records.length === 0) {
    // 接口返回了别的 JSON（错误信息 / 空结果）：原文给模型看，别当成正文
    const text = truncate(trimmed, Math.min(maxChars, 2_000));
    return {
      ok: true,
      url,
      finalUrl,
      status,
      title: `接口返回 JSON（${host}）`,
      siteName: hostOf(finalUrl),
      publishedAt: null,
      eventDate: null,
      text,
      chars: text.length,
      via: "direct",
    };
  }

  const lines = [`接口元数据（作者按署名顺序）: 共 ${records.length} 条`];
  records.forEach((record, index) => {
    lines.push(
      `[${index + 1}] ${record.title}`,
      `    作者: ${record.authors.length > 0 ? record.authors.join("、") : "（接口未给出）"}`,
      `    期刊/来源: ${record.venue ?? "未知"}｜年份: ${record.year ?? "未知"}`
        + (record.doi !== null ? `｜DOI: ${record.doi}` : ""),
    );
  });
  const text = truncate(lines.join("\n"), Math.max(maxChars, 2_000));

  return {
    ok: true,
    url,
    finalUrl,
    status,
    title: records[0].title,
    siteName: hostOf(finalUrl),
    publishedAt: records[0].year,
    eventDate: null,
    text,
    chars: text.length,
    via: "direct",
  };
}

interface Extracted {
  readonly title: string;
  readonly publishedAt: string | null;
  readonly eventDate: string | null;
  readonly text: string;
  readonly structure: PageStructure;
  readonly facts: readonly string[];
  readonly images: readonly PageImage[];
  readonly dataLinks: readonly DataLink[];
}

/** 从 HTML 里抽标题、时间、正文，以及列表/文献结构。 */
export function extract(html: string, finalUrl: string): Extracted {
  const $ = cheerio.load(html);

  // 结构要在去噪之前抽：列表项常和导航混在同一个容器里，但只在去噪后才抽会丢掉分页链接
  const structure = extractStructure($, finalUrl);
  // 动态页（频道页、榜单页）常把数据塞在 ld+json / __NEXT_DATA__ 里，正文里看不到
  const facts = embeddedFacts($);
  // 图片与数据文件链接也要在去噪前抽：图表常包在 figure 里，跟着装饰性容器一起被删掉
  const images = collectImages($, finalUrl);
  const dataLinks = collectDataLinks($, finalUrl);
  // 只去掉脚本/样式后的整页文字：日期抽取用它，避免把 JS 里的日期当成发布时间；
  // 同时它还是“正文抽取失败”时的保底文本（结构奇怪但内容确实在页面里的站点靠它兜住）
  const cleanBody = $("body").clone();
  cleanBody.find("script, style, noscript, svg, iframe, canvas, form").remove();
  const cleanBodyText = cleanText(cleanBody.text());

  const publishedAt = $('meta[property="article:published_time"]').attr("content")
    ?? $('meta[name="pubdate"]').attr("content")
    ?? $('meta[name="publishdate"]').attr("content")
    ?? dateFrom(cleanBodyText.slice(0, 3_000));
  // 发布 ≠ 举行：题目问“实际报告日期”时，这个字段才是要的那个
  const eventDate = eventDateFrom(cleanBodyText.slice(0, 20_000));

  const rawTitle = ($("h1").first().text() || $("title").first().text() || "").replace(/\s+/g, " ").trim();
  const title = rawTitle.length > 0 ? rawTitle : (hostOf(finalUrl) ?? finalUrl);

  $(NOISE_SELECTOR).remove();

  let best = "";
  let bestScore = 0;
  for (const selector of CANDIDATE_SELECTORS) {
    $(selector).each((_, element) => {
      const node = $(element);
      const text = cleanText(node.text());
      const paragraphs = node.find("p").length;
      const score = text.length + paragraphs * 60;
      if (text.length > 120 && score > bestScore) {
        bestScore = score;
        best = text;
      }
    });
  }

  if (best.length < 200) {
    const paragraphs = $("p")
      .map((_, element) => cleanText($(element).text()))
      .get()
      .filter((text) => text.length >= 12);
    const joined = paragraphs.join("\n");
    if (joined.length > best.length) best = joined;
  }

  if (best.length < 80) {
    const fallback = cleanText($("body").text());
    if (fallback.length > best.length) best = fallback;
  }

  // 最后一层保底：候选容器都被噪声规则误删时（少见但会发生），用“去掉脚本样式后的整页文字”，
  // 宁可多带一点导航字，也别把整页正文丢成 0 字
  if (best.length < 200 && cleanBodyText.length > 400) best = cleanBodyText;

  return { title, publishedAt, eventDate, text: best, structure, facts, images, dataLinks };
}

/**
 * 页面内嵌的结构化数据：`<script type="application/ld+json">`、`<script id="__NEXT_DATA__">`。
 * 频道页、榜单页、播放列表这类动态渲染的页面，正文 HTML 里往往只有一个空壳，
 * 真正的条目（标题/数值/排序）都在这两处 JSON 里。这里只把它摊平成「键: 值」，不做任何推断。
 */
function embeddedFacts($: cheerio.CheerioAPI): string[] {
  const facts: string[] = [];
  const collect = (raw: string): void => {
    const text = raw.trim();
    if (text.length < 2 || text.length > 400_000) return;
    let payload: unknown;
    try {
      payload = JSON.parse(text);
    } catch {
      return;
    }
    flatten(payload, facts, 0);
  };

  $('script[type="application/ld+json"]').each((_, element) => collect($(element).text()));
  $("script#__NEXT_DATA__").each((_, element) => collect($(element).text()));
  return [...new Set(facts)].slice(0, 40);
}

/** 只收标量字段，深度和条数都设上限，避免把整页 JSON 灌给模型。 */
function flatten(node: unknown, out: string[], depth: number): void {
  if (out.length >= 40 || depth > 6) return;
  if (Array.isArray(node)) {
    for (const item of node.slice(0, 30)) flatten(item, out, depth + 1);
    return;
  }
  if (node === null || typeof node !== "object") return;
  for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
    if (out.length >= 40) return;
    if (typeof value === "string" || typeof value === "number") {
      const text = String(value).trim();
      if (text.length === 0 || text.length > 120) continue;
      out.push(`${key}: ${text}`);
      continue;
    }
    flatten(value, out, depth + 1);
  }
}

// ---------------------------------------------------------------- 页面结构抽取

/**
 * 抽列表结构与文献元数据。判据只跟页面本身的形状有关，跟题目无关：
 *   - 链接要有像标题的文字（6~120 字），
 *   - 要么所在容器里带日期，要么同一父节点下还排着 ≥4 个同类条目
 *     （这两条合起来能把导航栏、友情链接滤掉，留下真正的栏目列表）。
 * 论文页额外读 citation_* / DC.creator 这些标准 meta，直接给作者与标题。
 */
export function extractStructure($: cheerio.CheerioAPI, finalUrl: string): PageStructure {
  const items: ListItem[] = [];
  const sections: ListItem[] = [];
  const seen = new Set<string>();
  const pagination: PaginationLink[] = [];
  const paginationSeen = new Set<string>();
  let links = 0;
  let nextPage: string | null = null;

  $("a[href]").each((_, element) => {
    const node = $(element);
    if (node.closest("nav,header").length > 0) return;

    const href = (node.attr("href") ?? "").trim();
    if (href.length === 0 || href.startsWith("#") || /^(javascript|mailto|tel):/i.test(href)) return;

    let absolute = "";
    try {
      absolute = new URL(href, finalUrl).toString();
    } catch {
      return;
    }
    if (!/^https?:/i.test(absolute)) return;
    links += 1;

    const text = node.text().replace(/\s+/g, " ").trim();

    // 分页：锚文本是“下一页/尾页/2/3”，且链接像翻页地址或缩在翻页容器里
    const pagerLabel = text.replace(/[>»›＜<＜\s]+/g, "");
    const inPager = node.closest("[class*=page], [class*=pager], [class*=paginate], [class*=turn]").length > 0;
    if (pagination.length < 8 && isPagerLink(pagerLabel, absolute, inPager) && !paginationSeen.has(absolute)) {
      paginationSeen.add(absolute);
      pagination.push({ label: pagerLabel.slice(0, 12), url: absolute });
      if (nextPage === null && /^(下一页|下页|next)/i.test(pagerLabel)) nextPage = absolute;
    }

    if (text.length < 6 || text.length > 120) return;
    if (seen.has(absolute)) return;

    // 栏目入口：院系首页上的“本科生通知”“通知公告”这类链接。
    // 它们不算列表条目（没有日期、不是一篇文章），但正是换到列表页的入口。
    const isColumn = /\/(?:list|index)\.(?:htm|html|jsp|php)$/i.test(absolute);
    if (isColumn) {
      if (sections.length < 12 && text.length <= 30) sections.push({ title: text, url: absolute, date: null });
      return;
    }
    if (/^https?:\/\/[^/]+\/?$/i.test(absolute)) return;

    const container = node.closest("li,tr,dd,dl,div,section,article");
    const containerText = container.text().replace(/\s+/g, " ").trim();
    // 容器里字太多说明这是正文段落里的一条链接，不是列表项
    if (containerText.length > 400) return;

    const date = dateFrom(containerText);
    const siblings = container.parent().children("li,tr,dd,div,section").length;
    if (date === null && siblings < 4) return;

    seen.add(absolute);
    items.push({ title: text, url: absolute, date });
  });

  const citationTitle = firstMeta($, ["citation_title", "DC.title", "DC.Title"]);
  const citationAuthors = uniqueMeta($, [
    "citation_author", "DC.creator", "DC.Creator", "author", "article:author",
  ]);

  // 页面自己声明的总数（“共 16 条”“共 2 页”）：计数题最硬的线索，
  // 只读页面上的说法，不推算、不补全
  const declared = declaredTotals($("body").text().replace(/\s+/g, " "));

  // 带日期的条目够多时，说明这是一张真正的列表：只留带日期的，
  // 把同一页里混进来的导航链接、栏目入口甩掉，免得模型数错条数
  const dated = items.filter((item) => item.date !== null);
  const kept = dated.length >= 5 ? dated : items;

  return {
    items: kept.slice(0, 40),
    sections: sections.slice(0, 12),
    nextPage,
    pagination,
    links,
    citationTitle,
    citationAuthors,
    declared,
  };
}

/**
 * 抽“共 N 条 / 共 M 页”。
 * 只取第一次出现的写法并保留原文片段：页面上常同时有多个栏目的统计，
 * 模型需要看到原文才能判断哪个口径对得上题目。
 */
function declaredTotals(text: string): DeclaredTotals {
  const total = /共\s*(?:计)?\s*(\d{1,4})\s*(条|项|篇|个|场|次|份)/.exec(text);
  const pages = /共\s*(\d{1,3})\s*页/.exec(text);
  const sample = total?.[0] ?? pages?.[0] ?? null;
  return {
    total: total === null ? null : Number(total[1]),
    totalUnit: total === null ? null : total[2],
    pages: pages === null ? null : Number(pages[1]),
    sample,
  };
}

/** 正文里的“实际举行时间”：报告时间/讲座时间/活动时间 + 紧邻的日期。 */
function eventDateFrom(text: string): string | null {
  const match = /(报告时间|讲座时间|活动时间|会议时间|举行时间|举办时间|答辩时间|开展时间|报告日期|讲座日期|活动日期)[^\d年月]{0,10}(20\d{2}\s*[-/年]\s*\d{1,2}\s*[-/月]\s*\d{1,2})/
    .exec(text);
  if (match === null) return null;
  return dateFrom(match[2]);
}

/** 翻页链接：锚文本是页码/翻页词，且地址像翻页，或者缩在翻页容器里。 */
function isPagerLink(text: string, absolute: string, inPager: boolean): boolean {
  if (!/^(首页|上一页|上页|下一页|下页|尾页|末页|next|prev|first|last|\d{1,4})$/i.test(text)) return false;
  if (/(?:[?&]page=\d+|\/(?:list|index|page)\d*\.(?:htm|html|jsp|php)$)/i.test(absolute)) return true;
  return inPager;
}

function firstMeta($: cheerio.CheerioAPI, names: readonly string[]): string | null {
  for (const name of names) {
    const value = $(`meta[name="${name}"], meta[property="${name}"]`).first().attr("content");
    const text = (value ?? "").trim();
    if (text.length > 0) return text.slice(0, 200);
  }
  return null;
}

function uniqueMeta($: cheerio.CheerioAPI, names: readonly string[]): string[] {
  const values: string[] = [];
  for (const name of names) {
    $(`meta[name="${name}"], meta[property="${name}"]`).each((_, element) => {
      const text = ($(element).attr("content") ?? "").trim();
      if (text.length === 0 || text.length > 60) return;
      values.push(text);
    });
  }
  return [...new Set(values)].slice(0, 8);
}

/**
 * 抽页面里的图片。判据只看图片本身，不看题目：
 *   - 只取 http(s) 图片，跳过 data:、svg 图标和明显的装饰图（logo/icon/头像/二维码/1x1）；
 *   - 声明尺寸小于 160px 的当图标丢掉（没有尺寸声明的不做这个判断，很多博客不写 width/height）；
 *   - og:image 排最前（它通常是文章主图），其余按在页面里出现的顺序，最多 8 张。
 * 图表题的答案只看得到在这里：正文是文字，曲线上的数值只存在于图片像素里。
 */
const IMAGE_NOISE = /(logo|favicon|icon|avatar|sprite|badge|qrcode|qr_?code|placeholder|spacer|blank|loading|spinner|emoji|button|share|wechat|weixin|weibo|douyin|arrow)/i;
const IMAGE_EXT = /\.(png|jpe?g|webp|gif)(?:$|[?#])/i;

export function collectImages($: cheerio.CheerioAPI, finalUrl: string): PageImage[] {
  const result: PageImage[] = [];
  const seen = new Set<string>();

  const push = (raw: string, alt: string, width: number | null, height: number | null): void => {
    const value = (raw ?? "").trim();
    if (value.length === 0 || value.startsWith("data:")) return;
    let absolute = "";
    try {
      absolute = new URL(value, finalUrl).toString();
    } catch {
      return;
    }
    if (!/^https?:/i.test(absolute)) return;
    if (seen.has(absolute)) return;
    if (IMAGE_NOISE.test(absolute) || IMAGE_NOISE.test(alt)) return;
    if (/\.svg(?:$|[?#])/i.test(absolute)) return;
    // 声明尺寸很小的当图标：只有“宽高都给了且都小于 160”才敢判定
    if (width !== null && height !== null && width < 160 && height < 160) return;
    if (result.length >= 8) return;
    seen.add(absolute);
    result.push({
      url: absolute,
      alt: alt.replace(/\s+/g, " ").trim().slice(0, 80),
      width,
      height,
    });
  };

  const og = $('meta[property="og:image"], meta[name="og:image"]').first().attr("content");
  if (typeof og === "string") push(og, $('meta[property="og:title"]').attr("content") ?? "文章主图", null, null);

  $("img").each((_, element) => {
    const node = $(element);
    // 懒加载图片的真实地址常在 data-* 里，src 只是占位图
    const src = node.attr("src") ?? node.attr("data-src") ?? node.attr("data-original")
      ?? node.attr("data-lazy-src") ?? node.attr("data-actualsrc") ?? "";
    if (src.length === 0) return;
    const alt = node.attr("alt") ?? node.attr("title") ?? node.attr("aria-label") ?? "";
    push(src, alt, toPixels(node.attr("width")), toPixels(node.attr("height")));
  });

  // 有扩展名的图片链接（博客常把图表放在 <a href=".../fig1.png"> 里）
  $("a[href]").each((_, element) => {
    if (result.length >= 8) return;
    const href = ($(element).attr("href") ?? "").trim();
    if (!IMAGE_EXT.test(href)) return;
    push(href, $(element).text(), null, null);
  });

  return result;
}

function toPixels(value: string | undefined): number | null {
  if (value === undefined) return null;
  const parsed = Number.parseFloat(value);
  return Number.isFinite(parsed) && parsed > 0 ? Math.round(parsed) : null;
}

/** 原始数据文件链接：图表多由 notebook/CSV 生成，直接读数据比“看图估数”可靠得多。 */
const DATA_EXT = /\.(ipynb|csv|tsv|json|xlsx|xls)(?:$|[?#])/i;

export function collectDataLinks($: cheerio.CheerioAPI, finalUrl: string): DataLink[] {
  const result: DataLink[] = [];
  const seen = new Set<string>();
  $("a[href]").each((_, element) => {
    if (result.length >= 5) return;
    const href = ($(element).attr("href") ?? "").trim();
    if (href.length === 0 || !DATA_EXT.test(href)) return;
    let absolute = "";
    try {
      absolute = new URL(href, finalUrl).toString();
    } catch {
      return;
    }
    if (!/^https?:/i.test(absolute) || seen.has(absolute)) return;
    seen.add(absolute);
    result.push({ url: absolute, label: $(element).text().replace(/\s+/g, " ").trim().slice(0, 60) });
  });
  return result;
}

/**
 * 把结构渲染成给模型看的文本。
 * 列表页给出「日期 | 标题 | 链接」，模型才能按时间范围逐条数清楚、必要时再打开详情页。
 */
export function renderStructure(structure: PageStructure): string {
  const lines: string[] = [];

  const knownTitle = structure.citationTitle !== null && structure.citationTitle.length > 0;
  if (knownTitle || structure.citationAuthors.length > 0) {
    const parts: string[] = [];
    if (knownTitle) parts.push(`题名: ${structure.citationTitle ?? ""}`);
    if (structure.citationAuthors.length > 0) parts.push(`作者: ${structure.citationAuthors.join("、")}`);
    lines.push(`文献元数据: ${parts.join("｜")}`);
  }

  if (structure.items.length >= 5) {
    const withDate = structure.items.filter((item) => item.date !== null).length;
    const range = dateRange(structure.items);
    lines.push(
      `列表结构: 本页 ${structure.items.length} 条带标题的链接，其中 ${withDate} 条带日期`
      + (range.length > 0 ? `（本页日期范围 ${range}）` : "")
      + (structure.nextPage !== null ? "；页面里有“下一页”" : ""),
    );
    for (const item of structure.items.slice(0, 20)) {
      lines.push(`· ${item.date ?? "无日期"} | ${item.title.slice(0, 50)} | ${item.url.slice(0, 110)}`);
    }
  }

  // 页面自报的总数放在列表之后：数条数时先看这个，再和本页条数、分页对上
  const declared = structure.declared;
  if (declared.total !== null || declared.pages !== null) {
    const parts: string[] = [];
    if (declared.total !== null) parts.push(`共 ${declared.total} ${declared.totalUnit ?? "条"}`);
    if (declared.pages !== null) parts.push(`共 ${declared.pages} 页`);
    lines.push(
      `页面声明: ${parts.join(" · ")}`
      + (declared.sample !== null ? `（原文“${declared.sample}”）` : "")
      + (declared.total !== null && structure.items.length > 0 && declared.total !== structure.items.length
        ? `；本页只列出 ${structure.items.length} 条，差的部分要翻页或换栏目`
        : ""),
    );
  }

  if (structure.pagination.length > 0) {
    const links = structure.pagination
      .map((item) => `${item.label} → ${item.url.slice(0, 110)}`)
      .join(" | ");
    lines.push(`分页线索: ${links}`);
  } else if (structure.nextPage !== null) {
    lines.push(`分页线索: ${structure.nextPage.slice(0, 140)}`);
  }

  if (structure.sections.length > 0) {
    const entries = structure.sections
      .map((item) => `${item.title.slice(0, 20)} → ${item.url.slice(0, 100)}`)
      .join("；");
    lines.push(`栏目入口: ${entries}`);
  }

  return lines.join("\n");
}

/** 本页条目的日期跨度，用来判断“要不要往回翻很多页”。 */
function dateRange(items: readonly ListItem[]): string {
  const dates = items
    .map((item) => item.date)
    .filter((date): date is string => date !== null)
    .sort();
  if (dates.length === 0) return "";
  const first = dates[0];
  const last = dates[dates.length - 1];
  return first === last ? first : `${last} ~ ${first}`;
}

/** 逐行清洗：压空白、去空行、去掉版权/导航之类的模板行。 */
export function cleanText(raw: string): string {
  return raw
    .replace(/\u00a0/g, " ")
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => line.replace(/[ \t]+/g, " ").trim())
    .filter((line) => line.length > 0 && !BOILERPLATE.test(line))
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function truncate(text: string, maxChars: number): string {
  return text.length > maxChars ? `${text.slice(0, maxChars)}\n…（正文已截断，共 ${text.length} 字）` : text;
}

function emptyOutcome(url: string, error: string): FetchOutcome {
  return {
    ok: false,
    url,
    finalUrl: url,
    status: 0,
    title: "",
    siteName: hostOf(url),
    publishedAt: null,
    eventDate: null,
    text: "",
    chars: 0,
    via: "none",
    error,
  };
}

function safeOrigin(url: string): string {
  try {
    return new URL(url).origin;
  } catch {
    return "https://www.bing.com";
  }
}

function describe(error: unknown): string {
  if (error instanceof Error) {
    if (error.name === "AbortError") return "请求超时";
    return error.message;
  }
  return String(error);
}

export const webFetchTool: ToolDefinition = {
  name: "web_fetch",
  description: "抓取指定网页、PDF 或学术接口 JSON 并提取正文（自动去导航广告、兼容 GBK 编码、跟随重定向、支持年报/公告 PDF 文本抽取），返回标题、发布时间、活动/报告时间、正文片段；如果页面是栏目列表页，还会整理出「日期 | 标题 | 链接」列表、分页线索，以及页面自报的「共 N 条 / 共 M 页」；如果是论文/文献页，会额外给出题名与作者。统计条数、按时间段清点通知、查论文作者时都应打开列表页或论文页，不要只看检索摘要。查论文/作者/期刊/DOI 时可以直接传 Crossref（https://api.crossref.org/works?query.bibliographic=关键词&rows=5）或 OpenAlex（https://api.openalex.org/works?search=关键词）的接口地址，会整理成按署名顺序的作者列表。财报、年报、招股书、交易所公告通常是 PDF，直接把 PDF 链接传进来即可。优先传搜索结果里的真实站点链接；360 的 so.com/link?m= 加密跳转无法解析，不要传。如果页面里有图表/截图，结果会单独列出“页面图片”及其地址；题目问“图中哪几个点/曲线谁更高”这类需要看图的问题时，用 read_chart 读取这些图片，正文里不会有这些数值；页面里若链接了 .ipynb/.csv 等原始数据文件，也会列在“原始数据链接”里。",
  parameters: {
    type: "object",
    properties: {
      url: { type: "string", description: "要抓取的网页地址，必须是 http/https；也可以是 Crossref/OpenAlex 的接口地址；不要传 so.com/link?m= 这类加密跳转链接" },
      maxChars: { type: "number", description: "正文最多返回多少字，默认 3000" },
      focus: { type: "string", description: "可选：题目里的关键词（空格分隔）。给了就把长正文里与这些词最相关的段落挑出来返回，长文章里找细节时很有用" },
    },
    required: ["url"],
    additionalProperties: false,
  },
  async handler(args, ctx) {
    const url = String(args.url ?? "").trim();
    if (url.length === 0) throw new Error("url 不能为空");
    if (/so\.com\/link\?/.test(url)) {
      return {
        text: `抓取失败：360 的 so.com/link?m= 是加密跳转链接，服务端跳转会落到 hao.360.com，无法取到正文。\nURL: ${url}\n建议：改用同一条结果的标题重新 web_search，挑百度/Bing 返回的真实站点链接，或直接依据摘要作答。`,
        citations: [],
        meta: { ok: false, error: "so.com redirect link" },
      };
    }
    const requested = Number(args.maxChars ?? DEFAULT_MAX_CHARS);
    const maxChars = Number.isFinite(requested) ? Math.min(Math.max(Math.trunc(requested), 500), 8_000) : DEFAULT_MAX_CHARS;
    // 题目关键词：给了就把长正文里最相关的段落摘出来，而不是只截前 N 字
    const focus = typeof args.focus === "string" ? args.focus.trim().slice(0, 200) : "";

    const timeoutMs = Math.max(3_000, Math.min(DEFAULT_TIMEOUT_MS, ctx.deadline - Date.now() - 500));
    const page = await fetchPage(url, { timeoutMs, maxChars, signal: ctx.signal });

    if (!page.ok) {
      return {
        text: [
          `抓取失败：${page.error ?? "未知原因"}`,
          `URL: ${url}`,
          "换路建议：换成同一主题的第三方来源（新闻、公众号文章、百科、论坛整理帖），或先用 web_search 加 site:域名 限定站点；登录墙站点（知乎、百度百科、小红书、豆瓣）不要反复试。",
        ].join("\n"),
        citations: [],
        meta: { ok: false, status: page.status, error: page.error },
      };
    }

    // 发布时间与实际举行时间是两个字段：日期题最容易在这里错，显式分开给模型看
    const metaLine = [
      `站点: ${page.siteName ?? "未知"}`,
      `发布时间: ${page.publishedAt ?? "未知"}`,
      ...(page.eventDate !== null ? [`活动/报告时间: ${page.eventDate}`] : []),
      `方式: ${page.via}`,
    ].join("｜");

    const header = [
      `标题: ${page.title}`,
      `地址: ${page.finalUrl}`,
      metaLine,
      `正文长度: ${page.chars} 字`,
    ].join("\n");

    const structureText = page.structure === undefined ? "" : renderStructure(page.structure);
    const itemCount = page.structure?.items.length ?? 0;
    // 内嵌 JSON 里的字段（动态页的数据在这里）单独一段，别和正文混在一起
    const factsText = page.facts !== undefined && page.facts.length > 0
      ? `页面内嵌数据（ld+json / __NEXT_DATA__，按出现顺序）:\n${page.facts.join("\n")}`
      : "";
    // 图片清单：图表/截图里的数值只能靠看图，正文里没有；
    // 但只有题目真的需要读图时才值得花一次视觉调用，所以这里只“列出来 + 怎么读”
    const images = page.images ?? [];
    const imagesText = images.length > 0
      ? [
        `页面图片（${images.length} 张，可能是图表/截图/示意图）:`,
        ...images.slice(0, 6).map((image, index) =>
          `· [${index + 1}] ${image.alt.length > 0 ? `${image.alt} | ` : ""}${image.url}`),
        "如果题目问的是“图中/曲线上的数值、哪几个点更高”这类需要看图才能回答的问题，正文里通常没有这些数值：请用 read_chart 工具读取上面这些图片。",
      ].join("\n")
      : "";
    // 原始数据文件：图表一般由 notebook/CSV 生成，读数据比读图更硬
    const dataLinks = page.dataLinks ?? [];
    const dataText = dataLinks.length > 0
      ? [
        "原始数据链接（.ipynb/.csv/.json，图表通常由它们生成）:",
        ...dataLinks.map((link) => `· ${link.label.length > 0 ? `${link.label} | ` : ""}${link.url}`),
      ].join("\n")
      : "";
    // 列表页的正文往往只是栏目说明，把结构放前面、正文砍短，省 token
    const bodyLimit = itemCount >= 8 ? 1_200 : maxChars;
    const body = page.text.length > bodyLimit
      ? (focus.length > 0
        ? focusExcerpt(focus, page.text, bodyLimit)
        : `${page.text.slice(0, bodyLimit)}\n…（正文已截断，共 ${page.chars} 字）`)
      : page.text;
    const text = [header, structureText, factsText, imagesText, dataText, `正文:\n${body}`]
      .filter((block) => block.length > 0)
      .join("\n\n");

    return {
      text,
      citations: [{
        title: page.title,
        url: page.finalUrl,
        siteName: page.siteName,
        snippet: page.text.slice(0, 160),
        publishedAt: page.publishedAt,
      }],
      meta: {
        ok: true,
        status: page.status,
        chars: page.chars,
        via: page.via,
        items: itemCount,
        nextPage: page.structure?.nextPage ?? null,
        images: images.length,
        // 只给 Agent 用：图表题据此自动发起一次视觉读数，不必等模型自己想起来
        chartImages: images.map((image) => image.url),
        // 与 chartImages 一一对应的图注：读图前先用它排序，避免把“学习率曲线”当成“准确率曲线”
        chartImageAlts: images.map((image) => image.alt),
        dataLinks: dataLinks.map((link) => link.url),
      },
    };
  },
};