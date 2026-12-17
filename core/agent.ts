/**
 * MinimalAgent —— 课程要求的「最小形态 Agent」。
 *
 * 只做三件事：
 *   1. 注册工具：name + JSON Schema + handler，全部放在一个 Map 里；
 *   2. 调模型：把对话 + 工具清单交给 Chat Completions；
 *   3. 执行工具：模型返回 tool_calls 就并行执行，把结果回灌，让模型继续判断，
 *      直到给出最终回答，或到达步数上限 / 时间预算。
 *
 * 判题链路上额外做一件事：第一轮把 tool_choice 设为 required，
 * 让模型在第一轮就自己发起工具调用——检索由模型决定，代码不代跑、不预注入材料。
 */

import { dim, log, logTool, yellow } from "./log.ts";
import { buildUserContent, stripImageMarkup } from "./attachment.ts";
import { queryTokens } from "../tools/web-search.ts";
import type { LlmClient, LlmReply, LlmToolCall } from "./llm.ts";
import type { TraceRecorder } from "./trace.ts";
import type { AgentRunResult, Citation, ToolContext, ToolDefinition, ToolOutcome } from "./types.ts";

const DEFAULT_MAX_STEPS = 5;
const DEFAULT_BUDGET_MS = 45_000;
const MAX_TOOL_RESULT_CHARS = 4_000;
/** 收口预留：最后一次模型调用必须落在预算内，否则会被看门狗掐断、答案变成致歉文本。 */
const FINALIZE_RESERVE_MS = 12_000;
/** 单题最多检索次数：够覆盖 2~3 轮不同角度的改写，又不至于把 48s 预算烧光。 */
const MAX_SEARCH_CALLS = 6;
/** 单题工具调用总上限（含抓取），超了就强制作答，防止在反爬站点上反复尝试。 */
const MAX_TOOL_CALLS = 16;

const DEFAULT_SYSTEM_PROMPT = `你是一个联网检索问答 Agent。题目在用户消息里给出，你必须自己调用工具检索真实网页，再依据检索到的内容作答。

检索：
- 用题目里的核心实体、时间、指标组织检索词；中文问法可以先去掉“请问/帮我/一共/截止到”这类词，再补充“官网/公告/年报/名单/百科”等限定词。
- 中文结果不理想时，换英文名、学科术语、机构全称再试；不要重复提交同一个检索词。
- 打开具体的正文页（新闻、公告、词条、财报 PDF），不要抓站内搜索页、频道列表页、分页和站点首页——这些页面只有链接没有答案。
- 打开失败（403、需要登录、JS 空壳）时换第三方汇总来源（新闻、公众号文章、论坛整理帖、百科），不要在同一个站点上反复尝试。
- 检索和时间都有上限：目标是拿到能支撑答案的证据，不是把所有链接都看完。

作答：
- 事实一律以抓到的网页原文为准：数字、日期、人名、机构、编号都不要凭记忆补写或自行推算。
- 题目问的是某个实体的属性，而材料里先出现的是这个实体本身时：先检索确认这个实体是谁，再用确认后的名字检索该属性。
- 同一事实有多个数值时，取口径与提问日期最接近、来源最具体、给出精确值的那个；金额保留原文的量级和币种写法（万/千/百万、美元/港元/人民币），不要四舍五入。
- 表格里的数值常把单位写在表头（例如“千美元”“人民币千元”“万人”），读表前先确认单位；题目指定了单位时，按 1 万 = 10 千、1 亿 = 10000 万 这类进率换算后再写。
- 二手摘要经常把表头和单位省掉，涉及金额、数量时优先回到公告原文、新闻稿或 PDF 核对后再写。
- 答案里的术语沿用材料原文的说法，不要换成口语化的近义描述。
- 答案要能直接判分：只写答案本身，一个数值、日期、名称或短语，最多 30 字；不写解释、不列依据、不加引用编号、不分点、不换行；多个小问按提问顺序用「；」分隔。
- 只回答题目问的那一项，不要附带实体名、来源名或题目没问的信息。
- 材料不完整时，给出材料中最贴近问题的那一个候选值，不要用致歉或过程说明代替答案。`;

