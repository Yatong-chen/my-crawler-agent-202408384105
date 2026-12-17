/**
 * MinimalAgent —— 课程要求的「最小形态 Agent」。
 *
 * 只做四件事：
 *   1. 注册工具：name + JSON Schema + handler，全部放在一个 Map 里；
 *   2. 调模型：把对话 + 工具清单交给 Chat Completions；
 *   3. 执行工具：模型返回 tool_calls 就并行执行，把结果回灌，让模型继续判断，
 *      直到给出最终回答，或到达步数上限 / 时间预算；
 *   4. 收口：把答案压成一行；数值对不上材料时，把「材料里真正出现的值」摆给模型，
 *      由模型自己决定改不改——代码不替模型推理，也不替它改答案。
 *
 * 判题链路上额外做一件事：第一轮把 tool_choice 设为 required，
 * 让模型在第一轮就自己发起工具调用——检索由模型决定，代码不代跑、不预注入材料。
 */

import { dim, log, logTool, yellow } from "./log.ts";
import { buildUserContent, stripImageMarkup } from "./attachment.ts";
import { MAX_ANSWER_CHARS, isGiveUp, normalizeGroupedAnswer, toTerseAnswer } from "./answer.ts";
import { checkGrounding, reviewAnswer } from "./verify.ts";
import type { EvidenceProfile } from "./verify.ts";
import type { LlmClient, LlmReply, LlmToolCall } from "./llm.ts";
import type { TraceRecorder } from "./trace.ts";
import type { AgentRunResult, Citation, ToolContext, ToolDefinition, ToolOutcome } from "./types.ts";

const DEFAULT_MAX_STEPS = 5;
const DEFAULT_BUDGET_MS = 45_000;
const MAX_TOOL_RESULT_CHARS = 6_000;
/** 收口预留：最后一次模型调用必须落在预算内，否则会被看门狗掐断、答案变成致歉文本。 */
const FINALIZE_RESERVE_MS = 12_000;
/** 单题最多检索次数：够覆盖 2~3 轮不同角度的改写，又不至于把 48s 预算烧光。 */
const MAX_SEARCH_CALLS = 6;
/** 单题工具调用总上限（含抓取），超了就强制作答，防止在反爬站点上反复尝试。 */
const MAX_TOOL_CALLS = 16;
/** 作答前自检最多打回几次：一次是核对，两次是补证据，再多就只是在烧预算。 */
const MAX_SELF_CHECK = 2;
/** 打回一次至少要留出这么多预算，否则不如直接收口。 */
const SELF_CHECK_MIN_REMAIN_MS = 18_000;

const DEFAULT_SYSTEM_PROMPT = `你是一个联网检索问答 Agent。题目在用户消息里给出，你必须自己调用工具检索真实网页，再依据检索到的内容作答。

检索：
- 用题目里的核心实体、时间、指标组织检索词；中文问法可以先去掉“请问/帮我/一共/截止到”这类词，再补充“官网/公告/年报/名单/百科”等限定词。
- 中文结果不理想时，换英文名、学科术语、机构全称再试；不要重复提交同一个检索词。
- 打开具体的正文页（新闻、公告、词条、财报 PDF）；站内搜索页只有链接没有答案。
- 栏目列表页（/list、/page/2 这类分页）不是垃圾页：题目要数条数、清点某时间段的全部通知时，列表页本身就是证据，打开它按日期逐条核对，必要时继续跟进详情页或下一页。
- 打开失败（403、需要登录、JS 空壳）时换第三方汇总来源（新闻、公众号文章、论坛整理帖、百科），不要在同一个站点上反复尝试。
- 检索和时间都有上限：目标是拿到能支撑答案的证据，不是把所有链接都看完。

取证标准：
- 事实一律以抓到的网页原文为准：数字、日期、人名、机构、编号都不要凭记忆补写或自行推算。
- 检索摘要只能用来定位页面，不能当证据。涉及数量、日期、比例、人名、论文作者、机构名时，必须打开正文页核对原文。
- 题目问的是某个实体的属性、而材料里先出现的是这个实体本身时：先确认这个实体是谁，再用确认后的名字检索该属性。
- 数量题：先确认统计口径（栏目、时间范围、是否含子栏目、是否去重），再逐条数；不要用“多/约/若干”估计。
- 日期题：区分“发布/更新/公示”与“实际举行/生效/开始”；题目问哪个，就以原文中对应的那个时间为准。
- 多对象题（分别/各自/两篇/两场）：每个对象都要有独立出处，缺一个就继续找，不要用另一个顶替。
- 同一事实有多个数值时，取口径与提问最接近、来源最具体、给出精确值的那个；金额保留原文的量级和币种写法（万/千/百万、美元/港元/人民币），不要四舍五入。
- 表格里的数值常把单位写在表头（例如“千美元”“人民币千元”“万人”），读表前先确认单位；题目指定了单位时，按 1 万 = 10 千、1 亿 = 10000 万 这类进率换算后再写。
- 二手摘要经常把表头和单位省掉，涉及金额、数量时优先回到公告原文、新闻稿或 PDF 核对后再写。
- 答案里的术语沿用材料原文的说法，不要换成口语化的近义描述。

作答前自检（在内部过一遍，不要写进答案）：
- 把题目拆成几项要求：几个对象、什么时间范围、要数值还是名称、要不要换算口径；
- 逐项确认材料里有对应原文；哪一项找不到，就继续检索或抓取，不要凭印象补；
- 多个小问按提问顺序分组写清楚，组与组之间不要混。

输出：
- 只写答案本身，一个数值、日期、名称或短语，最多 30 字；不写解释、不列依据、不加引用编号、不分点、不换行。
- 多个小问按提问顺序用「；」分隔；题目要求成组对应时，写成 (a, b) 这种成组形式。
- 只回答题目问的那一项，不要附带实体名、来源名或题目没问的信息。
- 材料不完整时，给出材料中最贴近问题的那一个候选值，不要用致歉或过程说明代替答案。`;

