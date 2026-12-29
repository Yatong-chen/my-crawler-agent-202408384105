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
import { isEngineRedirectLink, isSearchUrl } from "../tools/web-fetch.ts";
import { planSubjects, searchSubjectGap } from "./subjects.ts";
import { chineseNameHints, gapHints, orgNamesFromQuestion } from "./gap.ts";
import { rankSnippetFacts, renderSnippetFacts, snippetDateAnswer, snippetFactsOf } from "./snippet.ts";
import type { SnippetFact } from "./snippet.ts";
import { checkAnswerOrder, checkDateSubjectBinding, checkGrounding, checkNameGrounding, checkNumberQualifier, checkSubAnswerCount, checkSubjectGrounding, extractBoundDates, extractEvidenceAnswer, nearNameDrift, parallelAskCount, requiredSubAnswers, reviewAnswer } from "./verify.ts";
import type { EvidenceProfile } from "./verify.ts";
import { hasToolCallMarkup, parseDsmlToolCalls, stripToolCallMarkup } from "./dsml.ts";
import type { ChatOptions, LlmClient, LlmReply, LlmToolCall } from "./llm.ts";
import { looksIrrelevant, rankImagesByRelevance, readChartImage, visionCallsLeft, VISION_CALL_CEILING_MS } from "../tools/vision.ts";
import type { TraceRecorder } from "./trace.ts";
import type { AgentRunResult, Citation, ToolContext, ToolDefinition, ToolOutcome } from "./types.ts";
import {
  answerReserveMs,
  budgetFor,
  contractInstructions,
  readContract,
  type TaskContract,
} from "./contract.ts";
import { accept, columnGaps, coverageHint, dropUngroundedSegments, sufficiency } from "./acceptance.ts";
import { EvidenceLedger } from "./ledger.ts";
import { capabilitiesFor, phaseAt, planFor, type Phase } from "./plan.ts";

/**
 * 单次模型调用的超时上限。
 *
 * 判题平台的网关比直连慢一个量级：直连 DeepSeek 一次 2~5s，平台上实测普通调用 20~40s、
 * 慢的时候 50s 以上。而这里原本的上限是 20s/25s/15s/18s，等于每一次都被自己掐断——
 * 被掐断的请求在平台那边结算不掉，交卷时按「Token 用量异常或尚未结算」整题拒收
 * （final2024 实测连续 5 次）。所以统一放宽，并留 AGENT_CALL_CEILING_MS 可覆盖。
 */
const CALL_CEILING_MS = Math.max(5_000, Number(process.env.AGENT_CALL_CEILING_MS ?? 55_000));

/**
 * 已经发出去的请求，超出「阶段截止」后还允许等多久。
 *
 * 阶段截止（落笔线 answerBy）管的是「还敢不敢再发一次调用」，不是「发了要不要掐死」。
 * 掐死一个已经在飞的请求，这次调用的用量就永远结算不掉，整题被平台按
 * 「Token 用量异常或尚未结算」拒收（final2024-AA3326 实测：同一题续跑 3 次全拒，
 * 每次都在落笔线附近把第 6 轮调用 abort 掉）。所以超出阶段截止后给一段宽限，
 * 只要还没到本题的绝对截止（再留 2s 上传），就让它把话说完。
 */
const CALL_OVERFLOW_MS = Math.max(0, Number(process.env.AGENT_CALL_OVERFLOW_MS ?? 15_000));

/** 落笔预留的下界：至少够一次完整模型调用（平台网关实测 20~55s），否则收口那枪必被掐断。 */
const MIN_FINALIZE_WINDOW_MS = Math.max(5_000, Number(process.env.AGENT_FINALIZE_WINDOW_MS ?? 35_000));


/** 题型判定的唯一入口在 core/contract.ts；这里只做兼容导出，别再往这个文件里加题型分支。 */
export { expectsLongAnswer } from "./contract.ts";

/** 单值题的默认额度；清单/表格题走 core/contract.ts 的 budgetFor()，数字集中在那一个函数里。 */
const MAX_TOOL_RESULT_CHARS = 3_200;
const MAX_SEARCH_CALLS = 10;
const MAX_TOOL_CALLS = 30;
const DEFAULT_BUDGET_MS = 100_000;
/**
 * 读图时给“落笔”留的时间：平台网关上单张视觉读数 15~20s 很常见，
 * 剩十几秒还开读，往往读完图就只剩空消息（Trace 里是“本次模型调用未返回可记录的消息”）。
 * 这个值只约束“要不要再读下一张”，不影响已经发起的那一次读数。
 */
const ANSWER_TURN_RESERVE_MS = 11_000;
/**
 * 单张视觉读数的上限：旧的 9s 比实测网关延迟（13~19s）还短，
 * 结果每一张都在客户端超时被丢弃——图上明明写着答案，代码这边却一张都没读到。
 * 与 tools/vision.ts 的 VISION_CALL_CEILING_MS 同源，别各写一个数字。
 */
const VISION_READ_CEILING_MS = VISION_CALL_CEILING_MS;
/** 作答前自检最多打回几次：一次是核对，两次是补证据，再多就只是在烧预算。 */
const MAX_SELF_CHECK = 2;
/**
 * 放弃措辞最多打回两次，但第二次不许再开工具轮。
 *
 * 只留一次额度试过：复跑三道真题里有一次本来能写出两个作者名，因为少了第二次机会变成“无法确认”，
 * 所以额度不退；浪费的其实是“第二次打回还带着一整轮检索/抓取”，一次 20 万 token 量级。
 * 材料已经在上下文里，第二次复答只需要读材料，不需要再去网上跑一趟。
 */
const MAX_GIVEUP_SELF_CHECK = 2;

/** 放弃措辞的打回额度：抽成纯函数，便于探针直接验。 */
export function giveUpSelfCheckAllowed(done: number): boolean {
  return done < MAX_GIVEUP_SELF_CHECK;
}
/** 拉黑域名“放行一次”的最低剩余预算：不够覆盖一次渲染抓取就别放行，直接跳过。 */
const DEAD_HOST_RETRY_RESERVE_MS = 15_000;
/**
 * 抓回来的是“登录墙/匿名被拒”页。
 * 这类失败和“这一页恰好空”不同：同一个域名的每个地址都会一样被拦，
 * 逐个 URL 再试只会重复付一次渲染超时。
 */
const LOGIN_WALL_OUTCOME = /需要登录才能看内容|需要登录\s*Cookie|拒绝非浏览器请求|登录后(?:才能)?查看|验证码|人机验证|安全验证页|访问过于频繁|拒绝匿名访问/i;
/**
 * “字段缺口”补查最多几轮。
 *
 * 和自检打回不同：自检是“你这条答案有没有出处”，这里是“你要的那一项你根本没给”。
 * 多小问题两轮就够（每个对象一轮），再多就变成在预算里打转。
 */
const MAX_GAP_RECOVERY = 2;
/**
 * “要中文写法却只给了拉丁署名”最多补查几轮。
 *
 * 自检额度只有 2 次，碰上“顺序核对 + 姓名出处”这类提示，两次会被用光，
 * 真正该做的“去机构报道里找中文字形”反而没机会执行；所以这一类单独给一轮。
 */
const MAX_NAME_RECOVERY = 1;
/** 打回一次至少要留出这么多预算，否则不如直接收口。 */
const SELF_CHECK_MIN_REMAIN_MS = 24_000;
/**
 * 姓名核查一轮的门槛要比自检低：它的动作很窄（一次检索 + 一次抓正文 + 落笔），
 * 十来秒就够用；门槛卡到 24s，等于模型稍晚才起草就永远轮不到核中文字形。
 */
const NAME_RECOVERY_MIN_REMAIN_MS = 12_000;
/** 正文里捡回工具调用最多执行几轮：够把被打断的检索接上，又不会变成死循环。 */
const MAX_DSML_ROUNDS = 2;
/**
 * 检索被“拦截”（重复/近义/只搜不抓/连续无新页面）连续这么多次，就直接关掉工具通道：
 * 实测模型被拦之后会不停换措辞重试，一次 2~6s，白白烧掉三十秒还什么都没读到。
 */
const GATE_STREAK_LIMIT = 3;
/**
 * 连续被拦几次之后要不要关检索，还得看时间够不够。
 *
 * 关门是为了止住“换措辞重试”的时间黑洞，可这条规矩在时间充裕时是纯亏：
 * 实测“喝大水 练薄肌 睡大觉 最早提出者”那次，3 次检索里全被去重/反向检索门拦下，
 * 门禁直接把检索关了，剩下的 114s 一分钟检索都没再发出去，最后交“无法确认”。
 * 现在只有剩余时间确实不多了（写答案都紧张）才关门，时间够就继续给换角度的机会。
 */
const GATE_CLOSE_REMAIN_MS = 45_000;
/** 检索尝试总上限（含被拦截的），防止“拦了还搜”把预算拖干。 */
const MAX_SEARCH_ATTEMPTS = 12;
/** 同一站点路径连续失败几次就熔断：换 ID、换 ?page=2、换 ?hl= 这类重试一律无效。 */
const FETCH_FAIL_LIMIT = 3;
/**
 * 同一域名本轮累计没拿到正文几次，就认定“整个站点读不到”，与反爬壳页同一处置。
 * 取 2 而不是 1：单次可能是超时抖动；两次说明是域名级的门（登录墙/匿名拒绝）。
 */
const FETCH_HOST_FAIL_LIMIT = 2;
/** 模型返回空消息（网关偶发）时的重试上限：直接收口等于交白卷。 */
const MAX_EMPTY_REPLIES = 2;
/** 追加轮次总上限：DSML 抢救、空回复重试共用，防止把预算耗在无限续命上。 */
const MAX_EXTRA_TURNS = 6;
/**
 * 会话里工具结果累计字符的软上限。中文一字符约等于一 token，
 * 6 次检索结果就有 3 万字符，很容易把上下文顶爆（网关会直接返回空消息），
 * 超了就把最早的工具结果压成摘要——证据本身另存一份，不影响出口兜底。
 */
const CONTEXT_TOOL_CHARS = 14_000;
/** 压缩后每条工具结果保留的字数。 */
const COMPACTED_TOOL_CHARS = 700;
/** 连续几次检索没有带来任何新页面后，就停止换检索词，改为直接抓已找到的链接。 */
const FRUITLESS_SEARCH_LIMIT = 2;

/**
 * 需要“看图”的题目形态：图上数据点、曲线高低、坐标轴刻度。
 * 这只是题干形状的判定（问法里出现了图表/曲线/坐标这类词），不涉及任何具体题目内容；
 * 命中时，抓到的页面图片会自动送去读一次，而不是等模型自己想起来。
 */
export const CHART_QUESTION = /折线|曲线|柱状|条形图|散点|饼图|图表|图中|图内|上图|下图|横轴|纵轴|坐标轴?|数据点|刻度|epoch/i;

/**
 * 问“时间/日期”的题目。检索摘要里的完整日期对这类题是次级证据，
 * 但问数值的题（点积分数、营收、条数）拿一堆发布日期去提示只会把模型带偏，
 * 所以收口那段“摘要里的完整日期”只在日期题里摆出来。
 */
const DATE_QUESTION = /日期|时间|哪天|哪一年|几月|几年|年份|何时|什么时候|限期|截止/i;

/**
 * 问“数值”的题目。这类题一旦从一张图里读到成组数字，就没必要把整页图扫完：
 * 剩下的视觉额度留给模型自己按需补读，比系统按顺序盲读更省时间。
 */
const NUMERIC_QUESTION = /多少|几个|几项|几分|数值|分数|比例|百分比|百分之|几倍|平均值|最大值|最小值|第几/i;

/** 一段读数里出现了几个不同的数字（小数点后同值重复只算一个）。 */
function distinctNumbers(text: string): number {
  return new Set(text.match(/\d+(?:\.\d+)?/g) ?? []).size;
}

/**
 * 文字里的月份集合：`9月`、`2026年11月`、`9.1-9.30` 都归到 {9} 这种两位以内数字上。
 *
 * 月榜、周榜、赛季榜每月都会重做一张图，结构和文案几乎一字不差，只有月份不同。
 * 只靠“图上有没有名次”判断相关性，会把上个月那份名单当成本期答案
 * （BILE 那题就踩过：题目问 9 月，读到的却是 12 月星光榜）。
 */
function monthOfText(text: string): readonly string[] {
  const months: string[] = [];
  const push = (raw: string): void => {
    const value = String(Number(raw));
    if (!months.includes(value)) months.push(value);
  };
  for (const hit of text.matchAll(/(\d{1,2})\s*月/g)) push(hit[1]);
  // `9.1-9.30` / `10.1～10.31`：只取首段的月份，区间跨月时按起始月算
  for (const hit of text.matchAll(/(\d{1,2})\.\d{1,2}\s*[-–~至]\s*\d{1,2}\.\d{1,2}/g)) push(hit[1]);
  return months;
}

function isNumericQuestion(question: string): boolean {
  return NUMERIC_QUESTION.test(question);
}

/**
 * 装饰性图片（会员标、订阅按钮、头像、占位图）：读它们只会白白消耗视觉调用次数。
 *
 * 头像还有一类很常见的写法：图床的“按矩形裁切”接口（`/crop.0.0.536.536.50/…`），
 * 文件名里既没有 avatar 也没有 icon，却是每个页面都挂着的账号头像。
 * 榜单截图只在正文里出现一次，头像却是同账号每篇帖子都带的那一张——按裁切路径剔掉它，
 * 才不会每次读图都把第一次、也是最贵的一次视觉调用喂给头像。
 */
const DECOR_IMAGE = /(vip_|aria|avatar|default|icon|logo|badge|sprite|placeholder|unsubscribe|subscribe|qrcode|share|1x1|yt3\.ggpht\.com|measurement|gen_204|beacon|analytic|crop\.\d+\.\d+\.\d+\.\d+)/i;

/**
 * 需要“读名单/截图”的题目形态：榜单、排名、获奖名单、最高播放/最高赞这类。
 * 这类题的答案常常只存在于帖子配的截图里（微博榜单帖的“榜单截图”、抖音主页截图），
 * 正文只有一个“本月榜单前五名在这里”，光看文字只能瞎猜。
 */
const LIST_QUESTION = /榜单|排行|排名|名单|获奖|入榜|前十|前五|前三|第一名|第 1 名|TOP\s*\d+|获赞最高|播放量最高|点赞最多|粉丝最多/i;

/**
 * 问“某账号主页上公开标注的字段”的题目形态（年龄/所在地/粉丝数/简介）。
 * 这类答案只存在于平台自己的主页页面上，百科词条、新闻稿一律没有；
 * 而平台主页（抖音/知乎/微博…）匿名访问被反爬按住，只能靠“昵称 → 主页入口 → 渲染”这条链路。
 */
const PROFILE_QUESTION = /个人主页|主页上|主页公开|主页标注|上标注|标注的?年龄|标注的?所在地|简介|粉丝数|获赞数/i;

/** 平台名 → 官方域名：只用于把“按昵称检索主页”限定到该平台，不涉及任何具体账号。 */
const PLATFORM_DOMAINS: readonly { readonly name: RegExp; readonly host: string }[] = [
  { name: /抖音|douyin/i, host: "douyin.com" },
  { name: /知乎|zhihu/i, host: "zhihu.com" },
  { name: /微博|weibo/i, host: "weibo.com" },
  { name: /小红书|xiaohongshu/i, host: "xiaohongshu.com" },
  { name: /B站|Bilibili|哔哩哔哩/i, host: "bilibili.com" },
  { name: /YouTube|油管/i, host: "youtube.com" },
];

/** “平台主页地址”的通用形态：/user/<id>、share/user/<id>、@handle/videos、分享短链。 */
const PROFILE_URL = /(\/user\/|share\/user|\/@[A-Za-z0-9_.-]+\/|\/u\/|v\.douyin\.com)/i;

/** 连续几次“所有检索后端都失败”之后，就不要再把预算花在新的检索词上。 */
const SEARCH_BLOCK_STREAK = 2;

/**
 * 搜索引擎的跳转壳链接里，只有“真抓不到”的才算壳：
 *   - so.com/link?m=…（服务端跳转会落到 hao.360.com，抓不到）、Google 的 /url|/goto、DDG 的 /l、搜狗的 /link；
 *   - 百度 /link?url=… 和 bing /ck 是正常的 302 中转，抓过去能落到真实站点。
 * 之前把百度/Bing 也判成壳，导致“候选链接”列表在百度结果下永远是空的，模型只能反复换检索词。
 */
const REDIRECT_SHELL = /(?:^|\.)so\.(?:com|cn)\/link|(?:^|\.)sogou\.com\/link|(?:^|\.)google\.[a-z.]+\/(?:url|goto)|(?:^|\.)duckduckgo\.com\/l\//i;