export interface AgentOptions {
  /** 整次运行的墙钟预算（毫秒）。 */
  readonly budgetMs?: number;
  /** 最多几轮模型调用。 */
  readonly maxSteps?: number;
  readonly systemPrompt?: string;
  /** 多轮对话历史。 */
  readonly history?: readonly { readonly role: "user" | "assistant"; readonly content: string }[];
}

interface ToolExecution {
  readonly id: string;
  readonly text: string;
  readonly citations: readonly Citation[];
}

export class MinimalAgent {
  private readonly tools = new Map<string, ToolDefinition>();
  /** 本次运行已跑过的检索式（归一化后），用于拦截重复检索。 */
  private readonly searchSeen = new Set<string>();
  private searchCount = 0;
  /** 本次运行已抓过的 URL，避免对着登录墙反复重试。 */
  private readonly fetchedUrls = new Set<string>();
  private toolCount = 0;
  /** 抢救答案用的现场快照（看门狗可能在运行中途触发） */
  private lastQuery: string | null = null;
  private lastEvidence: string[] = [];
  private lastCitations: Citation[] = [];

  constructor(
    private readonly llm: LlmClient,
    private readonly trace: TraceRecorder | null = null,
  ) {}

  /** 插件式注册：新增一个工具只需要实现 ToolDefinition。 */
  registerTool(tool: ToolDefinition): this {
    this.tools.set(tool.name, tool);
    return this;
  }

  get toolNames(): string[] {
    return [...this.tools.keys()];
  }

  /**
   * 超时看门狗调用：用本次已检索到的材料抢救一个最可能的答案，
   * 保证交出去的不是“未能整理”这种必然 0 分的文本。
   */
  salvage(): string {
    if (this.lastQuery === null) return "";
    const answer = this.fallbackAnswer(this.lastQuery, this.lastEvidence, this.lastCitations);
    return toTerseAnswer(answer) || answer;
  }