/** 自检没通过时的回灌指令：允许模型继续检索/抓取，而不是硬凑一个值。 */
const SELF_CHECK_INSTRUCTION = "自检没通过，先别急着交卷。按下面几条继续核对（需要就再检索或抓取正文页），确认后再输出最终答案；实在确认不了，就按材料里最可信的写法作答。";

/** 收口那一轮的统一指令：只输出可判分的短答案。 */
const FINALIZE_INSTRUCTION = "时间到了，现在只输出最终答案：一个数值/日期/名称/短语，最多 30 字，不要解释、不要引用、不要换行；多个小问用「；」分隔。只用上面材料里出现过的最可信的那个值，绝不要写“未检索到”“无法确定”“时间不足”。";

/** 证据不足也必须落笔：判分只看字符串，写“不详”等于零分。 */
const CANDIDATE_INSTRUCTION = "题目必须有一个具体答案。请从上面材料里出现过的名称、日期、数字中挑最可能的那一个直接输出：名称写全名，日期写年月日，数值带单位；最多 30 字，多个小问用「；」分隔。不要写“不详”“未知”“无法确定”“未检索到”这类措辞，也不要解释。";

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
  readonly name: string;
  readonly text: string;
  readonly citations: readonly Citation[];
  /** 工具自报的成功与否，以及抓到的列表条目数，用来判断取证强度。 */
  readonly ok?: boolean;
  readonly items?: number;
  readonly chars?: number;
}

/** 记录取证强度：只数“检索几次、打开几页、其中几页是列表页”。 */
function tallyProfile(profile: EvidenceProfile, execution: ToolExecution): void {
  if (execution.name === "web_search") profile.searches += 1;
  if (execution.name !== "web_fetch" || execution.ok !== true) return;
  // 只有正文够长、或者抽到成规模列表的页面才算“真打开了正文”：
  // 三五百字的壳页基本是登录墙/JS 提示页，不能当证据
  const chars = execution.chars ?? 0;
  const items = execution.items ?? 0;
  if (chars < 600 && items < 5) return;
  profile.fetches += 1;
  if (items >= 5) profile.listPages += 1;
}