const DEFAULT_SYSTEM_PROMPT = `你是一个联网检索问答 Agent。题目在用户消息里给出，你必须自己调用工具检索真实网页，再依据检索到的内容作答。

检索：
- 用题目里的核心实体、时间、指标组织检索词；中文问法可以先去掉“请问/帮我/一共/截止到”这类词，再补充“官网/公告/年报/名单/百科”等限定词。
- 中文结果不理想时，换英文名、学科术语、机构全称再试；不要重复提交同一个检索词。
- 打开具体的正文页（新闻、公告、词条、财报 PDF）。站内搜索页/检索结果页是“入口”不是正文：工具会把这类页标成「索引/检索结果页」并列出候选条目，按题面要的对象/年份挑一条打开，或给它补上关键词、日期、页码参数再抓；这一层的栏目说明不能当答案出处。
- 栏目列表页（/list、/page/2 这类分页）不是垃圾页：题目要数条数、清点某时间段的全部通知时，列表页本身就是证据，打开它按日期逐条核对，必要时继续跟进详情页或下一页。
- 翻页只用页面自己给出的“下一页/上一页/尾页”链接，或列表页里真实存在的分页地址；不要自己编 list2.htm、list35.htm 这种编号去猜。列表页返回的“本页日期范围”先用来看这一页是否落在题目要求的时间段内，落在区间内才逐条数日期。
- 翻页前先看工具给的“本页日期范围”判断方向：目标月份比这一页新，就往更新的那页翻；比这一页旧，才往更旧的那页翻。方向翻反了会在旧条目里兜圈，永远到不了目标月份——看到“本页日期范围”已经比目标更旧，就该掉头，而不是顺着同一条链继续往下翻。
- 数区间条数时，把每页数出来的条数记在心里（第 1 页 N1 条、第 2 页 N2 条…），最后相加；一页都没读到目标区间时要继续翻，翻完仍没有就写“无法确认”，不要交 0。
- 打开失败（403、需要登录、JS 空壳）时换第三方汇总来源（新闻、公众号文章、论坛整理帖、百科），不要在同一个站点上反复尝试。这类站点的首页/栏目页/正文页往往还能抓，真正被封的是它的站内检索页（/search?q=）——不要对着检索页重试。
- 抓到“正文只有一两百字、又没抽出任何列表条目”的页面时，它是 JS 渲染壳/登录墙，不是正文页：不要顺着它的 list2/list3/?page= 继续翻（同一套壳，换编号也一样），改抓检索结果里路径带着年月日目录或文章编号的详情页；工具会直接把这类候选列出来。
- 一次检索只要最快的那几个后端回来了就会返回（慢的后端会被截掉），所以“某个后端没数据”不代表全网没有，往下看融合结果即可，别为了它重复检索。
- 检索和时间都有上限：目标是拿到能支撑答案的证据，不是把所有链接都看完。
- 工具调用必须走工具调用通道；不要用文字“模拟”工具调用。正文里出现工具调用标记（如 invoke name=）平台解析不到，这一轮等于空转。
- 检索工具会自动切换搜索引擎后端。如果返回“后端全部失败/被风控”，不要重复同一个检索词：改用 site:域名 限定、机构官网的通知公告栏目或站内检索页、第三方汇总文章；也可以换英文关键词再来一次。
- 论文作者、期刊、DOI、发表年份这类问题，除了网页检索，还可以直接抓 Crossref（https://api.crossref.org/works?query.bibliographic=关键词&rows=5）或 OpenAlex 的 JSON，核对作者顺序和全名。OpenAlex 支持按题名限定，命中率比全文检索高：https://api.openalex.org/works?filter=title.search:关键词&per-page=10&select=id,title,authorships,publication_year,doi 。
- 检索额度用完、或者连续几次检索拿回的还是同一批链接时，工具会直接列出“还没打开过的候选链接”。这时不要再换检索词，改用 web_fetch 打开这些链接（正文页优先）看原文。
- 先抓后搜：检索出候选链接后，最多再换一到两次措辞，就该打开最像正文的那一条。连搜三四次却一页正文都没打开，等于没读过材料，工具会直接拦下你的检索。
- 问“播放量最高/排名第一/获赞最多/最早”这类题的，必须找到能逐条看到数值的榜单页或列表页，按条目数值比出来；只有摘要、没有条目数值时不许猜。
- 列表页如果工具标注“不代表全量”，说明这一页只渲染了滚到过的那部分条目：不要换排序参数反复重试去“补全”（对端不会因此多给条目），直接按已加载条目里数值最大的那条作答；答案写这条视频/这条商品本身涉及的领域或主题，不要退化成整个频道、整个栏目是做什么的这类更宽的说法。
- 题目同时点名了平台、时间（某年某月/某季度）和“榜单/排名/获奖名单/互动榜”这类对象时，第一条检索就把这几样拼成整句问（形如：实体名 + 年月 + 对象类型 + 平台），不要先搜一个宽泛的实体名再逐层缩小——站内榜单帖的标题往往就是这套词，整句命中率最高；整句没命中再退成“实体 + 对象类型”两个关键词。
- 题目带图片时：先把图里**确实能看见**的东西写成一句话（画面里的人/物、能看清的文字与数字、年代、地标、服饰或器物线索），再从这句话里挑实体去检索；不要凭印象先给人物起名字，也不要把“我猜这是谁”当成检索词——猜错的名字会一路污染后续取证。
- 检索词拼的是题面里的实体、时间和对象类型，不要把整道题的问句原样贴进去；也不要为了命中某道题写成固定的站点、固定路径或固定答案。

取证标准：
- 事实一律以抓到的网页原文为准：数字、日期、人名、机构、编号都不要凭记忆补写或自行推算。
- 检索摘要分两级用：标题或摘要里出现完整的日期（年月日）、带单位的精确数值、完整人名/机构全名时，它就是页面原文的片段，可以直接当答案用（次级证据）；只有摘要给的是“约/多所/近期/2017年”这类残缺值、或与题干里的对象对不上时，才必须打开正文页核对。
- 摘要或标题里同时出现两个日期时，先看题目问哪个：问“实际举行/报告日期”就取“时间：…”后面那个，问“发布/公布日期”就取“发表时间/发布时间”那个；标题写成“××× 2017年5月24日青年博士论坛预告”这种时，标题里那个日期就是活动日期。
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
- 题目要的是“文件本身”而不是介绍页（图片/动图/gif/视频的链接、直链、原图）：答案写 web_fetch 里“页面图片/媒体直链”给出的那条文件地址（http 结尾是 .gif/.jpg/.mp4 这种），不要拿文章页地址顶替，也不要说“在某某页面里”。
- 一页里有多条媒体直链时，按页面自己给的说明挑：小标题、图注、alt 写着这一版是什么（各版本名、第几张图），要和题面点名的词对得上；一条都对不上就换一页，别拿顺序靠前的那条充数。
- 问“哪几个/哪些点”时逐个点比较，把符合的都写上；确实只有一个点符合（其余都明显相反、或两线重合判不出高低）时就只写那一个，不要为了凑数把不符合的也列上。
- 问“哪几个点/分别哪几项”时，把每一个符合条件的值都写出来，不要用“1、2、3、4”这类序号占位。
- 页面里的侧栏、“关注推荐/为你推荐/猜你喜欢”、页脚导航都不是正文：那里出现的账号名、人名、榜单名不能当答案（抓取结果会说明剔除了多少行）。人名只有出现在正文叙述里才算证据。
- 题目指定了时间范围（某年某月、某个赛季）时，先核对页面发布时间是否落在范围内：去年同月发布的同名榜单/同名帖子不算，必须找到题目所指那一期。
- 榜单/排名/名单题：名字常常只写在帖子配的截图里，正文只有“榜单在这里/见下图”。遇到这种正文，先 read_chart（mode=list）读正文配图，再决定答案；不要拿正文里凑巧出现的人名顶上。
- 原站抓不到时（登录墙、验证码、只剩壳页），改走镜像页：把原标题（账号名/品牌名/年月/榜单名/编号这些原样保留）整串加引号再检索一次。同一内容常被别的域名整篇转载或抄录，正文和配图会一起搬过去；判断哪一页是镜像，看它正文里是否出现原标题里那几个专有词，别只看域名像不像。读到名单后先核对图上标注的月份是不是题目要的那一期，别拿上一期截图顶这一期。
- 核对月份时用“次月发布”这条硬判据：月度榜单帖一般在次月初发（9 月榜对应 10 月上旬的帖子，11 月榜对应 12 月初的帖子）。转载页上标的是转载发布日，所以发布月应当比榜单月大 1；月份对不上就是上一期，直接换页，不要拿它的图作答。
- 找某一期榜单帖：抓 https://weibo.com/ajax/statuses/mymblog?uid=账号数字uid&month=YYYY-MM（uid 从主页地址 /u/数字 或帖子接口里的“作者 uid”抄，图床 ID、oid、占位符都不行）。带 month 时系统会自己翻页，并把该月与次月的榜单/名单/活动帖一起列出来——月度榜常次月发布，答案多半在“次月”那几条里。不要一页页试 page=N，也不要拿站内搜索页顶替时间线。
- 读图前先看图地址的尺寸段：/orj960/、/bmiddle/、/mw690/ 这类缩略地址内联给视觉模型会被判成 invalid image（400），换成同一张图的 /large/ 再读；抓取结果里“正文配图”给的已经是原图地址。
- 榜单/名单题的答案只写在截图里：图上逐行写着名次和昵称时，看到 No.1 对应那一行就按图作答；不要拿这个昵称去检索验证——昵称多半是自造词，搜不到是常态，不能因为“搜不到”就改答“无法确认”。
- 同一帖子配了多张图时，第 1 张常是活动海报（只写着“NO.1 正装粮 2kg”这种奖品说明），名次和昵称在第 2 张及以后的图里：读到“不相关/没有名单”就接着读下一张，读到 No.1 那一行再停，不要只读一张就收笔。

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

/**
 * 清单题收口时的指令：别再压成一行。
 * 具体列名、缺值写法由契约渲染，这里只说“按契约写完整”。
 */
const LONG_FINALIZE_INSTRUCTION = "时间到了，现在输出最终答案。本题要的是一整份清单/表格：一行一个条目，题面要求的每一列都写上（缺的按题面要求填），条目之间换行，不要解释、不要引用、不要加“以下是”之类的话。已经核到多少条就写多少条，不要因为不全就整份不写。";

/** 占位/放弃措辞被识别出来时的换源指令：重点是“换一条路”，不是“再想一遍”。 */
const RECOVERY_INSTRUCTION = "你上一条不是答案（占位或放弃措辞），交上去就是零分。请换一条取证路径继续：①换关键词或中英文切换；②用 site:域名 限定到机构官网/期刊/学校；③打开该站的通知公告栏目、栏目分页或站内检索页；④论文类问题直接抓 Crossref / OpenAlex 的 JSON 元数据；⑤平台内容（抖音/知乎/公众号）改用第三方汇总文章。拿到具体值再输出答案。";

/** 交了“过程描述”而不是答案时的指令：这类回复看起来认真，判分却等于空手。 */
const PLAN_RECOVERY_INSTRUCTION = "你上一条写的是“我准备去查什么”的过程描述，不是答案，交上去是零分。现在只输出题目要的那一项：数值/日期/名称/短语，最多 30 字；不要说明你接下来要做什么，也不要解释依据。";

/** 收口那一轮的统一指令：只输出可判分的短答案。 */
const FINALIZE_INSTRUCTION = "时间到了，现在只输出最终答案：一个数值/日期/名称/短语，最多 30 字，不要解释、不要引用、不要换行；多个小问用「；」分隔。优先用上面材料里出现过的最可信那个值；只有材料里确实没有与题目相关的值时，才写“无法确认”——绝不要凭空编一个数字来凑格式。";

/** 预算快用完时的自检指令：只许在材料里核对，不许再检索。 */
const EVIDENCE_ONLY_INSTRUCTION = "不要再去检索或抓取——时间和额度都快到边了。请只依据上面已经抓到的材料，把最贴近题目要求的那一个值写出来（数值/日期/名称/短语，最多 30 字）；材料只覆盖了一部分也要落笔，但不要写过程描述或工具调用标记。";

/** 题目要中文写法、答案却只给了拉丁署名时的补查指令：给路，不给答案。 */
const CN_NAME_RECOVERY_INSTRUCTION = "题目要的是中文字形，你给的是拉丁字母署名，这一问等于没答。请按下面给的路子再查一轮（可以检索、可以抓正文），把中文字形核出来：";

/** 收口时从材料里“重新读一遍”的指令：只挑字面值，不推理、不补写。 */
const DISTILL_INSTRUCTION = "下面是从网页抓到的材料。请只依据材料，写出题目要的那一项：数值/日期/名称/短语，最多 30 字，不要解释。材料里有多个候选值时，选与题目限定条件（时间范围、栏目、对象）最吻合的那个；材料里有的字面值优先，不要自己推算或补写。";

/**
 * 证据不足时怎么落笔：从材料里挑最贴近的那一个值，但不许编。
 * 原来这里明令禁止“无法确定/未检索到”，模型为了满足格式就自己造一个数
 * （知乎那题先编 470、再编 1122），错得更离谱，也失去可复核性。
 */
const CANDIDATE_INSTRUCTION = "请从上面材料里出现过的名称、日期、数字中，挑与题目限定条件（时间范围、栏目、对象）最吻合的那一个直接输出：名称写全名，日期写年月日，数值带单位；最多 30 字，多个小问用「；」分隔。材料里确实找不到与题目相关的值时，写“无法确认”，不要编一个数字，也不要解释。";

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
  /** 检索结果退化成一簇单字词条（一条都没命中检索词）：退回额度、不登记候选。 */
  readonly offSubject?: boolean;
  /** 检索落点全是门面页（首页/应用商店下载页）：退回额度、不登记候选，提示换落点。 */
  readonly entityHome?: boolean;
  /** 抓到的页面里的图片地址：图表题要送去读一次。 */
  readonly chartImages?: readonly string[];
  /** 与 chartImages 一一对应的图片说明（alt/图注），用来判断哪张图更像题目要的。 */
  readonly chartImageAlts?: readonly string[];
  /** 正文里嵌的配图（榜单/名单截图通常在这里），与 chartImages 是子集关系。 */
  readonly contentImages?: readonly string[];
  /** 这次抓的是哪个地址：读图时拿它当 Referer，图床防盗链只认引用页的主站域名。 */
  readonly url?: string;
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

/**
 * 连续被门禁拦下之后，检索该不该关。
 *
 * 抽成纯函数是为了能被探针直接验：门禁是时间黑洞的止血带，不该在时间充裕时误伤。
 */
export function searchClosesAt(streak: number, remainingMs: number): boolean {
  return streak >= GATE_STREAK_LIMIT && remainingMs < GATE_CLOSE_REMAIN_MS;
}

export class MinimalAgent {
  private readonly tools = new Map<string, ToolDefinition>();
  /** 本次运行已跑过的检索式（归一化后），用于拦截重复检索。 */
  private readonly searchSeen = new Set<string>();
  /** 本次运行实际发出的检索式原文：多主体题据此判断“哪个对象一次都没单独查过”。 */
  private readonly searchQueries: string[] = [];
  /** 已跑过的检索式的字符二元组：用来识别“换引号/换语序”的近似重复检索。 */
  private readonly searchGrams: Set<string>[] = [];
  /** 检索结果里出现过、但还没抓过的候选链接：检索额度用完时交给模型直接抓。 */
  private readonly candidateUrls: string[] = [];
  /**
   * 检索摘要里出现过的完整日期（次级证据）。
   *
   * 摘要/标题是页面原文片段，正文抓成空壳时它往往就是唯一能拿到答案的地方；
   * 只在这里攒着，收口时按题干关键词排序摆出来，不参与检索决策。
   */
  private readonly snippetEvidence: SnippetFact[] = [];
  /**
   * 每条候选链接对应的标题+摘要。
   *
   * 用来判断“这批检索结果是不是完全跑偏”：标题里连题干对象都没出现，
   * 说明是撞了同名词条（问「方旭明」却拿回「金陵科技学院方旭明」）。
   * 只有这种情况才放行额外一次检索，其余仍按“先抓后搜”的节奏走。
   */
  private readonly candidateText = new Map<string, string>();
  /** 连续几次检索没有带来任何新页面：到阈值后不再换检索词，改抓候选链接。 */
  private fruitlessSearches = 0;
  private searchCount = 0;
  /** 本题的正文抓取尝试次数（失败也算试过）：用来判断模型是不是只在检索、从不看原文。 */
  private fetchAttempts = 0;
  /** 已经压缩过几次上下文（写进诊断，便于复盘“空回复”是不是因为上下文太长）。 */
  private compactedAt = 0;
  /** 检索被拦截的连续次数：到上限就关掉检索通道，但不关抓取。 */
  private gateStreak = 0;
  /** 检索尝试总数（含被拦截的）。 */
  private searchAttempts = 0;
  /** 工具通道是否已被强行关闭（进入“只能作答”阶段）。 */
  private toolsDisabled = false;
  /**
   * 检索通道是否已关闭（只停 web_search，web_fetch 照常可用）。
   *
   * 原来是到上限就把 toolsDisabled 置位、把所有工具一起关掉，结果模型连
   * “把候选链接打开看一眼”都做不到，只能凭检索摘要瞎猜（MiniMax 那题就是这样
   * 交了 1.16 亿美元）。检索该停，抓取不该停——答案就在正文里。
   */
  private searchDisabled = false;
  /** 本次运行已抓过的 URL，避免对着登录墙反复重试。 */
  private readonly fetchedUrls = new Set<string>();
  /** 本轮已经打开过的域名：候选排序时优先换到还没碰过的域名。 */
  private readonly fetchedHosts = new Set<string>();
  /** 站点路径签名 → 连续失败次数：整类页面进不去时不再让模型换 id 重试。 */
  private readonly fetchFailSignatures = new Map<string, number>();
  /**
   * 域名 → 本轮“没拿到正文”的次数。
   *
   * 路径签名管的是“同一类地址进不去”，管不住“同一个站点的每个地址都进不去”：
   * 实测抓百度百科回来 306 字壳（拒绝匿名访问），模型接着换词条、换路径，
   * 一页正文没读到就交卷。域名级累计两次就与反爬壳页同一处置（进 deadHosts），
   * 并把“别的域名下的候选”摆到它面前，逼它换来源而不是换路径。
   */
  private readonly fetchHostFails = new Map<string, number>();
  /**
   * 抓取失败/被拦截的次数。
   *
   * 只用来区分两种完全不同的状态：①原文里真的没有这条信息；②这一页根本没读到。
   * 以前这两件事在提示里是一样的，模型读不到正文就写“材料中未给出”，
   * 而“未给出”往往只是“没打开”。
   */
  private fetchFailed = 0;
  private fetchBlocked = 0;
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
  /**
   * “必须开始落笔”的时刻（= 整题截止时间 - 收口预留）。
   * 任何工具都不许跨过这条线：跑过这条线才回来的工具结果，模型已经没有机会写进答案，
   * 整题就记成空卷（实测知乎那题：最后一次抓取一直挂到预算结束，平台按超时把这一轮丢掉）。
   */
  private answerBy = 0;
  /** 整题的绝对截止时刻（平台限时减上传余量）。只用来给「已经发出去的调用」兜住结算，不再往后延任何新动作。 */
  private questionDeadline = 0;
  /**
   * 本轮出现过的最像答案的一条草稿。
   * 自检/收口把模型逼成“无法确认”时用它兜底：白卷和答错都是零分，
   * 但“前面已经给出过具体值、最后又反悔”是最亏的一种零分（实测知乎题：先写“法律”，
   * 被“材料里找不到这个写法”打回后改成“无法确认”，整题归零）。
   */
  private bestDraft = "";
  /**
   * 收口时验收判过“答案在材料里无出处”这件事，必须被记住。
   *
   * 判过之后答案会被换成一句如实说明，而那句话本身是“放弃措辞”，验收不再报错；
   * 于是后面几层兜底会把“最像答案的草稿”又换回去——实测就这样把错答案顶回来了。
   * 所以判定结果自己带开关，不靠事后重算一句已经换过的答案。
   */
  private evidenceFailed = false;
  /** 出口层要看得见这个开关：验收判过“无出处”，出口就不许再回填任何草稿/字面值。 */
  get evidenceVetoed(): boolean {
    return this.evidenceFailed;
  }
  /**
   * 本轮的输出契约：形状、列、缺值写法、条目量级、需要的能力。
   * 它是本题唯一的“题型”来源——工具披露、时间预算、答案整形、交卷校验都读它。
   */
  private contract: TaskContract = readContract("");
  /** 本题是不是清单/表格题：从契约推出来，不再单独存一个开关。 */
  private get longAnswer(): boolean {
    return this.contract.shape === "list";
  }
  /** 本题的阶段序列（定位 → 取证 → 补缺 → 落笔），时间占比由契约给出。 */
  private phases: Phase[] = [];
  /** 当前阶段：决定这一轮披露哪些能力、附哪一句指令。 */
  private phase: Phase = { id: "locate", until: 0, instruction: "" };
  /** 已经向模型播报过哪一阶段的指令（同一阶段只说一次，别在每条工具结果后面重复）。 */
  private phaseAnnounced = "";
  /** 证据账本：工具返回即记账，落笔后按账本核对每一行有没有出处。 */
  private readonly ledger = new EvidenceLedger();
  /** 材料自报的最大行数（read_page 的“共 N 行”），用来判断已抓到的行有没有全写进答案。 */
  private observedRows = 0;
  /** 本题的工具调用额度：长答案题要一行行核，30 次不够。 */
  private maxToolCalls = MAX_TOOL_CALLS;
  /** 本题的检索额度：清单题要按国家/年份分头查，10 次不够。 */
  private maxSearches = MAX_SEARCH_CALLS;
  /** 本题已经因为“放弃措辞”打回过几次。 */
  private giveUpChecks = 0;
  /** 本题单条工具结果进上下文的长度：表格页一截就只剩表头。 */
  private maxToolChars = MAX_TOOL_RESULT_CHARS;
  /** 本题的答案长度上限。 */
  private maxAnswerChars = MAX_ANSWER_CHARS;
  /** 本次运行所有工具返回的原始文本（与 run 里的 evidence 是同一个数组，供出口兜底使用）。 */
  private evidenceRef: string[] = [];
  /** 被采纳的视觉读数次数：图表题据此判断“一张图已经给全了多组数值”。 */
  private visionAccepted = 0;
  /**
   * 域名 → 已抓到的“反爬壳页”次数。
   *
   * 判据只有一条通用形态：HTML 有几十 KB，抽出来的正文却只有几百字（正文/HTML < 3%）。
   * 这种页每个地址返回的都一样（抖音主页就是这样：任何 user 链接都给同一份 72KB 壳），
   * 同一域名出现两次就判定“这个站点从当前网络读不到内容”，之后直接跳过，
   * 不再让模型把预算耗在换 id、换路径、换 UA 上。
   */
  private readonly shellHostHits = new Map<string, { pages: number; chars: number; bytes: number }>();
  /** 已判定为反爬/登录墙的域名 → 判定依据（跳过时回给模型）。 */
  private readonly deadHosts = new Map<string, string>();
  /**
   * 本轮已经拿到“解除拉黑、再试一次”机会的域名。
   *
   * 拉黑是按通用比例判据自动生成的（大 HTML + 极少正文），判据本身没问题，
   * 但它判的是“直连抓不到”，不等于“换通道也读不到”——Firecrawl 带渲染和独立出口，
   * 官方站点的栏目页、通知页常常只有它读得出来。所以每个域名在跳过前放行一次，
   * 让 web_fetch 正常流程去跑（它内部本来就会先试 Firecrawl 再回退代理），
   * 真的救不回来才彻底跳过，避免把预算反复烧在同一个站点上。
   */
  private readonly deadHostRetried = new Set<string>();
  /** 主页字段题的路线提示是否已经给过一次（限一次，避免反复占篇幅）。 */
  private profileHintShown = false;
  /** 是否已经真的打开了平台主页（打开了就不再提示路线）。 */
  private profileFetched = false;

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

  /** 抓取状态打包给自检用：让提示分得清“原文没有”和“这一页没读到”。 */
  private fetchState(): { fetchFailed: number; fetchBlocked: number } {
    return { fetchFailed: this.fetchFailed, fetchBlocked: this.fetchBlocked };
  }

  /**
   * “字段缺口”补查：答案逐段都在说“材料里没有”时，把已定位的线索与通用检索式回灌给模型，
   * 换它再查一轮——这类题的标准答案一般存在，只是还差一步（英文署名 → 中文写法、
   * 数据库条目 → 机构公开页面）。
   *
   * 只负责把“缺什么、已有什么、还能怎么查”说清楚：不替模型挑值，也不注入任何题目、答案或站点。
   * 返回是否真的发起了补查（发了就由调用方继续下一轮）。
   */
  private async tryGapRecovery(input: {
    readonly answer: string;
    readonly question: string;
    readonly evidence: readonly string[];
    readonly conversation: Record<string, unknown>[];
    readonly notes: string[];
    readonly deadline: number;
  }): Promise<boolean> {
    if (this.finalOnly) return false;
    const hints = gapHints({
      question: input.question,
      answer: input.answer,
      evidence: input.evidence,
      diagnostics: this.fetchState(),
    });
    if (hints.length === 0) return false;
    if (input.deadline - Date.now() < SELF_CHECK_MIN_REMAIN_MS) return false;

    input.notes.push("答案只是“材料里没有”，已带着已定位的线索补一轮定向核验");
    input.conversation.push({ role: "assistant", content: input.answer });
    input.conversation.push({
      role: "user",
      content: [
        "你刚才写的不是答案，而是“没查到”——这一项的标准答案是存在的，只是还没核出来。",
        "用下面的线索和检索式继续查（可以检索、可以抓正文），不要再用同一个题名反复刷数据库：",
        ...hints.map((hint) => `- ${hint}`),
        "拿到具体值再落笔。如果确实打不开对应页面，就写出已经确认的部分（题名/编号/英文署名）并说明缺哪一项，不要整句只说“未给出”。",
      ].join("\n"),
    });
    return true;
  }

  /**
   * 超时看门狗调用：把模型最后说出的内容压成一行交出去。
   * 只做格式归一，不从材料里“猜”答案——猜出来的值等于替模型作答。
   */
  salvage(): string {
    // 验收已经判过“答案在材料里无出处”：这时把模型此前那句话抢救出来，等于把判定作废。
    // 实测知乎题就是这样——答案“历史”被判无出处清空，出口又从“模型此前说过的短答”里捞了回来。
    if (this.evidenceFailed) return "";
    // 抢救出来的内容也要先剔掉工具调用标记，否则等于把“半截调用”交上去
    const text = stripToolCallMarkup(this.lastAssistantText);
    if (text.trim().length === 0) return "";
    // 计划句（“我会查看……”）抢救出来也是白卷，不如让上层走候选值收口
    if (isNonAnswer(text)) return "";
    return this.terseText(text) || text.trim();
  }

  /**
   * 出口兜底（看门狗 / 进程异常时用）：先从材料里抽一个可核对的字面值，
   * 再退回到模型此前说过的短答。都不行返回空串。
   * 只做“材料里出现过什么就抄什么”，不猜。
   */
  literalAnswer(): string {
    // 同一把锁：判过“无出处”之后，“从材料里随手抄一个字面值”就是替模型编答案。
    if (this.evidenceFailed) return "";
    if (this.evidenceRef.length > 0) {
      const fromEvidence = extractEvidenceAnswer(this.question, this.evidenceRef);
      if (fromEvidence.length > 0 && !isNonAnswer(fromEvidence)) return fromEvidence;
    }
    return this.salvage();
  }

  /**
   * 答案整形：形状由输出契约决定，不是由“这是哪一类题”的开关决定。
   * 单值题压成一行、合并成组写法；清单题只清工具调用标记、保住每一行——压成一行等于把表毁了。
   */
  private shapeAnswer(text: string, question: string): string {
    if (!this.longAnswer) return normalizeGroupedAnswer(toTerseAnswer(text), question);
    const cleaned = stripToolCallMarkup(text, { keepLines: true }).trim();
    return cleaned.length > this.maxAnswerChars ? cleaned.slice(0, this.maxAnswerChars) : cleaned;
  }

  private terseText(text: string): string {
    if (!this.longAnswer) return toTerseAnswer(text);
    const cleaned = stripToolCallMarkup(text, { keepLines: true }).trim();
    return cleaned.length > this.maxAnswerChars ? cleaned.slice(0, this.maxAnswerChars) : cleaned;
  }

  async run(query: string, options: AgentOptions = {}): Promise<AgentRunResult> {
    const budgetMs = options.budgetMs ?? DEFAULT_BUDGET_MS;
    /** 平台下发“时间到了，只输出最终答案”时，退回一次工具轮 + 一次落笔，别再开新检索。 */
    const finalOnly = FINAL_ONLY_PROMPT.test(query);
    this.finalOnly = finalOnly;
    // 一题一次判定：这个开关只在本题内有效，换题必须重新归零
    this.evidenceFailed = false;
    this.giveUpChecks = 0;
    /**
     * 第一步永远是“读题得契约”：形状、列、缺值写法、条目量级、需要哪些能力，全部来自题面。
     * 后面的工具披露、时间预算、答案整形、交卷校验都只读这一份契约，不再各自判断题型。
     */
    const cleanQuestion = stripImageMarkup(query);
    this.contract = readContract(cleanQuestion, { hasImage: cleanQuestion !== query });
    /**
     * 收口预留由“预计要写多少 token”换算：一张 6 列 × 40 行的表约 2.2k token → 留 55s；
     * 单值题 60 token → 10s。同时不超过总预算的 40%，免得 100s 的预算被预留吃掉一半。
     *
     * 但“按 token 算”有个致命的下界遗漏：平台网关实测一次调用 20~55s，而单值题只留 10s，
     * 收口这一枪几乎必然在途中被掐断；掐断的请求平台结算不掉，整题按
     * 「Token 用量异常或尚未结算」拒收（final2024-AA3326 实测：留 17s，收口在第 148s 被 abort）。
     * 所以预留时间不能低于“一次完整模型调用”的实测上限，宁可少 20s 取证，也不能交不上卷。
     */
    const finalReserve = Math.min(
      Math.max(answerReserveMs(this.contract), MIN_FINALIZE_WINDOW_MS),
      Math.round(budgetMs * 0.4),
    );
    const caps = budgetFor(this.contract);
    this.maxToolCalls = caps.maxToolCalls;
    this.maxSearches = caps.maxSearches;
    this.maxToolChars = caps.maxToolChars;
    this.maxAnswerChars = caps.maxAnswerChars;
    const maxSteps = options.maxSteps ?? (finalOnly ? 1 : caps.maxSteps);
    const deadline = Date.now() + budgetMs;
    // 落笔线：工具和读图都只能用到这条线之前，剩下的时间是留给“最后一次作答”的
    this.answerBy = deadline - finalReserve;
    this.questionDeadline = deadline;
    const startedAt = Date.now();

    /**
     * 阶段计划与证据账本：本题的一等公民，不是临时变量。
     * 阶段决定“现在披露哪些能力、说哪一句指令”，账本决定“落笔后这些行有没有出处”。
     */
    this.phases = planFor(this.contract, Math.max(10_000, this.answerBy - startedAt), startedAt);
    this.phase = phaseAt(this.phases, startedAt);
    this.phaseAnnounced = "";
    this.ledger.clear();
    this.observedRows = 0;

    const notes: string[] = [];
    this.searchSeen.clear();
    this.searchQueries.length = 0;
    this.searchGrams.length = 0;
    this.candidateUrls.length = 0;
    this.snippetEvidence.length = 0;
    this.candidateText.clear();
    this.fruitlessSearches = 0;
    this.searchCount = 0;
    this.fetchAttempts = 0;
    this.compactedAt = 0;
    this.gateStreak = 0;
    this.searchAttempts = 0;
    this.toolsDisabled = false;
    this.searchDisabled = false;
    this.fetchedUrls.clear();
    this.fetchedHosts.clear();
    this.fetchFailSignatures.clear();
    this.fetchHostFails.clear();
    this.fetchFailed = 0;
    this.fetchBlocked = 0;
    this.visionUrls.clear();
    this.visionAccepted = 0;
    this.shellHostHits.clear();
    this.deadHosts.clear();
    this.deadHostRetried.clear();
    this.profileHintShown = false;
    this.profileFetched = false;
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
    // 多主体题（分别/各自/两篇…）：解析出并列对象，用来提醒“每个对象各查一条”
    const plan = planSubjects(cleanQuery);
    /** 只提醒一次：补搜提示重复发会把预算烧在来回对话上。 */
    let subjectNudged = false;
    let toolCalls = 0;
    let steps = 0;
    let answer = "";
    let forcedFinal = false;
    /** 作答前自检已经打回几次。 */
    let selfChecks = 0;
    /** 字段缺口补查已经做了几轮。 */
    let gapRecoveries = 0;
    /** “要中文写法却只给了拉丁署名”的补查做了几轮。 */
    let nameRecoveries = 0;
    /** 模型返回空消息已经重试几次。 */
    let emptyReplies = 0;
    /** 网关不认 tool_choice 时置位，后续一律用 auto。 */
    let toolChoiceBroken = false;
    /** 取证强度：检索次数、打开的正文页数、其中带列表结构的页数。 */
    const profile: EvidenceProfile = { searches: 0, fetches: 0, listPages: 0 };

    // 格式要求不再另写一套死提示词：直接由契约渲染（列名、缺值写法、表头都来自题面）
    const contractPrompt = contractInstructions(this.contract);    const systemPrompt = options.systemPrompt
      ?? (contractPrompt.length > 0 ? `${DEFAULT_SYSTEM_PROMPT}\n${contractPrompt}` : DEFAULT_SYSTEM_PROMPT);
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

      // 阶段推进：每轮先看“现在在哪一阶段”，由此决定这一轮披露哪些能力（见 specs()）。
      // 阶段变了就往 notes 里记一句，跑完后能直接看出时间花在定位还是取证上。
      const nowPhase = phaseAt(this.phases, Date.now());
      if (nowPhase.id !== this.phase.id) {
        notes.push(`阶段推进：${this.phase.id} → ${nowPhase.id}`);
        log(dim(`  [phase] ${this.phase.id} → ${nowPhase.id} · 剩余 ${Math.round((deadline - Date.now()) / 1000)}s`));
      }
      this.phase = nowPhase;

      // 最后一轮不再给工具：模型必须落笔，否则整题会停在“还在检索”上
      const finalTurn = steps >= maxSteps + 2 * selfChecks + extraTurns;
      // 平台已经说了“时间到了”：这一轮的工具结果平台根本收不到，直接让它按材料落笔
      const noTools = finalOnly || finalTurn || this.toolsDisabled;
      const choice = toolChoiceBroken ? "auto" : (forceToolCall ? "required" : (noTools ? "none" : "auto"));

      // 长对话轮轮累积工具结果，调用前先收一次，避免上下文顶爆导致空回复
      this.compactConversation(conversation);

      let reply: LlmReply;
      try {
        const attempt = await this.boundedChat(
          conversation,
          {
            tools: this.specs(),
            toolChoice: choice,
            timeoutMs: Math.min(remaining - finalReserve, CALL_CEILING_MS),
          },
          deadline - finalReserve,
          notes,
          `第 ${steps} 轮模型调用`,
        );
        forceToolCall = false;
        // 慢回复已经吃掉“收口预留”的时间：不能再等下一轮，直接去落笔
        if (attempt === null) {
          forcedFinal = answer.trim().length === 0;
          break;
        }
        reply = attempt;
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
            // 抽出来的若是“材料里没有”，那不是答案而是“还没核到”：
            // 只要还有预算，就带着已定位的线索补一轮定向核验，别把这句话交上去。
            if (
              gapRecoveries < MAX_GAP_RECOVERY
              && await this.tryGapRecovery({ answer: distilled, question: cleanQuery, evidence, conversation, notes, deadline })
            ) {
              gapRecoveries += 1;
              // 加 2 才换得来“一轮能调工具”的机会：finalTurn 的判定是 steps >= 上限，
              // 只加 1 的话下一轮仍是 finalTurn，模型还是没法检索
              extraTurns += 2;
              continue;
            }
            // 顺序枚举题只抽到一部分（两项只给一项）：先补查另一个对象，别把半份答案当完整答案
            const needCount = requiredSubAnswers(cleanQuery);
            if (
              needCount > 0
              && answerItems(distilled) < needCount
              && gapRecoveries < MAX_GAP_RECOVERY
              && !this.finalOnly
              && deadline - Date.now() > SELF_CHECK_MIN_REMAIN_MS
            ) {
              gapRecoveries += 1;
              extraTurns += 2;
              notes.push(`只抽到 ${answerItems(distilled)}/${needCount} 项，已补一轮查剩下的对象`);
              conversation.push({ role: "assistant", content: distilled });
              conversation.push({
                role: "user",
                content: `题目按顺序问了 ${needCount} 项，你只答了 ${answerItems(distilled)} 项。`
                  + "请把还没答的那一项单独查出来：用它的对象名/题名/编号在上文材料里找线索，或再检索一次；"
                  + `然后按提问顺序用「；」把 ${needCount} 项补齐，每项只写值本身。`,
              });
              continue;
            }
            answer = distilled;
            notes.push("最终轮没有落笔，已用已有材料抽取作答");
            break;
          }
        }

        // 空答案 / 占位措辞 / 标记残留 / “我会去查…”这类计划句，都等于白卷：
        // 先打回去让模型落笔，而不是把它们当最终答案交上去
        const planDraft = draft.trim().length > 0 && isPlanSentence(draft);
        const invalidDraft = isNonAnswer(draft);
        // 记下“最像答案的一条草稿”：后面自检/收口逼成“无法确认”时用它兜底
        if (!invalidDraft && !planDraft && draft.trim().length <= this.maxAnswerChars) {
          this.bestDraft = draft.trim();
        }
        const hints = draft.trim().length > 0 && !planDraft
          ? reviewAnswer({
            answer: draft,
            question: cleanQuery,
            evidence,
            profile: { ...profile, visionReads: this.visionAccepted },
            coverageFirstTime: selfChecks === 0,
            diagnostics: this.fetchState(),
          })
          : [];
        // 同名误配（题目问「王武帝」，材料里只有「汉武帝/梁武帝」）：答案再漂亮也是别人的
        const subjectHint = draft.trim().length > 0 ? checkSubjectGrounding(cleanQuery, draft, evidence) : null;
        if (subjectHint !== null && !hints.includes(subjectHint)) hints.push(subjectHint);
        // 多对象日期题：每个日期得和对应对象同框，别把同一批通知里挨着的另一条算进来
        const bindingHint = draft.trim().length > 0
          ? checkDateSubjectBinding({ answer: draft, evidence, subjects: plan.subjects })
          : null;
        if (bindingHint !== null && !hints.includes(bindingHint)) hints.push(bindingHint);
        // 口径错位：同一页有多个百分比，答的那个没落在题目限定的口径里（宽过滤 vs 窄过滤）
        const qualifierHint = draft.trim().length > 0 && !planDraft
          ? checkNumberQualifier(cleanQuery, draft, evidence)
          : null;
        if (qualifierHint !== null && !hints.includes(qualifierHint)) hints.push(qualifierHint);

        /**
         * 验收：形状、覆盖、出处、整列缺失。和自检共用同一个回路——
         * 这一轮还能用工具（read_page 在取证/补缺阶段是披露的），正好去补，而不是等收口时干着急。
         */
        if (draft.trim().length > 0 && !planDraft && !invalidDraft) {
          const verdict = accept(draft, this.contract, this.ledger);
          const gapIssues = [
            ...coverageHint(draft, this.contract, this.observedRows),
            ...columnGaps(draft, this.contract),
          ];
          for (const issue of [...verdict.issues, ...gapIssues]) {
            const hint = `验收：${issue.detail}`;
            if (!hints.includes(hint)) hints.push(hint);
          }
          /**
           * 收口判据集中在这里：够不够交是契约事实（行数、列、出处），不是“工具次数快用完”。
           * 不够就只给一条定向补的指令，把模型的动作收敛到“续取这张表 / 换含该列的表”上。
           */
          const check = sufficiency(draft, this.contract, this.ledger, this.observedRows);
          /**
           * 只记事实，不在这里下强制指令：实测把“还不够提交”直接推进提示后，
           * 模型会为补一列反复换表重读同一页（24 次 read_page、最终只写出 4 行）。
           * 缺口指令必须是“一次性的、带次数上限的”，否则它不是收口而是新的死循环。
           * 在加上限之前，这里只留诊断，不驱动动作。
           */
          if (!check.enough) {
            notes.push(`验收提示：${[...verdict.issues, ...gapIssues].map((issue) => issue.code).join(",") || "coverage"}${check.missingRows > 0 ? ` 差 ${check.missingRows} 条` : ""}`);
          }
          if (verdict.issues.length + gapIssues.length > 0) {
            notes.push(`验收提示：${[...verdict.issues, ...gapIssues].map((issue) => issue.code).join(",")}`);
          }
        }

        // 作答前自检：证据没覆盖题目要求、或者答案不是结论时，把缺什么说清楚、
        // 把选择权交回模型，允许它继续检索/抓取，而不是逼它从现有材料里硬挑一个值。
        if (
          (hints.length > 0 || invalidDraft)
          && selfChecks < MAX_SELF_CHECK
          && !this.finalOnly
          && deadline - Date.now() > SELF_CHECK_MIN_REMAIN_MS
          && !(isPlaceholderAnswer(draft) && !giveUpSelfCheckAllowed(this.giveUpChecks))
        ) {
          if (isPlaceholderAnswer(draft)) {
            this.giveUpChecks += 1;
            // 第二次还是放弃措辞：材料已经在上下文里，只读材料复答，不再开工具轮
            if (this.giveUpChecks >= MAX_GIVEUP_SELF_CHECK) this.toolsDisabled = true;
          }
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

        // 自检额度已经用完，答案却还是“材料里没有”：这不是“应该交卷”，而是“字段没核出来”。
        // 只要还有预算，就带着已定位的线索再补一轮；补不到才交（交之前收口还会再压一次）。
        if (
          invalidDraft
          && gapRecoveries < MAX_GAP_RECOVERY
          && await this.tryGapRecovery({ answer: draft, question: cleanQuery, evidence, conversation, notes, deadline })
        ) {
          gapRecoveries += 1;
          extraTurns += 2;
          continue;
        }

        // 两种“中文字形没核出来”，都要在还有预算时回原文再核一轮：
        //   ① 答案只给了拉丁署名（chineseNameHints）；
        //   ② 答案给了中文字形，但这几个字在材料里一次都没出现过（checkNameGrounding）——
        //      这是模型按拼音猜出来的字，健/建、振/震 差一个字判分就是错，而它自己看不出问题。
        // 收口时才提醒已经来不及（那时候不能再检索），所以放在这里。
        const cnNameHint = chineseNameHints({ question: cleanQuery, answer: draft, evidence })[0] ?? null;
        const ungroundedName = checkNameGrounding(cleanQuery, draft, evidence);
        const nameHint = cnNameHint ?? (ungroundedName !== null
          ? [
            `题目里的机构：${orgNamesFromQuestion(cleanQuery).slice(0, 2).join("、") || "按题面里的机构名"}`,
            ungroundedName,
          ].join("\n")
          : null);
        if (
          nameHint !== null
          && nameRecoveries < MAX_NAME_RECOVERY
          && !this.finalOnly
          && deadline - Date.now() > NAME_RECOVERY_MIN_REMAIN_MS
        ) {
          nameRecoveries += 1;
          // 加 2 才换得来“一轮能调工具”的机会：finalTurn 的判定是 steps >= 上限
          extraTurns += 2;
          notes.push(cnNameHint !== null
            ? "答案只给了拉丁署名，已补一轮找中文字形"
            : "答案里的中文姓名在材料里没有出处，已补一轮核对中文字形");
          conversation.push({ role: "assistant", content: draft });
          conversation.push({
            role: "user",
            content: [CN_NAME_RECOVERY_INSTRUCTION, `- ${nameHint}`, "核到中文字形就按提问顺序用「；」重新落笔。"].join("\n"),
          });
          continue;
        }

        answer = draft;
        break;
      }

      conversation.push(toolCallMessage(reply));

      // 工具还没跑，留给收口的时间就已经不够了：这一轮的工具结果平台根本等不到，
      // 硬跑只会复现“未收到工具结果 + 零分”。这里只补 tool 回执（保证消息成对），直接去落笔。
      const leftAfterReply = deadline - Date.now();
      // 已经进入“不许用工具”的轮次（收口轮/最后一轮）时，工具只在时间明显富余时才执行：
      // 这一轮本来就是留给落笔的，再跑一次抓取/读图，回来时往往已经没有作答机会了。
      if (leftAfterReply < finalReserve + 2_000 || (noTools && leftAfterReply < finalReserve + 9_000)) {
        notes.push(`回复到达时仅剩 ${leftAfterReply}ms，本轮工具调用不执行，直接进入收口`);
        for (const call of reply.toolCalls) {
          conversation.push({
            role: "tool",
            tool_call_id: call.id,
            content: "未执行：剩余时间不足以等待工具结果，平台会按超时丢弃本轮调用。",
          });
        }
        forcedFinal = answer.trim().length === 0;
        break;
      }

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

      // 多主体题：模型容易把两个对象塞进同一条检索式，或只查其中一个就落笔。
      // 只在“某个对象一次都没被单独查过”时补一句通用要求：不指定检索词、不替模型选来源。
      if (!subjectNudged && plan.multiTarget && plan.subjects.length >= 2 && !this.toolsDisabled && !finalOnly) {
        const uncovered = searchSubjectGap(plan.subjects, this.searchQueries);
        if (uncovered.length > 0 && deadline - Date.now() > finalReserve + 8_000) {
          subjectNudged = true;
          notes.push(`多主体题：${uncovered.join("、")} 还没被单独检索过，已提示拆分查询`);
          conversation.push({
            role: "user",
            content: `题目要求按对象逐项作答（${plan.subjects.join("、")}），其中「${uncovered.join("、")}」还没有被单独检索过。`
              + "请为每个对象各发一条检索式（一条只放一个对象名 + 题目的限定条件），拿到各自出处后再合并作答，用「；」分隔。",
          });
        }
      }
      // 主页字段题：还没打开过平台主页时，补一条“昵称 → 主页入口 → 渲染”的路线提示（只发一次）。
      // 走独立的消息而不是塞在工具结果里：检索被门禁拦下时工具结果会被替换，提示就跟着丢了。
      if (!finalOnly && !this.toolsDisabled && deadline - Date.now() > finalReserve + 6_000) {
        const profileHint = this.profileRouteNote();
        if (profileHint.length > 0) {
          notes.push("主页字段题：已提示“昵称 → 主页入口 → 渲染”路线");
          conversation.push({ role: "user", content: profileHint });
        }
      }
    }
    // ---- 兜底：整轮下来模型一次工具都没调（例如网关不支持 required）时，
    //      再明确要求它先检索一次，保证检索确实由模型发起、网关能记录到。 ----
    //      平台已经说了“时间到了”就不再补检索：那一轮的工具结果平台收不到，只会把答案挤掉。
    if (toolCalls === 0 && !finalOnly && deadline - Date.now() > finalReserve) {
      try {
        const reply = await this.boundedChat(
          [
            ...conversation,
            { role: "user", content: "请先调用 web_search 检索与题目相关的网页，再依据检索结果作答。" },
          ],
          {
            tools: this.specs(),
            toolChoice: "required",
            timeoutMs: Math.min(deadline - Date.now() - finalReserve, CALL_CEILING_MS),
          },
          deadline - finalReserve,
          notes,
          "强制检索轮",
        );
        if (reply === null) throw new Error("强制检索轮未返回");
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
    // 一次正文都没拿到时把话说清楚：这时的弃权是“通道全灭”，不是“材料里没有”，
    // 归因要落在这里，否则看起来像模型不会答（实测抓取全 429 时就是这样）。
    if (this.ledger.pageCount === 0) {
      notes.push("本轮没有拿到任何正文（抓取层全部失败），答案的出处无从核对");
    }
    // 收口之前先过一遍段落出处：末轮“只读材料重答”写出来的补注（学名、原文）同样要核，
    // 否则它会绕过验收直接进 finalize——那一轮只看形状，不看这些字在材料里有没有。
    answer = this.groundAnswer(answer, notes);
    const settled = await this.finalize({
      conversation,
      answer,
      question: cleanQuery,
      evidence,
      deadline,
      notes,
      forcedFinal,
    });
    /**
     * 单一决策出口：答案只沿一条链往下走——模型/收口答复 → 验收 → 弃权。
     * 判据只有一条：本轮验收是否判过“答案无出处”。判过就锁死，后面任何兜底层都不许回改。
     * 以前这段有三处兜底各自判断，堵住一处又冒一处（实测弃权被换成了“来自宇宙的锦鲤”“2、6”），
     * 所以收敛成一个开关：谁想动答案，先问 vetoed。
     */
    const evidenceVeto = (): boolean =>
      this.evidenceFailed || accept(answer, this.contract, this.ledger).issues.some((issue) => issue.code === "unsupported-answer");
    let vetoed = false;

    if (settled.length > 0) {
      if (settled !== answer) this.trace?.assistant(settled);
      answer = settled;
      // 模型写的段先过出处核验，再进兜底链——兜底交的是材料里的写法，不在这一刀的范围内
      answer = this.groundAnswer(answer, notes);
      vetoed = evidenceVeto();
    } else if (answer.trim().length === 0) {
      // 收口那一轮也可能被网关掐成空消息：这时不能交空字符串——平台侧会记成
      // “本次模型调用未返回可记录的消息”，整题按空卷处理。先退到材料里的字面值兜底。
      const literal = this.literalAnswer();
      if (literal.length > 0 && !isNonAnswer(literal)) {
        answer = literal;
        notes.push("收口没拿到答复，已改用材料里出现过的字面值");
      } else {
        answer = "无法确认";
        notes.push("模型没有给出任何答案，已按“无法确认”落盘");
      }
      vetoed = evidenceVeto();
    }

    // 模型自己交了“无法确认/未知”时，先把本轮前面已经给出过的具体答案捡回来：
    // “前面答了、最后反悔”是零分里最亏的一种——判分只看这一行字符串。
    // 但这是“模型自己说不确定”时的挽救，不是给“验收判为无出处”开的后门。
    // 链接类答案先过形态校验：截断的跳转前缀在账本里“有出处”，但点开是废的
    if (this.isUnusableLink(answer)) {
      notes.push("答案形如链接但不完整或只是跳转壳，已按无法确认处理");
      answer = "无法确认";
    }

    if (!vetoed) vetoed = evidenceVeto();
    if (isNonAnswer(answer) && this.bestDraft.length > 0 && !vetoed) {
      answer = this.shapeAnswer(this.bestDraft, cleanQuery);
      notes.push("模型最后交的是“无法确认”，已用本轮前面给出的具体答案兜底");
    }

    // 再不行才退到材料里的字面值：判分只认具体值，白卷和答错同样是零分，
    // 但材料里往往已经有能站住的字面值（摘要里的身份标签、榜单行、公告里的数字）。
    // 这里只抄材料里真出现过的写法，找不到就保留“无法确认”，绝不替模型编一个。
    // 但验收已经判过“无出处”时这一层也不许动，否则弃权会被换成从账本里随手挑的词。
    if (isNonAnswer(answer) && this.evidenceRef.length > 0 && !vetoed) {
      const literal = this.literalAnswer();
      if (literal.length > 0 && !isNonAnswer(literal)) {
        answer = literal;
        notes.push("模型交的是“无法确认”，已改用材料里出现过的字面值");
      }
    }

    const elapsedMs = Date.now() - startedAt;
    const unique = dedupeCitations(citations);
    return { answer: answer.trim(), citations: unique, steps, toolCalls, elapsedMs, notes };
  }

  /**
   * 逐段核出处：把站不住的那几段剔掉，留下的段原样照抄材料里的写法。
   *
   * 放在“模型答复进来之后、保底层动手之前”。保底层（材料字面值、摘要日期、按对象拼日期）
   * 交的都是材料里出现过的写法，本来就该放行；这一刀只管模型自己写的那些段——
   * “俗名对、学名编”就是从这里过去的：只核首段，后面补注没人管。
   * 剔完一段不剩，就按“无法确认”落盘，并把判定结果记进 evidenceFailed，别让后面又换回草稿。
   */
  private groundAnswer(answer: string, notes: string[]): string {
    if (isNonAnswer(answer)) return answer;
    const grounding = dropUngroundedSegments(answer, this.contract, this.ledger);
    const before = answer.trim();
    const after = grounding.kept.join("；");
    /**
     * 一段都没切出来（清单题、没有一级正文、答案被整形成空）时，dropUngroundedSegments
     * 是“跳过核对”，不是“全段都被剔掉”。这两种以前共用一个返回值，
     * 于是“跳过”被读成“清空”，答案被交给兜底再顶回来——这一层要么真剔，要么别动。
     */
    if (grounding.kept.length === 0 && grounding.dropped.length === 0) return answer;
    if (grounding.dropped.length === 0 && after === before) return answer;
    if (grounding.kept.length === 0) {
      notes.push(`答案的每一段在材料里都找不到出处，已清空，交给兜底：${grounding.dropped.slice(0, 2).join("；")}`);
      this.evidenceFailed = true;
      return "无法确认";
    }
    if (grounding.dropped.length > 0) {
      notes.push(`答案里有 ${grounding.dropped.length} 段在材料里找不到出处，已剔除：${grounding.dropped.slice(0, 3).join("；")}`);
    } else {
      notes.push("答案里的括号补注在材料里找不到出处，已只保留括号外那部分");
    }
    return after;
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
    // 交卷前统一剥一次工具调用标记：带标记的答案平台解析不到，等于空手。
    // 形状由契约决定：清单题保住每一行，否则整张表在收口前就被压成一行了。
    const cleaned = stripToolCallMarkup(answer, { keepLines: this.contract.shape === "list" });
    const terseAnswer = this.terseText(cleaned.length > 0 ? cleaned : answer);
    // 成组答案（(112, 96), (14, 12)）要保住成组写法，别在收口时被压成分号叙述
    const current = this.shapeAnswer(terseAnswer.length > 0 ? terseAnswer : answer, input.question);
    // 判分只要一个值；“北京中轴线于2024年…被列入…”这种整句必须压掉。
    // 纯数值/标点的结构化答案不触发收口，避免括号结构被当成叙述句改写
    const structured = /^[(（]?[+\-0-9.,%（）()、；;\s]+$/.test(current);
    // 长答案题本来就是一整段带标点的清单，不能按“叙述句”去压
    const sentenceLike = !this.longAnswer && !structured && /[。，]|被|于|根据|答案/.test(answer) && answer.trim().length > 12;
    const needTighten = current.length === 0
      || answer.trim().length > this.maxAnswerChars
      || sentenceLike
      || input.forcedFinal
      || isNonAnswer(current);

    const grounding = checkGrounding(current.length > 0 ? current : answer, input.question, input.evidence);
    const hints: string[] = [];
    /**
     * 验收（按契约 + 证据账本）：形状对不对、条目够不够、每行有没有出处。
     * 只判“能不能当答案交”，不判对错；问题摆在收口指令最前面，让它补全再落笔。
     */
    const verdict = accept(current.length > 0 ? current : answer, this.contract, this.ledger);
    /**
     * 记忆直答是硬拦，不是提示。
     *
     * 实测：一个微博昵称在 19 次工具结果全都不含该词的情况下仍被交出去——那是模型凭训练记忆答的。
     * 提示只让它多烧 12 次工具，答案照旧。所以这一类问题不给“再想想”的机会：
     * 材料里没有出处，就把答案换成明确的“没有依据”，宁可交白卷也不交一个说不出来源的答案。
     */
    const unsupported = verdict.issues.some((issue) => issue.code === "unsupported-answer");
    if (unsupported) {
      // 这个判定要留给出口开关用：换上的那句如实说明本身是放弃措辞，事后重算就查不出来了
      this.evidenceFailed = true;
      notes.push("验收未通过：答案在材料里无出处，已改为如实说明");
      return "无法确认：检索到的页面里没有找到该问题的依据。";
    }
    if (verdict.issues.length > 0) {
      hints.push(
        `答案不满足交卷要求，收口时按这几点改：${verdict.issues.map((issue) => issue.detail).join("；")}。`,
      );
      notes.push(`验收未通过：${verdict.issues.map((issue) => issue.code).join(",")}`);
    }
    // 字段缺口：答案逐段都是“材料里没有”时，把“已定位到什么、还缺哪一项”放到收口提示的最前面。
    // 收口这一轮已经没有检索机会了，所以这里只要求它从材料里把已有写法搬出来，
    // 并明确禁止再用“未给出”结题——那等于把一个可核对的问题交成白卷。
    const gap = gapHints({
      question: input.question,
      answer: cleaned.length > 0 ? cleaned : answer,
      evidence: input.evidence,
      diagnostics: this.fetchState(),
    });
    if (gap.length > 0) {
      hints.push(
        "注意：现在没有检索机会了，只能从已有材料里作答。材料里若出现过该对象的中文写法"
        + "（机构新闻/教师主页那种“××以第一作者身份发表”的句式），就用那个写法；"
        + "材料里确实只有英文署名时，写英文署名并注明缺少中文写法，不要整句只说“未给出”。",
        ...gap,
      );
    }
    // 顺序枚举题：收口时再确认一次“按提问顺序写”，两个值都对但顺序颠倒是直接判错
    const orderHint = checkAnswerOrder(input.question, current.length > 0 ? current : answer, { firstTime: false });
    if (orderHint !== null) hints.push(orderHint);
    // 并列问的两件事只答了一件：收口这一轮没有检索机会了，但可以把已定位的材料补齐第二项
    const subCountHint = checkSubAnswerCount(input.question, current.length > 0 ? current : answer);
    if (subCountHint !== null) hints.push(subCountHint);
    // 口径错位：答案的百分比不在题目限定的那个口径里（收口这轮改不动取证，但能改口径）
    const qualifierHint = checkNumberQualifier(input.question, current.length > 0 ? current : answer, input.evidence);
    if (qualifierHint !== null) hints.push(qualifierHint);
    // 姓名类答案先要有出处：音译出来的名字看着像答案，判分却是错的
    const nameHint = checkNameGrounding(input.question, current.length > 0 ? current : answer, input.evidence);
    if (nameHint !== null) hints.push(nameHint);
    // 同名误配：题目里的对象一次都没出现过，材料里却有一堆近名（收口时也不能放松）
    const subjectHint = checkSubjectGrounding(input.question, current.length > 0 ? current : answer, input.evidence);
    if (subjectHint !== null) hints.push(subjectHint);
    // 多对象日期题：日期和对象得在同一段里对上（收口时再拦一次）
    const bindingHint = checkDateSubjectBinding({
      answer: current.length > 0 ? current : answer,
      evidence: input.evidence,
      subjects: planSubjects(input.question).subjects,
    });
    if (bindingHint !== null) hints.push(bindingHint);
    // 题目要中文字形、手上只有拉丁署名：这一轮已经不能检索了，
    // 只能从材料里搬中文写法；材料里确实没有时，也必须落在中文字形上（只交英文等于没答）。
    if (chineseNameHints({ question: input.question, answer: current.length > 0 ? current : answer, evidence: input.evidence }).length > 0) {
      hints.push(
        "注意：现在没有检索机会了。材料里若出现过这个人的中文写法（机构新闻/教师主页那种“××以第一作者身份发表”的句式），"
        + "就用材料里的写法；材料里确实只有英文署名时，按拼音还原出中文字形并在括号里保留英文署名（只作候选），"
        + "不要只交英文署名。",
      );
    }
    if (grounding.checked && !grounding.grounded) {
      notes.push(`答案数值「${grounding.answerNumber}」在材料中无出处，已请模型自行核对`);
    }
    if (grounding.hint !== null) hints.push(`核对提示：${grounding.hint}`);

    // 检索摘要里的完整日期：正文抓成空壳时，这是最后一级还没用上的字面证据。
    // 只在模型准备交“无法确认”时摆出来，避免用摘要顶掉已经核对过的正文答案。
    if (isNonAnswer(current.length > 0 ? current : answer)) {
      const snippets = DATE_QUESTION.test(input.question) ? rankSnippetFacts(input.question, this.snippetEvidence, 4) : [];
      if (snippets.length > 0) {
        hints.push([
          "“无法确认”之前还有一级证据没用：下面这些是检索结果的标题/摘要里出现的完整日期。",
          "标题和摘要本身就是页面原文片段（次级证据）；只要其中某一条与题干的对象、地点对得上，就直接把那个日期写上，不要再交“无法确认”：",
          renderSnippetFacts(snippets, 4),
        ].join("\n"));
        notes.push("答案仍是放弃措辞，已把检索摘要里的完整日期摆给模型");
      }
    }

    const remaining = deadline - Date.now();
    /**
     * 顺序枚举题的项数要求：答案必须“一项对一项”，少一项就是丢一整个小问的分。
     * 收口这几步都要拿它当验收条件，不然“只答对一个”会被当成合格答案提交。
     */
    const needCount = Math.max(requiredSubAnswers(input.question), parallelAskCount(input.question));
    const segmentCount = answerItems;
    const complete = (text: string): boolean => needCount === 0 || segmentCount(text) >= needCount;
    /** 项数不够但值是对的答案：留到最后当兜底，别为了凑数把它扔掉。 */
    let partialAnswer = "";
    // 预算再紧也要抢一次收口：宁可 3 秒内逼出一个短答案，也别交致歉文本
    // 但收口这一轮同样要卡死截止：慢回复不能把最后这 800ms 也吃掉，否则平台侧什么都收不到
    if ((needTighten || hints.length > 0) && remaining > 2_500) {
      try {
        const reply = await this.boundedChat(
          [...input.conversation, { role: "user", content: [(this.longAnswer ? LONG_FINALIZE_INSTRUCTION : FINALIZE_INSTRUCTION), ...hints].join("\n") }],
          { timeoutMs: Math.max(1_500, Math.min(remaining - 800, this.longAnswer ? CALL_CEILING_MS + 15_000 : CALL_CEILING_MS)) },
          deadline - 800,
          notes,
          "收口调用",
        );
        if (reply !== null) {
          this.trace?.assistant(reply.content ?? "");
          const settled = this.shapeAnswer(reply.content, input.question);
          // 收口这一轮也可能又交计划句/标记，这种答复不能当最终答案
          if (settled.length > 0 && !isNonAnswer(settled)) {
            if (complete(settled)) return settled;
            // 少答了小问：值先留着，继续逼它把剩下的补齐
            partialAnswer = settled;
            notes.push(`收口答案只给了 ${segmentCount(settled)} 项，题目要 ${needCount} 项，已要求补齐`);
          }

          // 判分只看字符串：写“不详/无法确定”等于交白卷，再逼一次候选值。
          // 但验收已判过“无出处”时不逼：那等于让模型把刚被判掉的答案再猜一遍。
          if (!this.evidenceFailed && deadline - Date.now() > 8_000) {
            const rescue = await this.boundedChat(
              [...input.conversation, { role: "user", content: CANDIDATE_INSTRUCTION }],
              { timeoutMs: Math.max(1_500, Math.min(deadline - Date.now() - 800, CALL_CEILING_MS)) },
              deadline - 800,
              notes,
              "候选值补救",
            );
            if (rescue !== null) {
              this.trace?.assistant(rescue.content ?? "");
              const candidate = this.shapeAnswer(rescue.content, input.question);
              // 单字占位（“张；李”）不算答案：那种回答是硬凑的，交上去只会更难看
              const usable = candidate.split(/[；;、,，\s]+/).filter((seg) => seg.trim().length > 0).every((seg) => seg.trim().length >= 2);
              if (candidate.length > 0 && usable && !isNonAnswer(candidate)) {
                if (complete(candidate)) {
                  notes.push("原答案只是放弃措辞，已改为最可能的候选值");
                  return candidate;
                }
                if (partialAnswer.length === 0) partialAnswer = candidate;
              }
            }
          }

          // 原答案为空时，宁可交这句短答案，也别交空字符串（但仍拒绝计划句/标记）
          if (settled.length > 0 && !isNonAnswer(settled) && current.length === 0 && complete(settled)) return settled;
          if (settled.length > 0 && !partialAnswer) notes.push("收口回答仍是放弃措辞，保留原答案");
        }
      } catch (error) {
        notes.push(`短答案收口失败：${describe(error)}`);
      }
    }
    // 收口仍然只凑到一部分：交这部分的真实值，比交原答案的“未给出”更接近正确。
    // 但原答案本来就答全了（这次收口只是被别的提示触发），就不能拿更少的项去顶替它。
    if (partialAnswer.length > 0) {
      if (!isNonAnswer(current) && complete(current)) return current;
      const better = segmentCount(partialAnswer) >= Math.max(1, segmentCount(current)) ? partialAnswer : current;
      notes.push("收口仍未能补齐所有小问，已提交已核对到的项");
      return better;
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
      // 正文抓成空壳、摘要里却有完整日期：这是唯一还能交出的可核对字面值
      const fromSnippet = snippetDateAnswer(input.question, this.snippetEvidence);
      if (fromSnippet.length > 0) {
        notes.push("正文没抓到，已改用检索摘要里与题干对得上的完整日期");
        return fromSnippet;
      }
      /**
       * 比“日期”宽一档：整轮一条正文都没抓到（抓取全 429/被拦）时，
       * 检索摘要里往往还是写着答案——计数、百分比、日期、榜首名这类**值型**内容。
       * 只认值型、且摘要必须提到题干主体（extractEvidenceAnswer 自带这层门），
       * 不做开放式抽取：这样交出去的仍是检索到的字面值，不是凭印象写的东西。
       */
      if (this.ledger.pageCount === 0) {
        // SnippetFact 是“日期字面值 + 原句片段”，这里要的是摘要原文，所以拼成整句喂进去
        const snippetText = this.snippetEvidence.map((fact) => `${fact.title}：${fact.context || fact.snippet}`);
        const fromSnippetValue = extractEvidenceAnswer(input.question, snippetText);
        if (fromSnippetValue.length > 0 && !isNonAnswer(fromSnippetValue)) {
          notes.push("整轮没有抓到正文，已改用检索摘要里与题干主体同条的字面值作为候选");
          return fromSnippetValue;
        }
      }
      // 多对象日期题：正文里“对象 + 时间”绑得上的，按对象顺序拼出来
      const boundDates = extractBoundDates({
        question: input.question,
        evidence: input.evidence,
        subjects: planSubjects(input.question).subjects,
      });
      if (boundDates.length > 0) {
        notes.push("模型没落笔，已按正文里“对象 + 时间”同框的日期逐项拼出答案");
        return boundDates;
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
      const reply = await this.boundedChat(
        [
          { role: "system", content: DISTILL_INSTRUCTION },
          {
            role: "user",
            content: `题目：${question}\n\n材料：\n${excerpt}\n\n现在只输出答案本身。`,
          },
        ],
        { timeoutMs: Math.max(1_500, Math.min(remaining - 800, CALL_CEILING_MS)) },
        deadline - 800,
        notes,
        "只读材料重答",
      );
      if (reply === null) return "";
      this.trace?.assistant(reply.content ?? "");
      const settled = this.shapeAnswer(reply.content, question);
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
    const isChart = CHART_QUESTION.test(this.question);
    const isList = !isChart && LIST_QUESTION.test(this.question);
    if (!isChart && !isList) return;
    // 题目要求哪一期：榜单题基本都点名年月，读回来的图要和它对上
    const askedMonths = monthOfText(this.question);
    for (const execution of executions) {
      if (execution.name !== "web_fetch" || execution.ok !== true) continue;
      // 名单题优先读“正文配图”（榜单截图就嵌在正文里）；图表题照旧读全部候选图。
      // 装饰图（会员标、订阅按钮、头像、占位图）一律不进候选：视觉调用单题只有 4 次，
      // 实测这几次全喂给图标，读完 4 张就 “已达上限”，真正的截图一张没读。
      const pool = (isList && execution.contentImages !== undefined && execution.contentImages.length > 0
        ? execution.contentImages
        : execution.chartImages ?? []).filter((url) => !DECOR_IMAGE.test(url));
      const candidates = pool;
      if (candidates.length === 0) continue;

      // 先按“文件名/图注和题目是否对得上”排序，再看剩余预算决定读几张：
      // 单张按 18s 估，留 10s 给收口；读错图（视觉模型判定不相关）就换下一张
      const ranked = rankImagesByRelevance(candidates, this.question, execution.chartImageAlts);
      const mode: "chart" | "list" = isList ? "list" : "chart";
      let accepted = 0;
      let tried = 0;
      let irrelevant = 0;
      // 一页试几张、命中就收：榜单/名单题要的是那张名单截图。
      // keepCap 给 2：每期榜单帖固定是“先一张活动海报（只写 NO.1 得什么奖），再一张名次表”，
      // 只留 1 张时，海报先被读、名次表哪怕读到了也会被挤掉——实测就是这么反复交白卷的。
      const tryCap = isList ? 3 : (accepted === 0 ? 10 : 8);
      const keepCap = isList ? 2 : 3;
      for (const url of ranked) {
        // 一页最多试几张：判错图很快（一两百字就回来了），但也要有个上限；
        // 博客页常把“学习率曲线”和“准确率曲线”放成两张，只试 2 张很容易全错过。
        // 已经读到相关图就收敛（最多 3 张）；一张都没读到时多给几次机会——
        // 长文章开头几张往往都是架构示意图，卡在 6 张会让后面的真图一张都读不到。
        if (accepted >= keepCap || tried >= tryCap) break;
        if (visionCallsLeft() <= 0) {
          notes.push("视觉读数已达单次运行上限，剩余图片不再读取");
          return;
        }
        const budgetLeft = deadline - Date.now();
        // 读图再重要也不能把最后一次“落笔”挤掉：网关慢时单张读数要 15~20s，
        // 只剩十来秒还开读，结果就是读到了图却没有机会作答（最后一轮直接空消息）。
        // 名单题宽松一档：读数本身就是可判分的答案（名单里写着 No.1 那一行，
        // 收口时能直接从材料里搬出来），所以能读就先读，落笔只留 5s 兜底。
        const answerReserve = isList ? 5_000 : ANSWER_TURN_RESERVE_MS;
        if (budgetLeft < answerReserve + 6_000) {
          notes.push("剩余预算不足以“先读图再落笔”，停止图片读数（改用正文/原始数据链接）");
          break;
        }
        if (this.visionUrls.has(url)) continue;
        this.visionUrls.add(url);
        tried += 1;
        const reading = await readChartImage(this.llm, url, this.question, {
          deadline,
          mode,
          // 单张上限放宽到网关的真延迟（22s），但始终给落笔留出 answerReserve
          timeoutMs: Math.max(6_000, Math.min(VISION_READ_CEILING_MS, budgetLeft - answerReserve)),
          // 图床多半挂着防盗链：Referer 要给“引用这张图的页面”，给图片自身 CDN 域名会被 403
          referer: execution.url,
        });
        if (!reading.ok) {
          notes.push(`图片读数失败：${reading.error ?? "未知原因"}`);
          continue;
        }
        if (looksIrrelevant(reading.text)) {
          irrelevant += 1;
          notes.push(`视觉模型判定该图与题目无关，换下一张（${url.slice(-40)}）`);
          // 判“不相关”不等于图上没信息：读图题的数据常常就写在图注/框里，
          // 整条丢掉只会把模型逼去猜数字。这里把可见文字留作参考材料（明确不可当结论）。
          const caption = visibleTextOf(reading.text);
          if (caption.length >= 6) {
            conversation.push({
              role: "user",
              content: [
                "图注参考（视觉模型认为这张图不是题目所指的那张图，下面只是图上可见的文字，不能直接当结论）:",
                `图片: ${url}`,
                caption,
              ].join("\n"),
            });
            evidence.push(`[图注] ${caption}`);
          }
          continue;
        }
        // 月榜每期长得几乎一样，只有月份不同：先核对图上标注的期次是不是题目那一期。
        // 题面写了月份、图上也写了月份、两边对不上，说明读到的是别期名单——
        // 这种情况“答案看着很像、期次是错的”，比答不出来更危险。
        const shownMonths = monthOfText(reading.text);
        if (askedMonths.length > 0 && shownMonths.length > 0
          && !shownMonths.some((month) => askedMonths.includes(month))) {
          notes.push(`图片标注的月份（${shownMonths.join("/")}）与题目要求的（${askedMonths.join("/")}）不是同一期，已跳过`);
          conversation.push({
            role: "user",
            content: [
              `这张图的期次与题目不符，不能当本期答案：图上写的是 ${shownMonths.join("/")} 月，题目问的是 ${askedMonths.join("/")} 月。`,
              `图片: ${url}`,
              "请继续找题目那一期的榜单：同一账号页往往能往前/往后翻，或把年月直接写进检索式再搜一次。",
            ].join("\n"),
          });
          continue;
        }
        accepted += 1;
        this.visionAccepted += 1;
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
        // 读数也要进账本：这是“打开过的那张图上，我确实读到了这些值”。
        // 以前只放进对话和 evidence，核出处时账本里什么都没有——
        // 折线图读对了 epoch 编号（“2、6”），正文里当然没有这三个字，答案就被当成幻觉清空。
        this.ledger.add({ url, title: "图片读数", text: reading.text, kind: "vision" });
        // 数值题已经读到足够多的数字：不必再把这一页剩下十几张示意图扫一遍。
        // 剩下的视觉额度留给模型自己用 read_chart 补读，比系统盲扫更划算。
        if (isNumericQuestion(this.question) && distinctNumbers(reading.text) >= 4) {
          notes.push("视觉读数已给出多组数值，停止继续扫同一页的图片");
          break;
        }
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
  /**
   * 工具披露（渐进式披露第一层）：工具声明能力，阶段 + 契约声明“现在需要什么”。
   *
   * 常驻：没声明能力的（检索、正文抓取）——任何阶段都可能要用。
   * 按需：read_page 只在“取证/补缺”阶段且契约要表时出现；
   *       read_chart 只在带图题出现。定位阶段不给表格工具，免得预算先花在找表上；
   *       落笔阶段一律不给（那时只该写答案）。
   */
  private specs(): unknown[] {
    const allowed = capabilitiesFor(this.phase, this.contract);
    return [...this.tools.values()]
      .filter((tool) => {
        const capabilities = tool.capabilities ?? [];
        return capabilities.length === 0 || capabilities.some((capability) => allowed.has(capability));
      })
      .map((tool) => ({
        type: "function",
        function: { name: tool.name, description: tool.description, parameters: tool.parameters },
      }));
  }

  /**
   * 上下文太长会把模型请求顶爆（网关会直接返回空消息，Trace 里显示“本次模型调用未返回可记录的消息”）：
   * 工具结果累计超过软上限时，把最早那几条压成摘要，保留开头几行（标题/URL/日期通常都在开头）。
   * 证据数组里存的是全文，收口兜底和数值核对不受影响。
   */
  /**
   * 同一主体的同一字段只查一次。
   *
   * 同一个人的“学历”“本科”“毕业”在检索式里是三次不同查询，其实是一个字段：
   * 实测一道三人题把十次额度全花在重复搜同一个人身上，最后只答出一个人。
   * 判据只取检索式里的字段词和主体指纹，不认答案，也不维护人名名单。
   */
  /**
   * 链接类答案的形态校验。
   *
   * 实测交出过 “https://www.baidu.com/link” 这种被截断的跳转前缀：它确实在材料里出现过
   * （账本记的就是这条 URL），字符串核验直接放行，可用户点开是废的。
   * 判据与题目无关：形如 URL 就必须能解析、host 非空、且不是搜索引擎的跳转壳。
   */
  private isUnusableLink(answer: string): boolean {
    const trimmed = answer.trim();
    if (!/^https?:\/\//i.test(trimmed)) return false;
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      return true;
    }
    if (parsed.hostname.length === 0) return true;
    if (/\/link\b|\/url\b|\/redirect\b/i.test(parsed.pathname) && parsed.search.length > 0) return true;
    return false;
  }

  private duplicateField(query: string): string | null {
    const fieldPattern = /学历|任职|职位|职称|年龄|身高|籍贯|出生|所在地|职业|毕业|院校|专业|粉丝|面积|年份|价格|数量|收入/g;
    const generic = /官网|简介|百科|资料|介绍|是谁|多少|信息|个人|主页|老师|教师|学校|大学|学院|新闻|视频|抖音|微博/g;
    const fingerprint = (text: string): { field: string | null; subject: string } => {
      const fields = new Set(text.match(fieldPattern) ?? []);
      const stripped = text
        .replace(fieldPattern, "")
        .replace(generic, "")
        .replace(/[\s"'“”、,，.。:：]/g, "");
      return { field: fields.size === 1 ? [...fields][0] : null, subject: stripped.slice(0, 6) };
    };
    const current = fingerprint(query);
    if (current.field === null || current.subject.length < 2) return null;
    for (const previous of this.searchQueries) {
      const other = fingerprint(previous);
      if (other.field !== current.field || other.subject.length < 2) continue;
      if (other.subject.includes(current.subject) || current.subject.includes(other.subject)) {
        return current.field;
      }
    }
    return null;
  }

  /**
   * 压缩时保留“骨架”而不是掐头。
   *
   * 掐头会把榜单行、面积、日期、人数这类真正用来判分的东西切在门外：实测一道三人信息题
   * 压缩了 6 次，账本里躺着 4000 字正文，模型手上却什么都没有，最后只能交“无法确认”。
   * 留下的东西是通用判据——首段（交代是谁、在哪）+ 所有含数字的行（数值型事实几乎都长这样），
   * 不针对任何题型；正文本身仍在账本里，核对与兜底不受影响。
   */
  private compactSkeleton(content: string, limit: number): string {
    if (content.length <= limit) return content;
    const head = content.slice(0, limit);
    const numeric = content
      .split(/\n+/)
      .filter((line) => /\d/.test(line) && line.trim().length > 0 && line.length <= 200)
      .slice(0, 12);
    const tail =
      numeric.length > 0
        ? `\n…（此处已压缩；以下是该页含数字的原句，需要在正文里核原句可用 read_page 重取该 URL，系统有缓存）\n${numeric.join("\n")}`
        : "\n…（此处已压缩；该页正文仍在本轮证据账本里，落笔核对不受影响）";
    return `${head}${tail}`;
  }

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
      const compacted = this.compactSkeleton(content, COMPACTED_TOOL_CHARS);
      if (compacted.length >= content.length) continue;
      conversation[index] = { ...message, content: compacted };
      total -= content.length - compacted.length;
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
    if (this.toolCount >= this.maxToolCalls) {
      const text = `工具调用次数已到上限（${this.maxToolCalls} 次）。请直接基于已有材料给出最终答案。`;
      notes.push("工具调用超限");
      this.trace?.tool(call.name, args, text);
      return { id: call.id, name: call.name, text, citations: [] };
    }

    // 同一个 URL 只抓一次：登录墙/反爬页重试多少次都是同一个结果
    if (call.name === "web_fetch") {
      const url = String(args.url ?? "").trim();
      const key = canonicalUrlKey(url);
      if (key.length > 0) {
        /**
         * 搜索引擎/站内检索的结果页：抓它只能拿回别人页面的标题和摘要，既不算读过正文，
         * 也不能当答案出处（账本里记 index）。实测过一整轮把 bing/sogou/so.com/duckduckgo/baidu
         * 五个结果页各抓一遍、一次正文都没打开，最后只能交“无法确认”。
         * 这里直接顶回去，并把已经检索到的候选链接摆出来。
         */
        if (key.length > 0 && isSearchUrl(url)) {
          const list = this.candidateList(4);
          const text = [
            "这是搜索引擎/站内检索的结果页，不是正文页：抓它只能拿到别人的标题和摘要，不算读过，也不能当答案出处。",
            list.length > 0
              ? ["还没打开过的候选链接（正文页优先）：", list, "用 web_fetch 打开其中一条，读原文再作答。"].join("\n")
              : "改用检索结果里的具体条目地址；候选都没有，就写“无法确认”。",
            "别把预算压在阅读器代理上：本机到 r.jina.ai 的连通性实测并不稳定。",
          ].join("\n");
          notes.push("抓搜索结果页被拦截");
          this.fetchBlocked += 1;
          this.trace?.tool(call.name, args, text);
          return { id: call.id, name: call.name, text, citations: [] };
        }
        // 主页地址里的账号 ID 被截断：模型常把检索结果里显示的“MS4wLjABAAAA…”复制成半截拼一个地址，
        // 平台根本不认这种 ID，抓下去只会拿到空壳，把预算白烧一次。
        const idMatch = /(?:share\/user\/|\/user\/)([A-Za-z0-9_-]{4,})(?:[/?#]|$)/.exec(url);
        const id = idMatch?.[1] ?? "";
        if (/^MS4wLjAB/.test(id) && id.length < 40) {
          const text = "这条主页地址里的账号 ID 不完整（只有 "
            + `${id.length} 个字符，完整 ID 一般 50 多个字符），是从检索结果里只复制了一半拼出来的。`
            + "请改用检索结果里的原始链接（多半是分享短链，如 v.douyin.com/…），直接把整条链接交给 web_fetch；不要自己拼 ID。";
          notes.push("主页 ID 不完整被拦下");
          this.trace?.tool(call.name, args, text);
          return { id: call.id, name: call.name, text, citations: [] };
        }
        if (this.fetchedUrls.has(key)) {
          this.fetchBlocked += 1;
          // 拦下来不能只说“换一条”：模型手上没有“哪条还没抓过”的信息时，
          // 只会再发一次同款链接（实测连拦 5 次、一个正文页都没打开就交卷了）。
          const list = this.candidateList(3);
          const text = [
            "这个链接本次已经抓取过（内容已在上文），不要重复抓取。",
            list.length > 0
              ? ["还没打开过的候选链接（正文页优先）：", list, "请用 web_fetch 打开其中一条，依据原文作答。"].join("\n")
              : "请换一条候选链接，或直接基于已有材料作答。",
          ].join("\n");
          notes.push("重复抓取被拦截");
          this.trace?.tool(call.name, args, text);
          return { id: call.id, name: call.name, text, citations: [] };
        }
        // 同一个站点路径已经连续失败过几次：换 ID、换 ?page=2、换 ?hl= 都救不回来，
        // 再放行就是把剩下的预算继续烧在同一个站点上
        const signature = fetchSignature(url);
        const failures = this.fetchFailSignatures.get(signature) ?? 0;
        if (failures >= FETCH_FAIL_LIMIT) {
          const text = `这条路径（${signature}）已经连续失败 ${failures} 次。`
            + "换 URL 参数、换 ID、换语言版本都不会改变结果，不要再抓它。"
            + "请换来源：用检索结果里的其他链接，或官方公告、新闻、百科、公众号转载；"
            + "候选里确实都没有，就写“无法确认”，不要编造内容。";
          notes.push("同路径连续失败已熔断");
          this.fetchBlocked += 1;
          this.trace?.tool(call.name, args, text);
          return { id: call.id, name: call.name, text, citations: [] };
        }
        /**
         * 域名级熔断：这个站点本轮已经两次没拿到正文，说明是域名级的门
         * （登录墙、拒匿名、稳定超时），换词条、换路径、换编号都救不回来。
         * 只在“别的域名下确实还有没打开过的候选”时才拦——否则拦了等于把唯一来源也掐掉。
         */
        const fetchHost = hostOfUrl(url);
        const hostFails = this.fetchHostFails.get(fetchHost) ?? 0;
        if (hostFails >= FETCH_HOST_FAIL_LIMIT && fetchHost.length > 0) {
          const others = this.otherHostCandidates(url, 4);
          if (others.length > 0) {
            const text = [
              `这个域名（${fetchHost}）本轮已经 ${hostFails} 次没抓到正文：换词条、换路径、换编号都是同一个门（登录墙/拒匿名/稳定超时）。`,
              "别在这个域名下继续试，改抓下面这些别的域名下的候选（按正文形态排过序）：",
              ...others.map((item, index) => `  ${index + 1}. ${item}`),
              "打开其中一条读原文；这些站点一般是能直连的正文页。实在没有可用来源，就写“无法确认”。",
            ].join("\n");
            notes.push(`同域名连续失败已改换来源（${fetchHost}）`);
            this.fetchBlocked += 1;
            this.trace?.tool(call.name, args, text);
            return { id: call.id, name: call.name, text, citations: [] };
          }
        }
        this.fetchedUrls.add(key);
        if (fetchHost.length > 0) this.fetchedHosts.add(fetchHost);
        // 平台主页（/user/、share/user 这类地址）真的打开了：路线提示就不必再发
        if (PROFILE_URL.test(url)) this.profileFetched = true;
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
       * 连续被拦到上限就关掉检索通道（抓取保留）——模型被拦之后会不停换措辞重试，一次 2~6s，
       * 几十秒过去一个页面都没读到（实测 ws-E696E1 就是这样烧掉 70s 的）。
       */
      const gate = (text: string, note: string) => {
        this.gateStreak += 1;
        notes.push(note);
        const closed = searchClosesAt(this.gateStreak, deadline - Date.now());
        // 只停检索，不停抓取：答案在正文里，关掉 web_fetch 等于逼模型拿摘要瞎猜
        if (closed) this.searchDisabled = true;
        const body = closed
          ? `${text}\n\n检索通道已关闭：连续被拦下 ${this.gateStreak} 次，再换检索词也换不来新页面了。但抓取仍然可用——请用 web_fetch 打开上文列出的候选链接（优先公告、财报、正文页），从正文里找答案；候选里确实都没有，就写“无法确认”，不要编一个数字凑数。`
          : this.gateStreak >= GATE_STREAK_LIMIT
            ? `${text}\n\n（提醒：这条又被拦了，但时间还够——要接着查就换一个真正不同的角度：换主体写法、换语言、换来源站点（site:），别把上一句改同义词再来一次。）`
            : text;
        this.trace?.tool(call.name, args, body);
        return { id: call.id, name: call.name, text: body, citations: [] };
      };

      // 已关闭后再提交检索词：直接顶回去，但不消耗次数、不影响抓取
      if (this.searchDisabled) {
        const text = "检索通道已关闭（本轮换词/尝试次数已到上限）。不要再提交检索词：用 web_fetch 打开上文列出的候选链接，或基于已读正文作答；确认不了就写“无法确认”，不要编造数值。";
        notes.push("检索已关闭，再次检索被拦截");
        this.trace?.tool(call.name, args, text);
        return { id: call.id, name: call.name, text, citations: [] };
      }

      if (this.searchAttempts > MAX_SEARCH_ATTEMPTS) {
        this.searchDisabled = true;
        const text = `检索尝试已达 ${MAX_SEARCH_ATTEMPTS} 次上限（含被拦下的尝试）。不要再提交检索词，改用 web_fetch 抓上文列出的候选链接，或基于已读正文作答；确认不了就写“无法确认”，不要猜一个数值。`;
        this.trace?.tool(call.name, args, text);
        notes.push("检索尝试次数超限，停止检索但保留抓取");
        return { id: call.id, name: call.name, text, citations: [] };
      }

      const query = String(args.query ?? "").trim();
      /**
       * 带 site: 的检索是“换索引源”，不是换措辞：它针对的是另一个站点，
       * 命中集合天然不同。以前的“近义改写”和“只搜不抓”门禁会把它按死，
       * 结果模型正要按“昵称 → 平台主页”这条路走时，正好搜不了 site: 查询。
       */
      const siteScoped = /\bsite:\s*[a-z0-9-]+/i.test(query);
      const key = query.replace(/[\s"'“”‘’「」『』《》()（），。、？！,.:：；;]/g, "").toLowerCase();
      if (key.length === 0) {
        const text = "检索式为空，请给出具体关键词。";
        this.trace?.tool(call.name, args, text);
        return { id: call.id, name: call.name, text, citations: [] };
      }
      // 专名近形漂移（「机械入宋」被写成「持械入宋」）：只差一个字，后面每一步都在查别的东西。
      // 放在最前面判：这是“查错了对象”的错误，比重复检索、额度这类效率问题严重，
      // 不能被后面那几条效率门禁先拦掉、结果漂移的检索式一直没被指出来。
      const drift = nearNameDrift(this.question, query);
      if (drift !== null) {
        return gate(
          [
            `检索式里出现了「${drift.wrote}」，它和题面里的「${drift.meant}」只差一个字、其余同序——多半是把专名写串了。`,
            "专名一写串，后面检索、抓取、核出处全都落在另一个东西上，最后只能交“无法确认”。",
            `请照题面原样写「${drift.meant}」再搜；如果你怀疑题面本身是笔误，就把两种写法一起放进检索式（「${drift.meant}」和「${drift.wrote}」都写上），那样也算你查过。`,
          ].join("\n"),
          "专名疑似写串，已拦下这次检索",
        );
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
      if (near !== undefined && this.searchCount >= 1 && this.candidateUrls.length > 0 && !siteScoped) {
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
      if (this.fetchAttempts === 0 && this.searchCount >= 2 && this.candidateUrls.length > 0
        && !siteScoped && !this.allowOffSubjectSearch()) {
        return gate(
          [
            `你已经换了 ${this.searchCount} 个检索词，但还没有打开过任何一个正文页。答案在页面正文里，不在检索摘要里。`,
            "先用 web_fetch 打开下面任一条（打不开也算试过，工具会告诉你失败原因），打开后再决定要不要继续检索：",
            this.candidateList(4),
          ].join("\n"),
          "只搜不抓被拦截，已给出候选链接",
        );
      }
      if (this.searchCount >= this.maxSearches) {
        return gate(
          [
            `检索次数已用完（上限 ${this.maxSearches} 次），不要再检索。`,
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
      if (this.fruitlessSearches >= FRUITLESS_SEARCH_LIMIT && this.candidateUrls.length > 0
        && !siteScoped && !this.allowOffSubjectSearch()) {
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
      /**
       * 反向检索拦截：拿自己已经想出来的答案当检索词去搜，只会搜回一堆“包含它”的页面，
       * 把“猜”包装成“查”——硬校验只认字符串出现，这一绕就失效了。
       *
       * 判据不按题型写死：题面里本来就有的引号短语（“喝大水 练薄肌 睡大觉”）是合法实体，允许检索；
       * 引号里那段在题面中找不到的，就是模型自己给的候选答案，不许再当检索词。
       */
      const quotedPhrases = [...query.matchAll(/["“]([^"”]{4,60})["”]/g)].map((match) => match[1].trim());
      const echoedAnswer = quotedPhrases.filter((phrase) => phrase.length >= 4 && !this.question.includes(phrase));
      if (echoedAnswer.length > 0) {
        return gate(
          [
            `检索式里出现了「${echoedAnswer[0]}」——这段在题面里没有，是你自己给的候选答案。`,
            "拿答案去搜，只会搜回包含它的页面，等于把“猜”包装成“查”，证据也就不作数了。",
            "改成从题目出发的检索：用人名/机构/榜单名/年月等题面实体组词，标点去掉、加“官网/名单/公告/百科”等限定词；同一批实体换两三种说法都可以，但不能用答案。",
          ].join("\n"),
          "反向检索被拦截",
        );
      }
      // 同一主体的同一字段只查一次：再搜不会多出正文，只会把额度耗在重复劳动上
      const repeatedField = this.duplicateField(query);
      if (repeatedField !== null) {
        this.gateStreak += 1;
        return gate(
          [
            `“${repeatedField}”这件事你已经查过了（历史检索式里有同类查询），再搜不会多出新的正文。`,
            this.candidateUrls.length > 0
              ? ["还没打开过的候选链接：", this.candidateList(4), "请用 web_fetch 打开其中一条，或改查题面里另一个主体。"].join("\n")
              : "请改查题面里另一个主体，或直接用已抓到的材料作答。",
          ].join("\n"),
          "重复检索被拦截",
        );
      }
      this.gateStreak = 0;
      this.searchSeen.add(key);
      this.searchGrams.push(grams);
      this.searchCount += 1;
      // 记下实际发出去的检索式：多主体题据此判断哪个对象还没被单独查过
      this.searchQueries.push(query);
    }

    // 工具不许吃掉落笔预留：跨过落笔线才回来的结果，模型已经没有时间写进答案，
    // 抓取/读图再准也只会变成“未收到工具结果”的空卷。留 2s 下限，避免把工具压成必失败。
    const toolDeadline = this.answerBy > 0
      ? Math.max(Date.now() + 2_000, Math.min(deadline, this.answerBy))
      : deadline;
    /**
     * 把契约里的列名注入 read_page 的 hint：读页的人不必先想到“题面要哪几列”，
     * 抽取器拿到列名后就能把“塞在格子里的子字段”（Criteria/Area）拆成独立列。
     * 模型自己给了 hint 就用它的，不覆盖。
     */
    if (call.name === "read_page" && args.hint === undefined && this.contract.columns.length >= 2) {
      args.hint = this.contract.columns.join(",");
    }
    const outcome = await this.invoke(tool, args, toolDeadline, notes);
    if (outcome === null) {
      if (call.name === "web_fetch") this.fetchFailed += 1;
      return { id: call.id, name: call.name, text: "工具执行失败，请换一种方式或直接基于已有材料作答。", citations: [], ok: false };
    }

    const text = outcome.text.length > this.maxToolChars
      ? `${outcome.text.slice(0, this.maxToolChars)}\n…（结果已截断）`
      : outcome.text;
    const meta = outcome.meta ?? {};
    // 空壳页：正文只有一两百字、又没抽出列表条目时，它既不是正文页也不是列表页。
    // 模型以前会顺着这种壳页的 list2/list3 一路翻下去，翻 10 页还是同一套壳。
    // 这里直接把“这不是正文页”和“该抓哪几条详情页”说清楚。
    const shellNote = call.name === "web_fetch" && meta.ok === true
      ? this.shellPageNote(String(args.url ?? ""), Number(meta.chars ?? 0), Number(meta.items ?? 0))
      : "";
    // 反爬壳页：HTML 几十 KB、正文几百字（同一域名每个地址都返回同一份壳），两次就拉黑
    const shellHostNote = call.name === "web_fetch" && meta.ok === true
      ? this.noteShellHost(
        String(args.url ?? ""),
        Number(meta.chars ?? 0),
        Number(meta.items ?? 0),
        Number(meta.bytes ?? 0),
      )
      : "";
    // 抓错对象：题目点名的人/账号没出现在这一页里，这页的字段就不能当答案
    const failSourceNote = call.name === "web_fetch" && meta.ok === false
      ? this.fetchFailNote(String(args.url ?? ""))
      : "";
    const subjectMismatchNote = call.name === "web_fetch" && meta.ok === true
      ? this.subjectMismatchNote(outcome.text)
      : "";
    // 栏目页年份对不上：这一页全是 2026 年的条目，翻它的下一页也找不到 2017 年的通知
    const yearNote = call.name === "web_fetch" && meta.ok === true
      ? this.yearScopeNote(outcome.text)
      : "";
    // 栏目导航页：抓到一堆栏目标签、却几乎没有带日期的条目，说明这是站点首页/导航，
    // 该走“栏目 + 尾页”而不是回去继续换检索词
    const columnNote = call.name === "web_fetch" && meta.ok === true
      ? this.columnEntryNote(Number(meta.items ?? 0), Number(meta.sections ?? 0))
      : "";
    // 检索结果整体跑偏：标题里连题干对象都没有，下一次要带 site: 再搜
    const offSubjectNote = call.name === "web_search" && meta.usable !== false && this.candidatesOffSubject()
      ? this.offSubjectNote()
      : "";
    // 主页字段题：还没打开过平台主页时，把“昵称 → 主页入口 → 渲染”这条路说清楚
    const profileNote = call.name === "web_search" && meta.usable !== false
      ? this.profileRouteNote()
      : "";
    // 检索结果页：条目可以当入口，页面上的标题和摘要不能当答案出处
    const indexNote = call.name === "web_fetch" && meta.ok === true && meta.indexOnly === true
      ? "这页是检索/索引结果页（地址里带 /search 或 q= 参数），上面的标题和摘要都是别人页面的引文，不能当答案出处："
        + "要核对原文就打开其中一条条目，或者换成那条详情的地址再抓；直接在这页上摘一句话写进答案，会被判成无出处。"
      : "";
    const extraNotes = [failSourceNote, shellNote, shellHostNote, subjectMismatchNote, columnNote, yearNote, indexNote, offSubjectNote, profileNote]
      .filter((item) => item.length > 0);

    // 记账：工具返回什么就记什么，落笔后靠它核对“这一行有没有出处”
    const citation = outcome.citations?.[0];
    this.ledger.add({
      url: citation?.url ?? String(args.url ?? ""),
      title: citation?.title ?? "",
      text: outcome.text,
      kind: call.name === "web_search"
        ? "search"
        : meta.kind === "table" || meta.kind === "list"
          ? "table"
          // 读图工具的返回是“图上的读数”，记成 vision：它是一级证据，但不是网页正文
          : meta.kind === "vision" ? "vision"
          /**
           * 检索/索引结果页：搜索引擎自己的 /search?q= 抓回来也有两三千字，但那是别人页面的
           * 标题和摘要。记成 index，核出处时一律跳过——否则“摘要不算出处”换个域名就绕过去了。
           * 站内栏目列表页不算（那是题目真的要数的清单），只有搜索式地址才进这一类。
           */
          : meta.ok === true && meta.indexOnly === true ? "index"
          // 抓取失败/被拦的提示语不是证据：它只说“没拿到”，不说“页面上有什么”
          : meta.ok === false ? "notice" : "page",
    });
    // 材料自报的行数：read_page 会把“这个表/清单一共多少行”带回来，
    // 记下最大值，落笔时用它判断“已经抓到的行有没有全写进去”。
    const observed = Number(meta.total ?? 0);
    if (Number.isFinite(observed) && observed > this.observedRows) this.observedRows = observed;

    // 指令层披露：阶段指令只在“进入这一阶段”的那一条结果后面附一次，
    // 让模型在最需要的时候看到“现在该干什么”，而不是在系统提示里堆十条规则。
    const stageHint = this.phase.instruction.length > 0 && this.phaseAnnounced !== this.phase.id
      ? (this.phaseAnnounced = this.phase.id, this.phase.instruction)
      : "";

    const finalText = [text, ...extraNotes, stageHint].filter((item) => item.length > 0).join("\n\n");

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
    /**
     * 退化簇（条数够、但一条都没命中检索词）：这不是“检索到了”，而是引擎把主体
     * 拆成了单字词条。额度退还，让模型换个写法重搜——否则它会把这十条无关链接当线索，
     * 一条条抓下去（实测两次抓取全撞在汉字/姓氏页上，一次正文都没读到）。
     */
    const offSubjectResults = call.name === "web_search" && meta.offSubject === true;
    if (offSubjectResults) {
      this.searchCount = Math.max(0, this.searchCount - 1);
      notes.push("检索结果退化成一簇单字词条，已退还检索次数");
    }
    /**
     * 门面簇（词命中了，但落点全是首页/应用商店下载页）：这批链接没有正文，
     * 所以不登记候选——否则模型会顺着“官方版下载”“官网首页”一条条点下去。
     * 但**不退检索额度**：这与退化簇不同。退化簇是零信息（引擎拆成了单字词条），
     * 门面簇是有信息的（它告诉你“这个主体是产品/品牌，第三方正文不在这一层”）。
     * 实测退还额度会让模型一路换词重搜，撞到检索尝试上限被迫关门，
     * 剩下的时间只够抓一页——反而把“换落点”这一步挤掉了。
     */
    const entityHomeResults = call.name === "web_search" && meta.entityHome === true;
    /**
     * 页面导航里的栏目入口登记成候选：首页/导航页抓下来后，真实存在的栏目链接
     * 就进了候选池。以前只把它们渲染成一行文字（还是相对路径），模型要么自己拼
     * /news/、/tzgg/ 去撞 404，要么干脆回到检索。
     */
    if (call.name === "web_fetch" && meta.ok === true && Array.isArray(meta.nav)) {
      this.rememberNavLinks(meta.nav as unknown[]);
    }
    // 抓取失败的按签名累计：同一类页面（/user/、/@频道/videos）再换 id 也进不去
    if (call.name === "web_fetch") {
      const signature = fetchSignature(String(args.url ?? ""));
      const failedUrl = String(args.url ?? "");
      if (meta.ok === true) {
        this.fetchFailSignatures.delete(signature);
      } else {
        this.fetchFailSignatures.set(signature, (this.fetchFailSignatures.get(signature) ?? 0) + 1);
        this.fetchFailed += 1;
        /**
         * 域名级累计：同一站点两次没拿到正文，就与反爬壳页同一处置（进 deadHosts）。
         * 登录墙那条路（LOGIN_WALL_OUTCOME）已经在 invoke 里认定过一次，
         * 这里补的是“没报登录墙、但确实只回空壳/超时”的那一半。
         */
        const failedHost = hostOfUrl(failedUrl);
        if (failedHost.length > 0 && !this.deadHosts.has(failedHost)) {
          const count = (this.fetchHostFails.get(failedHost) ?? 0) + 1;
          this.fetchHostFails.set(failedHost, count);
          if (count >= FETCH_HOST_FAIL_LIMIT) {
            this.deadHosts.set(failedHost, `该域名本轮已 ${count} 次没抓到正文（换路径、换编号结果一样）`);
          }
        }
      }
    }
    const chartImages = Array.isArray(meta.chartImages)
      ? (meta.chartImages as unknown[]).filter((item): item is string => typeof item === "string")
      : [];
    const chartImageAlts = Array.isArray(meta.chartImageAlts)
      ? (meta.chartImageAlts as unknown[]).filter((item): item is string => typeof item === "string")
      : [];
    const contentImages = Array.isArray(meta.contentImages)
      ? (meta.contentImages as unknown[]).filter((item): item is string => typeof item === "string")
      : [];
    return {
      id: call.id,
      name: call.name,
      text: finalText,
      citations: outcome.citations ?? [],
      ok: meta.ok === true,
      items: Number(meta.items ?? 0),
      chars: Number(meta.chars ?? 0),
      usable,
      allBackendsFailed: meta.allBackendsFailed === true,
      offSubject: offSubjectResults,
      entityHome: entityHomeResults,
      chartImages,
      chartImageAlts,
      contentImages,
      url: String(args.url ?? ""),
    };
  }

  /**
   * 记住检索结果里的链接，供“检索额度用完/连续无新页面”时直接抓取。
   * 只登记链接本身，不判断哪条更像答案——排序和取舍仍然交给模型。
   */
  private rememberCandidates(execution: ToolExecution): void {
    if (execution.name !== "web_search" || execution.usable === false) return;
    // 退化簇里的链接全与题目无关（引擎拆成单字词条了）：登记进来只会被逐条抓空
    if (execution.offSubject === true) return;
    // 门面簇（首页/应用商店下载页）同样没有正文：登记它们等于把抓取预算排到空页面队列里
    if (execution.entityHome === true) return;
    let added = 0;
    for (const citation of execution.citations) {
      const key = citation.url.replace(/#.*$/, "").replace(/\/+$/, "");
      if (!/^https?:/i.test(key) || key.length < 12) continue;
      if (REDIRECT_SHELL.test(key)) continue;
      // 摘要里的完整日期先存一份：正文抓成空壳时，这是最后一级可核对的字面值
      for (const fact of snippetFactsOf({ title: citation.title, snippet: citation.snippet ?? "", url: key })) {
        if (this.snippetEvidence.length >= 40) break;
        if (this.snippetEvidence.some((item) => item.value === fact.value && item.url === key)) continue;
        this.snippetEvidence.push(fact);
      }
      if (this.candidateUrls.includes(key)) continue;
      this.candidateUrls.push(key);
      this.candidateText.set(key, `${citation.title} ${citation.snippet ?? ""}`);
      added += 1;
      if (this.candidateUrls.length >= 24) break;
    }
    // 连续几次检索拿回同一批链接，说明问题不在检索词上，而在“没打开过候选页”
    this.fruitlessSearches = added === 0 ? this.fruitlessSearches + 1 : 0;
  }

  /**
   * 把页面导航里的栏目入口登记成候选链接。
   *
   * 抓下来的首页/导航页里，真正能往下走的入口是「通知公告」「学术交流」「新闻」这些栏目链接。
   * 以前它们只以一行相对路径的形式出现在工具结果里，模型要么自己拼绝对地址去撞 404，
   * 要么干脆回去换检索词——而“栏目 → 尾页 → 往前翻”才是找旧通知的唯一可行路线。
   * 这里只登记链接与锚文本，不判断哪条是答案；排序仍走 rankedCandidates。
   */
  private rememberNavLinks(raw: readonly unknown[]): void {
    for (const item of raw) {
      if (this.candidateUrls.length >= 24) break;
      if (typeof item !== "object" || item === null) continue;
      const record = item as { t?: unknown; u?: unknown };
      const url = typeof record.u === "string" ? record.u.replace(/#.*$/, "") : "";
      const title = typeof record.t === "string" ? record.t : "";
      if (!/^https?:/i.test(url) || url.length < 12) continue;
      const key = url.replace(/\/+$/, "");
      if (this.candidateUrls.includes(key)) continue;
      this.candidateUrls.push(key);
      // 锚文本当作这页的“标题摘要”：候选跑偏判断与排序都会用到
      this.candidateText.set(key, title);
    }
  }

  /**
   * 这批候选里有没有“题干对象”？都没有说明检索式跑偏了。
   *
   * 实测：问「方旭明 南邮 学术报告」，前 8 条是「金陵科技学院方旭明」「百度百科龙显忠」，
   * 真正的学院通知页一条都没进榜。这种情况下再换一次检索词是有意义的，
   * 不该被“先抓后搜”的节流一刀切掉。
   */
  private candidatesOffSubject(): boolean {
    if (this.candidateText.size === 0) return false;
    const plan = planSubjects(this.question);
    const subjects = (plan.subjects.length > 0
      ? plan.subjects
      : keywordsOf(this.question).filter((word) => word.length >= 3))
      .filter((word) => word.length >= 2)
      .slice(0, 3);
    if (subjects.length === 0) return false;
    // 题干点名了机构时，光有同名的人不算“对上了”：要人 + 机构一起出现
    const orgs = orgNamesFromQuestion(this.question).filter((name) => name.length >= 3).slice(0, 2);
    const texts = [...this.candidateText.values()];
    const hits = texts.some((text) => {
      if (!subjects.some((subject) => text.includes(subject))) return false;
      return orgs.every((org) => text.includes(org));
    });
    return !hits;
  }

  /** 跑偏了还能再搜一次：给足次数上限，别把预算全换成抓取。 */
  private allowOffSubjectSearch(): boolean {
    return this.searchCount < 4 && this.candidatesOffSubject();
  }

  /**
   * 主页字段题的路线提示（每次运行只发一次）。
   *
   * 这个坑很典型：题目问“某人主页上标注的年龄/所在地”，模型去抓百科、新闻、汇总文章，
   * 那些地方永远没有这两项；而平台主页匿名访问被反爬按住，必须走
   * “按昵称定位主页入口（多半是分享短链）→ 渲染主页 → 读字段”这条路。
   * 提示只讲路线和字段形态，不含任何具体账号信息。
   */
  private profileRouteNote(): string {
    if (this.profileHintShown || this.profileFetched) return "";
    if (!PROFILE_QUESTION.test(this.question)) return "";
    const platform = PLATFORM_DOMAINS.find((item) => item.name.test(this.question));
    if (platform === undefined) return "";
    const names = quotedNames(this.question);
    const nickname = names.length > 0 ? names[0] : "题干里的账号名";
    this.profileHintShown = true;
    const fieldShape = /douyin/.test(platform.host)
      ? "「抖音号：xxxIP属地：某省」和紧跟着的「N岁」"
      : "「昵称 / 简介 / 粉丝数」这类资料区字段";
    return [
      `主页字段题提醒：这类字段只写在 ${platform.host} 的账号主页上，百科词条、新闻稿、汇总文章里没有，别再让百科占篇幅。`,
      "接下来按「昵称 → 主页入口 → 渲染」走：",
      `① 检索 \`site:${platform.host} ${nickname}\`，或 \`${nickname} ${platform.host} 主页\`；`,
      "② 结果里的主页入口常常是分享短链（如 v.douyin.com/xxxx）或 /user/<id>；直接把那条链接交给 web_fetch，短链会自动还原成主页并渲染；",
      `③ 主页正文里属地与年龄的形态是 ${fieldShape}，就在粉丝数/抖音号那一行附近；`,
      "④ 渲染结果里没有「N岁」就说明该账号没有公开年龄，如实写“未公开”，不要拿同名其他账号的年龄凑答案。",
    ].join("\n");
  }

  /** 候选全部跑偏时，把“下次怎么搜”写清楚：site:域名 + 年份 + 关键词。 */
  private offSubjectNote(): string {    let host = "";
    for (const url of this.candidateUrls) {
      try {
        host = new URL(url).host;
        break;
      } catch {
        continue;
      }
    }
    const year = (/(20\d{2})\s*年/.exec(this.question) ?? /\b(20\d{2})\b/.exec(this.question))?.[1] ?? "";
    return [
      "检索提醒: 这批结果的标题/摘要里没有出现题干里的对象，说明检索式跑偏了（同名词条把真正的通知页挤掉了）。",
      `下次换成 site:${host.length > 0 ? host : "目标站点域名"} ${year} 关键词 再搜一次；`,
      `或直接抓该站 ${year.length > 0 ? `${year} 年的` : "历年的"}通知公告 / 学术报告栏目页。`,
    ].join("");
  }

  /**
   * 栏目导航页提示：整页是栏目标签、几乎没有带日期的条目时，这是站点首页/导航，
   * 不是某一条通知。要往前几年翻旧通知，正确路线是“栏目 + 尾页”，不是继续换检索词。
   *
   * 实测（2017 年两场学术报告那道题）：检索后端一个通知页都召回不出来，
   * 唯一能走通的是 首页 → 学术交流栏目 → 列表页的「尾页」（最老一页正好是 2017）→ 上一页 → 两篇正文。
   * 判据只看“栏目标签多、日期条目少”这种结构特征，不认站点、不认题目。
   */
  private columnEntryNote(items: number, sections: number): string {
    if (sections < 8 || items > 3) return "";
    const year = (/20\d{2}/.exec(this.question) ?? [""])[0];
    return [
      `栏目导航提示: 这一页更像机构官网的栏目导航（${sections} 个栏目标签、只有 ${items} 条带日期的条目），不是某一条具体通知。`,
      `要找${year.length > 0 ? ` ${year} 年` : "多年以前"}的旧通知/报告，路线是“栏目 → 尾页 → 往前一两页”，不用再换检索词：`,
      "进与题干主题对得上的栏目（学术交流 / 学术报告 / 通知公告 这类），进去后先点「尾页/末页」——列表的最老一条在那一页；",
      "尾页的年份区间覆盖题干年份，就沿「上一页」往前翻一两页定位条目；尾页仍比题干年份新，说明这个栏目不含目标，换下一个栏目。",
    ].join("");
  }

  /**
   * 栏目页年份范围核对：这一页列出的条目全在 2026 年，就不可能装着 2017 年的通知。
   *
   * 实测：模型在「学术科研」栏目上翻了 list.htm → list2 → list3 → list4 四页，
   * 那个栏目总共 45 条、最老一条是 2025-07，压根没有 2017 的内容，四页全白翻。
   * 判据只用「一整行只有一个日期」这种模板特征，不认站点、不认题目。
   */
  private yearScopeNote(text: string): string {
    const asked = new Set<string>();
    for (const match of this.question.matchAll(/(20\d{2})\s*年/g)) asked.add(match[1]);
    if (asked.size === 0) return "";
    const itemYears: number[] = [];
    for (const line of text.split("\n")) {
      const trimmed = line.trim();
      const hit = /^(20\d{2})-\d{2}-\d{2}$/.exec(trimmed);
      if (hit !== null) itemYears.push(Number(hit[1]));
    }
    if (itemYears.length < 4) return "";
    const low = Math.min(...itemYears);
    const high = Math.max(...itemYears);
    for (const year of asked) {
      const value = Number(year);
      if (value >= low && value <= high) return "";
    }
    return [
      `栏目页年份提示: 本页列出的 ${itemYears.length} 条都在 ${low}–${high} 年，覆盖不到题目问的 ${[...asked].join("、")} 年。`,
      "别在这个栏目的分页上继续往后翻：先确认这是不是「尾页/末页」（尾页是最老一页，它都够不到目标年份，说明该栏目根本没有那一条），",
      "再改用「site:该站域名 + 年份 + 关键词」检索，或换到该站别的栏目/别的信息源。",
    ].join("");
  }


  /** 还没抓过的候选链接，按“来源形态”排序后给前几条。 */
  private candidateList(limit: number): string {
    return this.rankedCandidates(limit)
      .map((url, index) => `  ${index + 1}. ${url}`)
      .join("\n");
  }

  /**
   * 候选链接的排序：正文页优先，词条/问答页降权，已抓失败过的域名垫底。
   *
   * 以前一律按“检索结果出现的先后”给前 4 条。实测同一轮里，检索结果头部是
   * 百科词条（回 306 字壳）和问答聚合页，真正的新闻详情页排在后面，
   * 模型按顺序一条条撞壳站，20 次工具调用也没读到一篇正文。
   * 排序只用地址形状与本轮抓取状态，不看站点内容、不看题目。
   */
  private rankedCandidates(limit: number): string[] {
    const fresh = this.candidateUrls.filter((url) => !this.fetchedUrls.has(canonicalUrlKey(url)));
    const pool = fresh.length > 0 ? fresh : this.candidateUrls;
    const failedHosts = new Set<string>([...this.deadHosts.keys(), ...this.fetchHostFails.keys()]);
    return pool
      .map((url, index) => ({
        url,
        index,
        score: sourceRank(url, { failedHosts, fetchedHosts: this.fetchedHosts }),
      }))
      .sort((left, right) => right.score - left.score || left.index - right.index)
      .slice(0, limit)
      .map((item) => item.url);
  }

  /**
   * 别的域名下还没打开过的候选：这一页读不到时，用来“换来源而不是换路径”。
   *
   * 只做过滤与排序，不判断哪条是答案——取舍仍交给模型。
   */
  private otherHostCandidates(url: string, limit: number): string[] {
    const host = hostOfUrl(url);
    const failedHosts = new Set<string>([...this.deadHosts.keys(), ...this.fetchHostFails.keys()]);
    const pool = this.candidateUrls.filter((item) => {
      if (this.fetchedUrls.has(canonicalUrlKey(item))) return false;
      const itemHost = hostOfUrl(item);
      return itemHost.length > 0 && itemHost !== host;
    });
    return pool
      .map((item, index) => ({
        url: item,
        index,
        score: sourceRank(item, { failedHosts, fetchedHosts: this.fetchedHosts }),
      }))
      .sort((left, right) => right.score - left.score || left.index - right.index)
      .slice(0, limit)
      .map((item) => item.url);
  }

  /**
   * 抓取失败时的“换来源”提示。
   *
   * 只报“没拿到正文”是不够的：模型会把这个域名下的其它路径再试一遍。
   * 所以除了说明这是域名级的门，还要把别的域名下能读的候选直接摆出来。
   */
  private fetchFailNote(url: string): string {
    const host = hostOfUrl(url);
    const others = this.otherHostCandidates(url, 4);
    return [
      `换来源提示: ${host.length > 0 ? host : "这个站点"} 这一页没拿到正文（登录墙、拒绝匿名访问、稳定超时都会有这个结果）。`,
      "同一域名换词条、换路径、换编号，多半还是同一份壳：先别在这个域名上继续花次数。",
      others.length > 0
        ? ["改抓下面这些「别的域名」还没打开过的候选（按正文形态排过序）：", ...others.map((item, index) => `  ${index + 1}. ${item}`), "打开其中一条读原文；新闻、公告、政府/学校官网这类正文页一般是能直连的。"].join("\n")
        : "回到检索结果里挑另一个域名下的详情页（新闻、公告、官网优先），不要在同一站点里换编号。",
    ].join("\n");
  }

  /**
   * 反爬壳页的诊断与域名级拉黑。
   *
   * 判据是通用比例，不认站点：HTML 有几十 KB、抽出来的正文却只有几百字（<3%），
   * 基本就是“所有地址都返回同一份壳”的 JS 渲染页/反爬页。
   * 第一次只警告，同一域名第二次就判定抓不到，之后 web_fetch 直接跳过这个域名，
   * 省下的是最贵的那部分时间——换 id、换路径、换 UA 一轮轮重试。
   */
  private noteShellHost(url: string, chars: number, items: number, bytes: number): string {
    const host = hostOfUrl(url);
    if (host.length === 0 || bytes <= 0) return "";
    const ratio = chars / Math.max(1, bytes);
    // 列表页天然“正文短、HTML 厚”：CMS 模板把样式和脚本全内联进 HTML，
    // 152KB 的栏目页只抽出千余字——但那千余字就是 6 条带日期的真实通知。
    // 所以只要抽到成规模的列表结构，就不按比例判壳；否则官方的通知栏目页会被整站拉黑。
    const bigShell = bytes >= 20_000 && chars < 3_000 && ratio < 0.03 && items < 5;
    const shortShell = chars < 400 && items < 5 && bytes < 20_000;
    if (!bigShell && !shortShell) {
      this.shellHostHits.delete(host);
      return "";
    }
    const hit = this.shellHostHits.get(host) ?? { pages: 0, chars: 0, bytes: 0 };
    hit.pages += 1;
    hit.chars = chars;
    hit.bytes = bytes;
    this.shellHostHits.set(host, hit);
    // 只有“大 HTML + 极少正文”这种壳才升级为拉黑：它才是每个地址都一样的反爬页
    if (!bigShell) {
      return `壳页警告: 这一页只抽出 ${chars} 字正文、${items} 条列表条目，不是能当证据的正文页。`;
    }
    if (hit.pages < 2) {
      return `壳页警告: 这一页 HTML 有 ${Math.round(bytes / 1024)}KB，却只抽出 ${chars} 字正文`
        + `（正文/HTML 只有 ${(ratio * 100).toFixed(1)}%）——拿到的是 JS 渲染壳或反爬页，不是真实内容。`
        + "这种页每个地址返回的都一样；同一域名再出现一次，就会被判定为抓不到并直接跳过。";
    }
    const reason = `该域名已连续 ${hit.pages} 页都是反爬壳页（HTML 约 ${Math.round(bytes / 1024)}KB，正文只有 ${chars} 字左右）`;
    this.deadHosts.set(host, reason);
    return `反爬域名判定: ${reason}，从这个网络读不到内容。`
      + "不要再换 id/路径/UA 重试这个域名——请换第三方来源，或直接基于已有材料作答。";
  }

  /**
   * “抓错对象”检测。
   *
   * 题目点名了某个账号/人名（通常写在「」、“”、『』里），抓回来的页面正文里却连这个名字都没出现，
   * 那就是抓到了同名或无关的页面。实测：问「马王堆堆花🌸」的主页字段，
   * 抓回来的却是「酷酷kuku」「老董」——页面上的“IP属地：湖南34岁”被当成答案交了出去。
   * 只比对“题面里被引号点名的那个名字”，不认站点、不认题目内容。
   */
  private subjectMismatchNote(text: string): string {
    const names = quotedNames(this.question);
    if (names.length === 0) return "";
    const body = text.slice(0, 5_000);
    if (names.some((name) => body.includes(name))) return "";
    return `对象不符提示: 题目点名的是「${names.join("、")}」，这一页通篇没有出现这个名字——`
      + "大概率抓到了同名/无关的页面，这一页里的年龄、地区、日期、名次都不能当答案。"
      + "请回到检索结果，挑标题里就含这个名字的那一条再抓。";
  }

  /**
   * 空壳页的诊断与替代路径。
   *
   * 站点把栏目页改成 JS 渲染以后，抓回来只有一两百字导航文案：
   * 既读不到条目，也没有详情链接。这时真正能用的证据在检索结果里那些
   * 路径更长的详情页（带年月日目录、文章编号、page.htm 之类）。
   * 只按 URL 形状排序，不认站点、不认题目。
   */
  private shellPageNote(url: string, chars: number, items: number): string {
    if (chars >= 600 || items >= 5) return "";
    // 优先给“别的域名”的候选：这一页是壳，同域名的其它页多半也是壳
    const otherHosts = this.otherHostCandidates(url, 4);
    const sameHost = otherHosts.length === 0
      ? this.rankedCandidates(8)
        .filter((item) => canonicalUrlKey(item) !== canonicalUrlKey(url))
        .slice(0, 4)
      : otherHosts;
    const fresh = sameHost.map((item) => `  ${item}`);
    return [
      `空壳页提示: 这一页只抽到 ${chars} 字正文、${items} 条列表条目——它是 JS 渲染壳/登录墙/栏目说明页，不是能当证据的正文页。`,
      "不要在这一页的 list2/list3/?page= 分页上继续翻（那几页通常是同一套壳，换编号也读不到条目）。",
      fresh.length > 0
        ? ["改抓下面这些检索结果里路径更像详情页的链接（带年月日目录或文章编号的通常是正文页）：", ...fresh, "打开其中一条核对原文后再作答。"].join("\n")
        : "请回到检索结果里挑路径更长的那条（带年月日目录、文章编号、page.htm 的通常是正文页），或换第三方汇总来源。",
    ].join("\n");
  }

  /**
   * 带硬截止的模型调用。
   *
   * 网关并不遵守请求里的 timeout（实测给了 3.4s 仍然拖了 7s+），一个慢回复就能把
   * 平台预算吃穿：工具调用发出去了、结果还没回来，整轮先被平台掐掉，
   * Trace 里就是“未收到工具结果”+ 零分。这里在“必须交给收口的时间点”直接放弃这一轮，
   * 把剩下的时间留给落笔。
   */
  private async boundedChat(
    conversation: readonly Record<string, unknown>[],
    options: ChatOptions,
    hardDeadline: number,
    notes: string[],
    label: string,
  ): Promise<LlmReply | null> {
    const budget = Math.floor(hardDeadline - Date.now());
    if (budget < 1_200) {
      notes.push(`${label}：剩余 ${budget}ms 不够一次模型调用，未发起请求`);
      return null;
    }
    /**
     * 到点必须收手，但不能把请求丢在半空中。
     *
     * 过去用 Promise.race 抢跑：到点就 resolve(null) 走人，HTTP 请求还在飞。
     * 判题平台上这种「客户端走了、对端还在算」的请求结算不了，整题会被判
     * 「Token 用量异常或尚未结算」直接拒收（final2024 实测首题连拒 7 次）。
     * 改成显式 abort 并把 abort 之后的失败等回来：连接关干净了再往下走。
     */
    const controller = new AbortController();
    /**
     * 掐断的时刻 = min(本题绝对截止 - 2s, 阶段截止 + 宽限)。
     * 阶段截止（answerBy）仍然管“还发不发新调用”，但已经飞出去的这一次要给它把话说完的机会：
     * 超时链接被我们自己断掉，平台就永远拿不到这次调用的用量，交卷时整题判「Token 用量异常或尚未结算」。
     */
    const hardStop = Math.min(
      this.questionDeadline > 0 ? this.questionDeadline - 2_000 : Number.POSITIVE_INFINITY,
      hardDeadline + CALL_OVERFLOW_MS,
    );
    const windowMs = Math.max(1_000, Math.floor(hardStop - Date.now()));
    const requested = Math.max(1_000, options.timeoutMs ?? budget);
    const timer = setTimeout(() => controller.abort(), windowMs);
    try {
      return await this.llm.chat(conversation, {
        ...options,
        timeoutMs: Math.max(requested, Math.min(windowMs, requested + CALL_OVERFLOW_MS)),
        signal: controller.signal,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      notes.push(`${label}：模型调用未完成（${message.slice(0, 60)}），已放弃这一轮`);
      return null;
    } finally {
      clearTimeout(timer);
    }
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

    // 已判定为反爬/登录墙的域名：先给一次“换通道”的机会，救不回来才跳过
    // （读正文与读结构共用同一个抓取层，所以两条路共用同一份拉黑结论）
    if (tool.name === "web_fetch" || tool.name === "read_page") {
      const rawUrl = String(args.url ?? "");
      const host = hostOfUrl(rawUrl);
      /**
       * 跳转链接不是内容页：百度 /link?url=、Google /url?q= 这类地址的宿主是搜索引擎，
       * 拉黑搜索引擎是对的，但它指向的真实站点并没有被封。以前按宿主一并跳过，
       * 等于把已经搜到的结果白丢——实测 bing 结果里两条百度跳转链接被“反爬域名 baidu.com”挡掉，
       * 一条正文都没落下。跳转链接放行给抓取层，由它先解出真实地址再抓。
       */
      const viaEngine = isEngineRedirectLink(rawUrl);
      const dead = viaEngine ? undefined : this.deadHosts.get(host);
      if (viaEngine && this.deadHosts.has(host)) {
        notes.push(`跳转链接放行：先解真实地址，不按 ${host} 的反爬结论跳过`);
      }
      if (dead !== undefined) {
        const remaining = deadline - Date.now();
        /**
         * 拉黑判的是“直连读不到”，不是“换通道也读不到”：每个域名放行一次，
         * 但剩余预算不够走过一次渲染抓取时就不再折腾，直接跳过。
         *
         * 关键一条：**登录态变了，旧结论就该作废**。之前是匿名状态把它拉黑的，
         * 现在配了这个域名的 Cookie，就必须再给一次机会——否则配了 cookie 也永远走不到那条路，
         * 白名单等于形同虚设（实测：知乎被匿名失败锁死后，即使有登录态也不放行）。
         */
        const loginConfigured = (process.env.FETCH_COOKIES ?? "").toLowerCase().includes(host.replace(/^www\./, ""));
        const retryKey = loginConfigured ? `${host}#login` : host;
        if (!this.deadHostRetried.has(retryKey) && remaining > DEAD_HOST_RETRY_RESERVE_MS) {
          this.deadHostRetried.add(retryKey);
          this.deadHosts.delete(host);
          this.shellHostHits.delete(host);
          notes.push(`反爬域名 ${host} 放行一次（改走渲染/代理通道）`);
          log(dim(`  web_fetch 解除拉黑试探 · ${host}`));
        } else {
          // 拦下之后必须给出“改抓哪一条”：只说“换来源”，模型下一轮还是在同一站点换编号
          const others = this.otherHostCandidates(rawUrl, 4);
          const text = [
            `已跳过这一页：${dead}。`,
            "这个域名最近几次都回同一份反爬壳/验证页：换 id、换路径、换 UA 也读不到内容。",
            others.length > 0
              ? ["改抓下面这些别的域名下还没打开过的候选（按正文形态排过序）：", ...others.map((item, index) => `  ${index + 1}. ${item}`), "打开其中一条核对原文；不要在这个域名下继续试。"].join("\n")
              : "改走镜像：把原标题整串加引号再检索一次，取另一个域名下、正文里出现原标题那几个专有词的那一页；或者换同主题的其它来源，不要在这个域名下继续试。",
          ].join("\n");
          notes.push(`web_fetch 跳过反爬域名 ${host}`);
          this.trace?.tool(tool.name, args, text);
          log(dim(`  web_fetch 跳过（反爬域名）· ${host}`));
          return { text, citations: [] };
        }
      }
    }

    logTool(tool.name, JSON.stringify(args).slice(0, 140));

    try {
      const outcome = await tool.handler(args, ctx);
      const cost = Date.now() - startedAt;
      log(dim(`  ${tool.name} 完成 · ${cost}ms · ${outcome.text.length} 字符`));
      this.trace?.tool(tool.name, args, outcome.text);
      // 这一页明确是登录墙/匿名访问被拒：同一个域名别再逐个 URL 重来，
      // 每次重试都要花掉一次渲染超时（实测两次就是 40 多秒，够把整题预算吃干净）。
      if (tool.name === "web_fetch" && LOGIN_WALL_OUTCOME.test(outcome.text)) {
        const host = hostOfUrl(String(args.url ?? ""));
        if (host.length > 0) {
          this.deadHosts.set(host, "该站点需要登录或拒绝匿名访问（渲染通道与代理通道都试过）");
          // 已经试过一轮，不放行第二次
          this.deadHostRetried.add(host);
        }
      }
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

/**
 * 从“不相关”的读图回复里抠出图上可见文字那一段。
 * 读图指令要求模型即使判不相关也抄一行 `… | 可见文字：…`，这里只取冒号之后的内容；
 * 抠不到就返回空串，调用方据此跳过。
 */
function visibleTextOf(text: string): string {
  const match = /可见文字\s*[:：]\s*([\s\S]+)$/.exec(text ?? "");
  if (match === null) return "";
  return match[1].replace(/\s+/g, " ").trim().slice(0, 600);
}

function mentionsImage(error: unknown): boolean {
  const text = error instanceof Error ? error.message : String(error);
  return /image|vision|multimodal|image_url|unsupported content/i.test(text);
}

/**
 * 数一条答案给了几项（按「；」切，排除带句读的叙述片段）。
 *
 * 顺序枚举题（“第一篇…另一篇…”）要一项对一项：少一项就是丢一整问的分，
 * 所以“够不够项数”要和“值对不对”分开看。
 */
function answerItems(text: string): number {
  return (text ?? "")
    .split(/[；;]/)
    .map((segment) => segment.trim())
    // 项内可以有顿号/逗号（“ronna，R”是一项里的词头+符号）；只有整句叙述才不算一项
    .filter((segment) => segment.length > 0 && segment.length <= 30 && !/。/.test(segment)).length;
}

/**
 * 抓取 URL 的归一化键：协议、主机小写，路径去尾斜杠，query 丢掉“不换内容”的跟踪参数。
 *
 * 两个方向都要防：
 *   ①模型发现被拦后给同一页加 ?utm_source=1 / ?x=2，看起来是新链接，其实是那一页；
 *   ②反过来，参数本身就是页面的内容——接口类地址的区别全在 query 里
 *     （OpenAlex 的 filter、Crossref 的 query.bibliographic、CNKI 的字段检索…）。
 * 以前用的是“只保留十几个键”的白名单，②就被误伤了：filter 不同的新查询全被当成
 * “这个链接本次已经抓取过”拦掉，一次运行连拦 5 次、一个正文页都没读进来。
 * 所以改成黑名单：只丢跟踪参数，其余按名排序后原样保留。
 */
function canonicalUrlKey(raw: string): string {
  const text = String(raw ?? "").trim();
  if (text.length === 0) return "";
  let parsed: URL;
  try {
    parsed = new URL(text);
  } catch {
    return text.replace(/\/+$/, "").toLowerCase();
  }
  /** 真正“不换内容”的参数：广告归因、分享来源、会话与时间戳。其余一律算内容。 */
  const TRACKING = /^(?:utm_.*|spm|scm|from|from_source|fromsource|share|share_source|sharesource|ref|ref_src|referrer|referer|source|channel|click|clickid|click_id|fbclid|gclid|yclid|msclkid|_ga|_gl|sessionid|session_id|sid|timestamp|ts|_t|cache|nocache|_hsenc|_hsmi)$/i;
  const kept: string[] = [];
  for (const [name, value] of parsed.searchParams) {
    if (TRACKING.test(name)) continue;
    kept.push(`${name}=${value.trim()}`);
  }
  kept.sort();
  const path = parsed.pathname.replace(/\/+$/, "");
  const query = kept.length > 0 ? `?${kept.join("&")}` : "";
  return `${parsed.host.toLowerCase()}${path}${query}`;
}

/**
 * 站点路径签名：主机 + 前两段路径（/user/xxx、/@频道/videos）。
 * 同一个签名连续失败，说明整类页面都进不去，换一个 id 也白搭。
 */
/**
 * 取 URL 的站点名（去掉开头的 www.），解析失败返回空串。
 * 只用于“同一域名抓不到就别再抓”这类域名级判断，不看站点内容。
 */
function hostOfUrl(raw: string): string {
  try {
    return new URL(String(raw ?? "").trim()).hostname.toLowerCase().replace(/^www\./, "");
  } catch {
    return "";
  }
}

/** 题面里被「」、“”、『』点名的名字（2–20 字），最多三个。 */
function quotedNames(question: string): string[] {
  const names: string[] = [];
  const pattern = /「([^」]{2,20})」|“([^”]{2,20})”|『([^』]{2,20})』/g;
  for (const match of String(question ?? "").matchAll(pattern)) {
    const name = (match[1] ?? match[2] ?? match[3] ?? "").trim();
    if (name.length >= 2 && !names.includes(name)) names.push(name);
    if (names.length >= 3) break;
  }
  return names;
}

function fetchSignature(raw: string): string {
  const text = String(raw ?? "").trim();
  let parsed: URL;
  try {
    parsed = new URL(text);
  } catch {
    return text.toLowerCase();
  }
  const segments = parsed.pathname.split("/").filter((item) => item.length > 0).slice(0, 2);
  return `${parsed.host.toLowerCase()}/${segments.join("/")}`;
}

/**
 * 按 URL 形状判断“像不像正文页”。
 *
 * 只用通用形态特征：带年月日目录（/2017/0524/）、带长数字 ID、带文章编号前缀、
 * 以 page.htm/art_xxx.html 这类单篇结尾；栏目分页（list.htm、list2.htm、index.htm）扣分。
 * 不看域名、不看题目——任何站点都能用，也不会把某一站的写法吃进代码里。
 */
function detailPathScore(raw: string): number {
  const text = String(raw ?? "").trim();
  let path: string;
  try {
    path = new URL(text).pathname;
  } catch {
    return 0;
  }
  let score = 0;
  if (/\/(?:19|20)\d{2}\//.test(path)) score += 2;
  if (/\/\d{5,}/.test(path)) score += 2;
  if (/\/(?:c\d+a\d+|article|news|content|detail|post|info)\//i.test(path)) score += 1;
  if (/[a-z0-9_-]\.(?:html?|shtml|psp)$/i.test(path)) score += 1;
  // 栏目页/分页/首页：模型最容易在这里顺着 list2、list3 一路翻空壳
  if (/\/list\d*(?:\.[a-z]+)?$/i.test(path)) score -= 3;
  if (/\/(?:index|default)(?:\.[a-z]+)?$/i.test(path)) score -= 3;
  return score;
}

/**
 * 候选链接的“来源形态”分：越高越该先打开。
 *
 * 只用地址形状 + 本轮抓取状态，不看站点内容、不看题目：
 * ① 单篇正文的形态（年月日目录、长数字 ID、article/news/detail 段、.html 结尾）加分；
 * ② 词条/百科/问答/聚合入口减分——这类页面主体是别人写的摘要，正文薄、时效差；
 * ③ 站点首页/栏目根减分；
 * ④ 本轮已经抓失败过的域名大幅垫底，已打开过但没失败的轻微垫底（鼓励换域名）。
 * 依据是实测结果，不是任何一道题的专属规则。
 */
export function sourceRank(
  raw: string,
  seen: { failedHosts: ReadonlySet<string>; fetchedHosts: ReadonlySet<string> },
): number {
  const text = String(raw ?? "").trim();
  const host = hostOfUrl(text);
  let score = detailPathScore(text);
  let path: string;
  try {
    path = new URL(text).pathname;
  } catch {
    return score;
  }
  // 段内带长编号（/newsDetail_forward_30123456 这类）同样是“某一篇”，不是栏目根
  if (/\d{5,}/.test(path)) score += 1;
  // 词条/词库/问答/聚合入口：页面写的是“关于这个词的摘要”，不是一篇报道
  if (/(?:\/item\/|\/wiki\/|\/lemma\/|\/baike\/|\/question\/|\/answer\/|\/zhidao\/|\/wenda\/|\/tag\/)/i.test(path)) {
    score -= 3;
  }
  /**
   * 站点首页/栏目根才算“不是正文页”：只按路径深度扣分会误伤
   * 单段式文章地址（/newsDetail_forward_30123456），所以除了深度还要看
   * 有没有长编号、有没有 .html 结尾这些“这是一篇”的痕迹。
   */
  const depth = path.split("/").filter((segment) => segment.length > 0).length;
  if (depth <= 1 && !/\d{4,}/.test(path) && !/[a-z0-9_-]\.(?:html?|shtml)$/i.test(path)) score -= 2;
  if (host.length > 0 && seen.failedHosts.has(host)) score -= 8;
  else if (host.length > 0 && seen.fetchedHosts.has(host)) score -= 1;
  return score;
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
