/**
 * 取页面的公共层：**一次实现，多个抽取器共用**。
 *
 * 之前 web_fetch（正文抽取）和 web_table（表格抽取）各写一份“直连 → 兜底”的逻辑，
 * 结果同一个站点在两条路上表现不一致：web_fetch 把 whc.unesco.org 判成反爬壳页并拉黑，
 * 而同一份 HTML 里的表其实是能读的。抓取策略只该有一份，差异只该出现在“怎么抽”上。
 *
 * 通道顺序：
 *   1) 直连 HTML（快，国内站点基本都能直连）；
 *   2) 渲染/代理通道的 markdown（跨境站点被墙、JS 渲染页）；
 *      —— 不取 rawHtml：实测同一页 rawHtml 要 100~150s，整题预算都不够，markdown 只要 16s 左右。
 */

import type { ToolContext } from "../core/types.ts";
import { firecrawlScrape } from "./firecrawl.ts";
import { hostOf, requestText } from "./http.ts";

/** “拿到了一个 HTTP 响应（哪怕是 4xx/5xx）”与“连传输层都没通”要分开：只有后者值得记住。 */
const HTTP_STATUS_ERROR = /HTTP\s*\d{3}|status\s*\d{3}/i;

export type PageChannel = "direct" | "rendered";

export interface LoadedPage {
  /** 直连通道拿到的原始 HTML（表格抽取优先用它，DOM 结构最完整）。 */
  readonly html: string | null;
  /** 渲染通道拿到的 markdown（HTML 拿不到时的替代；竖线表格仍保住列结构）。 */
  readonly markdown: string | null;
  readonly finalUrl: string;
  readonly title: string;
  readonly bytes: number;
  readonly channel: PageChannel;
}

export interface LoadPageResult {
  readonly page: LoadedPage | null;
  /** 两条通道各自的结论，回给模型时说清“为什么没拿到”。 */
  readonly notes: string[];
}

function titleOf(html: string): string {
  return (/<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1] ?? "").replace(/\s+/g, " ").trim().slice(0, 120);
}

/**
 * 本轮内“直连不通”的域名。
 *
 * 被墙的站点（实测 en.wikipedia.org）直连每次都要先等一次 DNS/TLS 失败，
 * 一个进程里反复抓同一域名就是反复烧同样的几秒；学到一次就够了，后面直接走渲染通道。
 * 只记域名、只在本进程内有效，不跨题持久化——网络环境变了不该被旧结论限制。
 */
const directDeadHosts = new Map<string, string>();

/**
 * 拿一页。
 * - `prefer: "html"`：直连成功就直接返回 HTML，不花渲染通道的钱；
 * - 直连失败或不给 HTML 时，走渲染通道拿 markdown。
 */
/**
 * 本轮已解析过的页面。
 *
 * 同一个地址被 web_fetch 抓一遍、read_page 再抓一遍，是这个 Agent 最贵的浪费：
 * 一次维基名录页十几秒，模型还会因为“这回没拿到结构”换手法重来，时间全烧在重复请求上。
 * 页面在本轮内是不变的事实，解析一次就存下来，后面直接引用同一份。
 */
const pageCache = new Map<string, LoadPageResult>();
const PAGE_CACHE_LIMIT = 12;

export async function loadPage(
  url: string,
  ctx: ToolContext,
  options: { prefer?: "html" | "markdown"; maxChars?: number } = {},
): Promise<LoadPageResult> {
  const key = `${options.prefer ?? "html"}::${url}`;
  const hit = pageCache.get(key);
  if (hit !== undefined) {
    return {
      page: hit.page,
      notes: [...hit.notes, hit.page === null ? "本轮已解析过同一地址（上次失败），不再重复请求" : "本轮已解析过同一地址，直接复用（不要再换手法重抓）"],
    };
  }
  const result = await loadPageUncached(url, ctx, options);
  if (pageCache.size < PAGE_CACHE_LIMIT) pageCache.set(key, result);
  return result;
}

async function loadPageUncached(
  url: string,
  ctx: ToolContext,
  options: { prefer?: "html" | "markdown"; maxChars?: number } = {},
): Promise<LoadPageResult> {
  const notes: string[] = [];
  const prefer = options.prefer ?? "html";
  const host = hostOf(url) ?? "";
  const knownDead = host.length > 0 ? directDeadHosts.get(host) : undefined;

  if (prefer === "html" && knownDead === undefined) {
    try {
      const remaining = ctx.deadline - Date.now();
      const timeoutMs = Math.max(3_000, Math.min(12_000, remaining - 2_000));
      const response = await requestText(url, { timeoutMs, signal: ctx.signal, maxBytes: 4_000_000 });
      if (response.status < 400) {
        return {
          page: {
            html: response.body,
            markdown: null,
            finalUrl: response.finalUrl,
            title: titleOf(response.body),
            bytes: response.bytes,
            channel: "direct",
          },
          notes,
        };
      }
      notes.push(`直连 HTTP ${response.status}`);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      notes.push(`直连失败：${message}`);
      // 传输层直接失败（被墙、连不上）多半对这个域名恒成立，记下来省掉后续等待
      if (host.length > 0 && !HTTP_STATUS_ERROR.test(message)) directDeadHosts.set(host, message.slice(0, 60));
    }
  } else if (knownDead !== undefined) {
    notes.push(`直连已判定不可用（${knownDead}），直接走渲染通道`);
  }

  const left = ctx.deadline - Date.now();
  if (left < 10_000) {
    notes.push(`剩余 ${left}ms，来不及走渲染通道`);
    return { page: null, notes };
  }
  const scraped = await firecrawlScrape(url, Math.max(10_000, Math.min(40_000, left - 3_000)), {
    maxChars: options.maxChars ?? 400_000,
    cacheable: false,
    // 清单页的数据常在 8k 字之后，读旧缓存等于只拿到页头
    ignoreCache: true,
    retries: 0,
  });
  if (!scraped.ok) {
    notes.push(`渲染通道失败：${scraped.error ?? "未知原因"}`);
    /**
     * 渲染通道偶发“返回 200 但没有正文”（实测维基那种长页面三成概率如此）。
     * 换一组参数再要一次：等 JS 多挂一会儿、不走 onlyMainContent。
     * 只在对账失败后发生、且剩余预算撑得住，所以不会把正常路径变慢。
     */
    const left2 = ctx.deadline - Date.now();
    if (left2 > 25_000) {
      const retried = await firecrawlScrape(url, Math.min(25_000, left2 - 3_000), {
        maxChars: options.maxChars ?? 400_000,
        cacheable: false,
        ignoreCache: true,
        retries: 0,
        waitForMs: 2_500,
      });
      if (retried.ok) {
        notes.push("渲染通道重试成功");
        return {
          page: {
            html: null,
            markdown: retried.markdown,
            finalUrl: url,
            title: retried.title.replace(/\s+/g, " ").trim().slice(0, 120),
            bytes: retried.markdown.length,
            channel: "rendered",
          },
          notes,
        };
      }
      notes.push(`渲染通道重试仍失败：${retried.error ?? "未知原因"}`);
    }
    return { page: null, notes };
  }
  return {
    page: {
      html: null,
      markdown: scraped.markdown,
      finalUrl: url,
      title: scraped.title.replace(/\s+/g, " ").trim().slice(0, 120),
      bytes: scraped.markdown.length,
      channel: "rendered",
    },
    notes,
  };
}
