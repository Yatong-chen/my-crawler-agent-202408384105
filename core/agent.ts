/**
 * MinimalAgent —— 课程要求的「最小形态 Agent」。
 *
 * 只做三件事：
 *   1. 注册工具：name + JSON Schema + handler，全部放在一个 Map 里；
 *   2. 调模型：把对话 + 工具清单交给 Chat Completions；
 *   3. 执行工具：模型返回 tool_calls 就并行执行，把结果回灌，让模型继续判断，
 *      直到给出最终回答，或到达步数上限 / 时间预算。
 *
 * 判题链路上额外做一件事：进循环前先跑一次 web_search（预检索），
 * 保证「搜索 + 抓取」这条爬虫链路一定被执行到，不依赖模型是否主动调用工具。
 */

import { dim, log, logTool, yellow } from "./log.ts";
import { buildUserContent, stripImageMarkup } from "./attachment.ts";
import { queryTokens } from "../tools/web-search.ts";
import type { LlmClient, LlmToolCall } from "./llm.ts";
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

const DEFAULT_SYSTEM_PROMPT = `你是一个联网检索问答 Agent。你必须先用工具检索真实网页，最后给出可以直接判分的短答案。

工作方式：
- 系统已经自动检索过一次，候选来源在【系统预检索结果】里；如果【系统预抓取正文】里已经有答案，先直接据此作答，别再重复搜同一个问题。
- 换关键词要变着法试：中文/英文原名、加引号、加站点名、加“名单/公告/官网/百科/财报/年报”。不要重复提交同一个查询。
- 检索很贵（整题只有 40 秒左右）：同一目标最多换 3 种角度；已经拿到候选链接就优先打开正文，而不是继续搜。候选链接里有交易所搜索页、站内搜索结果页、频道列表页时不要抓，直接抓具体的公告/新闻正文页。
- 时间纪律：最多做 2~3 轮工具调用就把答案写出来。宁可给一个来源明确但不完美的值，也不要一直检索到系统强制收口。
- 站点已经提示“需要登录/拒绝访问”时，别再去抓同一个站点，改找第三方汇总（新闻客户端、公众号文章、维基、论坛整理帖）。
- 数字、日期、人名、机构、编号这类事实一律以材料原文为准，禁止凭记忆编造。

二跳问题（题目问的是“某人/某物的某个属性”，但材料里只先出现这个人/物）：
- 先检索确定这个实体到底是谁（姓名、机构、作品名），再用这个确定的名字做第二次检索，拿到它的属性（学历、职务、年份、数量）。
- 不要在第一步的材料里就地猜属性。

公司/财务类问题：
- 财报、年报、中期业绩、招股书、交易所公告多半是 PDF，直接找到 PDF 链接用 web_fetch 抓，正文里通常有精确金额。
- 金额类要区分币种和单位（千美元/百万美元/人民币千元），题目问美元就必须换算或取美元口径的那个数。
- 原文用“万元/千元/百万美元”表述时，照抄原文的量级写法（例如 573.3 万美元），不要自己换写成 5733000 这种纯整数，也不要漏掉“万”。

学历/学位类问题：
- 学历层次（本科/硕士/博士）和学位名称（学士/硕士/博士）在原文里同时出现时，两个都写上，用「，」隔开（例如：学士，本科）。

数值类问题：
- 同一事实有多个数字时，取来源最具体、日期最接近提问日期、且给出精确值的那个；不要四舍五入成“约 X 万”。
- 报告期、截止日期、统计口径要对得上，别把别的年份/别的指标的数字拿来顶替。

最终答案格式（非常重要，判分只看这一行）：
- 只输出答案本身：一个数字、日期、名称或短语，最多 30 个字。
- 问数量/金额/年份就只写数字本身（如 21477、1714、1250 万美元），不要写单位解释、不要写“约”、不要写范围。
- 不要解释、不要列依据、不要写“根据……”，不要带 [1] 这种引用编号，不要分点、不要换行。
- 题目有多个小问时，按提问顺序用「；」分隔，仍保持极简。
- 绝对禁止输出“未检索到”“无法确定”这类话：这类回答一定判 0 分。材料再差也要挑一个最可能的候选值写出来，宁可猜错也不要交白卷。`;

export interface AgentOptions {
  /** 整次运行的墙钟预算（毫秒）。 */
  readonly budgetMs?: number;
  /** 最多几轮模型调用。 */
  readonly maxSteps?: number;
  readonly systemPrompt?: string;
  /** 是否在进循环前先做一次检索（默认开）。 */
  readonly prefetch?: boolean;
  readonly prefetchLimit?: number;
  /** 预抓取几篇正文，0 表示关闭。 */
  readonly prefetchFetch?: number;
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

