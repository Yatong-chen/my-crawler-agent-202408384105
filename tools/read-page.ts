/**
 * read_page：把一页材料读成**结构化视图**（表格行列 / 条目清单），支持分页续取。
 *
 * 它取代了原来的 web_table：工具不再按“用哪种抽法”分家，模型只说“我要这一页的表格/清单”，
 * 抓取走公共层（tools/page.ts），抽取走注册表（tools/extract.ts），披露由契约和能力决定。
 *
 * 分页（offset/limit）是内容层披露：
 *   大表先给表头 + 若干行 + 总量，模型需要再续取 —— 既不撑爆上下文，也不会让结尾几行
 *   “永远看不到”（旧实现按字符预算截断，丢掉的正是最后几条）。
 */

import type { ToolDefinition, ToolOutcome } from "../core/types.ts";
import { extractView, renderView } from "./extract.ts";
import { hostOf } from "./http.ts";
import { loadPage } from "./page.ts";

const DEFAULT_LIMIT = 40;
const MAX_LIMIT = 200;
const VIEW_BUDGET = 20_000;

function splitHint(hint: string): string[] {
  return hint
    .split(/[,，;；、\s]+/)
    .map((word) => word.trim())
    .filter((word) => word.length >= 2);
}

/**
 * 页头元信息摘要。
 *
 * 平台类页面（视频、帖子、商品、账号主页）有一个共同点：正文要登录才给，但 `<head>` 里的
 * `og:*`、application/ld+json、以及内嵌的初始状态 JSON 往往是公开的——作者、标题、时间、
 * 地点、互动数常直接写在这里，而且不受登录墙影响。
 *
 * 所以取证阶梯在“抓正文”之前先看这一层：它便宜（同一份 HTML，多一次正则）、通用（任何站都有 head），
 * 也不会因为页面是 JS 渲染的壳就一无所获。
 */
function metaDigest(html: string): string | null {
  const fields: string[] = [];
  const seen = new Set<string>();
  const push = (label: string, value: string): void => {
    const text = value.replace(/\s+/g, " ").trim();
    if (text.length < 2 || text.length > 300 || seen.has(label)) return;
    seen.add(label);
    fields.push(`${label}=${text}`);
  };
  for (const match of html.matchAll(/<meta[^>]+(?:property|name)=["']([^"']+)["'][^>]+content=["']([^"']*)["']/gi)) {
    const key = match[1].toLowerCase();
    if (/^og:|^twitter:|^(description|author|article:published_time|article:author|video:duration)$/.test(key)) {
      push(key, match[2]);
    }
  }
  for (const match of html.matchAll(/<meta[^>]+content=["']([^"']*)["'][^>]+(?:property|name)=["']([^"']+)["']/gi)) {
    const key = match[2].toLowerCase();
    if (/^og:|^twitter:|^(description|author)$/.test(key)) push(key, match[1]);
  }
  for (const match of html.matchAll(/<script[^>]+application\/ld\+json[^>]*>([\s\S]{0,4000}?)<\/script>/gi)) {
    const body = match[1].replace(/\s+/g, " ");
    for (const key of ["datePublished", "author", "name", "description", "locationCreated", "duration"]) {
      const hit = new RegExp(`"${key}"\\s*:\\s*(?:"([^"]{2,300})"|\\{[^}]*"name"\\s*:\\s*"([^"]{2,300})")`).exec(body);
      if (hit !== null) push(`ld.${key}`, hit[1] ?? hit[2] ?? "");
    }
  }
  const title = /<title[^>]*>([\s\S]{1,300}?)<\/title>/i.exec(html)?.[1] ?? "";
  if (title.trim().length > 0) push("title", title);
  if (fields.length === 0) return null;
  return `页头元信息（登录墙通常挡不到这一层，可直接当证据用）: ${fields.slice(0, 12).join(" · ")}`;
}