export class MinimalAgent {
  private readonly tools = new Map<string, ToolDefinition>();
  /** 本次运行已跑过的检索式（归一化后），用于拦截重复检索。 */
  private readonly searchSeen = new Set<string>();
  private searchCount = 0;
  /** 本次运行已抓过的 URL，避免对着登录墙反复重试。 */
  private readonly fetchedUrls = new Set<string>();
  private toolCount = 0;
  /** 看门狗抢救答案用：模型最近一次说出的正文。 */
  private lastAssistantText = "";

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
   * 超时看门狗调用：把模型最后说出的内容压成一行交出去。
   * 只做格式归一，不从材料里“猜”答案——猜出来的值等于替模型作答。
   */
  salvage(): string {
    if (this.lastAssistantText.trim().length === 0) return "";
    return toTerseAnswer(this.lastAssistantText) || this.lastAssistantText.trim();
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
    this.lastAssistantText = "";
    const citations: Citation[] = [];
    /** 所有工具返回的原始文本，收口时用来核对数值出处。 */
    const evidence: string[] = [];
    /** 去掉图片 Markdown 后的纯问句，避免把图片链接当关键词。 */
    const cleanQuery = stripImageMarkup(query);
    let toolCalls = 0;
    let steps = 0;
    let answer = "";
    let forcedFinal = false;
    /** 作答前自检已经打回几次。 */
    let selfChecks = 0;
    /** 网关不认 tool_choice 时置位，后续一律用 auto。 */
    let toolChoiceBroken = false;
    /** 取证强度：检索次数、打开的正文页数、其中带列表结构的页数。 */
    const profile: EvidenceProfile = { searches: 0, fetches: 0, listPages: 0 };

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
    /** 第一轮强制模型自己发起工具调用：检索是模型的决定，代码不代跑、不预注入材料。 */
    let forceToolCall = true;
    // 每次自检打回最多换两轮：一轮补检索、一轮落笔，避免把预算烧在无谓的来回上；
    // extraTurns 留给“工具调用标记漏进正文”这种必须要重来一次的意外
    let extraTurns = 0;
    while (steps < maxSteps + 2 * selfChecks + extraTurns) {
      const remaining = deadline - Date.now();
      // 收口阶段要留出一次模型调用的时间：预算不够就直接跳出，别把最后一次作答也挤掉
      if (remaining < FINALIZE_RESERVE_MS) {
        notes.push(`剩余预算 ${remaining}ms，进入收口阶段`);
        forcedFinal = answer.trim().length === 0;
        break;
      }
      steps += 1;
      this.trace?.beginTurn(steps);

      // 最后一轮不再给工具：模型必须落笔，否则整题会停在“还在检索”上
      const finalTurn = steps >= maxSteps + 2 * selfChecks + extraTurns;
      const choice = toolChoiceBroken ? "auto" : (forceToolCall ? "required" : (finalTurn ? "none" : "auto"));

      let reply;
      try {
        reply = await this.llm.chat(conversation, {
          tools: this.specs(),
          toolChoice: choice,
          timeoutMs: Math.min(remaining - FINALIZE_RESERVE_MS, 30_000),
        });
        forceToolCall = false;
      } catch (error) {
        // 网关不认 tool_choice 时退回 auto，别让整题卡在同一轮
        if (choice !== "auto" && isToolChoiceRejection(error)) {
          notes.push(`网关不接受 tool_choice=${choice}，退回 auto`);
          toolChoiceBroken = true;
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
      // 漏出工具调用标记的内容不能当正文留底，否则兜底会把标记交上去
      if ((reply.content ?? "").trim().length > 0 && !looksLikeToolCallMarkup(reply.content)) {
        this.lastAssistantText = reply.content;
      }

      if (reply.toolCalls.length === 0) {
        let draft = reply.content.length > 0 ? reply.content : reply.reasoning;

        // 有些网关会把工具调用标记直接吐进正文，平台那边等于什么都没答：重来一轮
        if (looksLikeToolCallMarkup(draft)) {
          if (extraTurns < 2 && deadline - Date.now() > SELF_CHECK_MIN_REMAIN_MS) {
            extraTurns += 1;
            notes.push("正文里漏出工具调用标记，已要求重新落笔");
            conversation.push({ role: "assistant", content: draft });
            conversation.push({
              role: "user",
              content: "上一条回复把工具调用写进了正文，平台解析不到。请直接输出答案文字，不要带任何工具调用标记。",
            });
            continue;
          }
          notes.push("正文里漏出工具调用标记，已剔除");
          draft = stripToolCallMarkup(draft);
        }

        const hints = draft.trim().length > 0
          ? reviewAnswer({ answer: draft, question: cleanQuery, evidence, profile, coverageFirstTime: selfChecks === 0 })
          : [];

        // 作答前自检：证据没覆盖题目要求时，把缺什么说清楚、把选择权交回模型，
        // 允许它继续检索/抓取，而不是逼它从现有材料里硬挑一个值。
        if (
          hints.length > 0
          && selfChecks < MAX_SELF_CHECK
          && deadline - Date.now() > SELF_CHECK_MIN_REMAIN_MS
        ) {
          selfChecks += 1;
          notes.push(`作答前自检第 ${selfChecks} 次打回：${hints[0].slice(0, 80)}`);
          conversation.push({ role: "assistant", content: draft });
          conversation.push({
            role: "user",
            content: [SELF_CHECK_INSTRUCTION, ...hints.map((hint) => `- ${hint}`)].join("\n"),
          });
          continue;
        }

        answer = draft;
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
        tallyProfile(profile, execution);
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
            tallyProfile(profile, execution);
          }
        } else if (reply.content.length > 0 && answer.trim().length === 0) {
          answer = reply.content;
        }
      } catch (error) {
        notes.push(`强制检索失败：${describe(error)}`);
      }
    }

    // 步数用尽时模型可能刚发起工具调用、还没落笔：退回到它最近一次说出的正文，
    // 总比交一个空答案强（与看门狗抢救逻辑一致，只做格式归一）
    if (answer.trim().length === 0) {
      const rescued = this.salvage();
      if (rescued.length > 0) {
        answer = rescued;
        notes.push("步数用尽时没有最终答案，改用最近一次正文");
      }
    }

    const settled = await this.finalize({
      conversation,
      answer,
      question: cleanQuery,
      evidence,
      deadline,
      notes,
      forcedFinal,
    });
    if (settled.length > 0) {
      if (settled !== answer) this.trace?.assistant(settled);
      answer = settled;
    } else if (answer.trim().length === 0) {
      notes.push("模型没有给出任何答案");
    }

    const elapsedMs = Date.now() - startedAt;
    const unique = dedupeCitations(citations);
    return { answer: answer.trim(), citations: unique, steps, toolCalls, elapsedMs, notes };
  }