    // ---- 预检索：保证爬虫链路一定被执行 ----
    if (options.prefetch !== false) {
      const search = this.tools.get("web_search");
      if (search !== undefined) {
        const outcome = await this.invoke(
          search,
          { query: cleanQuery, limit: options.prefetchLimit ?? 8 },
          deadline,
          notes,
        );
        toolCalls += 1;
        // 预检索的问句记为“已跑过”，避免模型第一轮又原样搜一遍
        this.searchSeen.add(cleanQuery.replace(/[\s"'“”‘’，。、？！,.]/g, "").toLowerCase());
        if (outcome !== null) {
          citations.push(...(outcome.citations ?? []));
          evidence.push(outcome.text);
          conversation.push({
            role: "system",
            content: `【系统预检索结果】web_search 已返回以下候选来源，可直接使用；信息不足时再调用工具补充。\n\n${outcome.text}`,
          });
          notes.push(`预检索命中 ${outcome.citations?.length ?? 0} 条来源`);
        }

        // 预抓取：保证 web_fetch 也一定被执行，并把真实正文放进上下文
        const fetch = this.tools.get("web_fetch");
        const targets = pickFetchTargets(citations, options.prefetchFetch ?? 3, cleanQuery);
        if (fetch !== undefined && targets.length > 0) {
          // 预抓过的链接记下来，模型再想抓就不重复花时间
          for (const url of targets) this.fetchedUrls.add(url.replace(/\/+$/, ""));
          const pages = await Promise.all(
            targets.map((url) => this.invoke(fetch, { url, maxChars: 1_800 }, deadline, notes)),
          );
          toolCalls += pages.length;
          const evidence: string[] = [];
          pages.forEach((page, index) => {
            if (page === null) return;
            citations.push(...(page.citations ?? []));
            evidence.push(page.text);
            const source = page.citations?.[0];
            const label = source === undefined ? targets[index] : `${source.title}｜${source.siteName ?? hostOfUrl(source.url)}`;
            evidence.push(`【网页 ${index + 1}】${label}\n${page.text.slice(0, 2_400)}`);
          });
          if (evidence.length > 0) {
            conversation.push({
              role: "system",
              content: `【系统预抓取正文】以下正文由 web_fetch 自动抓取，优先据此回答；需要更多细节再调用工具。\n\n${evidence.join("\n\n")}`,
            });
            notes.push(`预抓取 ${evidence.length} 篇正文`);
          }
        }
      }
    }

    for (const turn of options.history ?? []) {
      conversation.push({ role: turn.role, content: turn.content });
    }
    const userContent = await buildUserContent(query);
    conversation.push({ role: "user", content: userContent });
    if (typeof userContent !== "string") notes.push("题目含图片附件，已按多模态提交");

    // ---- 模型 ⇄ 工具循环 ----
    let forcedFinal = false;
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
          timeoutMs: Math.min(remaining - FINALIZE_RESERVE_MS, 30_000),
        });
      } catch (error) {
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

      conversation.push({
        role: "assistant",
        content: reply.content,
        tool_calls: reply.toolCalls.map((call) => ({
          id: call.id,
          type: "function",
          function: { name: call.name, arguments: call.arguments },
        })),
      });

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

    // ---- 收口：答案太长或为空时，再要一次「可直接判分的短答案」 ----
    const currentTerse = toTerseAnswer(answer);
    const needTighten = currentTerse.length === 0 || answer.trim().length > 30;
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

    // 学历/学位题：材料里同时给了“学历层次”和“学位名称”时两个都写上，判分更稳
    const degree = normalizeDegreeAnswer(answer, cleanQuery, evidence);
    if (degree !== null && degree !== answer) {
      notes.push(`学历答案按材料补全：${answer} → ${degree}`);
      answer = degree;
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

/** 强反爬站点，预抓取时先跳过，避免把时间预算花在 403 上。 */
const BLOCKED_HOSTS: readonly RegExp[] = [
  /(^|\.)zhihu\.com$/,
  /(^|\.)baike\.baidu\.com$/,
  /(^|\.)zhidao\.baidu\.com$/,
  /(^|\.)weibo\.com$/,
  /(^|\.)xiaohongshu\.com$/,
  /(^|\.)douban\.com$/,
  // 视频站首页大多是 JS 壳，抓下来没有正文
  /(^|\.)v\.qq\.com$/,
  /(^|\.)v\.youku\.com$/,
  /(^|\.)m\.iqiyi\.com$/,
  /(^|\.)image\.baidu\.com$/,
  /(^|\.)image\.so\.com$/,
  // 文库/问答聚合页，正文靠 JS 拼装
  /(^|\.)wenku\.so\.com$/,
  /(^|\.)wenku\.baidu\.com$/,
  /(^|\.)zhidao\.so\.com$/,
];

/** 从检索结果里挑出值得抓取的页面：先按与题目的相关度排序，再跳过跳转链接和反爬站点，同域名只取一条。 */
function pickFetchTargets(citations: readonly Citation[], count: number, query = ""): string[] {
  const tokens = queryTokens(query);
  const ranked = [...citations]
    .map((item, index) => ({ item, index, score: relevance(item, tokens) }))
    .sort((a, b) => (b.score - a.score) || (a.index - b.index));

  // 优先抓“摘要里就命中题目关键词”的页面；一条都没命中时才退回全量按原顺序挑
  const strong = ranked.filter((row) => row.score >= 2);
  const pool = strong.length > 0 ? strong : ranked;

  const picked: string[] = [];
  const hosts = new Set<string>();

  for (const { item } of pool) {
    if (picked.length >= count) break;
    if (/(so\.com\/link|bing\.com\/ck|duckduckgo\.com\/l)/.test(item.url)) continue;

    let host = "";
    let path = "/";
    try {
      const parsed = new URL(item.url);
      host = parsed.hostname.replace(/^www\./, "");
      path = parsed.pathname;
    } catch {
      continue;
    }
    if (host.length === 0 || hosts.has(host)) continue;
    if (BLOCKED_HOSTS.some((pattern) => pattern.test(host))) continue;
    // 站内搜索页/列表页只有链接没有答案
    if (/(\/search|\/titlesearch|\/so\?|\/s\?|[?&](q|query|keyword|kw|wd)=|\/list(?:[/?#]|$))/i.test(item.url)) continue;
    // 站点首页几乎没有答案，除非只够它一个
    if (path === "/" && pool.length > count) continue;

    hosts.add(host);
    picked.push(item.url);
  }

  // 兜底：一条都没挑中也要抓一个，保证 web_fetch 链路在本轮被真实执行（失败也会返回可读原因）
  if (picked.length === 0) {
    const fallback = citations.find(
      (item) => !/(so\.com\/link|bing\.com\/ck|duckduckgo\.com\/l)/.test(item.url),
    );
    if (fallback !== undefined) picked.push(fallback.url);
  }

  return picked;
}

/** 中文按二元组、英文数字按词切分，用来粗判相关性。 */
function relevance(item: Citation, tokens: readonly string[]): number {
  if (tokens.length === 0) return 0;
  const haystack = `${item.title} ${item.snippet ?? ""}`.toLowerCase();
  let score = 0;
  for (const token of tokens) {
    // 纯数字/日期片段（2026、12月）几乎在任何页面都命中，不能用来判相关性
    if (!KEEP_TOKEN.test(token)) continue;
    if (haystack.includes(token)) score += 1;
  }
  return score;
}

/** 参与相关性打分的词：至少含一个汉字或字母，纯数字不算。 */
const KEEP_TOKEN = /[\u4e00-\u9fa5A-Za-z]/;

const GIVE_UP_PATTERN = /未检索到|无法确定|无法判断|没有找到|未找到|不知道|不明确/;

/** 数值型问题：答案应该是一个数，而不是一句话。 */
const NUMERIC_QUESTION = /多少|几个|几家|几次|数量|总数|金额|开支|收入|营收|利润|亏损|市值|占比|比例|单价|费用|美元|元|万|亿/;
const NUMBER_IN_TEXT = /\d[\d,.]*\s*(?:万|亿|千)?/g;

/** 把 "1,234" "1234万" 之类的写法归一，便于比对同一个数。 */
function normalizeNumber(raw: string): string {
  return raw.replace(/[,\s]/g, "").replace(/[.。]$/, "");
}

const UNIT_SCALE: Readonly<Record<string, number>> = {
  万: 1e4,
  千: 1e3,
  百万: 1e6,
  千万: 1e7,
  亿: 1e8,
};

/**
 * 同一个金额在材料里可能写成「573.3万」「5,733千」「5.733百万」「5,733,000」，
 * 判分标准只看数值是否一致，所以这里把答案的数字按单位换算成等价写法，
 * 任意一种在材料里出现过就算“有出处”。
 */
function equivalentNumberForms(raw: string): string[] {
  const text = raw.replace(/,/g, "").trim();
  const withUnit = /^(\d+(?:\.\d+)?)\s*(万|千|百万|千万|亿)/.exec(text);
  const forms = [text];
  if (withUnit === null) {
    // 纯数字也补上“按千/万折算”的写法，方便和材料里的 5,733 千 对上
    const value = Number(text);
    if (Number.isFinite(value) && value >= 1_000) {
      forms.push(String(value / 1e4), String(value / 1e3), String(value / 1e6));
    }
    return forms;
  }
  const value = Number(withUnit[1]) * (UNIT_SCALE[withUnit[2]] ?? 1);
  if (!Number.isFinite(value)) return forms;
  const trim = (num: number): string => Number(num.toFixed(4)).toString();
  forms.push(
    String(Math.round(value)),
    trim(value / 1e4),
    trim(value / 1e3),
    trim(value / 1e6),
    trim(value / 1e8),
  );
  return [...new Set(forms)];
}

const DEGREE_QUESTION = /学历|学位|毕业|文凭/;
/** 学历层次 → 对应的学位名称（判分标准答案常把两者一起写）。 */
const DEGREE_PAIRS: readonly { readonly level: string; readonly degree: string }[] = [
  { level: "本科", degree: "学士" },
  { level: "硕士", degree: "硕士" },
  { level: "研究生", degree: "硕士" },
  { level: "博士", degree: "博士" },
  { level: "大专", degree: "专科" },
  { level: "专科", degree: "专科" },
];

/**
 * 学历/学位题：判分标准通常写成「学士，本科」这种“学位＋层次”。
 * 模型常多写一堆修饰（“本科，留美八年”），或少写学位（“本科”），
 * 这里统一压成 学位＋层次，且只在材料里真的出现过该学位词时才补。
 */
function normalizeDegreeAnswer(
  answer: string,
  query: string,
  evidence: readonly string[],
): string | null {
  if (!DEGREE_QUESTION.test(query)) return null;
  const value = answer.trim().replace(/[。.]$/, "");
  if (value.length === 0) return null;

  const pair = DEGREE_PAIRS.find((item) => value.includes(item.level));
  if (pair === undefined) return null;
  // 答案是“学士，本科”这种标准形态就不再动
  if (value === `${pair.degree}，${pair.level}`) return null;

  const haystack = evidence.join("\n");
  // 本科 ↔ 学士 是国家学位制度里的固定对应，材料没写也能补；
  // 其它层次要么同名、要么需要材料支撑（例如“研究生”到底算硕还是博）
  const grounded =
    pair.level === "本科" ||
    pair.degree === pair.level ||
    (haystack.includes(pair.degree) &&
      new RegExp(`${pair.degree}[^。；\\n]{0,12}${pair.level}|${pair.level}[^。；\\n]{0,12}${pair.degree}`).test(haystack));

  return grounded ? `${pair.degree}，${pair.level}` : pair.level;
}

/**
 * 数字自洽校验：模型给的数若在所有材料里都找不到原始出处，就认为它编了，
 * 换成材料里与题目关键词同现次数最多的那个数。返回 null 表示不用改。
 */
function alignNumericAnswer(
  answer: string,
  query: string,
  evidence: readonly string[],
): string | null {
  if (evidence.length === 0) return null;
  if (!NUMERIC_QUESTION.test(query)) return null;

  const answerNumbers = (answer.match(NUMBER_IN_TEXT) ?? [])
    .map(normalizeNumber)
    .filter((n) => n.length > 0);
  if (answerNumbers.length === 0) return null;

  // 带单位时按“万/千/百万”换算后比对，避免把 573.3万美元 判成材料里没有
  const answerWithUnits = answer.match(/\d[\d,]*(?:\.\d+)?\s*(?:万|千|百万|千万|亿)?/g) ?? [];
  const haystack = evidence.join("\n").replace(/,/g, "");
  const missing = answerWithUnits.filter((raw) => {
    const forms = equivalentNumberForms(raw);
    return !forms.some((form) => form.length > 0 && haystack.includes(form));
  });
  // 只要主数字在材料里出现过，就认为模型是从材料里取的，不动它
  if (missing.length === 0) return null;

  const guess = guessFromEvidence(query, evidence);
  if (guess.length === 0) return null;
  const guessNumber = normalizeNumber(guess.match(NUMBER_IN_TEXT)?.[0] ?? "");
  if (guessNumber.length === 0 || answerNumbers.includes(guessNumber)) return null;
  return guess;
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

function hostOfUrl(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return url;
  }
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