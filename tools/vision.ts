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
import { zoomHalves, type ZoomView } from "./image-zoom.ts";

const MAX_IMAGE_BYTES = 6_000_000;
/** 单张图的读数超时：判题总预算只有 40~50s，读一张图不能吃掉一大半。 */
const DEFAULT_TIMEOUT_MS = 18_000;
/**
 * 单张图读数的硬上限（“网关真延迟”的观测值）。
 * 平台侧一张图要 7~19s（本地只要 1~2s），以前把复核/补读封在 9s，
 * 到点必然是 "This operation was aborted"——图上明明白白有答案，却一张都没读回来。
 * 调用方仍会用“剩余预算 - 落笔预留”再压一次，这里只负责别把上限设得比网关还短。
 */
export const VISION_CALL_CEILING_MS = 22_000;
/**
 * 单次运行最多读几张图。
 * 4 张时出现过“想复核同一张图表却被上限挡住”（fast.ai 那题第一次读数只认出 1 个 epoch）；
 * 长文章（技术博客/图文教程）二三十张图，判错图只要一两百字就回来，所以抬到 8 张，
 * 让“前几张都是示意图”这种情况下还有机会读到后面真正的数据图。
 */
const DEFAULT_MAX_CALLS = 8;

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
  // 两三个字母的虚词也要挡：它们会以子串形式命中文件名（"to" 命中 cus-to-m_cycle.png），
  // 让一张与题目无关的图白捡分。
  "to", "is", "in", "of", "on", "at", "as", "by", "or", "be", "it", "no", "not", "can", "also",
  "how", "much", "many", "may", "per", "via", "we", "you", "our", "if", "so", "do",
]);

/**
 * 指标词的中英同义表：题面写“准确率”、图名写 compare_acc 时，字面比对永远对不上。
 *
 * 这不是题目词表，而是数据图表的通用说法——一张数据图基本只画这几种东西
 * （准确率、损失、精确/召回、轮次、学习率、耗时）。这里只负责“这些词算同一个指标”，
 * 不参与任何具体题目的判断。
 */
const METRIC_ALIASES: readonly (readonly string[])[] = [
  ["accuracy", "acc", "准确率", "正确率"],
  ["loss", "cost", "损失", "代价", "error", "误差"],
  ["precision", "recall", "f1", "精确率", "召回率"],
  ["epoch", "iteration", "step", "轮次", "迭代"],
  ["learningrate", "lr", "学习率"],
  ["speed", "time", "耗时", "速度"],
];

/** 这个词属于哪个指标（前缀互相比一次：acc ↔ accuracy 算同一类）。 */
function metricKeyOf(word: string): string | null {
  const value = word.toLowerCase();
  if (value.length < 2) return null;
  for (const group of METRIC_ALIASES) {
    if (group.some((alias) => value.startsWith(alias) || alias.startsWith(value))) return group[0];
  }
  return null;
}

/** 题面里有没有提到这个指标（中文按包含比，英文按词首比：acc 要能命中 accuracy）。 */
function mentionsMetric(text: string, alias: string): boolean {
  if (/[\u4e00-\u9fa5]/.test(alias)) return text.includes(alias);
  return new RegExp(`(^|[^a-z])${alias}`).test(text);
}

function relevanceTokens(question: string): string[] {
  const tokens = new Set<string>();
  for (const word of question.toLowerCase().match(/[a-z][a-z0-9_]{2,}/g) ?? []) {
    if (!LATIN_STOP.has(word)) tokens.add(word);
  }
  for (const word of keywordsOf(question)) {
    const value = word.toLowerCase();
    // 关键词里也会带出 the/图/figure 这类虚词：它们几乎每张图的文件名里都有，
    // 留着只会让“the_xxx.png”“The_xxx.png”这几张白捡分，把真正的图压下去。
    if (value.length < 2 || LATIN_STOP.has(value)) continue;
    tokens.add(value);
  }
  return [...tokens];
}