  /**
   * 收口：把答案压成一行；数值对不上材料时，把材料里真正出现过的写法摆给模型，
   * 让它自己核对。代码只报告「这个值在材料里找不到」，不改写答案。
   */
  private async finalize(input: {
    readonly conversation: readonly Record<string, unknown>[];
    readonly answer: string;
    readonly question: string;
    readonly evidence: readonly string[];
    readonly deadline: number;
    readonly notes: string[];
    readonly forcedFinal: boolean;
  }): Promise<string> {
    const { answer, deadline, notes } = input;
    const terseAnswer = toTerseAnswer(answer);
    // 成组答案（(112, 96), (14, 12)）要保住成组写法，别在收口时被压成分号叙述
    const current = normalizeGroupedAnswer(terseAnswer.length > 0 ? terseAnswer : answer, input.question);
    // 判分只要一个值；“北京中轴线于2024年…被列入…”这种整句必须压掉。
    // 纯数值/标点的结构化答案不触发收口，避免括号结构被当成叙述句改写
    const structured = /^[(（]?[+\-0-9.,%（）()、；;\s]+$/.test(current);
    const sentenceLike = !structured && /[。，]|被|于|根据|答案/.test(answer) && answer.trim().length > 12;
    const needTighten = current.length === 0
      || answer.trim().length > MAX_ANSWER_CHARS
      || sentenceLike
      || input.forcedFinal
      || isGiveUp(current);

    const grounding = checkGrounding(current.length > 0 ? current : answer, input.question, input.evidence);
    const hints: string[] = [];
    if (grounding.checked && !grounding.grounded) {
      notes.push(`答案数值「${grounding.answerNumber}」在材料中无出处，已请模型自行核对`);
    }
    if (grounding.hint !== null) hints.push(`核对提示：${grounding.hint}`);

    const remaining = deadline - Date.now();
    // 预算再紧也要抢一次收口：宁可 3 秒内逼出一个短答案，也别交致歉文本
    if ((needTighten || hints.length > 0) && remaining > 2_500) {
      try {
        const reply = await this.llm.chat(
          [...input.conversation, { role: "user", content: [FINALIZE_INSTRUCTION, ...hints].join("\n") }],
          { timeoutMs: Math.max(1_500, Math.min(remaining - 800, 20_000)) },
        );
        this.trace?.assistant(reply.content ?? "");
        const terse = toTerseAnswer(reply.content);
        const settled = normalizeGroupedAnswer(terse, input.question);
        if (settled.length > 0 && !isGiveUp(settled)) return settled;

        // 判分只看字符串：写“不详/无法确定”等于交白卷，再逼一次候选值
        if (deadline - Date.now() > 8_000) {
          const rescue = await this.llm.chat(
            [...input.conversation, { role: "user", content: CANDIDATE_INSTRUCTION }],
            { timeoutMs: Math.max(1_500, Math.min(deadline - Date.now() - 800, 15_000)) },
          );
          this.trace?.assistant(rescue.content ?? "");
          const candidate = normalizeGroupedAnswer(toTerseAnswer(rescue.content), input.question);
          // 单字占位（“张；李”）不算答案：那种回答是硬凑的，交上去只会更难看
          const usable = candidate.split(/[；;、,，\s]+/).filter((seg) => seg.trim().length > 0).every((seg) => seg.trim().length >= 2);
          if (candidate.length > 0 && usable && !isGiveUp(candidate)) {
            notes.push("原答案只是放弃措辞，已改为最可能的候选值");
            return candidate;
          }
        }

        // 原答案为空时，宁可交这句“无法确定”，也别交空字符串
        if (settled.length > 0 && current.length === 0) return settled;
        if (settled.length > 0) notes.push("收口回答仍是放弃措辞，保留原答案");
      } catch (error) {
        notes.push(`短答案收口失败：${describe(error)}`);
      }
    }

    return current;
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
      return { id: call.id, name: call.name, text, citations: [] };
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
      return { id: call.id, name: call.name, text, citations: [] };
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
          return { id: call.id, name: call.name, text, citations: [] };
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
        return { id: call.id, name: call.name, text, citations: [] };
      }
      if (this.searchSeen.has(key)) {
        const text = "这条检索式刚才已经执行过，重复检索不会带来新信息。请换一个角度（换关键词/换来源站点/中英文切换），或者直接打开搜索结果里的链接抓正文，也可以直接基于已有材料作答。";
        notes.push("重复检索被拦截");
        this.trace?.tool(call.name, args, text);
        return { id: call.id, name: call.name, text, citations: [] };
      }
      if (this.searchCount >= MAX_SEARCH_CALLS) {
        const text = `检索次数已用完（上限 ${MAX_SEARCH_CALLS} 次）。请直接用已抓到的材料作答，不要再检索。`;
        notes.push("检索次数超限");
        this.trace?.tool(call.name, args, text);
        return { id: call.id, name: call.name, text, citations: [] };
      }
      this.searchSeen.add(key);
      this.searchCount += 1;
    }

