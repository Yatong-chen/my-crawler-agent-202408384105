/** 抓取公共层：统一 UA、超时、重定向、编码嗅探。 */

export const DESKTOP_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
  + "(KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";

export const MOBILE_UA = "Mozilla/5.0 (iPhone; CPU iPhone OS 16_6 like Mac OS X) "
  + "AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.6 Mobile/15E148 Safari/604.1";

export interface RequestOptions {
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
  readonly headers?: Readonly<Record<string, string>>;
  readonly userAgent?: string;
  /** 最大下载字节数，防止被超大页面拖死。 */
  readonly maxBytes?: number;
}

export interface HttpTextResult {
  readonly status: number;
  readonly finalUrl: string;
  readonly body: string;
  readonly bytes: number;
}

/** 浏览器风格的请求头，很多站点会据此判断是否为爬虫。 */
export function browserHeaders(extra: Readonly<Record<string, string>> = {}): Record<string, string> {
  return {
    "User-Agent": DESKTOP_UA,
    "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
    "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
    "Cache-Control": "no-cache",
    "Pragma": "no-cache",
    // 百度的风控会看这几个头，缺了会直接返回安全验证页
    "Sec-Fetch-Dest": "document",
    "Sec-Fetch-Mode": "navigate",
    "Sec-Fetch-Site": "none",
    "Sec-Fetch-User": "?1",
    "Upgrade-Insecure-Requests": "1",
    // 部分站点（unesco 等）会校验浏览器指纹头
    "sec-ch-ua": '"Chromium";v="124", "Google Chrome";v="124", "Not-A.Brand";v="99"',
    "sec-ch-ua-mobile": "?0",
    "sec-ch-ua-platform": '"Windows"',
    ...extra,
  };
}

/**
 * 登录态注入。
 *
 * 知乎、微博、抖音这类站点匿名抓只会拿到验证码页或一份“每个地址都一样的壳页”，
 * 正文、主页字段全在登录态里。本机没有浏览器 Cookie 时抓不到就是抓不到，
 * 所以留一个口子：把已登录浏览器的 Cookie 放进 .env 的 FETCH_COOKIES，
 * 形如 {"weibo.com":"SUB=xxx","douyin.com":"sessionid=yyy; ttwid=zzz"}，
 * 键是域名后缀（最长后缀优先），值原样塞进 Cookie 头。
 *
 * 只按域名匹配，不认站点结构：配了哪个域名就对哪个域名生效，没配的站点行为不变。
 */
const cookieCache: { map: Record<string, string> | null } = { map: null };

function cookieMap(): Record<string, string> {
  if (cookieCache.map !== null) return cookieCache.map;
  const map: Record<string, string> = {};
  const raw = (process.env.FETCH_COOKIES ?? "").trim();
  if (raw.length > 0) {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
        for (const [domain, value] of Object.entries(parsed as Record<string, unknown>)) {
          if (typeof value === "string" && value.trim().length > 0) {
            map[domain.trim().toLowerCase().replace(/^\./, "")] = value.trim();
          }
        }
      }
    } catch {
      // 格式写错就当没配：不要因为一个环境变量把整次运行搞挂
    }
  }
  cookieCache.map = map;
  return map;
}

/** 取这个 URL 该带的 Cookie（没有配置就返回 null）。 */
export function cookieHeaderFor(url: string): string | null {
  let host: string;
  try {
    host = new URL(url).hostname.toLowerCase();
  } catch {
    return null;
  }
  const map = cookieMap();
  let best: string | null = null;
  let bestLength = -1;
  for (const [domain, value] of Object.entries(map)) {
    if (host === domain || host.endsWith(`.${domain}`)) {
      if (domain.length > bestLength) {
        best = value;
        bestLength = domain.length;
      }
    }
  }
  return best;
}

/** 统一组装请求头：调用方给了头就用它的，再补一个匹配到的 Cookie。 */
function headersFor(url: string, options: RequestOptions): Record<string, string> {
  const base = options.headers ?? browserHeaders(
    options.userAgent === undefined ? {} : { "User-Agent": options.userAgent },
  );
  const cookie = cookieHeaderFor(url);
  if (cookie === null) return { ...base };
  const hasCookie = Object.keys(base).some((name) => name.toLowerCase() === "cookie");
  return hasCookie ? { ...base } : { ...base, Cookie: cookie };
}