export const readPageTool: ToolDefinition = {
  name: "read_page",
  // 只有契约需要“表/清单”时才披露；定位阶段也不披露（见 core/plan.ts）
  capabilities: ["table", "list"],
  description:
    "把网页读成结构化视图：表格还原成「表头 + 逐行单元格」，列表页还原成条目清单；用 | 分隔单元格。"
    + "用于“列出全部…并给出 A、B、C 字段”“清点某段时间的全部条目”这类需要行列对应或条目完整的问题。"
    + "结果自带分页：先说共多少行/条，只给一部分，需要时用 offset 续取，避免被截断。"
    + "页面没有表/清单时会明确说明并提示换来源；纯正文阅读请用 web_fetch。",
  parameters: {
    type: "object",
    properties: {
      url: { type: "string", description: "页面地址（http/https）" },
      want: {
        type: "string",
        enum: ["auto", "table", "list"],
        description: "要哪种视图：table=表格，list=条目清单，auto=先试表格再试清单（默认）",
      },
      hint: {
        type: "string",
        description: "可选：题目要的列名或关键词，逗号分隔（例：country,area,year）。页面有多张表时用它挑最相关的那张",
      },
      offset: { type: "number", description: "从第几条开始取（0 起）。上一轮结尾会提示下一段用多少" },
      limit: { type: "number", description: "本次最多取多少行/条，默认 40，上限 200" },
      withTable: { type: "number", description: "页面上有多张表时取第几张（0 起，默认 0）" },
    },
    required: ["url"],
  },
  handler: async (args, ctx) => {
    const url = String(args.url ?? "").trim();
    if (!/^https?:\/\//i.test(url)) {
      return { text: `抓取失败：URL 不合法，只支持 http/https。\nURL: ${url.length > 0 ? url : "(空)"}` };
    }
    const want = ((): "auto" | "table" | "list" => {
      const raw = String(args.want ?? "auto").toLowerCase();
      return raw === "table" || raw === "list" ? raw : "auto";
    })();
    const hint = splitHint(String(args.hint ?? ""));
    const offset = Math.max(0, Math.trunc(Number(args.offset ?? 0)) || 0);
    const limit = Math.min(MAX_LIMIT, Math.max(1, Math.trunc(Number(args.limit ?? DEFAULT_LIMIT)) || DEFAULT_LIMIT));
    const withTable = Math.max(0, Math.trunc(Number(args.withTable ?? 0)) || 0);

    const notes: string[] = [];
    const first = await loadPage(url, ctx, { prefer: "html" });
    notes.push(...first.notes);
    let page = first.page;
    let view = page !== null ? extractView(page, want, hint) : null;

    // 直连拿到了 HTML 但没有可用结构：可能是 JS 渲染页，换渲染通道再抽一次
    if (view === null) {
      const rendered = await loadPage(url, ctx, { prefer: "markdown" });
      notes.push(...rendered.notes);
      if (rendered.page !== null) {
        const fromMarkdown = extractView(rendered.page, want, hint);
        if (fromMarkdown !== null) {
          page = rendered.page;
          view = fromMarkdown;
        }
      }
    }

    const host = hostOf(page?.finalUrl ?? url) ?? hostOf(url) ?? "";
    if (page === null || view === null) {
      const reasons = notes.length > 0 ? notes.join("；") : "两条通道都拿到了页面，但里面没有可解析的表或条目清单";
      return {
        text: [
          `没拿到可用结构：${url}`,
          `尝试记录：${reasons}。`,
          "下一步：换一个能直接打开的表页/目录页（官方名录、统计页、百科整理页），或用 web_search 找镜像；",
          "纯正文阅读用 web_fetch 更快。不要在这一个地址上反复重试。",
        ].join("\n"),
      };
    }

    const rendered = renderView(view, { withTable, offset, limit, budget: VIEW_BUDGET });
    const meta = page.html !== null ? metaDigest(page.html) : null;
    const head = [
      `来源: ${page.title.length > 0 ? page.title : url} · ${host} · ${page.channel === "direct" ? "直连" : "渲染通道"} · ${Math.round(page.bytes / 1024)}KB`,
      view.kind === "table"
        ? "单元格里的 [12] 之类角标已去掉；空单元格＝原表没有这一格。只还原页面本来就有的行列，不补写、不推断。"
        : "条目按页面顺序给出，末尾附链接路径；只要标题就不必再打开每条。",
      ...(meta !== null ? [meta] : []),
    ].join("\n");

    return {
      text: `${head}\n\n${rendered.text}`,
      citations: [
        {
          title: page.title.length > 0 ? page.title : url,
          url: page.finalUrl,
          siteName: host.length > 0 ? host : null,
          snippet: null,
          publishedAt: null,
        },
      ],
      meta: {
        kind: view.kind,
        total: rendered.total,
        offset,
        tables: view.kind === "table" ? view.tables.length : 0,
        via: page.channel,
      },
    } as ToolOutcome;
  },
};
