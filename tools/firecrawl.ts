/**
 * Firecrawl 兜底通道。
 *
 * 定位：**不是替换自研抓取**，而是在自研 fetch 被反爬（403/412）、超时、
 * 或只拿到 JS 空壳时，用第三方渲染服务把页面转成 Markdown 再交给模型。
 * 没有配置 FIRECRAWL_API_KEY 时整条链路自动跳过，不影响原有行为。
 */

const SCRAPE_ENDPOINT = "https://api.firecrawl.dev/v2/scrape";
const SEARCH_ENDPOINT = "https://api.firecrawl.dev/v2/search";

export function firecrawlKey(): string | null {
  const key = process.env.FIRECRAWL_API_KEY?.trim();
  return key === undefined || key.length === 0 ? null : key;
}

export function hasFirecrawl(): boolean {
  return firecrawlKey() !== null;
}

export interface ScrapeResult {
  readonly ok: boolean;
  readonly markdown: string;
  readonly title: string;
  readonly publishedAt: string | null;
  readonly error?: string;
}

/** 抓一个页面，返回清洗后的 Markdown。失败返回 ok=false，不抛异常。 */
export async function firecrawlScrape(url: string, timeoutMs = 15_000): Promise<ScrapeResult> {
  const key = firecrawlKey();
  if (key === null) return { ok: false, markdown: "", title: "", publishedAt: null, error: "未配置 FIRECRAWL_API_KEY" };

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(SCRAPE_ENDPOINT, {
      method: "POST",
      signal: controller.signal,
      headers: {
        "Authorization": `Bearer ${key}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        url,
        formats: ["markdown"],
        onlyMainContent: true,
        // 让对端自己控制渲染等待，避免我们等太久
        timeout: Math.max(5_000, timeoutMs - 2_000),
      }),
    });

    const payload = (await response.json().catch(() => null)) as
      | {
        success?: boolean;
        error?: string;
        data?: {
          markdown?: string;
          metadata?: { title?: string; publishedTime?: string; statusCode?: number };
        };
      }
      | null;

    if (!response.ok || payload === null || payload.success === false) {
      const reason = payload?.error ?? `HTTP ${response.status}`;
      return { ok: false, markdown: "", title: "", publishedAt: null, error: reason };
    }

    const markdown = (payload.data?.markdown ?? "").trim();
    if (markdown.length === 0) {
      return { ok: false, markdown: "", title: "", publishedAt: null, error: "Firecrawl 返回空正文" };
    }

    return {
      ok: true,
      markdown,
      title: payload.data?.metadata?.title ?? "",
      publishedAt: payload.data?.metadata?.publishedTime?.slice(0, 10) ?? null,
    };
  } catch (error) {
    const reason = error instanceof Error
      ? (error.name === "AbortError" ? "Firecrawl 超时" : error.message)
      : String(error);
    return { ok: false, markdown: "", title: "", publishedAt: null, error: reason };
  } finally {
    clearTimeout(timer);
  }
}

export interface FirecrawlHit {
  readonly title: string;
  readonly url: string;
  readonly snippet: string;
}

interface FirecrawlRow {
  readonly title?: string;
  readonly url?: string;
  readonly description?: string;
  readonly markdown?: string;
}

/** 用 Firecrawl 的搜索接口补一轮检索（本地后端全挂或结果太差时用）。 */
export async function firecrawlSearch(
  query: string,
  limit = 8,
  timeoutMs = 15_000,
): Promise<{ ok: boolean; hits: FirecrawlHit[]; error?: string }> {
  const key = firecrawlKey();
  if (key === null) return { ok: false, hits: [], error: "未配置 FIRECRAWL_API_KEY" };

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(SEARCH_ENDPOINT, {
      method: "POST",
      signal: controller.signal,
      headers: {
        "Authorization": `Bearer ${key}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ query, limit, lang: "zh" }),
    });

    const payload = (await response.json().catch(() => null)) as
      | {
        success?: boolean;
        error?: string;
        // v2 的返回是 { data: { web: [...] } }，也兼容 data 直接是数组的老结构
        data?: readonly FirecrawlRow[] | { web?: readonly FirecrawlRow[]; news?: readonly FirecrawlRow[] };
        web?: readonly FirecrawlRow[];
      }
      | null;

    if (!response.ok || payload === null) {
      return { ok: false, hits: [], error: `HTTP ${response.status}` };
    }

    const raw = payload.data;
    const rows: readonly FirecrawlRow[] = Array.isArray(raw)
      ? (raw as readonly FirecrawlRow[])
      : [
        ...((raw as { web?: readonly FirecrawlRow[] } | undefined)?.web ?? []),
        ...((raw as { news?: readonly FirecrawlRow[] } | undefined)?.news ?? []),
        ...(payload.web ?? []),
      ];
    const hits: FirecrawlHit[] = [];
    for (const row of rows) {
      if (typeof row.url !== "string" || row.url.length === 0) continue;
      hits.push({
        title: (row.title ?? row.url).trim(),
        url: row.url,
        snippet: (row.description ?? row.markdown ?? "").replace(/\s+/g, " ").trim().slice(0, 320),
      });
      if (hits.length >= limit) break;
    }
    return { ok: true, hits };
  } catch (error) {
    const reason = error instanceof Error
      ? (error.name === "AbortError" ? "Firecrawl 搜索超时" : error.message)
      : String(error);
    return { ok: false, hits: [], error: reason };
  } finally {
    clearTimeout(timer);
  }
}

/** Markdown 转纯文本：去掉图片、链接语法、代码块围栏和多余空行，省 token。 */
export function markdownToText(markdown: string): string {
  return markdown
    .replace(/!\[[^\]]*\]\([^)]*\)/g, " ")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/^[ \t]*[>#\-*+]+[ \t]*/gm, "")
    .replace(/\|/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .replace(/[ \t]{2,}/g, " ")
    .trim();
}