/**
 * 按“文件名/图注与题目的重合度”给候选图片排序。
 * 这是通用的相关性排序（跟检索排序一个道理），不认任何具体图片名：
 * 题目提到 accuracy / 曲线名，文件名叫 compare_acc 的图自然排前面。
 *
 * 单看“命中几个词”不够：长文章的图片文件名往往带着同一个站点级词（文章主题名），
 * 二十张图里十九张都含这个词——它只说明“这是哪一篇文章”，不说明“这张图画的什么”。
 * 所以这里按**文档频率**打折：这个词在候选里越普遍，权重越低；只在少数几张图上
 * 出现的词才是真正的区分信号。这样“主题名”不再把排序压平，图注/文件名里的
 * scores、softmax 这类词才能把正确的那张图顶上来。
 */
export function rankImagesByRelevance(
  images: readonly string[],
  question: string,
  labels?: readonly string[],
): string[] {
  const tokens = relevanceTokens(question);
  if (images.length === 0 || tokens.length === 0) return [...images];
  const haystacks = images.map((url, index) => {
    let decoded = url;
    try {
      decoded = decodeURIComponent(url);
    } catch {
      // 解码失败就用原串参与匹配
    }
    // 图注往往比文件名更能说明“这张图画的是什么”（文件名常是 hash 或 img_001）
    return `${decoded} ${labels?.[index] ?? ""}`.toLowerCase();
  });
  // 按 _ 和 - 拆词：compare_acc.png 拆成 compare / acc / png 之后，“acc” 才可能和题面的
  // accuracy 对上；旧版把下划线留在词里，整串 compare_acc 跟任何词都不像，
  // 文件名里明明写着 acc 的那张准确率图反而永远排在最后。
  const words = haystacks.map((text): string[] => text.match(/[a-z0-9]{2,}/g) ?? []);

  // 题面要哪个指标（准确率 / 损失 / 轮次…）：这比“字面重合”硬得多——
  // 题面写“准确率”、文件名写 compare_acc，只有这一层能对上。
  // 直接从题面原文里找，而不是从 tokens 里找：中文指标词（准确率/损失/耗时）
  // 在切词那一步就被丢掉了，只剩英文字面能进来。
  const wantedMetrics = new Set<string>();
  for (const group of METRIC_ALIASES) {
    if (group.some((alias) => mentionsMetric(question.toLowerCase(), alias))) wantedMetrics.add(group[0]);
  }
  const imageMetrics = words.map((list) => {
    const set = new Set<string>();
    for (const word of list) {
      const key = metricKeyOf(word);
      if (key !== null) set.add(key);
    }
    return set;
  });
  /** 指标命中分：图多多少少都会带同一批词，所以同样按“候选里的普遍程度”打折。 */
  const metricScore = (metric: string): number => {
    const share = imageMetrics.filter((set) => set.has(metric)).length / images.length;
    if (share === 0) return 0;
    const weight = share <= 1 / 3 ? 1 : Math.max(0, 1 - (share - 1 / 3) / (2 / 3));
    return 4 * weight;
  };
  const metricScores = new Map<string, number>();
  for (const metric of wantedMetrics) metricScores.set(metric, metricScore(metric));

  /** 这个词是否出现在第 index 张图的文件名/图注里（含缩写前缀互相比一次）。 */
  const matches = (token: string, index: number): boolean => {
    // 两字母词只按整词比：substring 会命中 cus-to-m 这种巧合，白送分给无关图
    if (token.length < 3) return words[index].includes(token);
    if (haystacks[index].includes(token)) return true;
    return words[index].some((word) => word.length >= 3 && (token.startsWith(word) || word.startsWith(token)));
  };

  const documentFrequency = new Map<string, number>();
  for (const token of tokens) {
    let count = 0;
    for (let index = 0; index < images.length; index += 1) if (matches(token, index)) count += 1;
    documentFrequency.set(token, count);
  }

  /**
   * 权重：出现在 1/3 以下候选里的词是强信号（保留满权重），
   * 超过 1/3 开始线性衰减，到“每张图都有”时归零。
   */
  const weightOf = (token: string): number => {
    const count = documentFrequency.get(token) ?? 0;
    if (count === 0) return 0;
    const share = count / images.length;
    if (share <= 1 / 3) return 1;
    return Math.max(0, 1 - (share - 1 / 3) / (2 / 3));
  };

  const scored = images.map((url, index) => {
    let score = 0;
    for (const token of tokens) {
      if (!matches(token, index)) continue;
      score += (token.length >= 4 ? 3 : 2) * weightOf(token);
    }
    for (const [metric, bonus] of metricScores) {
      if (imageMetrics[index].has(metric)) score += bonus;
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
 *
 * mode:
 *   - "chart"（默认）：折线/柱状这类图表，按横轴刻度抄数值；
 *   - "list"：榜单/名单/表格截图，逐行抄名字与名次。两者的问法完全不同，
 *     用图表的问法去读榜单截图，模型只会回一句“这不是带坐标轴的图表”，等于没读。
 */
export async function readChartImage(
  llm: LlmClient,
  imageUrl: string,
  question: string,
  options: {
    readonly deadline?: number;
    readonly timeoutMs?: number;
    readonly mode?: "chart" | "list";
    /** 是否允许“切两块放大”复核。调用方只剩一次读数的时间时可以关掉。 */
    readonly allowZoom?: boolean;
    /**
     * 引用这张图的页面地址。图床防盗链常要求 Referer 是主站域名，
     * 只给图片自身域名会被整站 403（微博/新浪图床就是这样）。
     */
    readonly referer?: string;
  } = {},
): Promise<ChartReading> {
  if (counters.calls >= maxCalls() || disabled) {
    return { ok: false, text: "", error: disabled ? "视觉读数已禁用（模型/网关不支持图片输入）" : `本次运行视觉读数已达上限（${maxCalls()} 次）` };
  }

  const deadline = options.deadline ?? Date.now() + 40_000;
  if (deadline - Date.now() < 4_000) return { ok: false, text: "", error: "剩余预算不足，跳过图片读数" };

  const mode = options.mode ?? "chart";
  /**
   * 单次请求的上限：调用方给的上限与“剩余预算 - 1.5s”取小。
   * 旧版这里是 Math.max(8_000, …)：剩余只剩 1s 时也会硬发一个 8s 请求，
   * 到点被网关掐断，Trace 里就是“本次模型调用未返回可记录的消息”——
   * 一次读数把整题最后的收口时间吃干净。
   */
  const cap = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const budgetFor = (): number => Math.min(cap, deadline - Date.now() - 1_500);

  const instruction = buildInstruction(question, mode);
  // 下载图片只是“把图变成 data URL”这一步，不该独占读数的时间：图床慢的时候
  // 8s 下载 + 20s 推理会把整题预算吃光。给 4s 上限，超时就退回“把 URL 交给模型”。
  const payload = await inlineImage(
    imageUrl,
    Math.min(4_000, Math.max(2_000, budgetFor() / 3)),
    options.referer,
  );

  /** 发一次视觉请求并记账（成功/超时/硬失败的计数统一在这里维护）。 */
  const ask = async (value: string, prompt: string): Promise<ChartReading> => {
    const timeoutMs = Math.max(1_500, budgetFor());
    counters.calls += 1;
    const startedAt = Date.now();
    const reply = await llm.vision(value, prompt, { timeoutMs });
    const cost = Date.now() - startedAt;
    if (!reply.ok) {
      counters.failed += 1;
      const reason = reply.error ?? "未知原因";
      // 超时属于“这次没读完”，可以换图再试；网关不支持图片输入这类硬失败再来也没用
      // “图片过大”同理：是这张图的问题，不是通道能力问题，不该把整条视觉通道记成不可用
      if (/abort|timeout|超时|timed out|too large|图片过大/i.test(reason)) {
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
  };

  // 先整图读一次：判“不相关”只要几秒，比“先切两块各读一次再判错”省一半时间。
  const whole = await ask(payload.value, instruction);
  if (!whole.ok) return whole;
  if (looksIrrelevant(whole.text)) return whole;

  // 逐点比高低：整图那次只是判相关性、看全貌；交叉处两点只差几像素，
  // 整图分辨率下会把“橙线略高”读成“持平”。所以只要预算允许，一律再切两块复核，
  // 并以复核结论为准（实测 fast.ai 那题：整图只读出 epoch 6，放大后 2 也读出来了）。
  if (mode !== "chart" || options.allowZoom === false || !COMPARE_QUESTION.test(question)) return whole;
  if (budgetFor() < 5_000) {
    log(dim("  [vision] 剩余预算不足以切块复核，直接采用整图读数"));
    return whole;
  }

  // 切块失败就退回整图那份读数，不要两手空空。
  const zoomed = zoomHalves(payload.bytes, payload.mime);
  if (zoomed === null) return whole;
  // 复核单块的上限跟整图同一口径：交叉点差几像素正是这里要读出来的，
  // 封在 9s 等于把复核这一步直接作废（平台网关根本来不及返回）
  const reading = await readZoomedChart(llm, zoomed, instruction, deadline, Math.min(cap, VISION_CALL_CEILING_MS));
  if (!reading.ok || looksIrrelevant(reading.text)) {
    log(dim(`  [vision] 放大复核没拿到更多信息，用整图读数 · ${reading.error ?? "判为不相关"}`));
    return whole;
  }
  return {
    ok: true,
    text: [
      whole.text,
      "【切块放大复核（每块各自放大，分辨率更高；与上面整图读数冲突时，以这一段的判断为准）】",
      reading.text,
    ].join("\n\n"),
    inlined: whole.inlined,
  };
}

/** 榜单/名单/表格截图的读数指令：逐行抄名字，不做总结。 */
function buildListInstruction(question: string, focus: string): string {
  return [
    "下面是网页里的一张图片，可能是榜单、获奖名单、排名表或聊天/评论截图。请按下面的格式读图。",
    `题目背景（只用来判断哪一行是答案，不要直接照抄题干）：${question}`,
    focus.length > 0 ? `关注的关键词：${focus}` : "",
    "",
    "第一步：判断这张图是不是题目所指的那张图。",
    "  如果图上明显是别的内容（例如题目问榜单、图上却是广告或风景照），只输出一行：",
    "  `不相关：<一句原因> | 可见文字：<图上标题与第一行，原样抄，看不清写“不清”>`。",
    "  只要图上出现了数字、名次、账号名、榜单标题中的任何一项，或者你不确定，都视为相关，继续第二步。",
    "第二步：先单独写一行，读出图上标注的时间范围（标题/角标里常写“9月互动榜”“Time:9.1-9.30”“2026年11月”这类字样）：",
    "  `图月份：<图上写的时间，原样抄；图上确实没有写就写“未标注”>`",
    "  这一行是给系统核对期次用的：同一种榜单每月都会做一张，抄错月份整张图就作废。",
    "第三步：逐行读出图上的内容，一行一条，按图中从上到下、从左到右的顺序：",
    "  `名次 | 名称（原样抄，不要改写、不要翻译） | 数值/备注（有就抄，没有就留空）`",
    "  要求：①只写图上真实存在的字，读不清写“不清”；②不要概括、不要只写第一名、不要漏行；",
    "  ③如果图里是表格，先抄表头再抄每一行；④最多抄 20 行。",
    "第四步：最后单独一行写出：`答案候选：<图上与题目最相符的那一行，原样抄>`。",
  ].filter((line) => line.length > 0).join("\n");
}

/**
 * 需要“逐点比高低”的题目形态（哪几个点更高/哪几段超过/谁在上方）。
 *
 * 这类题的风险不是“读不出数”，而是“两条线在某个刻度上几乎重合”：普通读数会写
 * “基本重合/不清”，那一个点就被丢掉，最后只交出一两个明显更高的刻度。
 * 实测 fast.ai 那题：epoch 2 和 6 都成立，但读数把 2 判成“重合”，答案只剩 6。
 * 所以这里换一套指令：逐点给三位小数 + 必须判断谁在上方（不许写重合）+ 末尾给结论行。
 */
const COMPARE_QUESTION = /高于|低于|更高|更低|超过|少于|大于|小于|哪个点|哪几个|哪些点|哪些|谁更高|谁更低|在上方|在上边|above|below|higher|lower|exceed/i;

function buildCompareInstruction(question: string, focus: string): string {
  return [
    "下面是网页里的一张折线图/柱状图，题目要逐点比较两条（或几条）线的高低。请按下面的格式读图。",
    `题目背景（只用来决定比较哪几条系列、哪个刻度区间，不要直接照抄题干）：${question}`,
    focus.length > 0 ? `关注的关键词：${focus}` : "",
    "",
    "第一步：判断这张图是不是题目所指的那张图（系列名、指标、区间对得上才算）。",
    "  明显是别的内容时只输出一行 `不相关：<一句原因> | 可见文字：<标题/图例，原样抄>`。",
    "  只要出现了题目提到的系列名或指标，就按相关处理，继续往下读。",
    "第二步：说明图表类型、横轴范围与刻度、纵轴范围与单位、图例（几条系列，各自名称与颜色）。",
    "第三步：逐点读数——题目限定的刻度区间内，**每个整数刻度都要有一行，不要跳点、不要只写结论**：",
    "  `x | <系列A名>=<值> | <系列B名>=<值> | 谁在上方`",
    "  ①数值至少保留三位小数，读不准就在数值后加“（约）”；",
    "  ②先看一眼纵轴一格刻度大概多高，用来判断“算不算分得开”：",
    "   - 两线间距超过一格的 1/10：按线条相对位置判出哪条在上方（以视觉上更靠上的为准）；",
    "   - 两线几乎完全贴在一起（间距不到一格的 1/10，多出现在起点/终点或两线交叉处）：这一格写“持平”，",
    "     **不要硬判某一条在上方**，也**不要写“重合/不清”**——持平就是持平，不计入任何一方；",
    "  ③只写图上能看到的系列，不要自己补一条。",
    "第四步：最后单独一行给结论：`结论：<系列A>高于<系列B>的刻度 = ...`（只写明确判为“上方”的刻度，持平的不写；没有就写“无”）。",
  ].filter((line) => line.length > 0).join("\n");
}

/** 读数指令：先判断这张图是不是题目要的图，再读数；不相关就立刻回一行，省时间。 */
function buildInstruction(question: string, mode: "chart" | "list"): string {
  const focus = keywordsOf(question).slice(0, 8).join(" ");
  if (mode === "list") return buildListInstruction(question, focus);
  if (COMPARE_QUESTION.test(question)) return buildCompareInstruction(question, focus);
  return [
    "下面是网页里的一张图片。请按系统要求读图。",
    `题目背景（只用来决定重点看哪几条曲线/哪个区间，不要直接把它当成问题来回答）：${question}`,
    focus.length > 0 ? `关注的关键词：${focus}` : "",
    "",
    "第一步：判断这张图是不是题目所指的那张图。",
    "  只有明显画的是别的东西（例如题目问准确率、图上画的却是训练损失；题目问两条曲线、图上只有一条无关曲线）才判为不相关。",
    "  语言不同不算不相关：图上的标注是英文、题目用中文提问（或术语译法不同），仍然可能是同一张图，按相关处理。",
    "  判为不相关时也要带上“图上实际写着什么”：输出一行 `不相关：<一句原因> | 可见文字：<标题/图例/坐标轴/框内数字，原样抄，看不清写“不清”>`。",
    "  只要图里出现了题目提到的任一指标或系列名（准确率/accuracy、L2、weight decay、epoch/iteration、loss 等），",
    "  或者你不确定，都视为相关，继续第二步读数——宁可多读一次，也不要把题目要的图判掉。",
    "第二步：如果相关，按下面格式输出：",
    "1) 图表类型、横轴、纵轴、单位、图例（几条系列，各自名称与颜色）；",
    "2) 数据点表：横轴刻度 | 各系列数值（至少三位小数；只写图上能读到的值，实在读不出才写“不清”）；",
    "3) 如果题目要求比较两条曲线的高低，按读出的数值逐点列出：横轴值 → 谁更高；",
    "   两条线几乎重合时，看线条相对位置定高下（以视觉上更靠上的那条为准），不要在这一格写“重合/基本一致/不清”。",
  ].filter((line) => line.length > 0).join("\n");
}

/**
 * 图床的“缩略版 → 清晰版”候选：`/middle/`、`/thumbnail/`、`/small/` 这类路径段换成 `/large/`，
 * 一般能拿到同一张图的高清件（微博/新浪图床就是这套规则）。榜单截图里的小字在 500px 缩略版上
 * 根本认不出来，视觉模型只会回“图太模糊”；换不出来时返回 null，调用方退回原图。
 */
function upgradeImageUrl(imageUrl: string): string | null {
  const upgraded = imageUrl.replace(/\/(?:thumbnail|middle|small|bmiddle|orj360)\//, "/large/");
  return upgraded === imageUrl ? null : upgraded;
}

/**
 * 从图片头部读出像素宽高（只认网页最常见的 JPEG/PNG）。
 *
 * 视觉网关对“宽高任一边超过 8192px”的图直接拒收（报 The image is too large to process）。
 * 而“缩略版换清晰版”很容易换出一张上万像素的原图——不先量一下尺寸，
 * 升级就成了自杀：图越大越读不了，还会把视觉通道记成硬失败并整体禁用。
 */
function imagePixelSize(bytes: Buffer): { width: number; height: number } | null {
  if (bytes.length < 24) return null;
  // PNG：IHDR 在 8 字节签名 + 4 字节段长 + 4 字节段类型之后
  if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
    return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
  }
  // JPEG：逐段扫到 SOFn，宽高就在这一段的固定偏移上
  if (bytes[0] === 0xff && bytes[1] === 0xd8) {
    let offset = 2;
    while (offset + 9 < bytes.length) {
      if (bytes[offset] !== 0xff) {
        offset += 1;
        continue;
      }
      const marker = bytes[offset + 1];
      if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
        offset += 2;
        continue;
      }
      const length = bytes.readUInt16BE(offset + 2);
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        return { width: bytes.readUInt16BE(offset + 7), height: bytes.readUInt16BE(offset + 5) };
      }
      offset += 2 + length;
    }
  }
  return null;
}

/** 视觉网关能收的最大边长：超过这个尺寸的图会被直接拒收。 */
const MAX_IMAGE_EDGE = 8_000;

/** 抓到图片字节就内联成 data URL；抓不到就退回原始 URL（对端自己去下载）。 */
async function inlineImage(
  imageUrl: string,
  timeoutMs: number,
  /** 引用这张图的页面地址：图床防盗链常要求 Referer 是主站域名，而不是图床自己的 CDN 域名。 */
  referer?: string,
): Promise<{
  readonly value: string;
  readonly inlined: boolean;
  /** 原始字节与类型：逐点比较题要拿它切块放大，所以顺手带出来。 */
  readonly bytes: Buffer | null;
  readonly mime: string | null;
}> {
  if (imageUrl.startsWith("data:")) {
    const comma = imageUrl.indexOf(",");
    const header = imageUrl.slice(5, comma);
    if (header.startsWith("image/") && header.endsWith(";base64")) {
      try {
        return {
          value: imageUrl,
          inlined: true,
          bytes: Buffer.from(imageUrl.slice(comma + 1), "base64"),
          mime: header.slice(0, header.indexOf(";")),
        };
      } catch {
        return { value: imageUrl, inlined: true, bytes: null, mime: null };
      }
    }
    return { value: imageUrl, inlined: true, bytes: null, mime: null };
  }
  // 候选顺序：先清晰版、再原图；Referer 顺序：先引用页、再图床自身域名。
  // 微博图床（wx*.sinaimg.cn）整站只认 weibo.com / sina.cn 这类主站 Referer，
  // 用图床自己的域名做 Referer 一律 403——上一版就是死在这里，读图全判“图片下载失败”。
  const urls = [upgradeImageUrl(imageUrl) ?? imageUrl];
  if (urls[0] !== imageUrl) urls.push(imageUrl);
  const referers: string[] = [];
  if (referer !== undefined && referer.length > 0) {
    try {
      referers.push(`${new URL(referer).origin}/`);
    } catch {
      // 来源地址不合法就跳过，还有图床自身域名这一档
    }
  }
  try {
    const own = `${new URL(imageUrl).origin}/`;
    if (!referers.includes(own)) referers.push(own);
  } catch {
    // 图地址本身不合法，交给下面的失败分支
  }

  const startedAt = Date.now();
  const overallCap = Math.max(2_000, Math.min(timeoutMs, 12_000));
  for (const url of urls) {
    for (const ref of referers) {
      const remaining = overallCap - (Date.now() - startedAt);
      // 换档位必须有剩余预算：防盗链是“两次快失败”，但不能让它把读图时间吃干净
      if (remaining < 1_500) return { value: imageUrl, inlined: false, bytes: null, mime: null };
      let response;
      try {
        response = await requestBinary(url, {
          timeoutMs: Math.max(1_500, Math.min(remaining, 8_000)),
          headers: {
            "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
              + "(KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
            // 不要 webp：逐点比较题要把图切块放大，只有 PNG 能纯标准库解码
            "Accept": "image/png,image/jpeg,image/gif,image/*;q=0.8",
            "Referer": ref,
          },
          maxBytes: MAX_IMAGE_BYTES,
        });
      } catch {
        // 网络层就断了，换 Referer / 换清晰版都不会好转
        break;
      }
      if (response.status === 200 && response.bytes >= 1_000) {
        const mime = normalizeImageType(response.contentType);
        if (mime === null) break;
        const buffer = Buffer.from(response.buffer);
        const size = imagePixelSize(buffer);
        // 清晰版可能是一张上万像素的原图，网关会直接拒收：这一档跳过，退回更小的下一档
        if (size !== null && (size.width > MAX_IMAGE_EDGE || size.height > MAX_IMAGE_EDGE)) break;
        return { value: `data:${mime};base64,${buffer.toString("base64")}`, inlined: true, bytes: buffer, mime };
      }
      // 只有 401/403 值得换个 Referer 再试；404 是清晰版不存在，交给下一档 URL
      if (response.status !== 401 && response.status !== 403) break;
    }
  }
  return { value: imageUrl, inlined: false, bytes: null, mime: null };
}

/**
 * 分块放大后读数：每块单独读一次，再把两段结论拼起来。
 *
 * 拼而不是“挑一段”：两块各自覆盖不同的横轴区间，答案往往一半在左半、一半在右半
 * （fast.ai 那题就是 2 在左块、6 在右块），丢掉任何一段都会少答一个刻度。
 */
async function readZoomedChart(
  llm: LlmClient,
  views: readonly ZoomView[],
  instruction: string,
  deadline: number,
  timeoutMs: number,
): Promise<ChartReading> {
  const parts: string[] = [];
  let lastError: string | undefined;
  for (const view of views) {
    if (disabled || counters.calls >= maxCalls()) break;
    if (deadline - Date.now() < 5_000) break;
    counters.calls += 1;
    const startedAt = Date.now();
    const prompt = `这张图是同一张折线图的${view.label}放大局部（不是另一张图，纵轴刻度可能被裁掉，看不清数值时按线条相对位置判断高低）。\n\n${instruction}`;
    // 每块单独和剩余预算取小：两块都按上限发请求时，第二块必然撞在截止点上，
    // 白等一次超时，最后连整个读数结果都落不下来。
    const perBlock = Math.max(1_500, Math.min(timeoutMs, deadline - Date.now() - 1_500));
    const reply = await llm.vision(view.dataUrl, prompt, { timeoutMs: perBlock });
    const cost = Date.now() - startedAt;
    if (!reply.ok) {
      counters.failed += 1;
      lastError = reply.error ?? "未知原因";
      if (/abort|timeout|超时|timed out|too large|图片过大/i.test(lastError)) counters.hardFailures = 0;
      else {
        counters.hardFailures += 1;
        if (counters.hardFailures >= 2) disabled = true;
      }
      log(yellow(`  [vision] ${view.label}放大读数失败 · ${cost}ms · ${lastError}`));
      continue;
    }
    counters.hardFailures = 0;
    counters.ok += 1;
    log(dim(`  [vision] ${view.label}放大读数完成 · ${cost}ms · ${reply.text.length} 字符 · 内联`));
    parts.push(`【${view.label}放大读数】\n${reply.text}`);
  }
  if (parts.length === 0) return { ok: false, text: "", error: lastError ?? "放大读数全部失败" };
  const merged = [
    ...parts,
    "（以上各段是同一张折线图不同横向区间的放大读数，覆盖的横轴刻度不同；"
    + "回答时按横轴刻度合并所有段落里的结论，任何一段里列出的刻度都不能丢。）",
  ].join("\n\n");
  return { ok: true, text: merged, inlined: true };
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
    // 只有带图片的题才披露：纯文字题给了它只会多占篇幅
    capabilities: ["vision"],
    description: "读取图片里的内容：折线图/柱状图逐点读数、表格截图的单元格，或榜单/名单/排名截图里的名次与名字。传图片地址（通常是 web_fetch 返回的“页面图片”里的 URL），mode=list 时按行抄名单，mode=chart（默认）时读图表数值。题目问“图中哪几个点/哪个更高”或“榜单上第几名是谁”这类需要看图的问题时使用；正文里通常没有这些内容。",
    parameters: {
      type: "object",
      properties: {
        url: { type: "string", description: "图片地址（http/https），来自 web_fetch 返回的页面图片列表" },
        question: { type: "string", description: "可选但建议填：把题目里要比较的系列名、指标、横轴刻度区间原样抄进来（如“前 10 个 epoch 内橙色高于蓝色的有哪些”），读数才会逐点逐刻度比较" },
        mode: { type: "string", description: "可选：list = 榜单/名单/表格截图（逐行抄名字与名次）；chart = 折线/柱状图表（默认）" },
      },
      required: ["url"],
      additionalProperties: false,
    },
    async handler(args, ctx) {
      const url = String(args.url ?? "").trim();
      if (!/^https?:/i.test(url) && !url.startsWith("data:")) throw new Error("url 必须是 http/https 图片地址");
      const question = String(args.question ?? "").trim();
      const mode: "chart" | "list" = String(args.mode ?? "").toLowerCase() === "list" ? "list" : "chart";
      // 单张图不能吃掉整题：上限按网关真延迟给（22s），再按“剩余预算 - 1.5s”压一次。
      // 以前这里封 9s，模型自己发起的复核几乎每次都 abort，一轮轮白等。
      const remaining = Math.max(1_500, ctx.deadline - Date.now() - 1_500);
      const reading = await readChartImage(llm, url, question, {
        deadline: ctx.deadline,
        timeoutMs: Math.max(6_000, Math.min(VISION_CALL_CEILING_MS, remaining)),
        mode,
        allowZoom: ctx.deadline - Date.now() > 30_000,
      });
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
        meta: { ok: true, chars: reading.text.length, kind: "vision" },
      };
    },
  };
}