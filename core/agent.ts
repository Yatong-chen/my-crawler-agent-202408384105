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
import { MAX_ANSWER_CHARS, isNonAnswer, isPlaceholderAnswer, isPlanSentence, normalizeGroupedAnswer, toTerseAnswer } from "./answer.ts";
import { FINAL_ONLY_PROMPT, focusExcerpt, keywordsOf } from "./excerpt.ts";
import { checkGrounding, extractEvidenceAnswer, reviewAnswer } from "./verify.ts";
import type { EvidenceProfile } from "./verify.ts";
import { hasToolCallMarkup, parseDsmlToolCalls, stripToolCallMarkup } from "./dsml.ts";
import type { LlmClient, LlmReply, LlmToolCall } from "./llm.ts";
import { looksIrrelevant, rankImagesByRelevance, readChartImage, visionCallsLeft } from "../tools/vision.ts";
import type { TraceRecorder } from "./trace.ts";
import type { AgentRunResult, Citation, ToolContext, ToolDefinition, ToolOutcome } from "./types.ts";

const DEFAULT_MAX_STEPS = 8;
const DEFAULT_BUDGET_MS = 100_000;
const MAX_TOOL_RESULT_CHARS = 5_000;
/** 收口预留：最后一次模型调用必须落在预算内，否则会被看门狗掐断、答案变成致歉文本。 */
const FINALIZE_RESERVE_MS = 14_000;
/** 单题最多检索次数：够覆盖 3~4 轮不同角度的改写，又不至于把预算烧光。 */
const MAX_SEARCH_CALLS = 10;
/** 单题工具调用总上限（含抓取），超了就强制作答，防止在反爬站点上反复尝试。 */
const MAX_TOOL_CALLS = 30;
/** 作答前自检最多打回几次：一次是核对，两次是补证据，再多就只是在烧预算。 */
const MAX_SELF_CHECK = 2;
/** 打回一次至少要留出这么多预算，否则不如直接收口。 */
const SELF_CHECK_MIN_REMAIN_MS = 32_000;
/** 正文里捡回工具调用最多执行几轮：够把被打断的检索接上，又不会变成死循环。 */
const MAX_DSML_ROUNDS = 2;
/**
 * 检索被“拦截”（重复/近义/只搜不抓/连续无新页面）连续这么多次，就直接关掉工具通道：
 * 实测模型被拦之后会不停换措辞重试，一次 2~6s，白白烧掉三十秒还什么都没读到。
 */
const GATE_STREAK_LIMIT = 3;
/** 检索尝试总上限（含被拦截的），防止“拦了还搜”把预算拖干。 */
const MAX_SEARCH_ATTEMPTS = 12;
/** 模型返回空消息（网关偶发）时的重试上限：直接收口等于交白卷。 */
const MAX_EMPTY_REPLIES = 2;
/** 追加轮次总上限：DSML 抢救、空回复重试共用，防止把预算耗在无限续命上。 */
const MAX_EXTRA_TURNS = 6;
/**
 * 会话里工具结果累计字符的软上限。中文一字符约等于一 token，
 * 6 次检索结果就有 3 万字符，很容易把上下文顶爆（网关会直接返回空消息），
 * 超了就把最早的工具结果压成摘要——证据本身另存一份，不影响出口兜底。
 */
const CONTEXT_TOOL_CHARS = 24_000;
/** 压缩后每条工具结果保留的字数。 */
const COMPACTED_TOOL_CHARS = 700;
/** 连续几次检索没有带来任何新页面后，就停止换检索词，改为直接抓已找到的链接。 */
const FRUITLESS_SEARCH_LIMIT = 2;

/**
 * 需要“看图”的题目形态：图上数据点、曲线高低、坐标轴刻度。
 * 这只是题干形状的判定（问法里出现了图表/曲线/坐标这类词），不涉及任何具体题目内容；
 * 命中时，抓到的页面图片会自动送去读一次，而不是等模型自己想起来。
 */
const CHART_QUESTION = /折线|曲线|柱状|条形图|散点|饼图|图表|图中|图内|上图|下图|横轴|纵轴|坐标轴?|数据点|刻度|epoch/i;

/** 连续几次“所有检索后端都失败”之后，就不要再把预算花在新的检索词上。 */
const SEARCH_BLOCK_STREAK = 2;