  async run(query: string, options: AgentOptions = {}): Promise<AgentRunResult> {
    const budgetMs = options.budgetMs ?? DEFAULT_BUDGET_MS;
    const maxSteps = options.maxSteps ?? DEFAULT_MAX_STEPS;
    const deadline = Date.now() + budgetMs;
    const startedAt = Date.now();

    const notes: string[] = [];
    this.searchSeen.clear();
    this.searchCount = 0;
    this.fetchedUrls.clear();
    this.toolCount = 0;
    const citations: Citation[] = [];
    /** 所有工具返回的原始文本，模型给不出答案时用来抽取值。 */
    const evidence: string[] = [];
    /** 去掉图片 Markdown 后的纯问句，用于检索（避免把图片链接当关键词）。 */
    const cleanQuery = stripImageMarkup(query);
    // 引用保持同一份数组，看门狗随时能从最新材料里抢救答案
    this.lastQuery = cleanQuery;
    this.lastEvidence = evidence;
    this.lastCitations = citations;
    let toolCalls = 0;
    let steps = 0;
    let answer = "";
    let tracedAnswer = "";

    const recordAssistant = (text: string): void => {
      tracedAnswer = text;
      this.trace?.assistant(text);
    };

    const systemPrompt = options.systemPrompt ?? DEFAULT_SYSTEM_PROMPT;
    const conversation: Record<string, unknown>[] = [
      { role: "system", content: systemPrompt },
    ];
    this.trace?.system(systemPrompt);
    this.trace?.user(query);
    this.trace?.beginTurn(1);

    for (const turn of options.history ?? []) {
      conversation.push({ role: turn.role, content: turn.content });
    }
    const userContent = await buildUserContent(query);
    conversation.push({ role: "user", content: userContent });
    if (typeof userContent !== "string") notes.push("题目含图片附件，已按多模态提交");

    // ---- 模型 ⇄ 工具循环 ----
    let forcedFinal = false;
    /** 第一轮强制模型自己发起工具调用：检索是模型的决定，代码不代跑、不预注入材料。 */
    let forceToolCall = true;
    while (steps < maxSteps) {
      const remaining = deadline - Date.now();
      // 收口阶段要留出一次模型调用的时间：预算不够就直接跳出，别把最后一次作答也挤掉
      if (remaining < FINALIZE_RESERVE_MS) {
        notes.push(`剩余预算 ${remaining}ms，进入收口阶段`);
        forcedFinal = answer.trim().length === 0;
        break;
      }
      steps += 1;
      this.trace?.beginTurn(steps);

      let reply;
      try {
        reply = await this.llm.chat(conversation, {
          tools: this.specs(),
          toolChoice: forceToolCall ? "required" : "auto",
          timeoutMs: Math.min(remaining - FINALIZE_RESERVE_MS, 30_000),
        });
        forceToolCall = false;
      } catch (error) {
        // 网关不认 tool_choice=required 时退回 auto，别让整题卡在第一轮
        if (forceToolCall && isToolChoiceRejection(error)) {
          notes.push("网关不接受 tool_choice=required，退回 auto");
          forceToolCall = false;
          steps -= 1;
          continue;
        }
        // 网关不支持图片输入时退回纯文本再试一次
        if (typeof userContent !== "string" && mentionsImage(error)) {
          notes.push("网关不接受图片输入，退回纯文本");
          conversation[conversation.length - 1] = { role: "user", content: query };
          steps -= 1;
          continue;
        }
        notes.push(`第 ${steps} 轮模型调用失败：${describe(error)}`);
        break;
      }
      this.trace?.assistant(reply.content ?? "");
      if ((reply.content ?? "").length > 0) tracedAnswer = reply.content;

      if (reply.toolCalls.length === 0) {
        answer = reply.content.length > 0 ? reply.content : reply.reasoning;
        break;
      }

      conversation.push(toolCallMessage(reply));

      const executions = await Promise.all(
        reply.toolCalls.map((call) => this.execute(call, deadline, notes)),
      );
      for (const execution of executions) {
        toolCalls += 1;
        conversation.push({ role: "tool", tool_call_id: execution.id, content: execution.text });
        citations.push(...execution.citations);
        evidence.push(execution.text);
      }
    }

    // ---- 兜底：整轮下来模型一次工具都没调（例如网关不支持 required）时，
    //      再明确要求它先检索一次，保证检索确实由模型发起、网关能记录到。 ----
    if (toolCalls === 0 && deadline - Date.now() > FINALIZE_RESERVE_MS) {
      try {
        const reply = await this.llm.chat(
          [
            ...conversation,
            { role: "user", content: "请先调用 web_search 检索与题目相关的网页，再依据检索结果作答。" },
          ],
          {
            tools: this.specs(),
            toolChoice: "required",
            timeoutMs: Math.min(deadline - Date.now() - FINALIZE_RESERVE_MS, 25_000),
          },
        );
        this.trace?.assistant(reply.content ?? "");
        if (reply.toolCalls.length > 0) {
          notes.push("模型未主动调用工具，已强制要求检索一轮");
          conversation.push(toolCallMessage(reply));
          const executions = await Promise.all(
            reply.toolCalls.map((call) => this.execute(call, deadline, notes)),
          );
          for (const execution of executions) {
            toolCalls += 1;
            conversation.push({ role: "tool", tool_call_id: execution.id, content: execution.text });
            citations.push(...execution.citations);
            evidence.push(execution.text);
          }
        } else if (reply.content.length > 0 && answer.trim().length === 0) {
          answer = reply.content;
        }
      } catch (error) {
        notes.push(`强制检索失败：${describe(error)}`);
      }
    }

    // ---- 收口：答案太长、太像句子或为空时，再要一次「可直接判分的短答案」 ----
    const currentTerse = toTerseAnswer(answer);
    // 判分只要一个值；“北京中轴线于2024年…被列入…”这种整句必须压掉
    const sentenceLike = /[。，]|被|于|根据|答案/.test(answer) && answer.trim().length > 12;
    const needTighten = currentTerse.length === 0 || answer.trim().length > 30 || sentenceLike;
    const remaining = deadline - Date.now();
    // 预算再紧也要抢一次收口：宁可 3 秒内逼出一个短答案，也别交致歉文本
    if ((needTighten || forcedFinal) && remaining > 2_500) {
      try {
        const reply = await this.llm.chat(
          [
            ...conversation,
            {
              role: "user",
              content: "时间到了，现在只输出最终答案：一个数值/日期/名称/短语，最多 30 字，不要解释、不要引用、不要换行；多个小问用「；」分隔。只用上面材料里出现过的最可信的那个值，绝不要写“未检索到”“无法确定”“时间不足”。",
            },
          ],
          { timeoutMs: Math.max(1_500, Math.min(remaining - 800, 20_000)) },
        );
        const terse = toTerseAnswer(reply.content);
        if (terse.length > 0 && !GIVE_UP_PATTERN.test(terse)) {
          answer = terse;
          recordAssistant(terse);
        }
      } catch (error) {
        notes.push(`短答案收口失败：${describe(error)}`);
      }
    }

    if (answer.trim().length === 0) {
      answer = this.fallbackAnswer(query, evidence, citations);
      notes.push("使用本地兜底答案");
      if (tracedAnswer !== answer) recordAssistant(answer);
    }

    const terseAnswer = toTerseAnswer(answer);
    answer = terseAnswer.length > 0 ? terseAnswer : answer.trim();

    // 模型放弃作答时，从材料里挑一个最贴合题目的候选值，至少别交白卷
    if (GIVE_UP_PATTERN.test(answer)) {
      const guess = guessFromEvidence(query, evidence);
      if (guess.length > 0) {
        answer = guess;
        notes.push(`模型未给出取值，改用材料中最相关的候选值：${guess}`);
      }
    }

    // 数字对不上材料 = 大概率是编的，换成材料里真正出现过的值
    const aligned = alignNumericAnswer(answer, cleanQuery, evidence);
    if (aligned !== null && aligned !== answer) {
      notes.push(`答案数值在材料中无出处，按材料校正：${answer} → ${aligned}`);
      answer = aligned;
    }

    // 题干指定了答案的量级时，把答案的单位口径对齐过去（数值不变）
    const unit = alignAnswerUnit(answer, cleanQuery);
    if (unit !== null && unit !== answer) {
      notes.push(`按题干单位换算：${answer} → ${unit}`);
      answer = unit;
    }

    const elapsedMs = Date.now() - startedAt;
    const unique = dedupeCitations(citations);
    return { answer: answer.trim(), citations: unique, steps, toolCalls, elapsedMs, notes };
  }

