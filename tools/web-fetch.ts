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
import { firecrawlScrape, hasFirecrawl, markdownToText } from "./firecrawl.ts";

const DEFAULT_TIMEOUT_MS = 8_000;
const DEFAULT_MAX_CHARS = 3_000;

const NOISE_SELECTOR = [
  "script", "style", "noscript", "iframe", "svg", "canvas", "form",
  "nav", "header", "footer", "aside",
  "[class*=comment]", "[id*=comment]", "[class*=share]", "[class*=related]",
  "[class*=recommend]", "[class*=advert]", "[class*=sidebar]", "[class*=footer]",
  "[class*=nav]", "[class*=breadcrumb]", "[class*=copyright]",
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
 * 站内搜索页 / 列表页 / 分页：这些页面只有一堆链接，没有答案，
 * 抓下来纯浪费时间和额度，直接提示模型去抓具体的详情页。
 */
const SEARCH_PAGE_PATTERNS: readonly RegExp[] = [
  /\/search(?:[/?#]|$)/i,
  /\/titlesearch/i,
  /\/so\?/i,
  /\/s\?[^#]*\bq=/i,
  /[?&](?:q|query|keyword|kw|wd|searchword)=/i,
  /\/list(?:[/?#]|$)/i,
  /\/page\/\d+/i,
];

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
  readonly text: string;
  readonly chars: number;
  readonly via: "direct" | "firecrawl" | "proxy" | "none";
  readonly error?: string;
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
    const extracted = extract(body, response.finalUrl);
    if (extracted.text.length < 120) {
      const rescued = await rescue(url, maxChars, options);
      if (rescued !== null) return rescued;
      return {
        ...emptyOutcome(url, "正文过短，可能是 JS 渲染页或反爬拦截页"),
        status: response.status,
        finalUrl: response.finalUrl,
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
      text: truncate(extracted.text, maxChars),
      chars: extracted.text.length,
      via: "direct",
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
 */
async function rescue(
  url: string,
  maxChars: number,
  options: FetchOptions,
): Promise<FetchOutcome | null> {
  if (hasFirecrawl()) {
    const scraped = await firecrawlScrape(url, 15_000);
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
          text: truncate(text, Math.max(maxChars, 4_000)),
          chars: text.length,
          via: "firecrawl",
        };
      }
    }
  }

  return tryProxy(url, options);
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
      text: truncate(text, options.maxChars ?? DEFAULT_MAX_CHARS),
      chars: text.length,
      via: "proxy",
    };
  } catch {
    return null;
  }
}

interface Extracted {
  readonly title: string;
  readonly publishedAt: string | null;
  readonly text: string;
}

/** 从 HTML 里抽标题、时间、正文。 */
export function extract(html: string, finalUrl: string): Extracted {
  const $ = cheerio.load(html);

  const publishedAt = $('meta[property="article:published_time"]').attr("content")
    ?? $('meta[name="pubdate"]').attr("content")
    ?? $('meta[name="publishdate"]').attr("content")
    ?? dateFrom($("body").text().slice(0, 3_000));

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

  return { title, publishedAt, text: best };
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
  description: "抓取指定网页或 PDF 并提取正文（自动去导航广告、兼容 GBK 编码、跟随重定向、支持年报/公告 PDF 文本抽取），返回标题、时间与正文片段。财报、年报、招股书、交易所公告通常是 PDF，直接把 PDF 链接传进来即可。优先传搜索结果里的真实站点链接；360 的 so.com/link?m= 加密跳转无法解析，不要传。",
  parameters: {
    type: "object",
    properties: {
      url: { type: "string", description: "要抓取的网页地址，必须是 http/https；不要传 so.com/link?m= 这类加密跳转链接" },
      maxChars: { type: "number", description: "正文最多返回多少字，默认 3000" },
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

    const timeoutMs = Math.max(3_000, Math.min(DEFAULT_TIMEOUT_MS, ctx.deadline - Date.now() - 500));
    const page = await fetchPage(url, { timeoutMs, maxChars, signal: ctx.signal });

    if (!page.ok) {
      return {
        text: `抓取失败：${page.error ?? "未知原因"}\nURL: ${url}\n建议：改用 web_search 的摘要作答，或换一个来源页面。`,
        citations: [],
        meta: { ok: false, status: page.status, error: page.error },
      };
    }

    const header = [
      `标题: ${page.title}`,
      `地址: ${page.finalUrl}`,
      `站点: ${page.siteName ?? "未知"}｜发布时间: ${page.publishedAt ?? "未知"}｜方式: ${page.via}`,
      `正文长度: ${page.chars} 字`,
    ].join("\n");

    return {
      text: `${header}\n\n${page.text}`,
      citations: [{
        title: page.title,
        url: page.finalUrl,
        siteName: page.siteName,
        snippet: page.text.slice(0, 160),
        publishedAt: page.publishedAt,
      }],
      meta: { ok: true, status: page.status, chars: page.chars, via: page.via },
    };
  },
};