/**
 * 视觉取证通道：把网页里的图片（折线图、柱状图、表格截图）交给支持图片输入的模型读数。
 *
 * 为什么单独一层：
 *   - 图表题的答案（某几个刻度上谁高谁低）只存在于图片像素里，正文抓得再干净也拿不到；
 *   - 以前这类题只能靠模型“猜一个数”，所以必须有一步真正“看图”；
 *   - 这里的提示词只约束“读到什么、怎么排版”，不含任何题目、站点、答案信息。
 *
 * 额度控制：单次运行最多读几张图由 VISION_MAX_CALLS_PER_RUN 控制（默认 3），
 * 避免把时间预算和 token 全花在图片上。
 */

import { dim, log, yellow } from "../core/log.ts";
import type { LlmClient } from "../core/llm.ts";
import { keywordsOf } from "../core/excerpt.ts";
import type { ToolDefinition } from "../core/types.ts";
import { requestBinary } from "./http.ts";

const MAX_IMAGE_BYTES = 6_000_000;
/** 单张图的读数超时：判题总预算只有 40~50s，读一张图不能吃掉一大半。 */
const DEFAULT_TIMEOUT_MS = 18_000;
/** 单次运行最多读几张图。 */
const DEFAULT_MAX_CALLS = 4;

const counters = { calls: 0, ok: 0, failed: 0, hardFailures: 0 };
/** 连续硬失败（网关不支持图片输入这类）就不再试：每次都白等十几秒。 */
let disabled = false;

/** 图片文件名/图注要和题目对得上，读错图等于白花 20 秒。 */
const LATIN_STOP = new Set([
  "the", "and", "for", "with", "are", "was", "were", "that", "this", "what", "which", "who", "how",
  "between", "from", "than", "then", "does", "did", "has", "have", "had", "use", "used", "using",
  "its", "their", "there", "when", "where", "why", "all", "any", "each", "more", "most", "other",
  "into", "over", "under", "above", "below", "first", "last", "next", "only", "same", "image",
  "images", "figure", "fig", "png", "jpg", "jpeg", "webp", "www", "com", "https", "http",
]);

function relevanceTokens(question: string): string[] {
  const tokens = new Set<string>();
  for (const word of question.toLowerCase().match(/[a-z][a-z0-9_]{2,}/g) ?? []) {
    if (!LATIN_STOP.has(word)) tokens.add(word);
  }
  for (const word of keywordsOf(question)) {
    const value = word.toLowerCase();
    if (value.length >= 2) tokens.add(value);
  }
  return [...tokens];
}

/**
 * 按“文件名/图注与题目的重合度”给候选图片排序。
 * 这是通用的相关性排序（跟检索排序一个道理），不认任何具体图片名：
 * 题目提到 accuracy / 曲线名，文件名叫 compare_acc 的图自然排前面。
 */
export function rankImagesByRelevance(
  images: readonly string[],
  question: string,
  labels?: readonly string[],
): string[] {
  const tokens = relevanceTokens(question);
  const scored = images
    .map((url, index) => {
      let decoded = url;
      try {
        decoded = decodeURIComponent(url);
      } catch {
        // 解码失败就用原串参与匹配
      }
      // 图注往往比文件名更能说明“这张图画的是什么”（文件名常是 hash 或 img_001）
      const label = labels?.[index] ?? "";
      const haystack = `${decoded} ${label}`.toLowerCase();
      const words = haystack.match(/[a-z0-9_]{2,}/g) ?? [];
      let score = 0;
      for (const token of tokens) {
        if (haystack.includes(token)) {
          score += token.length >= 4 ? 3 : 2;
          continue;
        }
        // 文件名常缩写：accuracy → acc、chart → charts，按词前缀互相比一次
        for (const word of words) {
          if (word.length < 3 || token.length < 3) continue;
          if (token.startsWith(word) || word.startsWith(token)) {
            score += 2;
            break;
          }
        }
      }
      return { url, score, index };
    });
  // 一个都没匹配上（中文题 + 英文文件名很常见）时不要乱排：保持页面原顺序
  if (scored.every((item) => item.score === 0)) return images.map((url) => url);
  return scored
    .sort((left, right) => right.score - left.score || left.index - right.index)
    .map((item) => item.url);
}