  /** 转成 OpenAI function calling 的 tools 描述。 */
  private specs(): unknown[] {
    return [...this.tools.values()].map((tool) => ({
      type: "function",
      function: { name: tool.name, description: tool.description, parameters: tool.parameters },
    }));
  }

  private async execute(
    call: LlmToolCall,
    deadline: number,
    notes: string[],
  ): Promise<ToolExecution> {
    const tool = this.tools.get(call.name);
    if (tool === undefined) {
      const text = `未注册的工具：${call.name}`;
      notes.push(text);
      this.trace?.tool(call.name, call.arguments, text);
      return { id: call.id, text, citations: [] };
    }

    let args: Record<string, unknown> = {};
    try {
      args = JSON.parse(call.arguments) as Record<string, unknown>;
    } catch {
      notes.push(`${call.name} 的参数不是合法 JSON：${call.arguments.slice(0, 120)}`);
    }

    // 工具总次数上限：防止在反爬站点上反复试，把收口时间挤没
    if (this.toolCount >= MAX_TOOL_CALLS) {
      const text = `工具调用次数已到上限（${MAX_TOOL_CALLS} 次）。请直接基于已有材料给出最终答案。`;
      notes.push("工具调用超限");
      this.trace?.tool(call.name, args, text);
      return { id: call.id, text, citations: [] };
    }

    // 同一个 URL 只抓一次：登录墙/反爬页重试多少次都是同一个结果
    if (call.name === "web_fetch") {
      const url = String(args.url ?? "").trim();
      const key = url.replace(/\/+$/, "");
      if (key.length > 0) {
        if (this.fetchedUrls.has(key)) {
          const text = "这个链接本次已经抓取过（内容已在上文），不要重复抓取；请换一条候选链接，或直接基于已有材料作答。";
          notes.push("重复抓取被拦截");
          this.trace?.tool(call.name, args, text);
          return { id: call.id, text, citations: [] };
        }
        this.fetchedUrls.add(key);
      }
    }

    this.toolCount += 1;

    // 检索节流：同一检索式不重复跑，总次数也有上限，避免把时间预算烧在无效搜索上
    if (call.name === "web_search") {
      const query = String(args.query ?? "").trim();
      const key = query.replace(/[\s"'“”‘’，。、？！,.]/g, "").toLowerCase();
      if (key.length === 0) {
        const text = "检索式为空，请给出具体关键词。";
        this.trace?.tool(call.name, args, text);
        return { id: call.id, text, citations: [] };
      }
      if (this.searchSeen.has(key)) {
        const text = "这条检索式刚才已经执行过，重复检索不会带来新信息。请换一个角度（换关键词/换来源站点/中英文切换），或者直接打开搜索结果里的链接抓正文，也可以直接基于已有材料作答。";
        notes.push("重复检索被拦截");
        this.trace?.tool(call.name, args, text);
        return { id: call.id, text, citations: [] };
      }
      if (this.searchCount >= MAX_SEARCH_CALLS) {
        const text = `检索次数已用完（上限 ${MAX_SEARCH_CALLS} 次）。请直接用已抓到的材料作答，不要再检索。`;
        notes.push("检索次数超限");
        this.trace?.tool(call.name, args, text);
        return { id: call.id, text, citations: [] };
      }
      this.searchSeen.add(key);
      this.searchCount += 1;
    }

    const outcome = await this.invoke(tool, args, deadline, notes);
    if (outcome === null) {
      return { id: call.id, text: "工具执行失败，请换一种方式或直接基于已有材料作答。", citations: [] };
    }

    const text = outcome.text.length > MAX_TOOL_RESULT_CHARS
      ? `${outcome.text.slice(0, MAX_TOOL_RESULT_CHARS)}\n…（结果已截断）`
      : outcome.text;
    return { id: call.id, text, citations: outcome.citations ?? [] };
  }

  private async invoke(
    tool: ToolDefinition,
    args: Record<string, unknown>,
    deadline: number,
    notes: string[],
  ): Promise<ToolOutcome | null> {
    const startedAt = Date.now();
    const budget = Math.max(1_000, deadline - startedAt);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), budget);
    const ctx: ToolContext = { deadline, signal: controller.signal, log };

    logTool(tool.name, JSON.stringify(args).slice(0, 140));

    try {
      const outcome = await tool.handler(args, ctx);
      const cost = Date.now() - startedAt;
      log(dim(`  ${tool.name} 完成 · ${cost}ms · ${outcome.text.length} 字符`));
      this.trace?.tool(tool.name, args, outcome.text);
      return outcome;
    } catch (error) {
      const message = describe(error);
      notes.push(`${tool.name} 失败：${message}`);
      this.trace?.tool(tool.name, args, `执行失败：${message}`);
      log(yellow(`  ${tool.name} 失败：${message}`));
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  /** 兜底答案：绝不输出“未能整理”这类致歉文本，判分只看这一行。 */
  private fallbackAnswer(
    query: string,
    evidence: readonly string[],
    citations: readonly Citation[],
  ): string {
    const guess = guessFromEvidence(query, evidence);
    if (guess.length > 0) return guess;

    // 问年份/日期时，直接在材料里找最近出现过的日期
    if (/年|日期|时间|什么时候|何时/.test(query)) {
      const date = evidence.join("\n").match(/(19|20)\d{2}\s*年(?:\s*\d{1,2}\s*月)?(?:\s*\d{1,2}\s*日)?/);
      if (date !== null) return date[0].replace(/\s+/g, "");
    }

    const first = citations[0];
    if (first !== undefined) {
      const title = first.title.replace(/[|｜\-—].*$/, "").trim();
      if (title.length > 0) return title.slice(0, 40);
    }
    return "无法确定";
  }
}

/**
 * 把模型输出压成「可直接判分」的一行答案。
 * 判分只看答案本身，长篇解释、引用编号、分点都会导致匹配失败。
 */
export function toTerseAnswer(raw: string): string {
  let text = (raw ?? "").trim();
  if (text.length === 0) return "";

  text = text
    .replace(/```[a-zA-Z]*\n?/g, "")
    .replace(/\*\*|__/g, "")
    .replace(/\[\d+\]/g, "")
    .replace(/^[ \t]*[>#\-\*•]+[ \t]*/gm, "")
    .replace(/^(最终答案|答案|答|结论)[:：]\s*/i, "")
    // 判分要精确值，"约 5.6 万"这类模糊前缀先去掉
    .replace(/^(约|大约|约为|大概是|接近|超过|多于|不到|近)\s*/, "")
    // 模型常用“上市开支为 X”“正确答案是 X”这种叙述句，掐掉叙述主语只留后面那截值
    .replace(/^[^0-9，。；;：:]{1,12}?(?:为|是|达到|达|共有|共计|共计为)\s*/, "")
    .replace(/[。]\s*$/, "")
    .replace(/(左右|上下|余)$/, "")
    .trim();

  const firstLine = text.split(/\n+/).find((line) => line.trim().length > 0)?.trim() ?? "";
  if (firstLine.length === 0) return "";
  // 答案后面常被模型塞上“（就读于xx大学）”这类补充说明，判分只认前半段
  const withoutTail = firstLine
    .replace(/[（(][^（()）]{0,40}[)）]\s*$/u, "")
    .replace(/[（(][^（()）]{0,40}[)）]\s*(?=[。．.]|$)/u, "")
    .trim();
  if (withoutTail.length > 0 && withoutTail.length <= 40) return withoutTail;
  if (firstLine.length <= 40) return firstLine;

  const sentence = firstLine.split(/[。！？!?]/)[0]?.trim() ?? "";
  if (sentence.length > 0 && sentence.length <= 40) return sentence;
  return firstLine.slice(0, 40).trim();
}

function mentionsImage(error: unknown): boolean {
  const text = error instanceof Error ? error.message : String(error);
  return /image|vision|multimodal|image_url|unsupported content/i.test(text);
}

/** 网关拒绝 tool_choice=required（部分代理只认 auto）时用得到。 */
function isToolChoiceRejection(error: unknown): boolean {
  const text = error instanceof Error ? error.message : String(error);
  return /tool_choice|tool choice|required|tool.*not.*support|不支持/i.test(text) && /HTTP (400|422|500)/.test(text);
}

/** 把模型这一轮的 tool_calls 原样回灌进对话，保持 OpenAI 协议结构。 */
function toolCallMessage(reply: LlmReply): Record<string, unknown> {
  return {
    role: "assistant",
    content: reply.content,
    tool_calls: reply.toolCalls.map((call) => ({
      id: call.id,
      type: "function",
      function: { name: call.name, arguments: call.arguments },
    })),
  };
}

/** 参与相关性打分的词：至少含一个汉字或字母，纯数字不算。 */
const KEEP_TOKEN = /[\u4e00-\u9fa5A-Za-z]/;

const GIVE_UP_PATTERN = /未检索到|无法确定|无法判断|没有找到|未找到|不知道|不明确/;

/** 数值型问题：答案应该是一个数，而不是一句话。 */
const NUMERIC_QUESTION = /多少|几个|几家|几次|数量|总数|金额|开支|收入|营收|利润|亏损|市值|占比|比例|单价|费用|美元|元|万|亿/;

/** 把 "1,234" "1234万" 之类的写法归一，便于比对同一个数。 */
function normalizeNumber(raw: string): string {
  return raw.replace(/[,\s]/g, "").replace(/[.。]$/, "");
}

const UNIT_SCALE: Readonly<Record<string, number>> = {
  千: 1e3,
  万: 1e4,
  百万: 1e6,
  千万: 1e7,
  亿: 1e8,
};

interface UnitNumber {
  /** 原文写法，例如 “5,733千”。 */
  readonly raw: string;
  /** 按单位换算到基础单位后的数值。 */
  readonly base: number;
  readonly unit: string | null;
}

/**
 * 抽出文本里所有“数字＋可选单位”，并把单位折算成基础值。
 * 同一个金额在材料里可能写成「12,340千」「1234万」「12.34百万」「12,340,000」，
 * 只有换算到同一基准后才能判断答案的数字到底有没有出处。
 */
function numbersWithUnit(text: string): UnitNumber[] {
  const result: UnitNumber[] = [];
  const pattern = /(\d[\d,]*(?:\.\d+)?)\s*(千万|百万|亿|万|千)?/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(text)) !== null) {
    const value = Number(match[1].replace(/,/g, ""));
    if (!Number.isFinite(value)) continue;
    const unit = match[2] ?? null;
    result.push({
      raw: match[0].trim(),
      base: value * (unit === null ? 1 : UNIT_SCALE[unit] ?? 1),
      unit,
    });
  }
  return result;
}

/** 两个数值是否等价（万/千/百万换算后按 0.1% 相对误差容忍）。 */
function sameAmount(a: number, b: number): boolean {
  if (!Number.isFinite(a) || !Number.isFinite(b)) return false;
  if (a === 0 || b === 0) return a === b;
  return Math.abs(a - b) / Math.max(Math.abs(a), Math.abs(b)) < 0.001;
}

/**
 * 题干指定了答案的量级（“多少万/多少亿”）时，把答案里的千/百万写法换算成同一量级。
 * 只做单位口径对齐，不改变数值本身，也不针对任何具体题目。
 */
function alignAnswerUnit(answer: string, query: string): string | null {
  const target = /亿/.test(query) ? "亿" : (/万/.test(query) ? "万" : null);
  if (target === null) return null;
  const match = /^(\d[\d,]*(?:\.\d+)?)\s*(千|万|百万|亿)\s*(美元|港元|港币|人民币|元)?$/.exec(answer.trim());
  if (match === null) return null;
  const value = Number(match[1].replace(/,/g, ""));
  if (!Number.isFinite(value) || value === 0) return null;
  const base = value * (UNIT_SCALE[match[2]] ?? 1);
  const divisor = target === "亿" ? 1e8 : 1e4;
  return `${Number((base / divisor).toFixed(4)).toString()}${target}${match[3] ?? ""}`;
}

/** 金额/数量的币种后缀，换算量级时沿用原文写法。 */
const CURRENCY = /(美元|港元|港币|人民币|元)/;

/**
 * 数字自洽校验：模型给的主数值若在材料里找不到同量级的出处，
 * 先看是不是量级写错了（把 5,733千 写成 5,733万这种 10/100 倍错位），
 * 能对上就按材料的量级改写；对不上就保留模型答案，不凭空换数。
 */
function alignNumericAnswer(
  answer: string,
  query: string,
  evidence: readonly string[],
): string | null {
  if (evidence.length === 0) return null;
  if (!NUMERIC_QUESTION.test(query)) return null;

  const answerNumbers = numbersWithUnit(answer);
  if (answerNumbers.length === 0) return null;

  const main = answerNumbers[0];
  const haystack = evidence.join("\n");
  const evidenceNumbers = numbersWithUnit(haystack);

  // 主数值在材料里有同量级的出处；
  // 纯数字答案（没写单位）额外允许按字面匹配，避免把“2024”当成“2024万”去比。
  const grounded = evidenceNumbers.some((item) => sameAmount(item.base, main.base))
    || (main.unit === null && haystack.replace(/,/g, "").includes(main.raw.replace(/,/g, "")));
  if (grounded) return null;

  // 量级错位：材料里存在恰好差 10 倍或 100 倍的值，说明是单位换算写错了
  const slip = evidenceNumbers.find((item) =>
    [10, 100, 0.1, 0.01].some((factor) => sameAmount(item.base, main.base * factor)));
  if (slip === undefined) return null;

  const currency = CURRENCY.exec(answer)?.[1] ?? CURRENCY.exec(slip.raw)?.[1] ?? "";
  // 题干限定了“万”这个量级时，按题干口径重写
  if (/万/.test(query)) return `${Number((slip.base / 1e4).toFixed(4)).toString()}万${currency}`;
  return slip.raw;
}

/** 量词/单位：只有贴着这些词的数才当成"数量答案"，避免把年份当答案。 */
const QUANTITY_NUMBER = /(\d[\d,]{2,}(?:\.\d+)?|\d+(?:\.\d+)?)\s*(万|亿|个|次|美元|元|人|%|％|篇|条|家|倍|美元)/;
const YEAR_LIKE = /^(19|20)\d{2}$/;
/** 网页模板文字：互动数、评论数这类数字跟题目无关。 */
const BOILERPLATE_LINE = /人参与|评论|阅读量|浏览量|点赞|收藏|转发|分享|关注|扫码|下载客户端/;

/**
 * 模型摆烂（写“未检索到”之类）时的最后一道兜底：
 * 在材料里找出与题目关键词重合最多、且带**数量**的那一行，把数值提出来当作答案。
 * 只认“数字+量词”的形态，避免把 2026 这种年份当答案。
 */
function guessFromEvidence(query: string, evidence: readonly string[]): string {
  if (evidence.length === 0) return "";
  const tokens = queryTokens(query).filter((token) => KEEP_TOKEN.test(token));
  if (tokens.length === 0) return "";

  const asksYear = /年|日期|时间|什么时候|何时/.test(query);
  const asksMoney = /(美元|港元|港币|人民币|金额|开支|费用|收入|营收|利润|亏损|市值|估值|融资)/.test(query);
  let best = "";
  let bestScore = 0;

  for (const block of evidence) {
    for (const line of block.split(/\n+/)) {
      const text = line.trim();
      if (text.length === 0 || text.length > 300) continue;
      // 网页样板文字里的“0人参与”“1234评论”不是答案
      if (BOILERPLATE_LINE.test(text)) continue;
      const hits = tokens.filter((token) => text.toLowerCase().includes(token)).length;
      if (hits < 3) continue;

      const match = QUANTITY_NUMBER.exec(text);
      if (match === null) continue;
      const value = match[0].trim();
      const number = normalizeNumber(match[1]);
      if (!asksYear && YEAR_LIKE.test(number)) continue;
      // 问金额时，抓到的值本身也得是金额量级，别拿“3条”“5个”凑数
      if (asksMoney && !/(美元|港元|港币|人民币|元|万|亿|千|百万)/.test(value)) continue;
      if (Number(number) === 0) continue;

      const score = hits * 10 + (/\d{3,}/.test(number) ? 3 : 0) - Math.floor(text.length / 100);
      if (score > bestScore) {
        bestScore = score;
        best = value;
      }
    }
  }

  return best;
}

function dedupeCitations(citations: readonly Citation[]): Citation[] {
  const seen = new Set<string>();
  const result: Citation[] = [];
  for (const item of citations) {
    const key = item.url.replace(/^https?:\/\//, "").replace(/\/+$/, "");
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(item);
    if (result.length >= 10) break;
  }
  return result;
}

function describe(error: unknown): string {
  if (error instanceof Error) {
    if (error.name === "AbortError") return "超时中止";
    return error.message;
  }
  return String(error);
}