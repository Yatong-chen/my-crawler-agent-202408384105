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
      headers: options.headers ?? browserHeaders(
        options.userAgent === undefined ? {} : { "User-Agent": options.userAgent },
      ),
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
      headers: options.headers ?? browserHeaders(
        options.userAgent === undefined ? {} : { "User-Agent": options.userAgent },
      ),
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

/** 从文本里粗略提取发布日期，例如 2026年12月9日 / 2026-12-09。 */
export function dateFrom(text: string): string | null {
  const match = /(20\d{2})\s*[-/年]\s*(\d{1,2})\s*[-/月]\s*(\d{1,2})/.exec(text);
  if (match === null) return null;
  const [, year, month, day] = match;
  return `${year}-${month.padStart(2, "0")}-${day.padStart(2, "0")}`;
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