function maxCalls(): number {
  const raw = Number(process.env.VISION_MAX_CALLS_PER_RUN);
  return Number.isFinite(raw) && raw >= 0 ? Math.trunc(raw) : DEFAULT_MAX_CALLS;
}

export function visionSummary(): string {
  if (disabled) return `视觉读数已禁用（连续 ${counters.hardFailures} 次硬失败：模型/网关不支持图片输入）`;
  if (counters.calls === 0) return "视觉读数 0 次";
  return `视觉读数 ${counters.calls} 次（成功 ${counters.ok} / 失败 ${counters.failed}）`;
}

export function visionCallsLeft(): number {
  if (disabled) return 0;
  return Math.max(0, maxCalls() - counters.calls);
}

/** 视觉模型判定“这张图不是题目要的图”时，只回一行“不相关：…”。 */
export function looksIrrelevant(text: string): boolean {
  const head = text.trimStart().slice(0, 12);
  if (!head.startsWith("不相关")) return false;
  // 只有在“没读出多少数字”时才算不相关：带了数据表的读数即使开头有句废话也别丢
  return (text.match(/\d/g) ?? []).length < 8;
}

export interface ChartReading {
  readonly ok: boolean;
  readonly text: string;
  readonly error?: string;
  /** 是否真的把图片字节内联给模型（否则是把 URL 丢过去）。 */
  readonly inlined?: boolean;
}

/**
 * 读一张图。imageUrl 可以是网页里抽出来的图片地址。
 * 抓得到字节就转成 data URL 内联（避免对端下载图片时被站点拦），抓不到就把 URL 交出去。
 */
export async function readChartImage(
  llm: LlmClient,
  imageUrl: string,
  question: string,
  options: { readonly deadline?: number; readonly timeoutMs?: number } = {},
): Promise<ChartReading> {
  if (counters.calls >= maxCalls() || disabled) {
    return { ok: false, text: "", error: disabled ? "视觉读数已禁用（模型/网关不支持图片输入）" : `本次运行视觉读数已达上限（${maxCalls()} 次）` };
  }

  const deadline = options.deadline ?? Date.now() + 40_000;
  const remaining = deadline - Date.now();
  if (remaining < 6_000) return { ok: false, text: "", error: "剩余预算不足，跳过图片读数" };

  const timeoutMs = Math.max(8_000, Math.min(options.timeoutMs ?? DEFAULT_TIMEOUT_MS, remaining - 2_000));
  const instruction = buildInstruction(question);
  const payload = await inlineImage(imageUrl, Math.min(8_000, timeoutMs / 3));

  counters.calls += 1;
  const startedAt = Date.now();
  const reply = await llm.vision(payload.value, instruction, { timeoutMs });
  const cost = Date.now() - startedAt;

  if (!reply.ok) {
    counters.failed += 1;
    const reason = reply.error ?? "未知原因";
    // 超时属于“这次没读完”，可以换图再试；网关不支持图片输入这类硬失败再来也没用
    if (/abort|timeout|超时|timed out/i.test(reason)) {
      counters.hardFailures = 0;
    } else {
      counters.hardFailures += 1;
      if (counters.hardFailures >= 2) disabled = true;
    }
    log(yellow(`  [vision] 图片读数失败 · ${cost}ms · ${reason}`));
    return { ok: false, text: "", error: reply.error, inlined: payload.inlined };
  }

  counters.hardFailures = 0;
  counters.ok += 1;
  log(dim(`  [vision] 图片读数完成 · ${cost}ms · ${reply.text.length} 字符 · ${payload.inlined ? "内联" : "URL"}`));
  return { ok: true, text: reply.text, inlined: payload.inlined };
}