/** 发起一次 GET 请求并解码成文本；HTTP 状态码交给调用方判断。 */
export async function requestText(url: string, options: RequestOptions = {}): Promise<HttpTextResult> {
  const timeoutMs = options.timeoutMs ?? 10_000;
  const controller = new AbortController();
  const abort = (): void => controller.abort();
  options.signal?.addEventListener("abort", abort);
  const timer = setTimeout(abort, timeoutMs);

  try {
    const response = await fetch(url, {
      redirect: "follow",
      headers: headersFor(url, options),
      signal: controller.signal,
    });

    const buffer = await response.arrayBuffer();
    const limited = buffer.byteLength > (options.maxBytes ?? 3_000_000)
      ? buffer.slice(0, options.maxBytes ?? 3_000_000)
      : buffer;
    const body = decodeBody(limited, response.headers.get("content-type") ?? "");

    return {
      status: response.status,
      finalUrl: response.url || url,
      body,
      bytes: buffer.byteLength,
    };
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", abort);
  }
}

/** 二进制响应：PDF、图片等非 HTML 资源用这个入口。 */
export interface HttpBinaryResult {
  readonly status: number;
  readonly finalUrl: string;
  readonly contentType: string;
  readonly buffer: ArrayBuffer;
  readonly bytes: number;
}

/** 发起一次 GET 请求并返回原始字节，供 PDF 等格式解析。 */
export async function requestBinary(url: string, options: RequestOptions = {}): Promise<HttpBinaryResult> {
  const timeoutMs = options.timeoutMs ?? 10_000;
  const controller = new AbortController();
  const abort = (): void => controller.abort();
  options.signal?.addEventListener("abort", abort);
  const timer = setTimeout(abort, timeoutMs);

  try {
    const response = await fetch(url, {
      redirect: "follow",
      headers: headersFor(url, options),
      signal: controller.signal,
    });

    const buffer = await response.arrayBuffer();
    const limit = options.maxBytes ?? 8_000_000;
    return {
      status: response.status,
      finalUrl: response.url || url,
      contentType: (response.headers.get("content-type") ?? "").toLowerCase(),
      buffer: buffer.byteLength > limit ? buffer.slice(0, limit) : buffer,
      bytes: buffer.byteLength,
    };
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", abort);
  }
}

/** 依据 Content-Type / <meta charset> 解码，兼容 GBK 系中文站点。 */
export function decodeBody(buffer: ArrayBuffer, contentType: string): string {
  const bytes = new Uint8Array(buffer);
  let charset = /charset=["']?([\w-]+)/i.exec(contentType)?.[1];
  if (charset === undefined) {
    const head = new TextDecoder("latin1").decode(bytes.subarray(0, 2_048));
    charset = /<meta[^>]+charset=["']?([\w-]+)/i.exec(head)?.[1];
  }
  const label = normalizeCharset(charset);
  try {
    return new TextDecoder(label, { fatal: false }).decode(bytes);
  } catch {
    return new TextDecoder("utf-8", { fatal: false }).decode(bytes);
  }
}

function normalizeCharset(charset?: string): string {
  if (charset === undefined) return "utf-8";
  const value = charset.trim().toLowerCase();
  if (value === "gb2312" || value === "gbk" || value === "gb18030") return "gb18030";
  if (value === "big5" || value === "big5-hkscs") return "big5";
  return value;
}

/** 取域名，作为展示用的站点名。 */
export function hostOf(url: string): string | null {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return null;
  }
}

/**
 * 从文本里粗略提取发布日期，例如 2026年12月9日 / 2026-12-09 / 25-9-4 22:00。
 * 最后一种两位年份的写法是微博/论坛正文里的常见格式；
 * 之前只认四位年份，微博页的“发布时间”一律变成“未知”，模型就看不出那是去年的帖子。
 */
export function dateFrom(text: string): string | null {
  const match = /(20\d{2})\s*[-/年]\s*(\d{1,2})\s*[-/月]\s*(\d{1,2})/.exec(text);
  if (match !== null) {
    const [, year, month, day] = match;
    return `${year}-${month.padStart(2, "0")}-${day.padStart(2, "0")}`;
  }
  // 两位年份 + 月日 + 时间：25-9-4 22:00 / 25/09/04 22:00
  const short = /(?:^|[\s（(【\[])(\d{2})\s*[-/]\s*(\d{1,2})\s*[-/]\s*(\d{1,2})\s*(?:\d{1,2}:\d{2})?/.exec(text);
  if (short === null) return null;
  const year = Number(short[1]);
  const month = Number(short[2]);
  const day = Number(short[3]);
  // 只在像“20xx 年”的范围内接受，避免把电话、编号当成日期
  if (year < 20 || year > 45 || month < 1 || month > 12 || day < 1 || day > 31) return null;
  return `20${String(year)}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

/** 补全协议，过滤掉 javascript: / mailto: 之类不可抓取的地址。 */
export function normalizeUrl(raw: string): string | null {
  const value = raw.trim();
  if (value.length === 0) return null;
  if (/^(javascript|mailto|tel):/i.test(value)) return null;
  const withScheme = value.startsWith("//") ? `https:${value}` : value;
  try {
    const url = new URL(withScheme);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    return url.toString();
  } catch {
    return null;
  }
}