const DEFAULT_SYSTEM_PROMPT = `你是一个联网检索问答 Agent。题目在用户消息里给出，你必须自己调用工具检索真实网页，再依据检索到的内容作答。

检索：
- 用题目里的核心实体、时间、指标组织检索词；中文问法可以先去掉“请问/帮我/一共/截止到”这类词，再补充“官网/公告/年报/名单/百科”等限定词。
- 中文结果不理想时，换英文名、学科术语、机构全称再试；不要重复提交同一个检索词。
- 打开具体的正文页（新闻、公告、词条、财报 PDF）；站内搜索页只有链接没有答案。
- 栏目列表页（/list、/page/2 这类分页）不是垃圾页：题目要数条数、清点某时间段的全部通知时，列表页本身就是证据，打开它按日期逐条核对，必要时继续跟进详情页或下一页。
- 打开失败（403、需要登录、JS 空壳）时换第三方汇总来源（新闻、公众号文章、论坛整理帖、百科），不要在同一个站点上反复尝试。这类站点的首页/栏目页/正文页往往还能抓，真正被封的是它的站内检索页（/search?q=）——不要对着检索页重试。
- 一次检索只要最快的那几个后端回来了就会返回（慢的后端会被截掉），所以“某个后端没数据”不代表全网没有，往下看融合结果即可，别为了它重复检索。
- 检索和时间都有上限：目标是拿到能支撑答案的证据，不是把所有链接都看完。
- 工具调用必须走工具调用通道；不要用文字“模拟”工具调用。正文里出现工具调用标记（如 invoke name=）平台解析不到，这一轮等于空转。
- 检索工具会自动切换搜索引擎后端。如果返回“后端全部失败/被风控”，不要重复同一个检索词：改用 site:域名 限定、机构官网的通知公告栏目或站内检索页、第三方汇总文章；也可以换英文关键词再来一次。
- 论文作者、期刊、DOI、发表年份这类问题，除了网页检索，还可以直接抓 Crossref（https://api.crossref.org/works?query.bibliographic=关键词&rows=5）或 OpenAlex 的 JSON，核对作者顺序和全名。OpenAlex 支持按题名限定，命中率比全文检索高：https://api.openalex.org/works?filter=title.search:关键词&per-page=10&select=id,title,authorships,publication_year,doi 。
- 检索额度用完、或者连续几次检索拿回的还是同一批链接时，工具会直接列出“还没打开过的候选链接”。这时不要再换检索词，改用 web_fetch 打开这些链接（正文页优先）看原文。
- 先抓后搜：检索出候选链接后，最多再换一到两次措辞，就该打开最像正文的那一条。连搜三四次却一页正文都没打开，等于没读过材料，工具会直接拦下你的检索。
- 问“播放量最高/排名第一/获赞最多/最早”这类题的，必须找到能逐条看到数值的榜单页或列表页，按条目数值比出来；只有摘要、没有条目数值时不许猜。

取证标准：
- 事实一律以抓到的网页原文为准：数字、日期、人名、机构、编号都不要凭记忆补写或自行推算。
- 检索摘要只能用来定位页面，不能当证据。涉及数量、日期、比例、人名、论文作者、机构名时，必须打开正文页核对原文。
- 题目问的是某个实体的属性、而材料里先出现的是这个实体本身时：先确认这个实体是谁，再用确认后的名字检索该属性。
- 数量题：先确认统计口径（栏目、时间范围、是否含子栏目、是否去重），再逐条数；不要用“多/约/若干”估计。
- 数某个历史时间段（去年、上半年、上个月）的条数时，列表页默认只显示最近十几条，不要因为“这一页没看到”就写 0：先看页面声明的总数与分页，再翻到对应时间段的页。只有确认查过那个时间段仍然一条都没有，才写 0。
- 列表页常带“页面声明：共 N 条 / 共 M 页”。数条数时以页面声明总数为准，并和本页条数、分页交叉核对；声明总数大于本页条数时必须继续翻页，别只数第一页。
- 日期题：区分“发布/更新/公示”与“实际举行/生效/开始”；抓取结果会分别给出发布时间与活动/报告时间，题目问哪个就用哪个。
- 多对象题（分别/各自/两篇/两场）：每个对象都要有独立出处，缺一个就继续找，不要用另一个顶替。
- 同一事实有多个数值时，取口径与提问最接近、来源最具体、给出精确值的那个；金额保留原文的量级和币种写法（万/千/百万、美元/港元/人民币），不要四舍五入。
- 表格里的数值常把单位写在表头（例如“千美元”“人民币千元”“万人”），读表前先确认单位；题目指定了单位时，按 1 万 = 10 千、1 亿 = 10000 万 这类进率换算后再写。
- 二手摘要经常把表头和单位省掉，涉及金额、数量时优先回到公告原文、新闻稿或 PDF 核对后再写。
- 答案里的术语沿用材料原文的说法，不要换成口语化的近义描述。
- 图表题：正文里没有曲线上/柱子上的数值。视觉读数说“这张图与题目无关”时，换一张图用 read_chart 再读，或抓页面里的原始数据链接（.ipynb/.csv）；读不到具体数值就不要凭空写。
- 问“哪几个点/分别哪几项”时，把每一个符合条件的值都写出来，不要用“1、2、3、4”这类序号占位。

作答前自检（在内部过一遍，不要写进答案）：
- 把题目拆成几项要求：几个对象、什么时间范围、要数值还是名称、要不要换算口径；
- 逐项确认材料里有对应原文；哪一项找不到，就继续检索或抓取，不要凭印象补；
- 多个小问按提问顺序分组写清楚，组与组之间不要混。

输出：
- 只写答案本身，一个数值、日期、名称或短语，最多 30 字；不写解释、不列依据、不加引用编号、不分点、不换行。
- 多个小问按提问顺序用「；」分隔；题目要求成组对应时，写成 (a, b) 这种成组形式。
- 只回答题目问的那一项，不要附带实体名、来源名或题目没问的信息。
- 答案必须是结论本身：不要写“我会查看…”“接下来打开…”“我先检索…”这类过程描述，也不要把任何工具调用标记当答案，那都等于没答。
- 材料不完整时，给出材料中最贴近问题的那一个候选值，不要用致歉或过程说明代替答案。
- 绝不要用“未标注/未知/未提及/暂无/1、2、3”这类占位内容交卷：那等于白卷。题目一定有答案，换个来源继续找，直到拿到具体的名称、日期或数字。`;

/** 自检没通过时的回灌指令：允许模型继续检索/抓取，而不是硬凑一个值。 */
const SELF_CHECK_INSTRUCTION = "自检没通过，先别急着交卷。按下面几条继续核对（需要就再检索或抓取正文页），确认后再输出最终答案；实在确认不了，就按材料里最可信的写法作答。";

/** 占位/放弃措辞被识别出来时的换源指令：重点是“换一条路”，不是“再想一遍”。 */
const RECOVERY_INSTRUCTION = "你上一条不是答案（占位或放弃措辞），交上去就是零分。请换一条取证路径继续：①换关键词或中英文切换；②用 site:域名 限定到机构官网/期刊/学校；③打开该站的通知公告栏目、栏目分页或站内检索页；④论文类问题直接抓 Crossref / OpenAlex 的 JSON 元数据；⑤平台内容（抖音/知乎/公众号）改用第三方汇总文章。拿到具体值再输出答案。";

/** 交了“过程描述”而不是答案时的指令：这类回复看起来认真，判分却等于空手。 */
const PLAN_RECOVERY_INSTRUCTION = "你上一条写的是“我准备去查什么”的过程描述，不是答案，交上去是零分。现在只输出题目要的那一项：数值/日期/名称/短语，最多 30 字；不要说明你接下来要做什么，也不要解释依据。";

/** 收口那一轮的统一指令：只输出可判分的短答案。 */
const FINALIZE_INSTRUCTION = "时间到了，现在只输出最终答案：一个数值/日期/名称/短语，最多 30 字，不要解释、不要引用、不要换行；多个小问用「；」分隔。只用上面材料里出现过的最可信的那个值，绝不要写“未检索到”“无法确定”“时间不足”。";