/** 读数指令：先判断这张图是不是题目要的图，再读数；不相关就立刻回一行，省时间。 */
function buildInstruction(question: string): string {
  const focus = keywordsOf(question).slice(0, 8).join(" ");
  return [
    "下面是网页里的一张图片。请按系统要求读图。",
    `题目背景（只用来决定重点看哪几条曲线/哪个区间，不要直接把它当成问题来回答）：${question}`,
    focus.length > 0 ? `关注的关键词：${focus}` : "",
    "",
    "第一步：判断这张图是不是题目所指的那张图。",
    "  只有明显画的是别的东西（例如题目问准确率、图上画的却是训练损失；题目问两条曲线、图上只有一条无关曲线）才判为不相关，",
    "  并且只输出一行：不相关：<一句原因>。不要读数。",
    "  只要图里出现了题目提到的任一指标或系列名（准确率/accuracy、L2、weight decay、epoch/iteration、loss 等），",
    "  或者你不确定，都视为相关，继续第二步读数——宁可多读一次，也不要把题目要的图判掉。",
    "第二步：如果相关，按下面格式输出：",
    "1) 图表类型、横轴、纵轴、单位、图例（几条系列，各自名称与颜色）；",
    "2) 数据点表：横轴刻度 | 各系列数值（只写图上能读到的值，读不清写“不清”）；",
    "3) 如果题目要求比较两条曲线的高低，按读出的数值逐点列出：横轴值 → 谁更高。",
  ].filter((line) => line.length > 0).join("\n");
}

/** 抓到图片字节就内联成 data URL；抓不到就退回原始 URL（对端自己去下载）。 */
async function inlineImage(
  imageUrl: string,
  timeoutMs: number,
): Promise<{ readonly value: string; readonly inlined: boolean }> {
  if (imageUrl.startsWith("data:")) return { value: imageUrl, inlined: true };
  try {
    const origin = new URL(imageUrl).origin;
    const response = await requestBinary(imageUrl, {
      timeoutMs: Math.max(2_000, timeoutMs),
      headers: {
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
          + "(KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
        "Accept": "image/avif,image/webp,image/png,image/*,*/*;q=0.8",
        "Referer": origin,
      },
      maxBytes: MAX_IMAGE_BYTES,
    });
    if (response.status !== 200 || response.bytes < 1_000) return { value: imageUrl, inlined: false };
    const mime = normalizeImageType(response.contentType);
    if (mime === null) return { value: imageUrl, inlined: false };
    const base64 = Buffer.from(response.buffer).toString("base64");
    return { value: `data:${mime};base64,${base64}`, inlined: true };
  } catch {
    return { value: imageUrl, inlined: false };
  }
}

function normalizeImageType(contentType: string): string | null {
  const value = contentType.toLowerCase();
  for (const type of ["image/png", "image/jpeg", "image/webp", "image/gif"]) {
    if (value.includes(type)) return type;
  }
  return null;
}

/**
 * read_chart 工具：模型可以主动指定某张图去读。
 * 大多数时候 Agent 会在 web_fetch 返回图片后自动读一次，这个工具是给“想换一张图/补读”用的。
 */
export function readChartTool(llm: LlmClient): ToolDefinition {
  return {
    name: "read_chart",
    description: "读取图片里的图表数值：折线图逐点读数、柱状图数值、表格截图的单元格。传图片地址（通常是 web_fetch 返回的“页面图片”里的 URL），返回图例、坐标轴和多组数据点。题目问“图中哪几个点/哪个更高”这类需要看图的问题时使用；正文里通常没有这些数值。",
    parameters: {
      type: "object",
      properties: {
        url: { type: "string", description: "图片地址（http/https），来自 web_fetch 返回的页面图片列表" },
        question: { type: "string", description: "可选：题目原文，用来决定重点读哪几个系列" },
      },
      required: ["url"],
      additionalProperties: false,
    },
    async handler(args, ctx) {
      const url = String(args.url ?? "").trim();
      if (!/^https?:/i.test(url) && !url.startsWith("data:")) throw new Error("url 必须是 http/https 图片地址");
      const question = String(args.question ?? "").trim();
      const reading = await readChartImage(llm, url, question, { deadline: ctx.deadline });
      if (!reading.ok) {
        return {
          text: `图片读数失败：${reading.error ?? "未知原因"}。如果这是图表题，换一张候选图片再试，或改用原始数据文件（.ipynb/.csv）核对。\n图片: ${url}`,
          citations: [],
          meta: { ok: false, error: reading.error },
        };
      }
      return {
        text: `图片读数（视觉模型，仅依据图上可见数据）:\n图片: ${url}\n\n${reading.text}`,
        citations: [],
        meta: { ok: true, chars: reading.text.length },
      };
    },
  };
}