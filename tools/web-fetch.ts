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
import { fieldFacts, focusExcerpt } from "../core/excerpt.ts";
import {
  browserHeaders,
  cookieHeaderFor,
  dateFrom,
  decodeBody,
  hostOf,
  normalizeUrl,
  requestBinary,
  requestText,
} from "./http.ts";
import { extractPdfText } from "./pdf.ts";
import { firecrawlMode, firecrawlScrape, hasFirecrawl, markdownToText } from "./firecrawl.ts";
import { fetchPlatformApi, platformApiFor } from "./platform-api.ts";
import { rankImagesByRelevance } from "./vision.ts";
import {
  type ChannelVerdict,
  describeVerdict,
  hostOfUrl,
  looksLikeChallenge,
  recordOutcome,
  skipReason,
} from "../core/channel.ts";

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
 * 侧栏/推荐区的标题。微博、知乎、抖音的正文页都会在文末挂一块“关注推荐 / 相关推荐 / 猜你喜欢”，
 * 里面是一串别人的昵称和简介——那不是正文，但纯文本抽取会把它们和正文连在一起。
 * 实测后果很严重：模型把推荐位里的“司音007”当成微博粉丝互动榜的第一名交了上去。
 */
const SIDEBAR_HEADING = /^(关注推荐|推荐关注|相关推荐|热门推荐|猜你喜欢|你可能感兴趣|为你推荐|推荐阅读|热门话题|热门榜单|更多精彩|相关阅读|广告|推广|赞助内容|大家都在搜)/;
/** 页脚导航：整行都是站点功能入口，永远不会是答案。 */
const FOOTER_LINE = /^(帮助中心|微博客服|微博营销|举报中心|违规投诉|关于微博|客户端下载|微博招聘|网站备案|微博隐私|营业执照|自助服务|合作&服务|Copyright|©|ICP备|返回顶部)/i;

/**
 * 按段落剔除侧栏/推荐区：
 *   - 命中侧栏标题后，连续吞掉后面的短行（人名 + 一句简介这种），遇到长句正文就恢复；
 *   - 页脚导航行单独删。
 * 一行都不改是不可能的（有的站点正文就短），所以剔完太短就退回原文。
 */
function stripSidebarSections(text: string): { text: string; removed: number } {
  const lines = text.split("\n");
  const kept: string[] = [];
  let skipping = false;
  let removed = 0;
  for (const raw of lines) {
    const line = raw.trim();
    if (line.length === 0) {
      if (!skipping) kept.push("");
      continue;
    }
    if (SIDEBAR_HEADING.test(line)) {
      skipping = true;
      removed += 1;
      continue;
    }
    if (skipping) {
      // 侧栏条目都是短行；出现成句的长行说明回到正文了
      if (line.length > 60 || (/[。！？!?]\s*$/.test(line) && line.length > 30)) {
        skipping = false;
        kept.push(raw);
      } else {
        removed += 1;
      }
      continue;
    }
    if (FOOTER_LINE.test(line)) {
      removed += 1;
      continue;
    }
    kept.push(raw);
  }
  const cleaned = kept.join("\n").replace(/\n{3,}/g, "\n\n").trim();
  if (cleaned.length < 60 && text.trim().length >= 200) return { text, removed: 0 };
  return { text: cleaned, removed };
}

/**
 * 通道可用性：哪些域名不值得再试，由 channel 画像按“它自己上次回了什么”决定。
 *
 * 以前这里是一份写死的登录墙域名表（知乎/百科/小红书/豆瓣…）。那份表的两个毛病实测都遇到过：
 * 表内的站点偶尔能读到公开部分，提前拒掉是白丢证据；表外的站点照样号验证码/403，
 * 静态表永远追不上。现在只在画像里记着“硬拒过”时才提前失败。
 */
function channelSkip(url: string): { verdict: ChannelVerdict; reason: string } | null {
  return skipReason(url);
}


/**
 * 分享短链：App 内“分享”出来的地址（v.douyin.com/xxxx、t.cn/xxxx 这类）。
 * 短链本身没有正文，但它 302 之后的目标地址里通常带着真正的资源 ID
 * （抖音是 ?sec_uid=，主页分享页形如 iesdouyin.com/share/user/<uid>?sec_uid=…）。
 * 先把短链解开、还原成主页地址再抓，比直接抓短链有用得多。
 */
const SHORT_LINK_HOSTS: readonly RegExp[] = [
  /(^|\.)v\.(douyin|iesdouyin)\.com$/,
  /(^|\.)t\.cn$/,
  /(^|\.)(dwz\.cn|url\.cn|tinyurl\.com)$/,
];

/** 宿主平台的“主页/分享页”形态：能从中抽出稳定的用户标识。 */
const PROFILE_URL_PATTERNS: readonly RegExp[] = [
  /(^|\.)(douyin|iesdouyin)\.com$/,
  /(^|\.)(xiaohongshu|weibo|zhihu|bilibili)\.com$/,
];

function isShortLink(url: string): boolean {
  try {
    const host = new URL(url).hostname.replace(/^www\./, "");
    return SHORT_LINK_HOSTS.some((pattern) => pattern.test(host));
  } catch {
    return false;
  }
}

/**
 * 从跳转后的地址里还原出“能直接渲染的主页地址”。
 * 抖音的分享页把 sec_uid 放在查询串里，直接拿它拼主页地址，比用手机号/uid 更稳。
 */
function profileUrlFromRedirect(finalUrl: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(finalUrl);
  } catch {
    return null;
  }
  const host = parsed.hostname.replace(/^www\./, "");
  if (!PROFILE_URL_PATTERNS.some((pattern) => pattern.test(host))) return null;

  const secUid = parsed.searchParams.get("sec_uid");
  if (secUid !== null && /^MS4wLjAB[A-Za-z0-9_-]+$/.test(secUid) && /(douyin|iesdouyin)\.com$/.test(host)) {
    return `https://www.douyin.com/user/${secUid}`;
  }
  // 其余平台（知乎/微博/小红书…）跳转目标本身就是主页地址，原样返回
  return finalUrl;
}