/** 预算快用完时的自检指令：只许在材料里核对，不许再检索。 */
const EVIDENCE_ONLY_INSTRUCTION = "不要再去检索或抓取——时间和额度都快到边了。请只依据上面已经抓到的材料，把最贴近题目要求的那一个值写出来（数值/日期/名称/短语，最多 30 字）；材料只覆盖了一部分也要落笔，但不要写过程描述或工具调用标记。";

/** 收口时从材料里“重新读一遍”的指令：只挑字面值，不推理、不补写。 */
const DISTILL_INSTRUCTION = "下面是从网页抓到的材料。请只依据材料，写出题目要的那一项：数值/日期/名称/短语，最多 30 字，不要解释。材料里有多个候选值时，选与题目限定条件（时间范围、栏目、对象）最吻合的那个；材料里有的字面值优先，不要自己推算或补写。";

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
  /** 这次有没有拿到可用内容：检索被全后端风控时为 false，不计入有效检索。 */
  readonly usable?: boolean;
  /** 检索是否“所有后端都失败”（用来切换成直接抓取模式）。 */
  readonly allBackendsFailed?: boolean;
  /** 抓到的页面里的图片地址：图表题要送去读一次。 */
  readonly chartImages?: readonly string[];
  /** 与 chartImages 一一对应的图片说明（alt/图注），用来判断哪张图更像题目要的。 */
  readonly chartImageAlts?: readonly string[];
}