    const outcome = await this.invoke(tool, args, deadline, notes);
    if (outcome === null) {
      return { id: call.id, name: call.name, text: "工具执行失败，请换一种方式或直接基于已有材料作答。", citations: [], ok: false };
    }

    const text = outcome.text.length > MAX_TOOL_RESULT_CHARS
      ? `${outcome.text.slice(0, MAX_TOOL_RESULT_CHARS)}\n…（结果已截断）`
      : outcome.text;
    const meta = outcome.meta ?? {};
    return {
      id: call.id,
      name: call.name,
      text,
      citations: outcome.citations ?? [],
      ok: meta.ok === true,
      items: Number(meta.items ?? 0),
      chars: Number(meta.chars ?? 0),
    };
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
}

function mentionsImage(error: unknown): boolean {
  const text = error instanceof Error ? error.message : String(error);
  return /image|vision|multimodal|image_url|unsupported content/i.test(text);
}

/** 网关拒绝 tool_choice（部分代理只认 auto）时用得到。 */
function isToolChoiceRejection(error: unknown): boolean {
  const text = error instanceof Error ? error.message : String(error);
  return /tool_choice|tool choice|required|none|tool.*not.*support|不支持/i.test(text) && /HTTP (400|422|500)/.test(text);
}

/** 模型偶尔把工具调用标记当正文吐出来（<|...|>、invoke name=），这种内容不是答案。 */
function looksLikeToolCallMarkup(text: string): boolean {
  return /[|｜]{2}|\binvoke name\s*=|<\|.{0,40}\|>/.test(text);
}

/** 剔除误入正文的工具调用标记，留下真正的文字。 */
function stripToolCallMarkup(text: string): string {
  return text
    .replace(/<[^>]{0,300}>/g, " ")
    .replace(/[|｜]{1,2}\s*[a-z_]{1,20}\s*[|｜]{1,2}/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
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