/** 解开短链；解不开或跳转目标就是原地址时返回 null，交回正常流程。 */
async function resolveShortLink(
  url: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<string | null> {
  try {
    const probe = await requestText(url, {
      timeoutMs: Math.min(timeoutMs, 8_000),
      signal,
      maxBytes: 400_000,
    });
    const finalUrl = probe.finalUrl;
    if (finalUrl === url || finalUrl.length === 0) return null;
    return profileUrlFromRedirect(finalUrl) ?? finalUrl;
  } catch {
    return null;
  }
}

/**
 * 索引/检索结果页：URL 形状就是“搜索式”（/search、/titlesearch、?q=…），不是在读一篇文章。
 *
 * 以前这类页一进来就判失败（“只有链接没有答案”），结果“答案在索引页后面一层”的题
 * 全断在入口。现在的用法：判出形状后照常解析，抽得到条目就当入口用（渲染成候选清单
 * 让模型挑详情页），抽不到条目才判失败，并说清是“缺查询参数”而不是“被站点拒绝”。
 *
 * 注意：栏目列表页（/list、/page/2）同样不拦截——统计条数、列出某时间段全部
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

/**
 * 这个地址是不是“搜索式”地址（搜索引擎结果页、站内检索页）。
 *
 * 给 Agent 层用：这一类页抓回来只有别人的标题和摘要，既不能当正文证据，
 * 也不值得花一次抓取预算——要正文就去打开结果条目本身。
 */
export function isSearchUrl(url: string): boolean {
  return isSearchPage(url);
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
  /**
   * 原始 HTML 字节数。
   * 正文/HTML 比例极低（例如 70KB 的 HTML 只抽出 800 字）说明抓到的是 JS 壳或反爬页，
   * 这种页每个地址返回的都一样，继续抓同一域名纯属烧时间。
   */
  readonly htmlBytes?: number;
  readonly via: "direct" | "firecrawl" | "proxy" | "none";
  /**
   * 按题目关键词从**全文**挑出来的展示片段（含“非连续段落”标注）。
   *
   * 只在给了 focus、且全文比展示预算长时才存在：`text` 是按前 N 字截断的，
   * 长文档的关键段落常在截断之外，这里补一份“定位过的”版本给调用方替换展示。
   */
  readonly focusText?: string;
  /**
   * 字段线索（「字段名：值」），从**全文**抽，不受 `maxChars` 截断影响。
   *
   * 以前是工具层拿 `page.text`（已截断）去抽，年报/公告中后段的表格行永远抽不到。
   */
  readonly fieldNotes?: string;
  /** 页面结构（列表项/分页/文献元数据），列表页与论文页才有内容。 */
  readonly structure?: PageStructure;
  /**
   * 本页本身是索引/检索结果页（URL 形状就是搜索式，不是在读一篇文章）。
   *
   * 这种页的价值在于“它指向哪些详情页”，不在正文：正文常是栏目说明或空壳，
   * 真正的答案在条目背后那一层。判据只看 URL 形状与条目规模，跟题目、站点无关。
   */
  readonly indexPage?: boolean;
  /** 页面内嵌的结构化数据（ld+json / __NEXT_DATA__）里抽出的键值，动态页常靠它给数据。 */
  readonly facts?: readonly string[];
  /** 页面里像图表/截图的图片（按面积与位置排序）。图表题的答案只在图片像素里。 */
  readonly images?: readonly PageImage[];
  /** 页面里指向原始数据文件的链接（.ipynb/.csv/.json）：比读图更可靠的兜底。 */
  readonly dataLinks?: readonly DataLink[];
  /** 被当成侧栏/推荐区剔除的行数（用于告诉模型“这些不是正文”）。 */
  readonly strippedLines?: number;
  /**
   * 这次抓取是被通道画像直接跳过的（根本没发出请求）。
   *
   * 这种结果不能再拿去记账：画像的跳过文案里带着上一次的失败原因，
   * 记一次就会把“原因”套娃再叠一层，几轮之后错误信息膨胀到几百字，还让域名永远跳不过去。
   */
  readonly channelSkipped?: boolean;
  readonly error?: string;
}

/** 媒体类型：静态图 / 动图 / 视频。题面要“gif 图链接”时，动图和视频才是候选。 */
export type MediaKind = "image" | "animated" | "video";

/** 网页里的一个媒体文件（图片、动图、视频）。 */
export interface PageImage {
  readonly url: string;
  readonly alt: string;
  /** 这个地址指向哪种文件；由扩展名判定，判定不了按静态图算。 */
  readonly kind?: MediaKind;
  /**
   * 真图注：<figcaption> 或同容器里 class 含 caption 的兄弟节点。
   *
   * 为什么不直接用 alt：很多站点（WordPress/Ghost 模板）把 alt 写成整篇文章标题，
   * 它说明的是“这篇讲的什么”，不是“这张图画的什么”。排序时拿它打分，
   * 全篇文章的图都会因为标题里的词一起加分，真正的数据图反而被压到后面。
   */
  readonly caption?: string;
  readonly width: number | null;
  readonly height: number | null;
  /** 是否是正文里的配图（而不是页头 logo、侧栏头像这类装饰图）。 */
  readonly inContent?: boolean;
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
  /**
   * 可选的题目关键词。给了就从**全文**里挑相关片段，而不是只截前 N 字——
   * 长公告/年报的关键表格常常在一两万字之后，按前 4000 字截断必然把它切掉。
   */
  readonly focus?: string;
}

/** 抓取单个页面。失败时返回 ok=false 和可读的原因，不抛异常。 */
/**
 * 搜索引擎的跳转链接：百度 /link?url=、360 /link?m=、Google /url?q= 这类。
 * 它们自己没有正文，原样抓下来只有几百字符的空壳页——实测一道三人信息题里 4 次抓取
 * 全折在这上面，账本上一条正文都没落下。判据只看“路径像跳转 + 带目标参数”，
 * 不认具体站点，换一家引擎照样成立。
 */
export function isEngineRedirectLink(url: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (!/\/link\b|\/url\b|\/redirect\b/i.test(parsed.pathname)) return false;
  for (const key of ["url", "q", "u", "m", "target"]) {
    const value = parsed.searchParams.get(key);
    if (value !== null && value.length > 8) return true;
  }
  return false;
}

/** 把跳转链接换出真实地址：参数是明文就直接用，是编码串就跟着重定向走一步、再读页面里的跳转语句。 */
async function resolveEngineRedirectLink(
  url: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<string | null> {
  try {
    const parsed = new URL(url);
    for (const key of ["url", "q", "u", "target"]) {
      const raw = parsed.searchParams.get(key);
      if (raw === null) continue;
      let value = raw;
      if (!/^https?:\/\//i.test(value)) {
        try {
          value = decodeURIComponent(raw);
        } catch {
          value = raw;
        }
      }
      if (/^https?:\/\//i.test(value)) return value;
    }
  } catch {
    // 参数不合法就走下面的重定向探测
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.min(timeoutMs, 8000));
  try {
    const response = await fetch(url, { redirect: "manual", signal: signal ?? controller.signal });
    const location = response.headers.get("location");
    if (location !== null && /^https?:\/\//i.test(location)) return location;
    if (response.status >= 300 && response.status < 400) return null;
    const body = await response.text();
    const patterns = [
      /URL='([^']+)'/i,
      /location\.replace\(["']([^"']+)["']\)/i,
      /location\.href\s*=\s*["']([^"']+)["']/i,
      /http-equiv=["']?refresh["']?[^>]*url=([^"'>\s]+)/i,
    ];
    for (const pattern of patterns) {
      const matched = pattern.exec(body);
      if (matched && /^https?:\/\//i.test(matched[1])) return matched[1].replace(/&amp;/g, "&");
    }
    return null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 抓一页，并把“这个域名这次给了什么”记进通道画像。
 *
 * 记账放在最外层：内部分支有十几处 return，逐个埋点迟早漏；
 * 结论只看 outcome 的“状态码 + 失败原文 + 是否拿到正文”，与具体走的是直连还是渲染无关。
 */
export async function fetchPage(rawUrl: string, options: FetchOptions = {}): Promise<FetchOutcome> {
  const outcome = await fetchPageInternal(rawUrl, options);
  recordChannelOutcome(outcome);
  return outcome;
}

/** 这次抓取该怎么记账（导出供探针喂合成结果，不依赖真网络）。 */
export function recordChannelOutcome(outcome: FetchOutcome): void {
  // 被画像跳过（压根没发请求）不算一次新结论：记了会把上一次的原因再套一层
  if (outcome.channelSkipped === true) return;
  const host = hostOfUrl(outcome.finalUrl.length > 0 ? outcome.finalUrl : outcome.url);
  if (host.length === 0) return;
  if (outcome.ok) {
    recordOutcome(host, "ok");
    return;
  }
  const error = outcome.error ?? "";
  const verdict: ChannelVerdict =
    outcome.status === 429 ? "blocked"
      : outcome.status === 401 || outcome.status === 403 || outcome.status === 412 || outcome.status === 451 ? "login-wall"
        : /超时|timeout/i.test(error) ? "timeout"
          // 只认真正的验证页标记。「拦截」这种泛词不能算——"可能是反爬拦截页"只是个猜测，
          // 把它升成 captcha（一次就跳的硬判定）会整站拉黑，实测把本地短页判成了验证页。
          : /验证码|人机验证|安全验证|滑动验证|访问验证|Just a moment|cf-browser-verification|访问过于频繁/i.test(error) ? "captcha"
            : /正文过短|空壳|JS 渲染壳|JS 渲染页/.test(error) ? "js-shell"
              : "error";
  // "error" 不入画像的可跳过档：404/参数错是单页问题，不代表整个域名不能用
  recordOutcome(host, verdict, error);
}

async function fetchPageInternal(rawUrl: string, options: FetchOptions = {}): Promise<FetchOutcome> {
  let url = normalizeUrl(rawUrl);
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxChars = options.maxChars ?? DEFAULT_MAX_CHARS;

  if (url === null) {
    return emptyOutcome(rawUrl, "URL 不合法，只支持 http/https");
  }

  // 搜索引擎跳转链接先换出真实地址：不然抓到的永远是那个空壳跳转页
  if (isEngineRedirectLink(url)) {
    const resolved = await resolveEngineRedirectLink(url, timeoutMs, options.signal);
    if (resolved !== null) url = resolved;
  }

  // 分享短链先解开：它自己没正文，跳转目标里才有 sec_uid / 真实页面
  if (isShortLink(url)) {
    const resolved = await resolveShortLink(url, timeoutMs, options.signal);
    if (resolved !== null) url = resolved;
  }

  /**
   * 登录墙特判只在“没有登录态”时成立。
   *
   * 配了这个域名的 Cookie 之后，它就不再是墙：8 秒的试探性抓取会把渲染掐断在半路，
   * 反而让“配了 cookie 也读不到”变成固定结论。带登录态就走正常抓取流程，给足时间。
   */
  const hasLoginCookie = cookieHeaderFor(url) !== null;
  const known = hasLoginCookie ? null : channelSkip(url);
  if (known !== null) {
    // 画像里记着“硬拒/连续失败”的域名也先让 Firecrawl 试一次（它带渲染与住宅出口，
    // 站点态度可能已经变了）；但只给 8 秒：这类站点大概率读不到，不能一次吃掉半题预算。
    const rescued = await rescue(url, maxChars, { ...options, timeoutMs: Math.min(timeoutMs, 8_000) });
    if (rescued !== null) return rescued;
    return {
      ...emptyOutcome(
        url,
        `${describeVerdict(known.verdict)}（本域名最近一次：${known.reason}）。`
          + "这不是换 id/换路径能解决的：用原标题整串加引号再检索一次去找镜像页，或换同主题的其它来源。",
      ),
      // 没发请求就不记账：否则跳过文案会被当成新的失败再记一遍，原因层层套娃
      channelSkipped: true,
    };
  }

  /**
   * 索引页不再当成死路。
   *
   * 以前这里直接 `return emptyOutcome("这是站内搜索页/列表页，里面只有链接没有答案")`，
   * 结果凡是“答案在索引页后面一层”的题（公告库、新闻栏目、文献库、榜单页）全都断在这里：
   * 工具明明能抽列表结构（见 extractStructure），却根本没进解析。
   * 现在只记一个标记，照常解析；能不能用交给“有没有抽出条目”来判——
   * 抽到条目就当索引用，一条都抽不出才判失败（并说清是哪种失败）。
   */
  const indexLike = isSearchPage(url);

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
    // 错误页伪装成正文：港交所这类站点会把“页面已删除/已迁移”当成 200 返回，
    // 正文五百多字全是“请更新书签”，模型读完只会得出“公告里没有披露”。
    // 这种页必须判失败，并明确告诉模型换真实链接，而不是让它当成证据。
    if (looksLikeErrorPage(extracted.text)) {
      return {
        ...emptyOutcome(url, "这个地址返回的是“页面不存在/已迁移”的错误页，不是目标正文。请回到搜索结果换一条真实链接，或走站点自己的公告列表页找确切地址。"),
        status: response.status,
        finalUrl: response.finalUrl,
      };
    }
    // 验证/拦截页披着 200：正文写的是“请完成验证/请开启 JS/访问过于频繁”，一个字都不是公告正文。
    // 不判失败，模型就会把“请完成安全验证”当成披露内容去读，得出“公告里没有这个数”的结论。
    if (looksLikeChallenge(extracted.title) || (extracted.text.length < 800 && looksLikeChallenge(extracted.text))) {
      return {
        ...emptyOutcome(url, "该站点对匿名抓取返回了验证码/人机验证页（不是正文）：换来源，或拿原标题去搜别的域名下的镜像页"),
        status: response.status,
        finalUrl: response.finalUrl,
      };
    }
    // 栏目列表页的段落正文常常只有一百来字，但列表项才是真正的内容：
    // 只要抽到成规模的列表结构，就不算“正文过短”。索引页的门槛更低——
    // 它的正文本来就只有条目和栏目说明，抽到一条就说明这页是能用的入口。
    const hasList = extracted.structure.items.length >= (indexLike ? 1 : 5);
    // HTML 很大、抽出的正文却极少：这是 JS 壳的典型比例（频道页常在 1% 以下）。
    // 只看“正文长度”不够——这类页面能抽出几千字导航文本，全是噪声，正文并不短。
    const thinPayload = response.bytes > 200_000
      && extracted.text.length <= 6_000
      && extracted.text.length / response.bytes < 0.02;
    if ((extracted.text.length < 120 && !hasList) || thinPayload) {
      const rescued = await rescue(url, maxChars, options);
      // 救援拿的是渲染后的文字，原文里的图片/数据链接不能一起丢掉：
      // 图表题的图往往只在这份 HTML 里能定位到
      if (rescued !== null) return withPageAssets(rescued, extracted.images, extracted.dataLinks);
      return {
        ...emptyOutcome(url, indexLike
          // 索引页失败和正文页失败不是一回事：这不是“被拦了”，多半是抓到了搜索框本身
          ? "这是检索/索引页，但没有解析出任何条目（多半是纯表单页或 JS 渲染的搜索框）——这不是站点拒绝，而是缺查询参数。给它带上关键词/日期/页码参数，或改成该站的公告列表、栏目页地址再抓；也可以回到检索结果里直接挑详情页。"
          : "正文过短，可能是 JS 渲染页或反爬拦截页"),
        status: response.status,
        finalUrl: response.finalUrl,
        images: extracted.images,
      };
    }

    // 截断只作用于“给模型看的正文展示”，字段线索与关键词定位一律拿全文算：
    // 年报、公告、招股书的正文动辄几万字，关键表格常在 4000 字之后，
    // 先截再抽等于主动把答案切掉（MiniMax 中期业绩那题就是这么丢的）。
    const fullText = extracted.text;
    const focus = (options.focus ?? "").trim();
    // 列表页的正文只是栏目说明，展示预算本来就更小，这里与工具层保持一致
    const bodyLimit = extracted.structure.items.length >= 8 ? 1_200 : maxChars;
    const focusText = focus.length > 0 && fullText.length > bodyLimit
      ? focusExcerpt(focus, fullText, bodyLimit)
      : undefined;

    return {
      ok: true,
      url,
      finalUrl: response.finalUrl,
      status: response.status,
      title: extracted.title,
      siteName: hostOf(response.finalUrl),
      publishedAt: extracted.publishedAt,
      eventDate: extracted.eventDate,
      text: truncate(fullText, maxChars),
      chars: fullText.length,
      htmlBytes: response.bytes,
      via: "direct",
      structure: extracted.structure,
      indexPage: indexLike,
      focusText,
      fieldNotes: fieldFacts(fullText),
      facts: extracted.facts,
      images: extracted.images,
      dataLinks: extracted.dataLinks,
      strippedLines: extracted.strippedLines,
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
    // 懒加载列表页要等 JS 挂条目：12 秒只够拿到页面骨架，得给渲染留时间
    const lazy = isLazyListPage(url);
    const target = lazy ? expandLazyListUrl(url) : url;
    const scraped = await firecrawlScrape(
      target,
      // 非列表页给“调用方剩余时间”与 12 秒取小：失败路径不能独占整题预算
      lazy ? 70_000 : Math.min(options.timeoutMs ?? 12_000, 12_000),
      lazy
        ? { waitForMs: 8_000, minimalBody: true, ignoreCache: true, maxChars: 400_000, cacheable: false }
        : {},
    );
    if (scraped.ok) {
      const raw = markdownToText(scraped.markdown);
      const stripped = stripSidebarSections(raw);
      // 列表页的价值在“标题 + 计数”：把降序前几名顶到正文最前，截断时不会被切掉
      const counted = lazy || countedRowsHint(scraped.markdown) ? countedListSection(scraped.markdown) : null;
      const text = counted === null ? stripped.text : `${counted}\n\n${stripped.text}`;
      // 错误页也走 Firecrawl 就白花额度：先判定，是错误页就不当成救援成功
      if (text.length >= 120 && !looksLikeErrorPage(text)) {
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
          strippedLines: stripped.removed,
        };
      }
    }
  }

  return tryProxy(url, options);
}

/**
 * 懒加载列表页：条目由 JS 挂上去，普通 HTTP 抓到的永远只是页面骨架。
 * 视频频道（/@xx/videos）、专栏/文章列表、商品列表都属于这一类。
 */
const LAZY_LIST_HINT = /(?:\/(?:videos?|shorts|playlist|lists?|channel|posts|articles|media|products)(?:\/|$|\?)|[?&](?:sort|tab|view)=)/i;
const LAZY_LIST_HOSTS: readonly RegExp[] = [
  /(^|\.)youtube\.com$/, /(^|\.)youtu\.be$/, /(^|\.)vimeo\.com$/, /(^|\.)bilibili\.com$/,
  /(^|\.)twitch\.tv$/, /(^|\.)instagram\.com$/, /(^|\.)tiktok\.com$/,
];

function isLazyListPage(url: string): boolean {
  try {
    const parsed = new URL(url);
    const host = parsed.hostname.replace(/^www\./, "");
    if (LAZY_LIST_HOSTS.some((pattern) => pattern.test(host)) && LAZY_LIST_HINT.test(parsed.pathname + parsed.search)) {
      return true;
    }
    return LAZY_LIST_HINT.test(parsed.pathname);
  } catch {
    return false;
  }
}

/**
 * 列表项自带的计数（播放量/阅读量/浏览量）：标题行后面紧跟“1.4M1y ago”“22K views”“1.1萬次觀看”。
 * 正文抽取会把这些数字当成噪声，模型没法比较大小；这里把「标题 + 紧随其后的计数」配对，
 * 归一成数字后降序排列，前 10 名单独成段，模型一眼就能看出最大项。
 * 不绑定任何站点结构：只要“上一行是标题、下一行是带 K/M/萬 的计数”就成立。
 */
const COUNT_LINE = /^([\d.,]+)\s*([KMB萬万])?(?:\s*\d+\s*(?:h|d|w|mo|m|y)\s*ago|\s*(?:views?|次觀看|次观看|次播放|播放|觀看|观看))/i;
const COUNT_SUFFIX: Readonly<Record<string, number>> = { K: 1e3, M: 1e6, B: 1e9, 萬: 1e4, 万: 1e4 };

function countFrom(line: string): number | null {
  const hit = COUNT_LINE.exec(line);
  if (hit === null) return null;
  const base = Number(hit[1].replace(/,/g, ""));
  if (!Number.isFinite(base)) return null;
  const suffix = (hit[2] ?? "").toUpperCase();
  const mult = COUNT_SUFFIX[suffix] ?? COUNT_SUFFIX[hit[2] ?? ""] ?? 1;
  return Math.round(base * mult);
}

/** 页面里是否有“多条带 K/M/萬 的计数行”——有就值得做一次计数列表提取。 */
function countedRowsHint(markdown: string): boolean {
  return /\n\s*[\d.,]+\s*(?:[KMB萬万])?\s*(?:\d+\s*(?:h|d|w|mo|m|y)\s*ago|(?:views?|次觀看|次观看|次播放))/i.test(markdown);
}

/** 从渲染后的 Markdown 里抽出带计数的条目，按数值降序取前 limit 名。 */
export function countedListSection(markdown: string, limit = 10): string | null {
  const lines = markdown.split(/\r?\n/).map((line) => line.trim());
  const rows: { title: string; value: number }[] = [];
  let pending = "";
  for (const line of lines) {
    if (line.length === 0) continue;
    const value = countFrom(line);
    if (value !== null) {
      if (pending.length > 0) rows.push({ title: pending, value });
      pending = "";
      continue;
    }
    const link = /^#{1,6}\s*\[(.+?)\]\(([^)]*)\)/.exec(line);
    if (link !== null) {
      pending = link[1].trim();
      continue;
    }
    // 普通短行也可以当标题候选；URL、纯数字、表格分隔线不参与
    if (line.length >= 4 && line.length <= 200 && !/^https?:/i.test(line) && !/^[\d.,\s]+$/.test(line)) {
      pending = line.replace(/\\([_*[\]()#<>|])/g, "$1").trim();
    }
  }
  if (rows.length < 5) return null;
  rows.sort((a, b) => b.value - a.value);
  const top = rows.slice(0, limit);
  const body = top
    .map((row, index) => `${index + 1}. ${row.value.toLocaleString("en-US")} | ${row.title.slice(0, 120)}`)
    .join("\n");
  // 这里数的是“这一次渲染拿到了多少条”，不是站点一共有多少条：
  // 频道页、商品列表这类懒加载页面只会渲染滚到过的部分（YouTube 频道常见只给前几百条），
  // 写成“共 N 条”会让模型把“已加载里的最大值”当成“全库最大值”，所以如实标注。
  return `[条目计数列表 · 按数值降序 · 已加载 ${rows.length} 条（懒加载页面可能只渲染了一部分，不代表全量）· 前 ${top.length} 名]\n${body}`;
}

/**
 * 有些列表站的默认布局只加载首屏，换成“全量网格”视图才会一次把条目全列出来。
 * 这里只补查询参数，不改路径、不解析页面结构。
 */
function expandLazyListUrl(url: string): string {
  try {
    const parsed = new URL(url);
    const host = parsed.hostname.replace(/^www\./, "");
    if (/(^|\.)youtube\.com$/.test(host)
      && /\/(?:@[^/]+|channel\/[^/]+|c\/[^/]+)\/videos\/?$/.test(parsed.pathname)) {
      if (!parsed.searchParams.has("flow")) parsed.searchParams.set("flow", "grid");
      parsed.searchParams.delete("view");
      parsed.searchParams.delete("sort");
      parsed.searchParams.delete("flow");
      parsed.searchParams.set("view", "0");
      parsed.searchParams.set("sort", "p");
      parsed.searchParams.set("flow", "grid");
      return parsed.toString();
    }
  } catch {
    // 解析失败就按原样抓
  }
  return url;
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
    // Markdown 正文里的图就是正文配图（Firecrawl 已经把页头/侧栏剔掉了）
    result.push({ url: absolute, alt, kind: mediaKindOf(absolute), width: null, height: null, inContent: true });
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
  readonly strippedLines: number;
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

  // 侧栏/推荐区剔除：这些区块的“人名/账号/榜单名”最容易冒充答案
  const stripped = stripSidebarSections(best);

  return {
    title,
    publishedAt,
    eventDate,
    text: stripped.text,
    structure,
    facts,
    images,
    dataLinks,
    strippedLines: stripped.removed,
  };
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
    // 导航/页头里的链接以前整段跳过。可是「学术交流」「通知公告」这类栏目入口恰好就在导航里，
    // 整段跳过等于把“换到列表页”的唯一入口堵死——首页抓下来只剩几条带日期的新闻，
    // 模型根本看不见栏目，只能回去继续换检索词。现在只跳过导航里的非栏目链接（见下）。
    const inChrome = node.closest("nav,header").length > 0;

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

    // 栏目入口：院系首页/导航里的“学术交流”“通知公告”这类链接。
    // 它们不算列表条目（没有日期、不是一篇文章），但正是换到列表页的入口。
    // 标签常常只有 2–4 个字（「学术交流」），所以这里不能用列表条目的 6 字下限。
    const isColumn = /\/(?:list|index)\d*\.(?:htm|html|jsp|php)$/i.test(absolute)
      || /\/list\d*\.(?:psp|aspx?)$/i.test(absolute);
    if (isColumn && text.length >= 2 && text.length <= 30) {
      // 「书记信箱：xxx@xx.edu」这类联系方式不是栏目，混进列表只会占位
      if (/[@：:]/.test(text)) return;
      if (sections.length < 40 && !seen.has(absolute)) {
        seen.add(absolute);
        sections.push({ title: text, url: absolute, date: null });
      }
      return;
    }
    /**
     * 导航栏里的“内容栏目”（新闻/公告/通知/学术/动态…）：以前整段丢掉。
     * 后果是首页抓下来模型看不见栏目入口，只能回去继续换检索词，或者自己拼一个
     * /news/、/tzgg/ 之类的路径去撞 404。这里把同源、标签短、像内容栏目的导航链接
     * 也收进栏目入口，模型就能顺着真实存在的链接进列表页。
     * 判据只有“同源 + 标签像内容栏目 + 标签短”，登录/注册/关于我们这类不会进来。
     */
    if (inChrome && text.length >= 2 && text.length <= 12 && CONTENT_COLUMN_LABEL.test(text)) {
      try {
        if (new URL(absolute).host === new URL(finalUrl).host && sections.length < 40 && !seen.has(absolute)) {
          seen.add(absolute);
          sections.push({ title: text, url: absolute, date: null });
        }
      } catch {
        // 解析不了就当时没有这条
      }
    }
    if (inChrome) return;

    if (text.length < 6 || text.length > 120) return;
    if (seen.has(absolute)) return;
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
    sections: sections.slice(0, 40),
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
 *   - og:image 排最前（它通常是文章主图），其余按在页面里出现的顺序，最多 24 张（候选池，
 *     读哪几张由相关性排序决定，见 MAX_PAGE_IMAGES）。
 * 图表题的答案只看得到在这里：正文是文字，曲线上的数值只存在于图片像素里。
 */
const IMAGE_NOISE = /(logo|favicon|icon|avatar|sprite|badge|qrcode|qr_?code|placeholder|spacer|blank|loading|spinner|emoji|button|share|wechat|weixin|weibo|douyin|arrow|yt3\.ggpht\.com|measurement|gen_204|beacon|analytic)/i;
/**
 * 文件型媒体的扩展名。
 *
 * 判“这是不是一条能直接打开的直链”只看扩展名，不看站点：题面要“gif 图链接”时，
 * 回答 .html 的文章页没有意义——点开是人家的页面，不是那张图。
 */
const MEDIA_FILE_EXT = /\.(gif|apng|png|jpe?g|webp|avif|bmp|tiff?|mp4|webm|mov|m4v|mkv|mp3|m4a|ogg|wav)(?:$|[?#])/i;
const VIDEO_FILE_EXT = /\.(mp4|webm|mov|m4v|mkv|m3u8)(?:$|[?#])/i;
const ANIMATED_FILE_EXT = /\.(gif|apng)(?:$|[?#])/i;

/** 按扩展名给媒体分类（判定不了就是静态图）。 */
export function mediaKindOf(url: string): MediaKind {
  if (VIDEO_FILE_EXT.test(url)) return "video";
  if (ANIMATED_FILE_EXT.test(url)) return "animated";
  return "image";
}

/**
 * 懒加载属性。
 *
 * 真实地址常藏在 data-* 里，src 只是一张 grey.jpg 占位图。以前无条件先取 src，
 * 结果一个 gif 合集页只认出 1 张图，另外 7 张全丢——模型只能拿文章页地址当答案。
 * 这里把每个候选都拿出来打分（有媒体扩展名、不像占位图的分高），不认哪个属性名“应该”优先。
 */
const MEDIA_URL_ATTRS = ["data-original", "data-src", "data-lazy-src", "data-actualsrc", "data-lazy", "data-url", "src"] as const;

/** 地址里出现这些词的多半是占位图/埋点，不是内容媒体。 */
const PLACEHOLDER_URL = /(placeholder|spacer|blank|loading|lazy|transparent|pixel|1x1|grey|gray|noimage|no-image|empty)/i;

/** 从同一元素的多个候选地址里挑最像“真文件”的那个；分数相同按属性顺序取前。 */
function pickMediaUrl(candidates: readonly string[], baseUrl: string): string | null {
  let best: string | null = null;
  let bestScore = -1;
  for (const candidate of candidates) {
    const value = candidate.trim();
    if (value.length === 0 || value.startsWith("data:")) continue;
    let absolute = "";
    try {
      absolute = new URL(value, baseUrl).toString();
    } catch {
      continue;
    }
    if (!/^https?:/i.test(absolute)) continue;
    let score = 0;
    if (MEDIA_FILE_EXT.test(absolute)) score += 3;
    if (!PLACEHOLDER_URL.test(absolute)) score += 1;
    if (score > bestScore) {
      bestScore = score;
      best = value;
    }
  }
  return best;
}

/**
 * 媒体附近的说明文字：离它最近的一段短文字（标题、小标题、说明句）。
 *
 * 图注/alt 常是空的，gif 合集页把“AI狗熊版本 / AI奶娃版本”写在小标题里，
 * 只有把这段贴到图片上，模型才分得出哪条直链是题面要的那个。
 * 只收 2~40 字的短句，且跳过导航/按钮类文字，避免把栏目标签当成图注。
 */
const LABEL_NOISE = /^(首页|上一页|下一页|尾页|登录|注册|搜索|分享|收藏|评论|点赞|关注|更多|返回|版权|免责|广告)/;
function nearbyLabel(node: cheerio.Cheerio<any>): string {
  let current = node;
  for (let hop = 0; hop < 4 && current.length > 0; hop += 1) {
    let sibling = current.prev();
    for (let step = 0; step < 3 && sibling.length > 0; step += 1) {
      if (sibling.find("img, video, picture").length > 0) {
        sibling = sibling.prev();
        continue;
      }
      const text = cleanText(sibling.text()).replace(/[|｜·]+$/g, "").trim();
      if (text.length >= 2 && text.length <= 40 && !LABEL_NOISE.test(text)) return text;
      sibling = sibling.prev();
    }
    current = current.parent();
  }
  return "";
}

/**
 * 一页最多留几张候选图。
 * 原来是 8 张、按页面出现顺序截断：长文章（技术博客、图文教程）常有二三十张图，
 * 真正含数值的那张往往排在十几位，被截断后连候选都不是，读图只能读到开头的示意图。
 * 放宽到 24 张只是**候选池**，读哪几张仍由“文件名/图注与题目的重合度”排序后决定，
 * 视觉调用次数一分不多。
 */
const MAX_PAGE_IMAGES = 24;

export function collectImages($: cheerio.CheerioAPI, finalUrl: string): PageImage[] {
  const result: PageImage[] = [];
  const seen = new Set<string>();

  const push = (raw: string, alt: string, width: number | null, height: number | null, inContent = false, caption = ""): void => {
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
    if (!inContent && width !== null && height !== null && width < 160 && height < 160) return;
    if (result.length >= MAX_PAGE_IMAGES) return;
    seen.add(absolute);
    result.push({
      url: absolute,
      alt: alt.replace(/\s+/g, " ").trim().slice(0, 80),
      caption: caption.replace(/\s+/g, " ").trim().slice(0, 160),
      kind: mediaKindOf(absolute),
      width,
      height,
      inContent,
    });
  };

  const og = $('meta[property="og:image"], meta[name="og:image"]').first().attr("content");
  if (typeof og === "string") push(og, $('meta[property="og:title"]').attr("content") ?? "文章主图", null, null, true);
  // 页面自报的其它媒体地址：社交卡片的视频、站点声明的图片，都是现成的直链
  for (const [selector, label] of [
    ['meta[property="og:video"], meta[property="og:video:url"], meta[property="og:video:secure_url"]', "页面主视频"],
    ['meta[property="twitter:image"], meta[name="twitter:image"], link[rel="image_src"]', "页面主图"],
  ] as const) {
    $(selector).each((_, element) => {
      const content = ($(element).attr("content") ?? $(element).attr("href") ?? "").trim();
      if (content.length > 0) push(content, label, null, null, true);
    });
  }

  $("img").each((_, element) => {
    const node = $(element);
    // 真实地址可能写在 data-* 里（src 只是 grey.jpg 占位图），也可能在 srcset 里：
    // 全部摊开打分后取最像真文件的那个，而不是“谁排在前面就信谁”。
    const candidates: string[] = [];
    for (const attr of MEDIA_URL_ATTRS) {
      const value = (node.attr(attr) ?? "").trim();
      if (value.length > 0) candidates.push(value);
    }
    const srcset = (node.attr("srcset") ?? node.attr("data-srcset") ?? "").trim();
    if (srcset.length > 0) {
      // srcset 的每一项是“地址 1.5x”或“地址 640w”，取地址部分
      for (const part of srcset.split(",")) {
        const url = part.trim().split(/\s+/)[0] ?? "";
        if (url.length > 0) candidates.push(url);
      }
    }
    const src = pickMediaUrl(candidates, finalUrl);
    if (src === null) return;
    const alt = node.attr("alt") ?? node.attr("title") ?? node.attr("aria-label") ?? "";
    // 真图注：<figure><figcaption> 优先，其次同容器里 class 含 caption 的兄弟节点，
    // 都没有就看紧挨着的前一段短文字（合集页把“AI奶娃版本”写在小标题里）。
    const figCaption = node.closest("figure").find("figcaption").first().text();
    const caption = figCaption.trim().length > 0
      ? figCaption
      : (node.parent().find("[class*=caption], [class*=Caption], [class*=desc], [class*=Desc]").first().text()
        || nearbyLabel(node));
    const width = toPixels(node.attr("width"));
    const height = toPixels(node.attr("height"));
    // 正文配图判定：图够大，或者它落在正文化容器里。
    // 微博/公众号的榜单截图常是 1:1 长图，DOM 上就在 post 正文容器里，
    // 之前只按尺寸判断，会把这类截图当图标丢掉，模型只能去文字里瞎猜。
    const inContentRaw = (width ?? 0) >= 240
      || (height ?? 0) >= 240
      || node.closest("article, main, [class*=content], [class*=article], [class*=status], [class*=pic], [class*=photo], [class*=media], [class*=detail], [class*=post]").length > 0;
    // 但“在正文容器里”不等于“是正文配图”：微博的会员图标、头像、占位图都嵌在正文容器里。
    // 这类图的文件名有明显特征（vip_7.png / xxx_default.png / aria.png…），只降级、不剔除。
    const inContent = inContentRaw && !/(vip_|aria|avatar|default|icon|logo|badge|sprite|placeholder|yt3\.ggpht\.com)/i.test(src);
    push(src, alt, width, height, inContent, caption);
  });

  // 视频/音频：<video src>、<video><source src>、<audio src>，以及指向媒体文件的站内链接。
  // 题面要“视频/动图”时，能直接打开的文件地址只能从这里拿到。
  $("video, audio").each((_, element) => {
    const node = $(element);
    const direct = (node.attr("src") ?? "").trim();
    if (direct.length > 0) push(direct, node.attr("title") ?? "", toPixels(node.attr("width")), toPixels(node.attr("height")), true, nearbyLabel(node));
    node.find("source").each((__, source) => {
      const src = ($(source).attr("src") ?? "").trim();
      if (src.length > 0) push(src, node.attr("title") ?? "", null, null, true);
    });
  });

  // 背景图（部分站点的榜单截图用 background-image 挂出来）
  $("[style*=background-image]").each((_, element) => {
    if (result.length >= MAX_PAGE_IMAGES) return;
    const style = ($(element).attr("style") ?? "");
    const match = /background-image\s*:\s*url\(['"]?([^'")]+)['"]?\)/i.exec(style);
    if (match === null) return;
    push(match[1], "", null, null, true);
  });

  // 有媒体扩展名的链接（博客常把图表放在 <a href=".../fig1.png"> 里，视频站把成片放在 .mp4 上）
  $("a[href]").each((_, element) => {
    if (result.length >= MAX_PAGE_IMAGES) return;
    const href = ($(element).attr("href") ?? "").trim();
    if (!MEDIA_FILE_EXT.test(href)) return;
    push(href, $(element).text(), null, null, true);
  });

  // 正文配图排前面：读图时优先读它们
  return result.sort((left, right) => Number(right.inContent === true) - Number(left.inContent === true));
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
/** 结果区里优先露脸的栏目类型：内容是“会更新的一串条目”的那种栏目。 */
const CONTENT_COLUMN_LABEL = /(通知|公告|学术|报告|讲座|论坛|会议|动态|新闻|交流|公示|活动|科研)/;

/**
 * 栏目入口排序：导航里有三十多个标签，结果预算只够露 20 个，
 * 露哪些直接决定模型找不找得到路。这里按“标签像不像内容栏目”分组，
 * 组内保持页面原顺序——只认标签用词，不认站点。
 */
function rankSections(sections: readonly ListItem[]): ListItem[] {
  const content = sections.filter((item) => CONTENT_COLUMN_LABEL.test(item.title));
  const rest = sections.filter((item) => !CONTENT_COLUMN_LABEL.test(item.title));
  return [...content, ...rest].slice(0, 20);
}

/**
 * 按“条目标题与你给的关键词有多少交集”排序条目，组内保持页面原顺序。
 *
 * 起因：长索引页（一年几十上百条公告）固定露前 20 条时，题面要的那一条经常排在第 40 条之后，
 * 模型只能顺着分页一页页翻。关键词是模型自己从题面抽的（走 focus 参数），
 * 这里只做交集计数，不认站点、不认题目类型。
 */
function rankListItems(items: readonly ListItem[], focus: string): readonly ListItem[] {
  const tokens = focus
    .split(/\s+/)
    .map((token) => token.trim())
    .filter((token) => token.length >= 2);
  if (tokens.length === 0) return items;
  const scored = items.map((item, index) => {
    let score = 0;
    for (const token of tokens) {
      if (!item.title.includes(token)) continue;
      score += token.length >= 4 ? 2 : 1;
    }
    return { item, index, score };
  });
  const hits = scored.filter((entry) => entry.score > 0);
  // 一条都没命中时保持页面原顺序：说明这页跟题面确实无关，排序没有意义
  if (hits.length === 0) return items;
  return [...hits.sort((left, right) => right.score - left.score || left.index - right.index),
    ...scored.filter((entry) => entry.score === 0)]
    .map((entry) => entry.item);
}

export function renderStructure(
  structure: PageStructure,
  options: { readonly focus?: string; readonly indexPage?: boolean } = {},
): string {
  const lines: string[] = [];

  const knownTitle = structure.citationTitle !== null && structure.citationTitle.length > 0;
  if (knownTitle || structure.citationAuthors.length > 0) {
    const parts: string[] = [];
    if (knownTitle) parts.push(`题名: ${structure.citationTitle ?? ""}`);
    if (structure.citationAuthors.length > 0) parts.push(`作者: ${structure.citationAuthors.join("、")}`);
    lines.push(`文献元数据: ${parts.join("｜")}`);
  }

  // 索引页的正文本来就只有条目，门槛放到 1 条；普通文章页仍要 5 条以上才算“列表”
  const minItems = options.indexPage === true ? 1 : 5;
  if (structure.items.length >= minItems) {
    const ranked = rankListItems(structure.items, options.focus ?? "");
    const byFocus = ranked !== structure.items && options.focus !== undefined && options.focus.length > 0;
    const withDate = structure.items.filter((item) => item.date !== null).length;
    const range = dateRange(structure.items);
    lines.push(
      `列表结构: 本页 ${structure.items.length} 条带标题的链接，其中 ${withDate} 条带日期`
      + (range.length > 0 ? `（本页日期范围 ${range}）` : "")
      + (structure.nextPage !== null ? "；页面里有“下一页”" : "")
      + (byFocus ? "；条目已按与你给的关键词的相关度排序" : ""),
    );
    for (const item of ranked.slice(0, 20)) {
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
    // 栏目入口可能是一整套导航（首页 30 多个栏目标签），同一站点前缀反复出现会吃掉整个结果预算，
    // 所以跟第一个栏目同源的链接一律缩成相对路径——模型照样能拼回绝对地址。
    const picked = rankSections(structure.sections);
    let origin = "";
    try {
      origin = new URL(picked[0].url).origin;
    } catch {
      origin = "";
    }
    const shorten = (raw: string): string => (origin.length > 0 && raw.startsWith(origin) ? raw.slice(origin.length) || "/" : raw);
    const entries = picked
      .map((item) => `${item.title.slice(0, 14)} → ${shorten(item.url).slice(0, 60)}`)
      .join("；");
    const omitted = structure.sections.length - picked.length;
    lines.push(`栏目入口: ${entries}${omitted > 0 ? `（另有 ${omitted} 个导航标签未列出）` : ""}`);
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

/**
 * 错误页识别：HTTP 200，但正文是一段“页面已删除/已迁移/找不到”的模板文案。
 *
 * 港交所 listconews 的链接只要日期或文件名不对，返回的就是这种页：中英繁体三段
 * 同样的话、五百多字、标题还是机构名。不识别就会当成“公告正文”，模型读完得出
 * “公告里没有披露这个数”，整道题作废（实测 h3 就是这样交白卷的）。
 * 只对短正文生效，正常长文里偶尔出现“404”字样不会被误判。
 */
const ERROR_PAGE_WORDS = /页面不存在|网页不存在|頁面不存在|網頁不存在|页面未找到|頁面未找到|页面已删除|頁面已刪除|已删除或已迁移|已刪除或已遷移|位置已更改|位置已變更|变更名称或被删除|變更名稱或被刪除|no longer available|page requested may have been relocated|404 not found|404 error/i;

function looksLikeErrorPage(text: string): boolean {
  if (text.length > 1_500) return false;
  return ERROR_PAGE_WORDS.test(text);
}

/**
 * 跳转壳提示：请求地址和落地地址差得远时，明确告诉模型“你落到了别的页面”。
 *
 * 实测：platform.minimaxi.com/document/Announcement?key=xxx 会 302 到
 * platform.minimax.cn/docs/guides/models-intro（开放平台的模型介绍页），
 * 抓回来 2000 多字与题目无关的正文却标成“成功”，模型直接当证据用了。
 * 同一站点内的短链、参数跳转不算（避免噪音），只在换站或换栏目时提示。
 */
function jumpNote(requested: string, landed: string): string | null {
  try {
    const from = new URL(requested);
    const to = new URL(landed);
    if (from.href === to.href) return null;
    const sameHost = from.hostname.replace(/^www\./, "") === to.hostname.replace(/^www\./, "");
    if (sameHost && from.pathname === to.pathname) return null;
    const fromSection = from.pathname.split("/").filter(Boolean)[0] ?? "";
    const toSection = to.pathname.split("/").filter(Boolean)[0] ?? "";
    if (sameHost && fromSection.length > 0 && fromSection === toSection) return null;
    return [
      `跳转提示: 请求的是 ${from.href}，实际落到 ${to.href}（${sameHost ? "同站换了栏目" : "跨站跳转"}）`,
      "这个页面很可能不是你要的正文页（首页/介绍页/登录页常这样接住深链）。若正文对不上题目，请回搜索结果换一条链接，别用这里的文字作答。",
    ].join("\n");
  } catch {
    return null;
  }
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

/** 只留字母数字的词，用来比较“这条 alt 是不是就是文章标题”。 */
function labelWords(text: string): string[] {
  return (text.toLowerCase().match(/[a-z0-9\u4e00-\u9fa5]+/g) ?? []).filter((word) => word.length > 1);
}

/**
 * alt 和图名高度重合时，把它当成“整篇主题标签”丢掉。
 *
 * 模板常把整篇文章标题写进每张图的 alt：它只能说明“这张图属于哪篇文章”，
 * 对“哪张图才是准确率曲线”毫无区分力，留着只会让错图排到第一位
 * （fast.ai 那题就是第一张图带着整篇标题当 alt，第二、三张 alt 为空，排序被它压平）。
 */
function overlapsTitle(alt: string, title: string): boolean {
  const altWords = labelWords(alt);
  const titleWords = labelWords(title);
  if (altWords.length === 0 || titleWords.length === 0) return false;
  const titleSet = new Set(titleWords);
  const hit = altWords.filter((word) => titleSet.has(word)).length;
  return hit / altWords.length >= 0.6;
}

/** 排序与展示用的图注：真图注优先，标题式 alt 一律留空。 */
function imageLabel(image: PageImage, pageTitle: string): string {
  const caption = (image.caption ?? "").trim();
  if (caption.length > 0) return caption;
  const alt = (image.alt ?? "").trim();
  if (alt.length === 0) return "";
  return overlapsTitle(alt, pageTitle) ? "" : alt;
}

export const webFetchTool: ToolDefinition = {
  name: "web_fetch",
  description: "抓取指定网页、PDF 或学术接口 JSON 并提取正文（自动去导航广告、兼容 GBK 编码、跟随重定向、支持年报/公告 PDF 文本抽取），返回标题、发布时间、活动/报告时间、字段线索（日期/作者/来源/编号/播放量等精确值就近摘出）、正文片段；如果页面是栏目列表页，还会整理出「日期 | 标题 | 链接」列表、分页线索，以及页面自报的「共 N 条 / 共 M 页」；站内搜索页/检索结果页会标成「索引/检索结果页」并给出候选详情页条目（本页只是入口，不是正文）。如果是论文/文献页，会额外给出题名与作者。统计条数、按时间段清点通知、查论文作者时都应打开列表页或论文页，不要只看检索摘要。查论文/作者/期刊/DOI 时可以直接传 Crossref（https://api.crossref.org/works?query.bibliographic=关键词&rows=5）或 OpenAlex（https://api.openalex.org/works?search=关键词）的接口地址，会整理成按署名顺序的作者列表。财报、年报、招股书、交易所公告通常是 PDF，直接把 PDF 链接传进来即可。优先传搜索结果里的真实站点链接；360 的 so.com/link?m= 加密跳转无法解析，不要传。如果页面里有图表/截图/动图/视频，结果会单独列出“页面图片/媒体直链”及其文件地址（正文里嵌的标为“正文配图”，文件型媒体标为“动图/视频”）；题目要的是图片、动图、gif 或视频本身（“图链接/直链/原图/mp4”）时，答案就写这些文件地址，不要用网页地址顶替。题目问“图中哪几个点/曲线谁更高”“榜单/名单里第几名是谁”这类内容通常只存在于图片里，正文抽取不到，请用 read_chart 读取这些图片。页面里若链接了 .ipynb/.csv 等原始数据文件，也会列在“原始数据链接”里。正文里的侧栏、关注推荐、页脚导航会被自动剔除（剔除行数会说明），那些区块里的人名不是正文内容，不能当答案。",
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
    /**
     * 平台页先换同域接口。
     *
     * 微博/抖音的个人主页、帖子页是前端渲染的 SPA：直连永远只回 7KB 左右的 JS 壳
     * （标题就叫“微博”），正文一个字都抽不到，最后还被判成“反爬域名”整片跳过。
     * 数据本身是公开的，同域下的 JSON 接口就能拿到；接口读不到（没开放/被限流）再走原来的抓取。
     */
    const platformHit = platformApiFor(url);
    if (platformHit !== null) {
      const api = await fetchPlatformApi(platformHit, timeoutMs, ctx.signal, focus);
      if (api !== null) {
        return {
          text: `${api.text}\n\n来源：${platformHit.pageUrl}（经同域公开接口读取，不是页面壳）`,
          citations: [{ title: api.title, url: platformHit.pageUrl, siteName: null, snippet: null, publishedAt: null }],
          meta: {
            ok: true,
            status: 200,
            via: "platform-api",
            // 平台页的配图登记成“正文图片”：榜单/名单常只在截图里，系统会自动逐张读（list 模式读 2 张），
            // 不登记就只能靠模型自己想起来去读图——实测它常只读第 1 张海报就收笔。
            ...(api.images.length > 0 ? { contentImages: api.images } : {}),
          },
        };
      }
    }
    const page = await fetchPage(url, { timeoutMs, maxChars, signal: ctx.signal, focus });

    if (!page.ok) {
      return {
        text: [
          `抓取失败：${page.error ?? "未知原因"}`,
          `URL: ${url}`,
          "换路建议：别再在这个地址上换参数重试。同一内容通常还有别的域名整篇转载/镜像：把原标题（人名、账号名、日期、栏目名这些原样保留）整串加引号，用 web_search 再搜一次，取另一个域名下与你标题对得上的那一页——正文和配图往往一起搬过去了；也可以换同主题的新闻、公众号文章、论坛整理帖。",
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

    // 跳转壳：请求的是公告页，落到的是文档首页/模型介绍页时，正文再长也不是答案。
    // 不擅自判失败（正常短链也会换地址），只把“落到了别的页面”讲清楚。
    const redirectText = jumpNote(url, page.finalUrl) ?? "";

    const structureText = page.structure === undefined
      ? ""
      : renderStructure(page.structure, { focus, indexPage: page.indexPage === true });
    const itemCount = page.structure?.items.length ?? 0;
    /**
     * 索引页说明：告诉模型这一层的性质与用法。
     *
     * 少了这段，模型有两种错法：把栏目说明当成“正文里没有披露”，或者拿条目里的
     * 残缺标题当答案。这段只说“这一层是入口、答案在条目后面一层、怎么挑条目”，
     * 不涉及任何站点与题目。
     */
    const indexText = page.indexPage === true
      ? (itemCount > 0
        ? [
          "页面类型: 索引/检索结果页（本页不是正文页，栏目说明不能当答案出处）",
          `本页确实是要找的那一层入口：下面 ${itemCount} 条是候选详情页。挑法——按题面要的对象/年份/关键词，从条目里选标题对得上的那条，再用 web_fetch 打开它读正文；`,
          "条目上的日期/标题只能用来缩小范围（对不上年份、月份的整批跳过），答案仍要落到详情页正文里核对。",
        ].join("\n")
        : [
          "页面类型: 索引/检索结果页，但一条条目都没抽出来（多半是纯表单/空搜索页）",
          "这不是被拦截，是缺查询参数：给它带上关键词、日期区间或页码再抓，或换成该站的公告列表/栏目页地址；也可以回到检索结果里直接挑详情页。",
        ].join("\n"))
      : "";
    // 空壳页：正文只有一两百字、也没有列表条目。它既不是正文页也不是列表页，
    // 模型以前会顺着这种壳页的 list2/list3 一路翻下去，翻十页还是同一套壳。
    const shellText = page.chars < 400 && itemCount < 5 && page.indexPage !== true
      ? `空壳页提示: 本页正文只有 ${page.chars} 字、没抽出任何列表条目——多半是 JS 渲染壳、登录墙或栏目说明页。`
        + "这不是能当证据的正文页：不要顺着它的 list2/list3/?page= 分页继续翻（同一套壳，换编号也一样），"
        + "改抓检索结果里路径带年月日目录或文章编号的详情页。"
      : "";
    // 字段线索（日期/作者/来源/编号/播放量…）：精确值往往散落在正文和页脚里，
    // 单独抽一段摆在正文前面，模型不用在几千字里翻，也不用拿摘要里的残缺字段硬凑
    const fieldsText = page.fieldNotes ?? fieldFacts(page.text);
    // 内嵌 JSON 里的字段（动态页的数据在这里）单独一段，别和正文混在一起
    const factsText = page.facts !== undefined && page.facts.length > 0
      ? `页面内嵌数据（ld+json / __NEXT_DATA__，按出现顺序）:\n${page.facts.join("\n")}`
      : "";
    // 图片清单：图表/截图里的数值只能靠看图，正文里没有；
    // 但只有题目真的需要读图时才值得花一次视觉调用，所以这里只“列出来 + 怎么读”。
    // 清单按“文件名/图注与题目是否对得上”排序后露前 8 张：长文章二三十张图，
    // 只露页面开头那几张时，真正含数值的图模型根本看不到。
    const images = page.images ?? [];
    // 相关性排序：有 focus（题目关键词）就按它排，没有就保持页面顺序
    const rankedImages = focus.length > 0
      ? rankImagesByRelevance(images.map((image) => image.url), focus, images.map((image) => imageLabel(image, page.title)))
        .map((url) => images.find((image) => image.url === url) ?? null)
        .filter((image): image is PageImage => image !== null)
      : images;
    const contentImages = images.filter((image) => image.inContent === true);
    const kindTag = (image: PageImage): string => (image.kind === "video" ? "视频" : image.kind === "animated" ? "动图" : "");
    /**
     * 露几条。普通文章露 8 条省 token；页面里一旦有文件型媒体（动图/视频），
     * 题面很可能就是冲它们来的，只露前 8 条会把第九张 gif 藏掉，所以放宽到 12 条。
     */
    const shown = images.some((image) => image.kind === "animated" || image.kind === "video") ? 12 : 8;
    const imagesText = images.length > 0
      ? [
        `页面图片/媒体直链（共 ${images.length} 个候选，下面按“和题目相关”排序露前 ${Math.min(rankedImages.length, shown)} 个；标「正文配图」的是正文里嵌的，标「动图」「视频」的是文件型媒体）:`,
        ...rankedImages.slice(0, shown).map((image, index) => {
          const tags = [image.inContent === true ? "正文配图" : "", kindTag(image)].filter((tag) => tag.length > 0).join(" ");
          const label = imageLabel(image, page.title);
          return `· [${index + 1}] ${tags.length > 0 ? `${tags} | ` : ""}${label.length > 0 ? `${label} | ` : ""}${image.url}`;
        }),
        "上面每一条都是文件直链（点开就是图片/动图/视频文件本身，不是介绍页）。题目要“图/动图/gif/视频/原图/图片链接/直链”时，答案就写这里对应的那条直链 URL，不要拿网页地址顶替；只有要读图里的数值或榜单名次时，才用 read_chart。",
      ].join("\n")
      : "";
    // 侧栏剔除提示：明确告诉模型“刚才那些推荐位的人名不是正文”，避免它再从记忆里捡回来
    const strippedText = (page.strippedLines ?? 0) > 0
      ? `已剔除 ${page.strippedLines} 行页面侧栏/推荐区（那里的账号名、推荐用户、页脚导航都不是正文，不能当成答案）`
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
    // 长文档：用“从全文里按关键词挑出来的那段”，而不是被 maxChars 切掉尾巴的前 N 字
    const body = page.focusText !== undefined
      ? page.focusText
      : page.text.length > bodyLimit
        ? `${page.text.slice(0, bodyLimit)}\n…（正文已截断，共 ${page.chars} 字；关键段落可能在截断之外，可再传 focus 关键词定位）`
        : page.text;
    const text = [header, redirectText, indexText, shellText, strippedText, structureText, factsText, fieldsText, imagesText, dataText, `正文:\n${body}`]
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
        // 原始 HTML 字节数：Agent 用它和 chars 的比例识别“反爬壳页”
        bytes: page.htmlBytes ?? 0,
        via: page.via,
        redirected: page.finalUrl !== url,
        items: itemCount,
        // 索引页：Agent 侧据此知道“这页是入口不是正文”
        indexOnly: page.indexPage === true,
        // 栏目标签数：Agent 据此判断“这是站点导航页，该走栏目而不是翻分页”
        sections: page.structure?.sections.length ?? 0,
        /**
         * 栏目入口的结构化清单：Agent 把它登记进候选池，模型就能顺着真实存在的
         * 栏目链接进列表页。取前 12 条，且用与渲染同一套“内容栏目优先”排序——
         * 直接按页面顺序截前 12 条会全是「学校简介/章程」这类静态页，
         * 真正能往下走一层的「通知公告/新闻/学术交流」反而被截掉。
         */
        nav: rankSections(page.structure?.sections ?? []).slice(0, 12).map((item) => ({ t: item.title, u: item.url })),
        nextPage: page.structure?.nextPage ?? null,
        images: images.length,
        // 只给 Agent 用：图表题据此自动发起一次视觉读数，不必等模型自己想起来
        chartImages: images.map((image) => image.url),
        // 正文配图（榜单/名单截图就在这类图里）：读图时优先读它们
        contentImages: contentImages.map((image) => image.url),
        // 与 chartImages 一一对应的图注：读图前先用它排序，避免把“学习率曲线”当成“准确率曲线”。
        // 用 imageLabel 而不是裸 alt：把“整篇标题式 alt”过滤掉，否则错图会被排到第一位。
        chartImageAlts: images.map((image) => imageLabel(image, page.title)),
        dataLinks: dataLinks.map((link) => link.url),
      },
    };
  },
};