/** 记录取证强度：只数“检索几次、打开几页、其中几页是列表页”。 */
function tallyProfile(profile: EvidenceProfile, execution: ToolExecution): void {
  // 被风控/全后端失败的检索不算有效检索：否则模型会把额度烧在验证码页上
  if (execution.name === "web_search" && execution.usable !== false) profile.searches += 1;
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
  /** 已跑过的检索式的字符二元组：用来识别“换引号/换语序”的近似重复检索。 */
  private readonly searchGrams: Set<string>[] = [];
  /** 检索结果里出现过、但还没抓过的候选链接：检索额度用完时交给模型直接抓。 */
  private readonly candidateUrls: string[] = [];
  /** 连续几次检索没有带来任何新页面：到阈值后不再换检索词，改抓候选链接。 */
  private fruitlessSearches = 0;
  private searchCount = 0;
  /** 本题的正文抓取尝试次数（失败也算试过）：用来判断模型是不是只在检索、从不看原文。 */
  private fetchAttempts = 0;
  /** 已经压缩过几次上下文（写进诊断，便于复盘“空回复”是不是因为上下文太长）。 */
  private compactedAt = 0;
  /** 检索被拦截的连续次数：到上限就关掉工具通道，逼模型基于已读材料落笔。 */
  private gateStreak = 0;
  /** 检索尝试总数（含被拦截的）。 */
  private searchAttempts = 0;
  /** 工具通道是否已被强行关闭（进入“只能作答”阶段）。 */
  private toolsDisabled = false;
  /** 本次运行已抓过的 URL，避免对着登录墙反复重试。 */
  private readonly fetchedUrls = new Set<string>();
  /** 已经送去视觉读数的图片，避免同一张图反复读。 */
  private readonly visionUrls = new Set<string>();
  /** 连续“所有检索后端都失败”的次数：到阈值后切到直接抓取模式。 */
  private searchBlockStreak = 0;
  private toolCount = 0;
  /** 看门狗抢救答案用：模型最近一次说出的正文。 */
  private lastAssistantText = "";
  /** 本题问句（去掉图片标记）：抓正文时用来挑相关段落。 */
  private question = "";
  /** 这一轮是不是平台下发的“只输出最终答案”。 */
  private finalOnly = false;
  /** 本次运行所有工具返回的原始文本（与 run 里的 evidence 是同一个数组，供出口兜底使用）。 */
  private evidenceRef: string[] = [];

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
    // 抢救出来的内容也要先剔掉工具调用标记，否则等于把“半截调用”交上去
    const text = stripToolCallMarkup(this.lastAssistantText);
    if (text.trim().length === 0) return "";
    // 计划句（“我会查看……”）抢救出来也是白卷，不如让上层走候选值收口
    if (isNonAnswer(text)) return "";
    return toTerseAnswer(text) || text.trim();
  }

  /**
   * 出口兜底（看门狗 / 进程异常时用）：先从材料里抽一个可核对的字面值，
   * 再退回到模型此前说过的短答。都不行返回空串。
   * 只做“材料里出现过什么就抄什么”，不猜。
   */
  literalAnswer(): string {
    if (this.evidenceRef.length > 0) {
      const fromEvidence = extractEvidenceAnswer(this.question, this.evidenceRef);
      if (fromEvidence.length > 0 && !isNonAnswer(fromEvidence)) return fromEvidence;
    }
    return this.salvage();
  }

  async run(query: string, options: AgentOptions = {}): Promise<AgentRunResult> {
    const budgetMs = options.budgetMs ?? DEFAULT_BUDGET_MS;
    /** 收口预留随预算缩放：44s 的图片题留 14s 就把取证时间挤没了，100s 的文本题留 14s 刚好。 */
    const finalReserve = Math.min(FINALIZE_RESERVE_MS, Math.max(6_000, Math.round(budgetMs * 0.14)));
    /** 平台下发“时间到了，只输出最终答案”时，退回一次工具轮 + 一次落笔，别再开新检索。 */
    const finalOnly = FINAL_ONLY_PROMPT.test(query);
    this.finalOnly = finalOnly;
    const maxSteps = options.maxSteps ?? (finalOnly ? 1 : DEFAULT_MAX_STEPS);
    const deadline = Date.now() + budgetMs;
    const startedAt = Date.now();

    const notes: string[] = [];
    this.searchSeen.clear();
    this.searchGrams.length = 0;
    this.candidateUrls.length = 0;
    this.fruitlessSearches = 0;
    this.searchCount = 0;
    this.fetchAttempts = 0;
    this.compactedAt = 0;
    this.gateStreak = 0;
    this.searchAttempts = 0;
    this.toolsDisabled = false;
    this.fetchedUrls.clear();
    this.visionUrls.clear();
    this.searchBlockStreak = 0;
    this.toolCount = 0;
    this.lastAssistantText = "";
    const citations: Citation[] = [];
    /** 所有工具返回的原始文本，收口时用来核对数值出处。 */
    const evidence: string[] = [];
    // 与出口兜底共享同一个数组：看门狗/异常出口能直接从这里抽字面值
    this.evidenceRef = evidence;
    /** 去掉图片 Markdown 后的纯问句，避免把图片链接当关键词。 */
    const cleanQuery = stripImageMarkup(query);
    this.question = cleanQuery;
    let toolCalls = 0;
    let steps = 0;
    let answer = "";
    let forcedFinal = false;
    /** 作答前自检已经打回几次。 */
    let selfChecks = 0;
    /** 模型返回空消息已经重试几次。 */
    let emptyReplies = 0;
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
    /**
     * 第一轮强制模型自己发起工具调用：检索是模型的决定，代码不代跑、不预注入材料。
     * 但平台下发“时间到了，只输出最终答案”时不能再开工具轮——那一轮的工具结果平台收不到，
     * 等于把唯一的作答机会丢在抓取上。
     */
    let forceToolCall = !finalOnly;
    // 每次自检打回最多换两轮：一轮补检索、一轮落笔，避免把预算烧在无谓的来回上；
    // extraTurns 留给“工具调用标记漏进正文”这种必须要重来一次的意外
    let extraTurns = 0;
    /** 正文里捡回工具调用已经执行过几轮。 */
    let dsmlRounds = 0;
    while (steps < maxSteps + 2 * selfChecks + extraTurns) {
      const remaining = deadline - Date.now();
      // 收口阶段要留出一次模型调用的时间：预算不够就直接跳出，别把最后一次作答也挤掉
      if (remaining < finalReserve) {
        notes.push(`剩余预算 ${remaining}ms，进入收口阶段`);
        forcedFinal = answer.trim().length === 0;
        break;
      }
      steps += 1;
      this.trace?.beginTurn(steps);

      // 最后一轮不再给工具：模型必须落笔，否则整题会停在“还在检索”上
      const finalTurn = steps >= maxSteps + 2 * selfChecks + extraTurns;
      // 平台已经说了“时间到了”：这一轮的工具结果平台根本收不到，直接让它按材料落笔
      const noTools = finalOnly || finalTurn || this.toolsDisabled;
      const choice = toolChoiceBroken ? "auto" : (forceToolCall ? "required" : (noTools ? "none" : "auto"));

      // 长对话轮轮累积工具结果，调用前先收一次，避免上下文顶爆导致空回复
      this.compactConversation(conversation);

      let reply;
      try {
        reply = await this.llm.chat(conversation, {
          tools: this.specs(),
          toolChoice: choice,
          timeoutMs: Math.min(remaining - finalReserve, 30_000),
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
      if ((reply.content ?? "").trim().length > 0 && !hasToolCallMarkup(reply.content)) {
        this.lastAssistantText = reply.content;
      }

      // 网关偶发返回“空消息”（既没有正文，也没有工具调用）：直接收口就是白卷。
      // 先用一句最短的催促重试；重试仍空，就用已有材料抽取作答，别把时间耗在同一处。
      if (reply.toolCalls.length === 0 && reply.content.trim().length === 0 && reply.reasoning.trim().length === 0) {
        if (
          emptyReplies < MAX_EMPTY_REPLIES
          && extraTurns < MAX_EXTRA_TURNS
          && deadline - Date.now() > finalReserve + 5_000
        ) {
          emptyReplies += 1;
          extraTurns += 1;
          notes.push(`模型第 ${steps} 轮返回空消息，已重试（第 ${emptyReplies} 次）`);
          conversation.push({
            role: "user",
            content: "上一轮没有返回任何内容。请现在作答：需要检索或抓取就调用工具，否则直接输出最终答案（数值/日期/名称/短语，最多 30 字）。",
          });
          continue;
        }
        if (evidence.length > 0) {
          const distilled = await this.distillFromEvidence(cleanQuery, evidence, deadline, notes);
          if (distilled.length > 0) {
            answer = distilled;
            notes.push("模型连续返回空消息，已用已有材料抽取作答");
            break;
          }
        }
        notes.push("模型连续返回空消息，且材料不足以抽取答案");
        break;
      }

      if (reply.toolCalls.length === 0) {
        let draft = reply.content.length > 0 ? reply.content : reply.reasoning;

        // 有的模型会把本该走 tool_calls 的调用写成正文标记（DSML / invoke name=）。
        // 能解析出来就直接执行——比反复要求“重新落笔”可靠得多，重写失败的代价是整题空手。
        // 最后一轮本来只让落笔，但如果它交的是一条“抓取/检索”调用，执行它并把这一轮补回来，
        // 否则这次唯一的作答机会就被“要求重新落笔”吃掉，答案只能靠旧正文兜底。
        const canExtendFinal = finalTurn
          && extraTurns < MAX_EXTRA_TURNS
          && deadline - Date.now() > finalReserve + 6_000;
        if (hasToolCallMarkup(draft) && dsmlRounds < MAX_DSML_ROUNDS && (!finalTurn || canExtendFinal)) {
          const recovered = parseDsmlToolCalls(draft);
          const known = recovered.calls.filter((call) => this.tools.has(call.name));
          if (known.length > 0) {
            dsmlRounds += 1;
            if (finalTurn) {
              extraTurns += 1;
              notes.push("最后一轮把工具调用写进了正文：已执行并补回一轮作答机会");
            }
            notes.push(`正文里捡回 ${known.length} 个工具调用（${known.map((call) => call.name).join("/")}），已按正常链路执行`);
            const synthetic: LlmReply = {
              content: "",
              reasoning: "",
              toolCalls: known.map((call, index) => ({
                id: `dsml_${dsmlRounds}_${index}`,
                name: call.name,
                arguments: call.arguments,
              })),
              finishReason: "tool_calls",
            };
            conversation.push(toolCallMessage(synthetic));
            const executions = await Promise.all(
              synthetic.toolCalls.map((call) => this.execute(call, deadline, notes)),
            );
            for (const execution of executions) {
              toolCalls += 1;
              conversation.push({ role: "tool", tool_call_id: execution.id, content: execution.text });
              citations.push(...execution.citations);
              evidence.push(execution.text);
              tallyProfile(profile, execution);
              this.rememberCandidates(execution);
            }
            await this.absorbVision(executions, conversation, evidence, notes, deadline);
            if (recovered.residual.length > 0 && !hasToolCallMarkup(recovered.residual)) {
              this.lastAssistantText = recovered.residual;
            }
            continue;
          }
        }

        // 解析不出来（或已经捡到上限）时，退回“要求重新落笔”的老路子
        if (hasToolCallMarkup(draft)) {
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

        // 最终轮里模型仍然只写工具调用、没写出答案：直接用已有材料做一次抽取式作答，
        // 别把最后一次机会花在“再要一遍答案”上（那往往直接变成空卷）
        if (finalTurn && draft.trim().length === 0 && evidence.length > 0) {
          const distilled = await this.distillFromEvidence(cleanQuery, evidence, deadline, notes);
          if (distilled.length > 0) {
            answer = distilled;
            notes.push("最终轮没有落笔，已用已有材料抽取作答");
            break;
          }
        }

        // 空答案 / 占位措辞 / 标记残留 / “我会去查…”这类计划句，都等于白卷：
        // 先打回去让模型落笔，而不是把它们当最终答案交上去
        const planDraft = draft.trim().length > 0 && isPlanSentence(draft);
        const invalidDraft = isNonAnswer(draft);
        const hints = draft.trim().length > 0 && !planDraft
          ? reviewAnswer({ answer: draft, question: cleanQuery, evidence, profile, coverageFirstTime: selfChecks === 0 })
          : [];

        // 作答前自检：证据没覆盖题目要求、或者答案不是结论时，把缺什么说清楚、
        // 把选择权交回模型，允许它继续检索/抓取，而不是逼它从现有材料里硬挑一个值。
        if (
          (hints.length > 0 || invalidDraft)
          && selfChecks < MAX_SELF_CHECK
          && !this.finalOnly
          && deadline - Date.now() > SELF_CHECK_MIN_REMAIN_MS
        ) {
          selfChecks += 1;
          // 时间不够再开新检索了：只让它在已有材料里核对，避免又发起一轮注定跑不完的搜索
          const lowBudget = deadline - Date.now() < 26_000;
          const extra = lowBudget
            ? []
            : (planDraft
              ? [PLAN_RECOVERY_INSTRUCTION]
              : (isPlaceholderAnswer(draft) ? [RECOVERY_INSTRUCTION] : []));
          const reason = hints[0]
            ?? (planDraft ? "模型交的是过程描述（计划句），不是答案" : "答案只是占位/放弃措辞，等于交白卷");
          notes.push(`作答前自检第 ${selfChecks} 次打回：${reason.slice(0, 80)}`);
          conversation.push({ role: "assistant", content: draft.trim().length > 0 ? draft : "…" });
          conversation.push({
            role: "user",
            content: [lowBudget ? EVIDENCE_ONLY_INSTRUCTION : SELF_CHECK_INSTRUCTION, ...extra, ...hints.map((hint) => `- ${hint}`)].join("\n"),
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
        this.rememberCandidates(execution);
      }
      // 图表题：抓到的图片立刻读一次，读数作为补充材料回灌
      await this.absorbVision(executions, conversation, evidence, notes, deadline);
    }

    // ---- 兜底：整轮下来模型一次工具都没调（例如网关不支持 required）时，
    //      再明确要求它先检索一次，保证检索确实由模型发起、网关能记录到。 ----
    //      平台已经说了“时间到了”就不再补检索：那一轮的工具结果平台收不到，只会把答案挤掉。
    if (toolCalls === 0 && !finalOnly && deadline - Date.now() > finalReserve) {
      try {
        const reply = await this.llm.chat(
          [
            ...conversation,
            { role: "user", content: "请先调用 web_search 检索与题目相关的网页，再依据检索结果作答。" },
          ],
          {
            tools: this.specs(),
            toolChoice: "required",
            timeoutMs: Math.min(deadline - Date.now() - finalReserve, 25_000),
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
            this.rememberCandidates(execution);
          }
          await this.absorbVision(executions, conversation, evidence, notes, deadline);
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

    notes.push(
      `取证画像：检索 ${this.searchCount} 次 / 抓正文 ${this.fetchAttempts} 次 / 上下文压缩 ${this.compactedAt} 次 / 工具 ${this.toolCount} 次`,
    );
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
    // 交卷前统一剥一次工具调用标记：带标记的答案平台解析不到，等于空手
    const cleaned = stripToolCallMarkup(answer);
    const terseAnswer = toTerseAnswer(cleaned.length > 0 ? cleaned : answer);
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
      || isNonAnswer(current);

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
        // 收口这一轮也可能又交计划句/标记，这种答复不能当最终答案
        if (settled.length > 0 && !isNonAnswer(settled)) return settled;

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
          if (candidate.length > 0 && usable && !isNonAnswer(candidate)) {
            notes.push("原答案只是放弃措辞，已改为最可能的候选值");
            return candidate;
          }
        }

        // 原答案为空时，宁可交这句短答案，也别交空字符串（但仍拒绝计划句/标记）
        if (settled.length > 0 && !isNonAnswer(settled) && current.length === 0) return settled;
        if (settled.length > 0) notes.push("收口回答仍是放弃措辞，保留原答案");
      } catch (error) {
        notes.push(`短答案收口失败：${describe(error)}`);
      }
    }

    // 兜底：模型最后交的还是计划句/标记/空串时，绝不原样交出去。
    // 先用材料里页面自报的字面值（可核对的原文），再退回“只读材料重答一次”。
    if (isNonAnswer(current)) {
      const fromEvidence = extractEvidenceAnswer(input.question, input.evidence);
      if (fromEvidence.length > 0) {
        notes.push("最终答案仍是过程描述/标记，已改用材料里页面自报的字面值");
        return fromEvidence;
      }
      // 再试一次“模型之前说过的正文”：它有时先说了值、后面又补了一段过程描述
      const rescued = this.salvage();
      if (rescued.length > 0 && !isNonAnswer(rescued)) {
        notes.push("最终答案仍是过程描述/标记，已改用模型此前说出的短答");
        return rescued;
      }
      const distilled = await this.distillFromEvidence(input.question, input.evidence, deadline, notes);
      if (distilled.length > 0) {
        notes.push("最终答案仍是过程描述/标记，已改为只读材料重新作答");
        return distilled;
      }
      // 什么都抽不出来时返回空串：上层会走“无法确定”，但至少不会把过程描述当答案提交
      notes.push("最终答案不是有效答案，材料里也没抽出可用字面值");
      return "";
    }

    return current;
  }

  /**
   * 只读材料重答：把与题目最相关的片段挑出来，让模型在其中挑一个值。
   * 材料里没有的字面值不允许出现——这一步不是“再想想”，而是“再读一遍材料”。
   */
  private async distillFromEvidence(
    question: string,
    evidence: readonly string[],
    deadline: number,
    notes: string[],
  ): Promise<string> {
    if (evidence.length === 0) return "";
    const remaining = deadline - Date.now();
    if (remaining < 3_000) return "";

    const excerpt = focusExcerpt(question, evidence.join("\n\n"), 3_000);
    if (excerpt.trim().length === 0) return "";

    try {
      const reply = await this.llm.chat(
        [
          { role: "system", content: DISTILL_INSTRUCTION },
          {
            role: "user",
            content: `题目：${question}\n\n材料：\n${excerpt}\n\n现在只输出答案本身。`,
          },
        ],
        { timeoutMs: Math.max(1_500, Math.min(remaining - 800, 18_000)) },
      );
      this.trace?.assistant(reply.content ?? "");
      const settled = normalizeGroupedAnswer(toTerseAnswer(reply.content), question);
      if (settled.length > 0 && !isNonAnswer(settled)) return settled;
      notes.push("只读材料重答仍未给出有效答案");
    } catch (error) {
      notes.push(`只读材料重答失败：${describe(error)}`);
    }
    return "";
  }

  /**
   * 图表题的补刀：抓到页面后，如果题干要的是“图上哪几个点/曲线谁更高”，
   * 就把页面里的图片送去视觉模型读一次，把读数当成补充材料回灌给模型。
   *
   * 为什么不让模型自己决定读哪张图：trace 里它经常直接猜一个数值就交卷，
   * 而图表题的数值只存在于像素里。这里由系统保证“图至少被真读过一次”，
   * 读哪张、读几张仍然按页面顺序和单次运行上限来，不跟具体题目绑定。
   */
  private async absorbVision(
    executions: readonly ToolExecution[],
    conversation: Record<string, unknown>[],
    evidence: string[],
    notes: string[],
    deadline: number,
  ): Promise<void> {
    if (!CHART_QUESTION.test(this.question)) return;
    for (const execution of executions) {
      if (execution.name !== "web_fetch" || execution.ok !== true) continue;
      const candidates = execution.chartImages ?? [];
      if (candidates.length === 0) continue;

      // 先按“文件名/图注和题目是否对得上”排序，再看剩余预算决定读几张：
      // 单张按 18s 估，留 10s 给收口；读错图（视觉模型判定不相关）就换下一张
      const ranked = rankImagesByRelevance(candidates, this.question, execution.chartImageAlts);
      let accepted = 0;
      let tried = 0;
      let irrelevant = 0;
      for (const url of ranked) {
        // 一页最多试 6 张：判错图很快（一两百字就回来了），但也要有个上限；
        // 博客页常把“学习率曲线”和“准确率曲线”放成两张，只试 2 张很容易全错过
        if (accepted >= 3 || tried >= 6) break;
        if (visionCallsLeft() <= 0) {
          notes.push("视觉读数已达单次运行上限，剩余图片不再读取");
          return;
        }
        const budgetLeft = deadline - Date.now();
        if (budgetLeft < 15_000) {
          notes.push("剩余预算不足，停止图片读数（改用正文/原始数据链接）");
          break;
        }
        if (this.visionUrls.has(url)) continue;
        this.visionUrls.add(url);
        tried += 1;
        const reading = await readChartImage(this.llm, url, this.question, {
          deadline,
          // 读图不能吃掉收口时间：单张最多 10s，且必须给收口留够 8s
          timeoutMs: Math.max(6_000, Math.min(10_000, budgetLeft - 8_000)),
        });
        if (!reading.ok) {
          notes.push(`图片读数失败：${reading.error ?? "未知原因"}`);
          continue;
        }
        if (looksIrrelevant(reading.text)) {
          irrelevant += 1;
          notes.push(`视觉模型判定该图与题目无关，换下一张（${url.slice(-40)}）`);
          continue;
        }
        accepted += 1;
        notes.push(`已对页面图片做视觉读数（${url.slice(-60)}）`);
        conversation.push({
          role: "user",
          content: [
            "补充材料（视觉模型对页面图片的读数，只依据图上可见的数据，供取证据用）:",
            `图片: ${url}`,
            "若读数显示这张图的指标/对象与题目问的不是同一件事，请忽略这条材料，不要拿它当答案依据。",
            reading.text,
          ].join("\n"),
        });
        evidence.push(reading.text);
      }
      // 一页的图全被判成不相关：别让模型据此硬答，明确告诉它还有哪些没读、还能读数据文件
      if (accepted === 0 && tried > 0) {
        notes.push(`该页 ${tried} 张图均判定与题目无关`);
        const unread = candidates.filter((url) => !this.visionUrls.has(url)).slice(0, 4);
        conversation.push({
          role: "user",
          content: [
            `刚才读的 ${tried} 张图都被判定与题目无关（${irrelevant} 张明确不相关）。`,
            unread.length > 0 ? ["这一页还有没读过的图片，可以用 read_chart 指定读取：", ...unread.map((url) => `- ${url}`)].join("\n") : "",
            "如果页面上有 .ipynb/.csv 这类原始数据链接，优先抓数据文件；实在没有可读材料，就换一个来源页面继续找，不要凭空写数值。",
          ].filter((line) => line.length > 0).join("\n"),
        });
      }
    }
  }

  /** 转成 OpenAI function calling 的 tools 描述。 */
  private specs(): unknown[] {
    return [...this.tools.values()].map((tool) => ({
      type: "function",
      function: { name: tool.name, description: tool.description, parameters: tool.parameters },
    }));
  }

  /**
   * 上下文太长会把模型请求顶爆（网关会直接返回空消息，Trace 里显示“本次模型调用未返回可记录的消息”）：
   * 工具结果累计超过软上限时，把最早那几条压成摘要，保留开头几行（标题/URL/日期通常都在开头）。
   * 证据数组里存的是全文，收口兜底和数值核对不受影响。
   */
  private compactConversation(conversation: Record<string, unknown>[]): void {
    const indexes: number[] = [];
    let total = 0;
    conversation.forEach((message, index) => {
      if (message.role !== "tool") return;
      const content = message.content;
      if (typeof content !== "string") return;
      indexes.push(index);
      total += content.length;
    });
    // 只压最早的那几条，最近两条保持原样：最新证据大概率就是答案所在
    if (total <= CONTEXT_TOOL_CHARS || indexes.length <= 2) return;
    for (const index of indexes.slice(0, -2)) {
      const message = conversation[index];
      const content = message.content;
      if (typeof content !== "string" || content.length <= COMPACTED_TOOL_CHARS) continue;
      conversation[index] = {
        ...message,
        content: `${content.slice(0, COMPACTED_TOOL_CHARS)}\n…（较早的工具结果已压缩，完整内容不再重复；如需原句请重新抓取该页）`,
      };
      total -= content.length - COMPACTED_TOOL_CHARS;
      if (total <= CONTEXT_TOOL_CHARS) break;
    }
    this.compactedAt += 1;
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
    if (call.name === "web_fetch") this.fetchAttempts += 1;

    // 抓正文时把题目关键词带过去：长页面里只有少数段落和题目相关，
    // 让工具优先把那些段落摘出来，比整篇截断前 N 字更容易命中答案
    if (call.name === "web_fetch" && args.focus === undefined) {
      const focus = keywordsOf(this.question).slice(0, 8).join(" ");
      if (focus.length > 0) args = { ...args, focus };
    }

    // 检索节流：同一检索式不重复跑，总次数也有上限，避免把时间预算烧在无效搜索上
    if (call.name === "web_search") {
      this.searchAttempts += 1;
      /**
       * 拦截这次检索：记一笔“被拦”并把理由回给模型。
       * 连续被拦到上限就直接关掉工具通道——模型被拦之后会不停换措辞重试，一次 2~6s，
       * 几十秒过去一个页面都没读到（实测 ws-E696E1 就是这样烧掉 70s 的）。
       */
      const gate = (text: string, note: string) => {
        this.gateStreak += 1;
        notes.push(note);
        const closed = this.gateStreak >= GATE_STREAK_LIMIT;
        if (closed) this.toolsDisabled = true;
        const body = closed
          ? `${text}\n\n检索通道已关闭：连续被拦下 ${this.gateStreak} 次，继续换检索词也换不来新页面。现在不要再调用任何工具，立刻只输出最终答案（一个数值/日期/名称/短语，最多 30 字）。`
          : text;
        this.trace?.tool(call.name, args, body);
        return { id: call.id, name: call.name, text: body, citations: [] };
      };

      if (this.searchAttempts > MAX_SEARCH_ATTEMPTS) {
        this.toolsDisabled = true;
        const text = `检索尝试已达 ${MAX_SEARCH_ATTEMPTS} 次上限（含被拦下的尝试）。现在不要调用任何工具，立刻只输出最终答案。`;
        this.trace?.tool(call.name, args, text);
        notes.push("检索尝试次数超限，强制落笔");
        return { id: call.id, name: call.name, text, citations: [] };
      }

      const query = String(args.query ?? "").trim();
      const key = query.replace(/[\s"'“”‘’「」『』《》()（），。、？！,.:：；;]/g, "").toLowerCase();
      if (key.length === 0) {
        const text = "检索式为空，请给出具体关键词。";
        this.trace?.tool(call.name, args, text);
        return { id: call.id, name: call.name, text, citations: [] };
      }
      if (this.searchSeen.has(key)) {
        return gate(
          "这条检索式刚才已经执行过，重复检索不会带来新信息。请换一个角度（换关键词/换来源站点/中英文切换），或者直接打开搜索结果里的链接抓正文，也可以直接基于已有材料作答。",
          "重复检索被拦截",
        );
      }
      // 近义改写（换引号、换语序、加同义限定词）实质上是同一次检索：
      // 前几轮就拦住，把省下的额度换成“直接抓这些链接”
      const grams = bigramsOf(query);
      const near = this.searchGrams.find((seen) => similarity(seen, grams) >= 0.7);
      if (near !== undefined && this.searchCount >= 1 && this.candidateUrls.length > 0) {
        return gate(
          [
            "这条检索式和前面那条问的是同一件事（只是换了措辞/引号），再搜一遍也不会多出新页面。",
            "现在请改为直接抓取——这些是已经检索到、但还没打开的链接：",
            this.candidateList(4),
            "用 web_fetch 逐个打开（正文页优先，列表页只看条目），找到原文后再作答。",
          ].join("\n"),
          "近似重复检索被拦截，已改为给出候选链接",
        );
      }
      // 只搜不抓是最常见的时间黑洞：换了两三个检索词，正文页一次都没打开，
      // 摘要里看着像答案，其实既不全也不准。这时先拦住检索，把候选链接摆到面前。
      if (this.fetchAttempts === 0 && this.searchCount >= 2 && this.candidateUrls.length > 0) {
        return gate(
          [
            `你已经换了 ${this.searchCount} 个检索词，但还没有打开过任何一个正文页。答案在页面正文里，不在检索摘要里。`,
            "先用 web_fetch 打开下面任一条（打不开也算试过，工具会告诉你失败原因），打开后再决定要不要继续检索：",
            this.candidateList(4),
          ].join("\n"),
          "只搜不抓被拦截，已给出候选链接",
        );
      }
      if (this.searchCount >= MAX_SEARCH_CALLS) {
        return gate(
          [
            `检索次数已用完（上限 ${MAX_SEARCH_CALLS} 次），不要再检索。`,
            this.candidateUrls.length > 0
              ? ["还没打开过的候选链接：", this.candidateList(4), "请用 web_fetch 打开其中一条，依据原文作答。"].join("\n")
              : "请直接用已抓到的材料作答，不要再检索。",
          ].join("\n"),
          "检索次数超限",
        );
      }
      // 连续几次检索都是“全后端失败”时，再换词也是撞同一道墙：
      // 直接告诉模型换通道，省下的时间用来抓页面
      if (this.searchBlockStreak >= SEARCH_BLOCK_STREAK) {
        return gate(
          [
            "检索通道暂不可用：最近几次检索所有后端都被验证码/风控拦截，再换检索词意义不大。",
            "请改为直接抓取：①抓你已知的页面（官网栏目页、机构通知页、百科词条、新闻正文）；",
            "②抓第三方阅读器代理（如 https://r.jina.ai/原链接）；",
            "③平台内容（知乎/抖音/小红书）找转载或百科；④材料够了就直接作答。",
            ...(this.candidateUrls.length > 0 ? ["已检索到但没打开过的链接：", this.candidateList(3)].join("\n") : ""),
          ].join("\n"),
          "检索通道连败，已提示改为直接抓取",
        );
      }
      // 换了词、后端也正常，但连续几次拿回来的都是同一批页面：问题不在检索词上，
      // 而在“没打开过任何一个候选链接”，直接把链接摆出来
      if (this.fruitlessSearches >= FRUITLESS_SEARCH_LIMIT && this.candidateUrls.length > 0) {
        return gate(
          [
            "最近几次检索没有带来任何新页面（拿回的还是同一批链接），继续换检索词不会有新结果。",
            "请直接抓取下面这些还没打开过的候选链接：",
            this.candidateList(4),
            "用 web_fetch 打开正文页核对原文后再作答。",
          ].join("\n"),
          "检索连续无新页面，已改为给出候选链接",
        );
      }
      this.gateStreak = 0;
      this.searchSeen.add(key);
      this.searchGrams.push(grams);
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
    const usable = meta.usable !== false;
    // 被风控/全后端失败的检索没有换来任何信息，不该占用检索额度
    if (call.name === "web_search" && !usable) {
      this.searchCount = Math.max(0, this.searchCount - 1);
      notes.push("本次检索所有后端都没有可用结果，已退还检索次数");
    }
    // 检索通道的连败计数：连续两次以后不再让模型继续换检索词
    if (call.name === "web_search") {
      this.searchBlockStreak = meta.allBackendsFailed === true ? this.searchBlockStreak + 1 : 0;
    }
    const chartImages = Array.isArray(meta.chartImages)
      ? (meta.chartImages as unknown[]).filter((item): item is string => typeof item === "string")
      : [];
    const chartImageAlts = Array.isArray(meta.chartImageAlts)
      ? (meta.chartImageAlts as unknown[]).filter((item): item is string => typeof item === "string")
      : [];
    return {
      id: call.id,
      name: call.name,
      text,
      citations: outcome.citations ?? [],
      ok: meta.ok === true,
      items: Number(meta.items ?? 0),
      chars: Number(meta.chars ?? 0),
      usable,
      allBackendsFailed: meta.allBackendsFailed === true,
      chartImages,
      chartImageAlts,
    };
  }

  /**
   * 记住检索结果里的链接，供“检索额度用完/连续无新页面”时直接抓取。
   * 只登记链接本身，不判断哪条更像答案——排序和取舍仍然交给模型。
   */
  private rememberCandidates(execution: ToolExecution): void {
    if (execution.name !== "web_search" || execution.usable === false) return;
    let added = 0;
    for (const citation of execution.citations) {
      const key = citation.url.replace(/#.*$/, "").replace(/\/+$/, "");
      if (!/^https?:/i.test(key) || key.length < 12) continue;
      if (this.candidateUrls.includes(key)) continue;
      this.candidateUrls.push(key);
      added += 1;
      if (this.candidateUrls.length >= 24) break;
    }
    // 连续几次检索拿回同一批链接，说明问题不在检索词上，而在“没打开过候选页”
    this.fruitlessSearches = added === 0 ? this.fruitlessSearches + 1 : 0;
  }

  /** 还没抓过的候选链接，按检索结果顺序给前几条。 */
  private candidateList(limit: number): string {
    const fresh = this.candidateUrls.filter((url) => !this.fetchedUrls.has(url));
    const list = (fresh.length > 0 ? fresh : this.candidateUrls).slice(0, limit);
    return list.map((url, index) => `  ${index + 1}. ${url}`).join("\n");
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

/**
 * 检索式归一化：去掉标点、引号和空白，只看“在问什么”。
 * 用来识别“同一句话换引号/换语序”这种近义重复检索。
 */
function normalizeQuery(text: string): string {
  return text
    .toLowerCase()
    .replace(/[\s"'“”‘’`·、，。？！,.;:：；()（）\[\]【】<>《》\-_/\\|]+/g, "");
}

/** 字符二元组集合：中文分不出词时，bigram 重合度足够判断两句检索式是不是同一件事。 */
function bigramsOf(text: string): Set<string> {
  const value = normalizeQuery(text);
  const grams = new Set<string>();
  if (value.length <= 2) {
    grams.add(value);
    return grams;
  }
  for (let index = 0; index + 1 < value.length; index += 1) {
    grams.add(value.slice(index, index + 2));
  }
  return grams;
}

/** Jaccard 相似度。 */
function similarity(left: Set<string>, right: Set<string>): number {
  if (left.size === 0 || right.size === 0) return 0;
  let shared = 0;
  for (const item of left) {
    if (right.has(item)) shared += 1;
  }
  return shared / (left.size + right.size - shared);
}

/** 网关拒绝 tool_choice（部分代理只认 auto）时用得到。 */
function isToolChoiceRejection(error: unknown): boolean {
  const text = error instanceof Error ? error.message : String(error);
  return /tool_choice|tool choice|required|none|tool.*not.*support|不支持/i.test(text) && /HTTP (400|422|500)/.test(text);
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
