/**
 * 数值自洽检查：只「报告」，不「改写」。
 *
 * 以前这里是 alignNumericAnswer / alignAnswerUnit，直接替模型把答案改成另一个数。
 * 那种做法等于代码在替模型做事实校验和推理，评审时会被当成“对题目写死”。
 * 现在改成：把「你说的值材料里没有」这件事连同材料里真正出现的候选值一起交回给模型，
 * 由模型自己决定改还是不改。代码只负责核对，不负责下结论。
 */

import { isPlaceholderAnswer } from "./answer.ts";
import { chineseNameHints, gapHints } from "./gap.ts";
import { subjectCoverageHint, planSubjects } from "./subjects.ts";

const UNIT_SCALE: Readonly<Record<string, number>> = {
  千: 1e3,
  万: 1e4,
  百万: 1e6,
  千万: 1e7,
  亿: 1e8,
};

/** 数值型问题：答案大概率是一个数。只有这类问题才值得做数值核对。 */
const NUMERIC_QUESTION = /多少|几个|几家|几次|数量|总数|金额|开支|收入|营收|利润|亏损|市值|占比|比例|单价|费用|美元|元|万|亿/;

/** 金额/数量的币种后缀，跨量级比较时保留原文写法。 */
const CURRENCY = /(美元|港元|港币|人民币|元)/;

interface UnitNumber {
  /** 原文写法，例如 “5,733千”。 */
  readonly raw: string;
  /** 按单位折算到基础单位后的数值。 */
  readonly base: number;
  readonly unit: string | null;
}

/** 抽出文本里所有“数字＋可选单位”，并把单位折算成基础值。 */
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

/** 量级相近：差 10 倍或 100 倍，通常是单位口径写错（千/万、万/亿）。 */
function nearScale(a: number, b: number): boolean {
  return [1, 10, 100, 0.1, 0.01].some((factor) => sameAmount(a, b * factor));
}

export interface GroundingReport {
  /** 是否真的做了核对（题目是数值型且答案里有数字）。 */
  readonly checked: boolean;
  /** 答案里的主数值能否在材料里找到同量级出处。 */
  readonly grounded: boolean;
  /** 答案里的主数值原文。 */
  readonly answerNumber: string;
  /** 材料里形态或量级接近的候选值（去重后最多 5 个）。 */
  readonly candidates: readonly string[];
  /** 给模型看的一句话提示；无须提示时为 null。 */
  readonly hint: string | null;
}

/**
 * 核对答案里的数值是否真的出现在材料里。
 * 不修改答案，只返回一份报告，供 Agent 在收口那一轮把事实摆给模型看。
 */
export function checkGrounding(
  answer: string,
  question: string,
  evidence: readonly string[],
): GroundingReport {
  const empty: GroundingReport = {
    checked: false,
    grounded: true,
    answerNumber: "",
    candidates: [],
    hint: null,
  };

  if (evidence.length === 0 || !NUMERIC_QUESTION.test(question)) return empty;

  const answerNumbers = numbersWithUnit(answer);
  if (answerNumbers.length === 0) return empty;

  const main = answerNumbers[0];
  const haystack = evidence.join("\n");
  const evidenceNumbers = numbersWithUnit(haystack);

  // 主数值在材料里有同量级出处；
  // 纯数字答案（没写单位）额外允许按字面匹配，避免把“2024”当成“2024万”去比。
  const grounded = evidenceNumbers.some((item) => sameAmount(item.base, main.base))
    || (main.unit === null && haystack.replace(/,/g, "").includes(main.raw.replace(/,/g, "")));
  if (grounded) {
    const unitHint = checkUnitWording(answer, question);
    return {
      checked: true,
      grounded: true,
      answerNumber: main.raw,
      candidates: [],
      hint: unitHint,
    };
  }

  // 材料里量级相近的值：最可能是同一事实的不同单位写法，交给模型自己判断
  const candidates: string[] = [];
  for (const item of evidenceNumbers) {
    if (!nearScale(item.base, main.base)) continue;
    if (candidates.includes(item.raw)) continue;
    candidates.push(item.raw);
    if (candidates.length >= 5) break;
  }

  const currency = CURRENCY.exec(answer)?.[1] ?? "";
  const list = candidates.length > 0 ? `材料里量级相近的写法有：${candidates.join("、")}` : "材料里没有量级相近的数值";
  return {
    checked: true,
    grounded: false,
    answerNumber: main.raw,
    candidates,
    hint: `你给的数值「${main.raw}」在上面的材料原文里找不到出处；${list}。请回到材料核对口径（单位、币种、年份）后再决定最终答案，不要自己推算${currency.length > 0 ? `，金额沿用原文的${currency}写法` : ""}。`,
  };
}

// ------------------------------------------------------------------ 日期核对

/** 答案里出现的日期（统一成 YYYY-MM-DD，便于跨写法比对）。 */
interface DateHit {
  readonly iso: string;
  /** 在原文里的字符位置，用来取上下文判断“发布”还是“举行”。 */
  readonly index: number;
}

const DATE_PATTERN = /(20\d{2})\s*[年\-/.]\s*(\d{1,2})\s*[月\-/.]\s*(\d{1,2})\s*日?/g;

function datesIn(text: string): DateHit[] {
  const hits: DateHit[] = [];
  DATE_PATTERN.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = DATE_PATTERN.exec(text)) !== null) {
    const month = Number(match[2]);
    const day = Number(match[3]);
    if (month < 1 || month > 12 || day < 1 || day > 31) continue;
    hits.push({
      iso: `${match[1]}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`,
      index: match.index,
    });
  }
  return hits;
}

/** 问题问的是“实际发生/生效”的时间，而不是公告发布的时间。 */
const EVENT_TIME_QUESTION = /举行|举办|召开|开展|实际|当天|生效|开始|结束|开幕|报告时间/;/** 材料里表示“发布/更新”的措辞。 */
const ANNOUNCE_WORDS = /发布|印发|通知|公告|更新|刊登|上传|公示/;
/** 材料里表示“实际发生”的措辞。 */
const EVENT_WORDS = /举行|举办|召开|报告时间|活动时间|会议时间|开幕|开展/;

/**
 * 日期核对：答案里的日期要么在原文里能找到，要么说明白“这是发布时间，不是举行时间”。
 * 只报告，不改写——模型自己决定回去查正文还是保留。
 */
export function checkDateGrounding(
  answer: string,
  question: string,
  evidence: readonly string[],
): string | null {
  const answerDates = datesIn(answer);
  if (answerDates.length === 0 || evidence.length === 0) return null;

  const haystack = evidence.join("\n");
  const evidenceDates = datesIn(haystack);
  const known = new Set(evidenceDates.map((item) => item.iso));

  const missing = [...new Set(answerDates.map((item) => item.iso))].filter((iso) => !known.has(iso));
  if (missing.length > 0) {
    const sample = [...new Set(evidenceDates.map((item) => item.iso))].slice(0, 6);
    const tail = sample.length > 0 ? `（材料里出现的日期有：${sample.join("、")}）` : "（材料里没有任何完整年月日）";
    return `答案里的日期 ${missing.join("、")} 在材料原文里找不到原样出处${tail}。请回到正文核对年月日，不要按标题或摘要里的时间推算。`;
  }

  if (!EVENT_TIME_QUESTION.test(question)) return null;

  for (const date of answerDates) {
    const hit = evidenceDates.find((item) => item.iso === date.iso);
    if (hit === undefined) continue;
    const window = haystack.slice(Math.max(0, hit.index - 32), hit.index + 18);
    if (ANNOUNCE_WORDS.test(window) && !EVENT_WORDS.test(window)) {
      return `材料里 ${date.iso} 紧邻“发布/通知/更新”这类措辞，而题目问的是实际举行/生效的时间。请继续查正文、海报、附件或会议通知里的“报告时间/活动时间”，确认后再写。`;
    }
  }
  return null;
}

/**
 * 多对象日期题的对象—日期绑定。
 *
 * 实测（南邮题）：答案写「5月24日；6月12日」——6月12日那一页确实存在，但那一页的
 * 报告人是 Dr. Kewei Sha、地点是三牌楼校区第二会议室，跟题目里的盛胜利和 327 会议室
 * 都不是一回事；它只是同一批讲座通知里挨着的另一条。日期能“在材料里找到”
 * 并不等于“属于这个对象”。
 *
 * 判据：每个日期必须在同一段文字里和对应的对象同框（±120 字以内），
 * 且只需要文本共现，不认人名格式、不认站点、不认题目。
 * 只在“多对象 + 日期个数与对象个数一致”时启用，其余情况交给别的核对。
 */
export function checkDateSubjectBinding(input: {
  readonly answer: string;
  readonly evidence: readonly string[];
  readonly subjects: readonly string[];
}): string | null {
  const subjects = input.subjects.filter((item) => item.trim().length >= 2);
  if (subjects.length < 2) return null;
  const answerDates = [...new Set(datesIn(input.answer).map((item) => item.iso))];
  if (answerDates.length !== subjects.length) return null;

  const unbound: string[] = [];
  for (const [index, iso] of answerDates.entries()) {
    const subject = subjects[index] ?? "";
    const [year, month, day] = iso.split("-");
    const matcher = new RegExp(
      `${year}\\s*[年\\-/.]\\s*${Number(month)}\\s*[月\\-/.]\\s*${Number(day)}\\s*日?`,
      "g",
    );
    const bound = input.evidence.some((chunk) => {
      matcher.lastIndex = 0;
      let match: RegExpExecArray | null;
      while ((match = matcher.exec(chunk)) !== null) {
        const window = chunk.slice(Math.max(0, match.index - 120), match.index + 160);
        if (window.includes(subject)) return true;
      }
      return false;
    });
    if (!bound) unbound.push(`${subject} → ${iso}`);
  }
  if (unbound.length === 0) return null;
  return `这几组日期在材料里没有和对应对象出现在同一段（${unbound.join("；")}）。`
    + "同一批讲座通知里挨着的另一条不是这个对象的报告：请打开该对象自己那条通知，按“报告人 + 时间 + 地点”三个字段一起对，"
    + "报告人或地点对不上的日期一律不能用；实在对不上就写“无法确认”。";
}

/**
 * 从正文里把「对象 → 日期」直接绑出来（多对象日期题的兜底）。
 *
 * 和摘要兜底不同，这里只认正文里跟对象同框的日期：每个对象在正文里出现的位置
 * 前后 ±200 字找完整日期，取距离最近的、且前面不是「发布/通知/上传」的那个。
 * 都绑得上才拼成「日期A；日期B」，有一个绑不上就返回空串——
 * 宁可交「无法确认」，也不能把同一批通知里挨着的另一条算进来。
 */
export function extractBoundDates(input: {
  readonly question: string;
  readonly evidence: readonly string[];
  readonly subjects: readonly string[];
}): string {
  const subjects = input.subjects.filter((item) => item.trim().length >= 2);
  if (subjects.length < 2) return "";
  if (!/日期|时间|何时|哪天|几月|何日|年份|哪一年/.test(input.question)) return "";

  const values: string[] = [];
  for (const subject of subjects) {
    let best: { readonly iso: string; readonly distance: number } | null = null;
    for (const chunk of input.evidence) {
      let index = chunk.indexOf(subject);
      while (index >= 0) {
        const start = Math.max(0, index - 180);
        const end = Math.min(chunk.length, index + 220);
        for (const hit of datesIn(chunk.slice(start, end))) {
          const absolute = start + hit.index;
          const before = chunk.slice(Math.max(0, absolute - 24), absolute);
          if (/发布|通知|公告|更新|上传|公示|刊登/.test(before)) continue;
          const distance = Math.abs(absolute - index);
          if (best === null || distance < best.distance) best = { iso: hit.iso, distance };
        }
        index = chunk.indexOf(subject, index + subject.length);
      }
    }
    if (best === null) return "";
    const [year, month, day] = best.iso.split("-");
    values.push(`${Number(year)}年${Number(month)}月${Number(day)}日`);
  }
  return values.join("；");
}

// ------------------------------------------------------------------ 覆盖度核对

/** 题目要求逐项给出多个对象的结果。 */
const MULTI_TARGET_QUESTION = /分别|各自|各是|两篇|两场|两位|两个|两项|三篇|三场|三位|多个|逐项|每一项/;
/** 题目要求统计条数/个数。 */
const COUNT_QUESTION = /多少(条|个|篇|场|次|所|家|项|份|位|人|名)|共(有|计)?\s*多少|总数|数量是/;

/**
 * 页面自己声明的总数：“共 16 条”“共计 8 项”“共 2 页”。
 * 位数放宽到 9：原来是 1~4 位，“共 21477 个回答”这种五位数永远匹配不上，
 * 兜底抽值和核对都没法用（知乎那题抽到的全是 0，就是这个上限卡住的）。
 */
const DECLARED_TOTAL = /共\s*(?:有|计)?\s*(\d{1,9})\s*(条|项|篇|个|场|次|份|人|位|名|所|家)/g;
const DECLARED_PAGES = /共\s*(\d{1,3})\s*页/g;

/**
 * 计数题核对：答案里的数字要能和材料里“页面自己声明的总数”对上。
 * 只在该对不上时提示，不替模型改数字——列表可能跨页，改错比不改更糟。
 */
export function checkDeclaredTotal(
  answer: string,
  question: string,
  evidence: readonly string[],
): string | null {
  if (evidence.length === 0 || !COUNT_QUESTION.test(question)) return null;

  const answerNumber = /^\s*(\d{1,5})\s*(?:条|项|篇|个|场|次|份|人|位|名)?[\s。.]*$/.exec(answer)?.[1];
  if (answerNumber === undefined) return null;

  // 题目没写统计单位（“共多少”）时不做这项核对：口径不明，硬比只会误伤
  const unit = /(条|项|篇|个|场|次|份|人|位|名|所|家)/.exec(question)?.[1];
  if (unit === undefined) return null;
  const haystack = evidence.join("\n");

  const totals: string[] = [];
  DECLARED_TOTAL.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = DECLARED_TOTAL.exec(haystack)) !== null) {
    if (match[2] !== unit) continue;
    const value = String(Number(match[1]));
    if (!totals.includes(value)) totals.push(value);
  }
  if (totals.length === 0) return null;
  if (totals.includes(String(Number(answerNumber)))) return null;

  const pages: string[] = [];
  DECLARED_PAGES.lastIndex = 0;
  while ((match = DECLARED_PAGES.exec(haystack)) !== null) {
    const value = String(Number(match[1]));
    if (!pages.includes(value)) pages.push(value);
  }

  return `你给的是 ${answerNumber}，但材料里页面自己声明的是“共 ${totals.join("/")} ${unit}”`
    + (pages.length > 0 ? `、“共 ${pages.join("/")} 页”` : "")
    + "。请以页面声明总数为准，并核对：是否还有下一页没翻、栏目是否选对（不是学院首页而是通知公告栏目）、有没有把同一批内容重复计数。";
}

// ------------------------------------------------------------------ 答案形态核对

/** 题目问的是时间。 */
const TIME_QUESTION = /何时|什么时候|哪天|哪一年|哪年|日期|时间|年月日/;
/** 题目问的是比例/百分比。 */
const PERCENT_QUESTION = /比例|百分比|占比|百分之|%|％/;

/**
 * 答案形态核对：只判断“答的东西是不是题目要的那一类”，不判断事实对错。
 * 数量题写成一句话、时间题写成人名、多对象题只答一半，都属于“答非所问”。
 */
export function checkAnswerShape(question: string, answer: string): string | null {
  const value = answer.trim();
  if (value.length === 0) return null;

  if (COUNT_QUESTION.test(question) && !/\d/.test(value) && !/[一二三四五六七八九十百千]+(?:条|项|篇|个|场|次|份|人|位|名)/.test(value)) {
    return "题目问的是数量，你的答案里没有任何数字。请回到列表页/表格/正文，把页面自报的条数或可数的条目写成数字。";
  }

  // 计数题答 0：绝大多数情况是栏目选错 / 没翻到目标时间段 / 只看了第一页，
  // 而不是这个区间真的没有内容。0 交上去等于放弃，逼它先确认证据再决定。
  if (COUNT_QUESTION.test(question)) {
    const zero = /^\s*0\s*(?:条|项|篇|个|场|次|份|人|位|名|页)?\s*[。.]?\s*$/.exec(value);
    if (zero !== null) {
      return "你给的是 0。列表页没翻到目标时间段、栏目选错、或只看了第一页，都会数出 0。"
        + "请先确认栏目和分页（尤其是“下一页”链接）再作答；确认不了就写“无法确认”，不要用 0 凑数。";
    }
  }

  if (TIME_QUESTION.test(question) && !/(?:19|20)\d{2}|月|日|年/.test(value)) {
    return "题目问的是时间，你的答案里没有年月日。请回到正文核对日期，并区分“发布/更新”与“活动/报告/生效”的时间。";
  }

  if (MULTI_TARGET_QUESTION.test(question)) {
    const segments = value.split(/[；;]+/).map((part) => part.trim()).filter((part) => part.length > 0);
    if (segments.length < 2) {
      return "题目要求按对象分别给出结果（分别/各自/两篇/两位…）。请按提问顺序把每个对象的结果分开写，用「；」分隔，并带上对应的人名或名称。";
    }
  }
  return null;
}

/**
 * 最后一手：模型交出的是计划句/标记而不是答案时，从材料里取一个最可能的字面值。
 *
 * 只做两种高精度抽取，不猜人名、不猜日期：
 *   - 数量题：页面自报的“共 N 单位”，或本页可数的条数；
 *   - 比例题：材料里出现的第一个百分比。
 * 抽不到就返回空串，由上层决定怎么收口。
 */
export function extractEvidenceAnswer(question: string, evidence: readonly string[]): string {
  if (evidence.length === 0) return "";
  const haystack = evidence.join("\n");
  // 先确认证据真的在讲这道题的主角，再抽值——否则“共 0 个”会被当成答案
  if (!evidenceMentionsSubject(question, haystack)) return "";

  if (COUNT_QUESTION.test(question)) {
    const unit = /(条|项|篇|个|场|次|份|人|位|名|所|家)/.exec(question)?.[1];
    if (unit !== undefined) {
      DECLARED_TOTAL.lastIndex = 0;
      let match: RegExpExecArray | null;
      while ((match = DECLARED_TOTAL.exec(haystack)) !== null) {
        const total = Number(match[1]);
        // “共 0 条/共 0 个”在页面上通常是空栏目或计数器占位，不能当答案交上去
        if (total <= 0) continue;
        if (match[2] === unit) return String(total);
      }
      const listed = new RegExp(`本页\\s*(\\d{1,9})\\s*${unit}`).exec(haystack);
      if (listed !== null && Number(listed[1]) > 0) return String(Number(listed[1]));
    }
  }

  if (PERCENT_QUESTION.test(question)) {
    const bound = boundPercent(question, haystack);
    if (bound.length > 0) return bound;
  }

  // 时间题：优先取页面里“活动/报告时间”这类实际发生时间，没有就取第一个完整年月日
  if (TIME_QUESTION.test(question)) {
    const event = /(报告时间|讲座时间|活动时间|会议时间|举行时间|举办时间|答辩时间)[^\d]{0,10}(20\d{2}\s*[-/年]\s*\d{1,2}\s*[-/月]\s*\d{1,2})/.exec(haystack);
    if (event !== null) return normalizeDate(event[2]);
    const first = datesIn(haystack)[0];
    if (first !== undefined) return first.iso;
  }

  // 榜单/名单题：视觉读数已经把名单逐行抄成 `No.1 | 昵称 | 互动数:1676`，
  // 但收口那一轮被网关掐成空消息时，代码手上其实早就有答案——把第一名搬出来即可。
  const ranked = topRankedName(question, haystack);
  if (ranked.length > 0) return ranked;

  return "";
}

/** 百分比四处出现的形态：`3%`、`3.5 ％`、`1,234%`。 */
const PERCENT_PATTERN = /(\d[\d,]*(?:\.\d+)?)\s*[%％]/g;
/** 口径绑定窗口：百分比前后各取多少字符算“同一句话”。 */
const PERCENT_WINDOW = 160;
/**
 * 口径词离数字多远还认。
 *
 * 只让词组（`broad filter`）和中文口径词（`宽过滤`）参与绑定，单个英文词一律不用：
 * 单词太宽，`we filtered the corpus ... 8% of documents` 里 8% 离 filter 只有二十来个字符，
 * 会被认成“宽过滤的数”——实测就是这么把 8% 交上去的。整页只有 `filter` 而没有词组时，
 * 按“宁可写无法确认”处理：口径绑不上就不给值，绝不拿一个看着像的数交上去。
 */
const PERCENT_BIND_DISTANCE = 120;

type PercentHit = {
  readonly value: string;
  readonly at: number;
  /** 数字在窗口里的位置，用来算口径词到数字的距离。 */
  readonly offset: number;
  readonly text: string;
};

function percentHits(haystack: string): PercentHit[] {
  const hits: PercentHit[] = [];
  PERCENT_PATTERN.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = PERCENT_PATTERN.exec(haystack)) !== null) {
    const from = Math.max(0, match.index - PERCENT_WINDOW);
    const to = Math.min(haystack.length, match.index + PERCENT_WINDOW);
    hits.push({
      value: match[1],
      at: match.index,
      offset: match.index - from,
      text: haystack.slice(from, to).toLowerCase(),
    });
  }
  return hits;
}

/**
 * 问句里的口径词：题目问的是哪一路数值（宽过滤 broad filter，而不是窄过滤 narrow filter）。
 *
 * 两个来源：括号夹注（`宽过滤（broad filter）` 取中文头 + 英文词组）和题面里的英文连续词组。
 * 单个英文词不收：`filter`/`token` 这类词在页面里到处都有，拿它绑定等于没绑。
 */
function askQualifiers(question: string): string[] {
  const out = new Set<string>();
  for (const match of question.matchAll(/([\u4e00-\u9fa5]{2,12})\s*[（(]([^）)]{2,60})[）)]/g)) {
    out.add(match[1]);
    const words = match[2].match(/[A-Za-z][A-Za-z0-9'’-]*/g) ?? [];
    if (words.length >= 2) out.add(words.slice(0, 2).join(" "));
  }
  for (const run of question.matchAll(/[A-Za-z][A-Za-z0-9'’-]*(?:\s+[A-Za-z][A-Za-z0-9'’-]*)+/g)) {
    const words = run[0].split(/\s+/);
    for (let i = 0; i < words.length; i++) {
      if (i + 1 < words.length) out.add(`${words[i]} ${words[i + 1]}`);
      if (i + 2 < words.length) out.add(`${words[i]} ${words[i + 1]} ${words[i + 2]}`);
    }
  }
  return [...out].map((token) => token.toLowerCase()).filter((token) => token.length >= 2);
}

/**
 * 只在“有的窗口有、有的窗口没有”的口径词才算数。
 * `Anthropic`/`token` 这种到处都是的词对区分口径没有意义，留着只会把分数拉平。
 *
 * 口径词按长度从长到短排：`broad filter` 比 `filter` 更specific，
 * 同一句里既写 narrow filter 又写 broad filter 时，只有长词组分得开口径。
 */
function discriminatingQualifiers(question: string, windows: readonly string[]): string[] {
  if (windows.length < 2) return [];
  return askQualifiers(question)
    .filter((token) => {
      const present = windows.filter((window) => window.includes(token)).length;
      return present > 0 && present < windows.length;
    })
    .sort(compareQualifierPriority);
}

/**
 * 口径词的优先级：词组 > 单词。
 *
 * 实测（同一页）：`spontaneous misalignment from 1-2%` 里，题面取到的单词 `misalignment`
 * 离 2% 只有 7 个字符，比 `broad filter` 离 3% 的 20 个字符还近——只按距离排就把 2% 认成答案。
 * 单词多半是话题词，词组才是“修饰这个数的口径”，所以词组一律排在单词前面。
 */
function compareQualifierPriority(left: string, right: string): number {
  const phrase = (token: string): number => (/[\u4e00-\u9fa5]/.test(token) || /\s/.test(token) ? 0 : 1);
  const byKind = phrase(left) - phrase(right);
  if (byKind !== 0) return byKind;
  return right.length - left.length;
}

/** 口径词在这个数字**之前**最近一次出现的位置离它多远；没出现就不算（返回无穷）。 */
function qualifierGapBefore(hit: PercentHit, token: string): number {
  let best = Number.POSITIVE_INFINITY;
  let from = 0;
  for (;;) {
    const at = hit.text.indexOf(token, from);
    if (at < 0) break;
    const end = at + token.length;
    if (end <= hit.offset) {
      const gap = hit.offset - end;
      if (gap < best) best = gap;
    }
    from = at + token.length;
  }
  return best;
}

/** 口径词在这个数字**之后**最近一次出现的位置离它多远。 */
function qualifierGapAfter(hit: PercentHit, token: string): number {
  let best = Number.POSITIVE_INFINITY;
  let from = 0;
  for (;;) {
    const at = hit.text.indexOf(token, from);
    if (at < 0) break;
    if (at >= hit.offset) {
      const gap = at - hit.offset;
      if (gap < best) best = gap;
    }
    from = at + token.length;
  }
  return best;
}

/**
 * 这个口径词允许的绑定距离。
 *
 * 只有词组（`broad filter`）和中文口径词（`宽过滤`）会走到这里，单个英文词在
 * askQualifiers 阶段就滤掉了，所以所有口径词共用一个距离即可。
 */
function bindLimit(): number {
  return PERCENT_BIND_DISTANCE;
}

/**
 * 材料里离口径词最近的那个百分比。
 *
 * 两层优先：先按口径词的具体程度（`broad filter` 优先于通用的 `filter`），再按距离。
 * 只按距离排会让 0.15% 这种“前面挨着通用 filter”的数字压过“前面写着 broad filter”的 3%。
 * 只认前置写法（`a broad filter removed 3%`）；整页都没有前置写法时，才退一步认反向写法——
 * 反着认会让同一句里 0.15% 也沾上后面的 broad filter（中间只隔十来个字符）。
 */
function nearestQualifiedHit(hits: readonly PercentHit[], qualifiers: readonly string[]): PercentHit | null {
  for (const afterOnly of [false, true]) {
    for (const token of qualifiers) {
      let best: PercentHit | null = null;
      let bestGap = Number.POSITIVE_INFINITY;
      const limit = bindLimit();
      for (const hit of hits) {
        const gap = afterOnly ? qualifierGapAfter(hit, token) : qualifierGapBefore(hit, token);
        if (gap <= limit && gap < bestGap) {
          best = hit;
          bestGap = gap;
        }
      }
      if (best !== null) return best;
    }
  }
  return null;
}

/**
 * 同页多值题的口径绑定：百分比必须落在问句限定的那个口径附近，不能拿全材料第一个。
 *
 * 实测（Anthropic 预训练数据博客）：题目问“宽过滤（broad filter）移除了多少 token 比例”，
 * 同一页里有窄过滤 0.15%、宽过滤 3%、未过滤 1–2%、生产模型 25%/16%……出口的
 * “材料里第一个百分比”抽到 8%（页面别处的数字），答案口径整个错位。
 *
 * 判据不是“窗口里出现过口径词”——`A narrow filter removed 0.15% ... and a broad filter removed 3%`
 * 这一句里两个词都在，谁都会被判成“出现过”；也不只是距离——反着算 0.15% 反而离 broad filter 更近。
 * 认的是“口径词写在前面、数字跟着”的那一处。
 * 只有一个百分比时保持原行为；口径词和哪个数都对不上时返回空串——宁可不给值。
 */
export function boundPercent(question: string, haystack: string): string {
  const hits = percentHits(haystack);
  if (hits.length === 0) return "";
  if (hits.length === 1) return `${hits[0].value}%`;
  const asked = askQualifiers(question);
  let qualifiers = discriminatingQualifiers(question, hits.map((hit) => hit.text));
  if (qualifiers.length === 0) {
    // 整页只有一两句时，所有口径词在每处都看得到，“区分度”判不出来；
    // 这时退回“按具体程度 + 前置”取最近的那个，不能直接抓第一个
    if (asked.length === 0) return `${hits[0].value}%`;
    // 题目点了口径（`宽过滤（broad filter）`），材料里却一个口径词都没有：
    // 说明这页根本没在讲题目问的那件事，别把页面里的第一个数字当答案
    if (!hits.some((hit) => asked.some((token) => hit.text.includes(token)))) return "";
    qualifiers = [...asked].sort(compareQualifierPriority);
  }
  const bound = nearestQualifiedHit(hits, qualifiers);
  if (bound === null) return "";
  return `${bound.value}%`;
}

/**
 * 口径核对：答案给的百分比，在材料里没有挨着题目限定的口径词，而别的数字紧挨着它时，
 * 把这个口径下的字面值摆给模型看。只报告、不改写答案。
 */
export function checkNumberQualifier(
  question: string,
  answer: string,
  evidence: readonly string[],
): string | null {
  if (!PERCENT_QUESTION.test(question)) return null;
  const percent = /^(\d[\d,]*(?:\.\d+)?)\s*[%％]$/.exec(answer.trim());
  if (percent === null) return null;
  const haystack = evidence.join("\n");
  const hits = percentHits(haystack);
  if (hits.length < 2) return null;
  const qualifiers = discriminatingQualifiers(question, hits.map((hit) => hit.text));
  if (qualifiers.length === 0) return null;
  const target = nearestQualifiedHit(hits, qualifiers);
  if (target === null) return null;
  // 参考答案的就是口径对上的那一个，别再打回
  if (target.value === percent[1]) return null;
  // 自己答的这个值在材料里就没出现过，属于“无出处”，交给别的核验，不要重复报
  if (!hits.some((hit) => hit.value === percent[1])) return null;
  const snippet = haystack
    .slice(Math.max(0, target.at - 60), target.at + 40)
    .replace(/\s+/g, " ")
    .trim();
  return `你答的是 ${percent[1]}%，但材料里紧挨着「${qualifiers[0]}」的是 ${target.value}%（原文：…${snippet}…）。`
    + "同一页有多个口径不同的数值，请按题目问的那个口径重取，别拿别的口径的数当答案。";
}

/** 连续汉字片段（长度≥3）：专名基本都落在这类片段里。 */
function cjkRuns(text: string): string[] {
  return text.match(/[\u4e00-\u9fa5]{3,}/g) ?? [];
}

/** 一个片段里所有 3~8 字的子串：题面不写书名号时，专名是靠这种对齐才认得出来的。 */
function cjkWindows(run: string, min = 3, max = 8): string[] {
  const out: string[] = [];
  for (let size = min; size <= Math.min(max, run.length); size += 1) {
    for (let start = 0; start + size <= run.length; start += 1) {
      out.push(run.slice(start, start + size));
    }
  }
  return out;
}

/** 两段等长文字里位置对不上的字数。 */
function mismatches(left: string, right: string): number {
  let count = 0;
  for (let i = 0; i < left.length; i += 1) if (left[i] !== right[i]) count += 1;
  return count;
}

/**
 * 专名近形漂移：检索式里出现了“和题面某个名字只差一个字、其余字同序”的片段。
 *
 * 实测（「机械入宋」制作成本）：模型把「机械入宋」写成了「持械入宋」，
 * 检索、抓取、记账一路照做，整轮都在查另一个东西，最后只能交“无法确认”。
 * 这种错法靠“专名必须在检索式里原样出现”判不出来（改名后照样有汉字），
 * 但“只差一个字、其余对齐”这个形状非常特异：同义词不会只差一个字还保持同序。
 *
 * 两道精度闸门（都是实测踩出来的）：
 *   ① 只认检索式里**整段**的中文词（空格/标点隔开的那一段），不认它的子串：
 *      「赵丽颖 红果纠 红果短 纠纷」里的「红果短」是随手拼的碎片，
 *      和题面的「红果纠」只差一个字，按子串比会把这四条全都判成写串，白耗检索额度。
 *   ② 长度至少 4 字：3 字窗口的重合度太高，误报远多于真报。
 *
 * 只报“疑似”，不改写检索式：题面本身写错的情况确实存在（老师给的标题可能是笔误），
 * 那时模型可以把两种写法一起放进检索式，仍然算它查过。
 */
export function nearNameDrift(question: string, query: string): { wrote: string; meant: string } | null {
  const questionWindows = cjkRuns(question).flatMap((run) => cjkWindows(run, 4, 8));
  if (questionWindows.length === 0) return null;
  // 检索式这一侧只看整段词：碎片不是“写法”，是拼检索式时留下的切片
  const queryRuns = cjkRuns(query).filter((run) => run.length >= 4 && run.length <= 8);
  if (queryRuns.length === 0) return null;
  let best: { wrote: string; meant: string } | null = null;
  for (const wrote of queryRuns) {
    // 照题面原样写的片段不算漂移
    if (questionWindows.includes(wrote)) continue;
    for (const meant of questionWindows) {
      if (meant.length !== wrote.length) continue;
      if (mismatches(wrote, meant) !== 1) continue;
      // 已经带上题面写法的检索式（两种写法并列）也不拦：那是模型在核对笔误
      if (query.includes(meant)) continue;
      if (best === null || meant.length > best.meant.length) best = { wrote, meant };
    }
  }
  return best;
}

/**
 * 从视觉读数的名单里取第一名（只认“多行名次表”，不认单行海报）。
 *
 * 榜单帖的截图会被读成若干行 `No.N | 名称 | 数值`；奖品海报也会写 No.1，但那一行是奖品
 * （“正装粮2kg*1”），不是人名。所以这里要求：至少 3 行名次、题目问的是昵称/名称、取到的
 * 值不带数量单位——三条都满足才当答案，否则宁可返回空串交给上层写“无法确认”。
 */
function topRankedName(question: string, haystack: string): string {
  const asksName = /昵称|名称|名字|叫什么|是谁|哪位|用户名|账号|得主|获奖者/.test(question);
  const asksTop = /第一|榜首|冠军|No\.?\s*1|TOP\s*1|排名最前/i.test(question);
  if (!asksName || !asksTop) return "";
  const rows = [...haystack.matchAll(/^\s*(?:No\.?\s*(\d{1,2})|第\s*(\d{1,2})\s*名)\s*[|｜]\s*([^|｜\n]{2,40})/gim)];
  if (rows.length < 3) return "";
  const top = rows.find((row) => Number(row[1] ?? row[2]) === 1);
  if (top === undefined) return "";
  const name = top[3].trim().replace(/\s+/g, " ");
  if (/不清|未标注|奖品|详见/.test(name)) return "";
  if (/\d\s*(kg|g|ml|元|份|个|袋|包|瓶)|[*×]\s*\d/i.test(name)) return "";
  return name;
}

/**
 * 兜底抽值前的“主角校验”：题目用「」/“”/《》标出的专名，必须在证据里真的出现过。
 *
 * 实测（知乎题）：证据全是与题目无关的页面（单字词条、站内导航页），一处都没提到
 * 目标用户，却从“共 0 个”里抽出一个 0 交上去——这不是取证，是编造。
 * 题目没有引号专名时直接放行，保持原有行为不变。
 */
function evidenceMentionsSubject(question: string, haystack: string): boolean {
  const quoted = question.match(/[「『“"《]([^」』”"》]{2,40})[」』”"》]/g) ?? [];
  const names = quoted
    .map((item) => item.slice(1, -1).trim())
    .filter((item) => item.length >= 2);
  if (names.length === 0) return true;
  return names.some((name) => haystack.includes(name));
}

/**
 * 同名误配核对：题目用引号给出的人/物名，在所有材料里一次都没出现过，
 * 而材料里恰好反复出现只差一两个字的另一个名字（「王武帝」vs「汉武帝/梁武帝」），
 * 那答案八成是从那条同名页面推出来的——这不是取证，是拿近名顶替。
 *
 * 只提示、不替模型改答案；题目没有引号专名时直接放行。
 * 检索式行（「检索式: …」）本身就带着题目的名字，先剔掉，否则永远判成“出现过”。
 */
export function checkSubjectGrounding(
  question: string,
  answer: string,
  evidence: readonly string[],
): string | null {
  const value = answer.trim();
  if (value.length === 0 || value.length > 40) return null;
  const quoted = question.match(/[「『“"]([^」』”"]{2,40})[」』”"]/g) ?? [];
  const names = quoted
    .map((item) => item.slice(1, -1).trim())
    .filter((item) => item.length >= 2);
  if (names.length === 0) return null;

  const haystack = evidence
    .join("\n")
    .split("\n")
    .filter((line) => !/^(检索式|后端状态|摘要用法)/.test(line.trim()))
    .join("\n");

  for (const name of names) {
    if (haystack.includes(name)) continue;
    const suffix = name.slice(-2);
    if (suffix.length < 2) continue;
    const variant = new RegExp(`[\\u4e00-\\u9fa5]{1,2}${suffix}`, "g");
    const hits = new Set<string>();
    let match: RegExpExecArray | null;
    while ((match = variant.exec(haystack)) !== null) {
      if (match[0] !== name) hits.add(match[0]);
      if (hits.size >= 3) break;
    }
    if (hits.size === 0) continue;
    return `材料里一次都没出现题目里的对象「${name}」，却反复出现「${[...hits].join("、")}」——这些只是同名/近名（不同人、不同题）。`
      + `你给的「${value}」如果是从那些同名页面推出来的，就站不住：请换一条真正提到「${name}」的来源（个人主页、第三方介绍、转载文章、访谈），`
      + "再按那一条作答；换不到就写“无法确认”，不要用近名页面顶替。";
  }
  return null;
}

/** 把 “2017 年 5 月 24 日 / 2017-5-24” 统一写成 2017-05-24。 */
function normalizeDate(raw: string): string {
  const match = /(20\d{2})\s*[-/年]\s*(\d{1,2})\s*[-/月]\s*(\d{1,2})/.exec(raw);
  if (match === null) return raw.trim();
  return `${match[1]}-${String(Number(match[2])).padStart(2, "0")}-${String(Number(match[3])).padStart(2, "0")}`;
}

/**
 * 角色核对：题目问的是某个实体的属性（昵称/作者/报告人/粉丝），
 * 而答案直接抄了题目里那个实体本身——这是最常见的“问 A 答 A”型错误。
 * 只提示，不替模型改答案。
 */
const ATTRIBUTE_ASK = /昵称|名字|姓名|用户名|账号|作者|报告人|主讲人|嘉宾|博主|粉丝|UP主|频道名|标题/;
const QUOTED_SUBJECT = /[「『“"《]([^」』”"》]{2,40})[」』”"》]/g;
/** 属性题里可以去掉的“答案外壳”：属性词、虚词、标点。 */
const ATTRIBUTE_FILLER = /作者|昵称|名字|姓名|用户名|账号|博主|up主|频道名|标题|报告人|主讲人|嘉宾|粉丝|的|是/g;

/** 去掉空白与标点后比对，避免《三体》和「三体」被当成两个东西。 */
function squash(text: string): string {
  return text.replace(/[\s"'“”‘’「」『』《》（）()，,。、；;：:]/g, "").toLowerCase();
}

export function checkEntityRole(question: string, answer: string): string | null {
  if (!ATTRIBUTE_ASK.test(question)) return null;
  const value = answer.trim().replace(/[。.]$/, "");
  if (value.length < 2) return null;

  const subjects: string[] = [];
  QUOTED_SUBJECT.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = QUOTED_SUBJECT.exec(question)) !== null) {
    const subject = match[1].trim();
    if (subject.length >= 2) subjects.push(subject);
  }
  if (subjects.length === 0) return null;

  for (const subject of subjects) {
    // 只有“整条答案就是那个主体（顶多再加个属性词）”才算问 A 答 A。
    // “《三体》作者刘慈欣”这种主体之外还有实质内容的，属于正常作答，不能拦。
    const residual = squash(value).replace(squash(subject), "").replace(ATTRIBUTE_FILLER, "");
    if (residual.length === 0 && squash(value).includes(squash(subject))) {
      return `你答的「${value}」正是题目里给出的那个主体（${subject}），而题目问的是它的另一项属性（昵称/作者/报告人等）。请回到正文找出真正的属性值，不要拿主体名称顶替。`;
    }
  }
  return null;
}

/**
 * 题目问的是“哪几个/哪些点/分别哪几项”时，答案本来就该是多个值。
 * 只对“裸数值答案”提这一条，避免误伤“一个人名就是唯一答案”这类题。
 */
const MULTI_VALUE_QUESTION = /哪几(?:个|条|项|轮|位|年|次|种|处|家|所|篇|场)|哪些(?:点|值|年|项|条)|列出(?:全部|所有)|全部列出/;

export function checkMultiValueCompleteness(
  question: string,
  answer: string,
  options?: { readonly firstTime?: boolean },
): string | null {
  if (!MULTI_VALUE_QUESTION.test(question)) return null;
  // 只提醒一次：单值题的正确答案本来就只有一个值，反复催“还有别的吗”只会烧掉自检额度
  if (options?.firstTime === false) return null;
  const value = answer.trim().replace(/[。.]$/, "");
  if (value.length === 0) return null;
  // 只要答案里的数值只有一个，就值得复核一遍：“第6个epoch”“2 个”这种都算一个值
  const numbers = value.match(/[+\-]?\d[\d,]*(?:\.\d+)?/g) ?? [];
  if (numbers.length !== 1) return null;
  // 太长的一般是句子而不是答案，不做这一条判断
  if (value.length > 30) return null;
  return `这条答案只给了一个值（${value}）。题目问的是“哪几个/哪些点”，请把图表/列表里每个候选点再逐条核一遍：`
    + "确实只有这一个符合（其余都明显相反、或两线重合判不出高低）时，就照这一个交卷；"
    + "若还会有一两个点符合，一并写出来（用逗号分隔）。不要为了凑数把明显不符合的点也列上。";
}

/**
 * 多小问题只答了一小问：题目一处问了并列的两件事（“哪个前缀名和符号”“分别哪些指标”），
 * 答案却只有孤零零一个值。
 *
 * 判据只依赖句式：①并列提示词（分别/各自）+ 并列连词；或 ②疑问词后面紧跟“X 和/与/、 Y”。
 * 这样能避开“北京和上海哪个更早”这种并列的是对象、答案本来就只有一个值的问法。
 * 长叙述由 subjectCoverageHint 负责，两者不会同时触发。
 */
/**
 * 题面在一处并列问了几件事：返回下限（2），判断不了返回 0。
 *
 * 判据只依赖句式，不看题目内容：①并列提示词（分别/各自）+ 并列连词；
 * 或 ②疑问词后面紧跟“X 和/与/、 Y”。“北京和上海哪个更早”这种并列的是对象、
 * 答案本来就只有一个值的问法不会命中（疑问词在连词之后）。
 */
export function parallelAskCount(question: string): number {
  const hasParallelCue = /分别|各自|各是/.test(question) && /和|与|、|以及|跟/.test(question);
  const asksTwoThings = /(?:哪(?:个|些|一)|什么|多少|几|何)[^，。；？]{0,16}[和与、]/.test(question);
  return hasParallelCue || asksTwoThings ? 2 : 0;
}

/** 答案按“项间分隔符”切成项：分号/换行才是项间分隔，顿号与逗号常是项内的并列。 */
function answerItemCount(text: string): number {
  return text
    .split(/[；;\n]+/)
    .map((part) => part.trim())
    .filter((part) => part.length > 0 && !/。$/.test(part))
    .length;
}

export function checkSubAnswerCount(question: string, answer: string): string | null {
  if (parallelAskCount(question) === 0) return null;
  const value = answer.trim().replace(/[。.]$/, "");
  if (value.length === 0 || value.length > 60) return null;
  /**
   * 判据从“有没有分隔符”改成“按项间分隔符数了几项”。
   *
   * 以前只要答案里出现逗号/顿号就放行，于是“10^27：ronna，R”被当成两项——
   * 实际上它只答了题面并列问的两个对象里的一个，另一项（10^-30 → quecto）整段没写，
   * 判分按位置比就少一整个小问的分。
   */
  if (answerItemCount(value) >= 2) return null;

  const plan = planSubjects(question);
  if (plan.subjects.length >= 2) {
    return `题目要按 ${plan.subjects.length} 项分别作答（${plan.subjects.join("、")}），答案只给了一项（${value}）。`
      + "请为每一项各写一个结果，用「；」分隔；某一项材料里确实没有时，也按材料里最可信的写法给出来，不要只答一半。";
  }
  return `题目在一处并列问了至少两件事（“和/与”连起来、又要求“分别”作答），答案却只有一项（${value}）。`
    + "请把每一件各写一个结果（用「；」分隔），并带上对应的对象名；只有确实只问一件事时，才交这一个值。";
}

/** 顺序枚举：“第一篇…另一篇…”“第一个…第二个…”/①②。判分是按位置比的。 */
const ORDER_FIRST = /第一篇|第一个|第一种|第一项|第一问|前者|①|一篇|一项/;
const ORDER_SECOND = /另一篇|另一项|另一个|第二个|第二种|第二项|第二问|后者|②/;
const ORDER_THIRD = /第三篇|第三项|第三问|③/;

/**
 * 题目按顺序列了几项（“第一篇…另一篇…”）。
 *
 * 只认“顺序枚举 + 分别作答”这个组合：这两个条件同时出现时，
 * 答案必须一项对一项、且按提问顺序排列；缺一项、或者只有一项，都是直接失分。
 * 返回 0 表示“不是这种题”，后续核对一律跳过。
 */
export function requiredSubAnswers(question: string): number {
  if (!/分别|各自|各是|依次|按顺序/.test(question)) return 0;
  let count = 0;
  if (ORDER_FIRST.test(question)) count += 1;
  if (ORDER_SECOND.test(question)) count += 1;
  if (ORDER_THIRD.test(question)) count += 1;
  return count >= 2 ? count : 0;
}

/**
 * 顺序枚举题的答案核对：既管“有没有答全”，也管“顺序对不对”。
 *
 * 这类题的判分是按位置比对的：少答一项、或者两项顺序颠倒，都是直接判错。
 * 这里只把问题说出来（缺几项、看不出顺序），不替模型判断哪个值属于哪一项。
 */
export function checkAnswerOrder(
  question: string,
  answer: string,
  options?: { readonly firstTime?: boolean },
): string | null {
  const need = requiredSubAnswers(question);
  if (need === 0) return null;
  const value = answer.trim();
  if (value.length > 80) return null;
  const segments = value.split(/[；;]/).map((segment) => segment.trim())
    .filter((segment) => segment.length > 0 && !/[。，,]/.test(segment));

  if (segments.length < need) {
    return `题目按顺序问了 ${need} 项（第一个小问 → 第二个小问…），这条答案只给了 ${segments.length} 项（${segments.join("；") || "空"}）。`
      + `请把 ${need} 项都查出来，按提问顺序用「；」分隔给出；只答其中一个等于丢掉一整问的分。`;
  }
  if (segments.length > need) {
    return `题目按顺序问了 ${need} 项，这条答案给了 ${segments.length} 项（${segments.join("；")}），`
      + `多出来的项会被判成错位。请只保留与题目顺序一一对应的 ${need} 项，用「；」分隔。`;
  }
  // 项数对得上时这条只是“再确认一次顺序”：说一次就够了，重复提醒会把自检额度花在没信息量的地方
  if (options?.firstTime === false) return null;
  return "题目是按“第一个 → 第二个”这种顺序问的，判分按位置比对："
    + `请核对这条答案（${segments.join("；")}）的顺序——第一项对应第一个小问、第二项对应第二个小问。`
    + "顺序本来就对就原样保留，只有确实反了才调换；无论哪种都用「；」分隔，每项只写值本身，不要带对象名。";
}

/** 问“某个人是谁”的句式：姓名/作者/负责人这一类。 */
const NAME_QUESTION = /姓名|名字|人名|叫什么|是谁|哪位|第一作者|通讯作者|作者|发明人|负责人|获奖者|得主|主演|导演|创始人|署名人/;
/** 姓名后面常见的头衔，比对前先剥掉（“王振教授”→“王振”）。 */
const NAME_TITLE = /(副教授|教授|博士|老师|先生|女士|院士|研究员|高级工程师|工程师|讲师|主任|院长|书记|校长)$/;

/** 只留汉字/字母/数字，用于“答案里的值是否在材料里出现过”的比对。 */
function compactText(text: string): string {
  return text.replace(/[\s"'“”‘’「」『』《》（）()，,。、；;：:·.\-]/g, "").toLowerCase();
}

/**
 * 姓名出处核对。
 *
 * 判分只看字符串，所以“从英文署名音译一个中文姓名”特别危险：
 * Zhen Wang 音译成“王震”和真正的“王振”只差一个字，看着像答案、其实没有任何出处。
 * 这里只做一件事：答案里的每个姓名片段，是否在已抓到的材料里真的出现过。
 * 没出现过就要求回原文核对，或者照抄英文署名——不允许自己造中文名。
 */
export function checkNameGrounding(
  question: string,
  answer: string,
  evidence: readonly string[],
): string | null {
  if (!NAME_QUESTION.test(question)) return null;
  if (evidence.length === 0) return null;
  const segments = answer
    .split(/[；;、,，]/)
    // “王振（Zhen Wang）”这种带注写的写法：括号里是同一人的另一种写法，比对时只留主体
    .map((segment) => segment.replace(/[（(][^）)]*[）)]/g, "").replace(NAME_TITLE, "").trim())
    .filter((segment) => segment.length > 0);
  if (segments.length === 0) return null;

  const haystack = compactText(evidence.join("\n"));
  const missing = segments.filter((segment) => {
    const key = compactText(segment);
    // 长句、含数字（日期/数量交给别的规则）、纯英文署名（照抄原文，另有提示）都不在这里判
    if (key.length < 2 || key.length > 12) return false;
    if (/[0-9]/.test(segment)) return false;
    if (/^[a-z]+$/.test(key)) return false;
    return !haystack.includes(key);
  });
  if (missing.length === 0) return null;

  return `答案里的「${missing.join("」「")}」在已抓到的材料里一次都没出现过——`
    + "这多半是从英文署名音译过来的，音译不是出处。请回到原文核对中文字形"
    + "（机构新闻里“××以第一作者身份发表/由××主持”的句式、教师主页、期刊作者栏）："
    + "先按「机构名+英文署名」「机构名+论文题名原文」各查一次，再打开机构自己的新闻/公告/师资页。"
    + "核对不到时，按拼音给出中文写法并在括号里保留原文英文署名（只作候选），"
    + "不要只交英文署名——题目要的是中文字形，只给英文等于这一问没答。";
}

/** 本次运行的取证强度：给覆盖度判断用，和题目内容无关。 */
export interface EvidenceProfile {
  /** 成功执行过的检索次数。 */
  searches: number;
  /** 成功打开的正文页数量。 */
  fetches: number;
  /** 其中带列表结构（≥5 条带标题链接）的页数。 */
  listPages: number;
  /** 成功读到的图片张数（视觉读数被采纳的次数）。 */
  visionReads?: number;
}

/**
 * 覆盖度核对：只判断“证据够不够支撑这类问题”，不判断答案对错。
 * 返回一句行动建议，没有问题就返回 null。
 */
export function checkCoverage(question: string, profile: EvidenceProfile): string | null {
  if (profile.fetches === 0) {
    return "你还没有打开任何像样的正文页（要么没打开，要么只拿到几百字的壳页），手上只有检索摘要。摘要会漏掉正文里的数字、日期、名单和分页；请先打开候选页面核对原文，再作答。";
  }
  // “多个对象各要独立出处”只对“每个对象是不同的人/机构”成立。
  // 图表题问的是“第一组分数、缩放后分数、Softmax 权重”这种同一张图里的多组数值，
  // 一张图就已经给全了，再逼它去开第二个正文页只会把预算烧在重复检索上。
  if (MULTI_TARGET_QUESTION.test(question) && profile.fetches < 2 && (profile.visionReads ?? 0) === 0) {
    return "题目要逐项给出多个对象的结果，目前只打开了 1 个正文页。请为其余每个对象各找到独立出处（论文页、公告页、人物页），再合并作答。";
  }
  if (COUNT_QUESTION.test(question) && profile.listPages === 0) {
    return "题目要统计条数。请打开对应栏目或列表页（含分页）：先看页面自报的“共 N 条 / 共 M 页”，再按时间范围和栏目逐条核对；不要用摘要里的“若干/多个”估计，也不要只数第一页。";
  }
  return null;
}

/**
 * 作答前自检：把上面几项核对合并成给模型看的提示（最多两条）。
 * 全部通过时返回空数组，Agent 直接收口。
 */
/**
 * 榜单/排名类题：答案必须在材料里与“名次”发生关系，而不是随便冒出一个人名。
 *
 * 实测最典型的一次：问“粉丝互动榜第一名是谁”，答案取自微博视频页的“热门评论”列表
 * （评论区里同样是昵称），附近根本没有“榜单/排名/第一名”这层关系，判分自然错。
 * 判据只看“答案出现位置的上下文里有没有名次词”，不涉及任何具体题目内容。
 */
const RANK_QUESTION = /榜单|排行|排名|互动榜|第[一二三四五六七八九十]名|冠军|榜首|获奖名单|入围名单|TOP\s*\d+/i;
const RANK_RELATION = /榜单|排行|排名|名次|第一|冠军|榜首|TOP|第[一二三四五六七八九十][名位]|互动榜|入榜|上榜|获奖|名单/i;

export function checkRankingEvidence(
  answer: string,
  question: string,
  evidence: readonly string[],
): string | null {
  if (!RANK_QUESTION.test(question)) return null;
  const value = answer.trim().replace(/[。.]$/, "");
  if (value.length < 2 || value.length > 30) return null;
  if (evidence.length === 0) return null;

  const needle = value.toLowerCase();
  for (const text of evidence) {
    const haystack = text.toLowerCase();
    let from = 0;
    while (from < haystack.length) {
      const at = haystack.indexOf(needle, from);
      if (at < 0) break;
      const window = haystack.slice(Math.max(0, at - 160), at + needle.length + 160);
      if (RANK_RELATION.test(window)) return null;
      from = at + needle.length;
    }
  }

  return `答案「${value}」在材料里出现过，但附近没有“榜单/排名/第几名”这层关系——`
    + "它很可能是评论区、推荐位、相关用户里的同名，而不是榜单上的那一项。"
    + "请回到榜单原文（帖子配的榜单截图可以用 read_chart 的 mode=list 读），确认它确实排在题目问的名次上再答。";
}

export function reviewAnswer(input: {
  readonly answer: string;
  readonly question: string;
  readonly evidence: readonly string[];
  readonly profile: EvidenceProfile;
  /** 取证覆盖只提醒一次：重复催“去开正文页”会把预算烧光，反而交不出答案。 */
  readonly coverageFirstTime?: boolean;
  /** 本次运行的抓取状态：用来区分“原文没有”和“这一页没读到”。 */
  readonly diagnostics?: { readonly fetchFailed?: number; readonly fetchBlocked?: number };
}): string[] {
  const hints: string[] = [];

  // 字段缺口优先：题目要某项具体字段、答案却逐段说“材料里没有”时，
  // 需要的不是“再找找”，而是“已经定位到了什么、还差哪一步”（线索与检索式都由材料生成）。
  const gap = gapHints({
    question: input.question,
    answer: input.answer,
    evidence: input.evidence,
    diagnostics: input.diagnostics,
  });
  if (gap.length > 0) hints.push(...gap);

  // 占位答案排在第一位：它比“数值没出处”严重得多，等同于交白卷
  if (gap.length === 0 && isPlaceholderAnswer(input.answer, { question: input.question, evidence: input.evidence })) {
    hints.push(
      "这条内容不是答案（“未标注/未知/暂无/1、2、3”这类占位或放弃措辞，判分等于白卷）。"
      + "请换一个角度继续取证：换关键词或中英文切换、用 site: 限定站点、打开机构官网的通知公告栏目/站内检索页、"
      + "改用第三方汇总文章；论文类问题可直接抓 Crossref 或 OpenAlex 的 JSON 元数据。确认后再给出具体答案。",
    );
  }

  // 问属性却答主体（问“粉丝昵称”答成博主名）、榜单题答了评论区同名——这两条排在最前：
  // 它们是“答非所问”，比数值口径、缺页这类问题更能直接决定对错。
  const roleHint = checkEntityRole(input.question, input.answer);
  if (roleHint !== null) hints.push(roleHint);

  const rankHint = checkRankingEvidence(input.answer, input.question, input.evidence);
  if (rankHint !== null) hints.push(rankHint);

  // 题目要中文写法、答案只给了拉丁署名：这不是“答了”，而是“没核出中文字形”，
  // 必须给出可执行的取证路径（机构报道里题名与中文姓名会一起出现），否则模型只会退成英文署名。
  const cnNameHint = chineseNameHints({
    question: input.question,
    answer: input.answer,
    evidence: input.evidence,
  })[0] ?? null;
  if (cnNameHint !== null) hints.push(cnNameHint);

  // 姓名类答案必须先有出处：音译出来的“王震”和真正的“王振”只差一个字，判分是错的
  const nameHint = checkNameGrounding(input.question, input.answer, input.evidence);
  if (nameHint !== null) hints.push(nameHint);

  // 顺序枚举题（“第一篇…另一篇…”）：两个值都对、顺序颠倒也是错，这类失分最难自己发现
  const orderHint = checkAnswerOrder(input.question, input.answer, { firstTime: input.coverageFirstTime });
  if (orderHint !== null) hints.push(orderHint);

  // 答案形态（数量题没数字 / 时间题没日期 / 多对象只答一半）排在第二：这类“答非所问”比数值口径错更致命
  const shapeHint = checkAnswerShape(input.question, input.answer);
  if (shapeHint !== null) hints.push(shapeHint);

  // 多小问题只答一半（“quecto”后面那问就没了）：短答案形态核对，和下面的长叙述核对互斥
  if (shapeHint === null) {
    const subCountHint = checkSubAnswerCount(input.question, input.answer);
    if (subCountHint !== null) hints.push(subCountHint);
  }

  // 多对象题里“整段漏掉某个对象”（答案只写了一个人的日期、另一个人的名字根本没出现）
  // 只有在形态核对没报警时才补这一条：两条说的是同一件事，一起说只会浪费上下文
  if (shapeHint === null) {
    const subjectHint = subjectCoverageHint(input.question, input.answer);
    if (subjectHint !== null) hints.push(subjectHint);
  }

  // 数量/金额题写成“4万余个”“约1000万美元”这种约数：判分要精确值，必须回页面找声明总数
  const exactHint = checkExactNumber(input.answer, input.question);
  if (exactHint !== null) hints.push(exactHint);

  // “哪几个”只给了一个值：先逐点复核一遍，确实只有一个符合就照一个交
  const multiHint = checkMultiValueCompleteness(input.question, input.answer, {
    firstTime: input.coverageFirstTime,
  });
  if (multiHint !== null) hints.push(multiHint);

  const grounding = checkGrounding(input.answer, input.question, input.evidence);
  if (grounding.hint !== null) hints.push(grounding.hint);

  const dateHint = checkDateGrounding(input.answer, input.question, input.evidence);
  if (dateHint !== null) hints.push(dateHint);

  const totalHint = checkDeclaredTotal(input.answer, input.question, input.evidence);
  if (totalHint !== null) hints.push(totalHint);

  // “一页都没打开”必须每次都提醒：检索词换得再多，也顶不上打开一个正文页
  if (input.coverageFirstTime !== false || input.profile.fetches === 0) {
    const coverage = checkCoverage(input.question, input.profile);
    if (coverage !== null) hints.push(coverage);
  }

  return hints.slice(0, 2);
}

/**
 * 数量/金额题写成约数（“4万余个”“约1000万美元”“200多个”）时给一句提示。
 * 判分要的是精确值，约数几乎必错；页面上通常有“共 N 条 / 收录 N 个”这样的声明总数。
 * 只提示、不改写：具体数字必须由模型从原文里取。
 */
function checkExactNumber(answer: string, question: string): string | null {
  // 只针对“要数值”的问法；比例题（%）、年份这类不在此列
  if (!/多少|几个|几条|几篇|几项|几次|几人|多少人次|合计|总计|一共/.test(question)) return null;
  const text = answer.trim();
  if (text.includes("%") || text.includes("％")) return null;
  // 答案里已经有精确到个位/千位的大数，就不必再催（“21477 条（约 2.1 万）”这种是对的）
  if (/\d{4,}/.test(text) || /\d[\d,]*\.\d/.test(text)) return null;
  const fuzzy = /(大约|约|左右|上下|余|超过|多于|不到|近|大概)/.exec(text);
  if (fuzzy === null) return null;
  if (!/(个|条|篇|项|次|人|名|位|元|美元|港元|人民币|万|亿)/.test(text)) return null;
  return `这是约数（“${fuzzy[0]}”），判分要的是精确值。请回到原文里找页面声明的总数（“共 N 条 / 收录 N 个 / N 篇”）或公告里的确切金额，把具体数字写出来，不要用“约/余/左右”概括。`;
}

/**
 * 题干指定了量级（“多少万/多少亿”）而答案写的是另一个单位时，给一句提示。
 * 只提示，不换算：换算属于模型该做的判断。
 */
function checkUnitWording(answer: string, question: string): string | null {
  const target = /亿/.test(question) ? "亿" : (/万/.test(question) ? "万" : null);
  if (target === null) return null;
  const match = /^(\d[\d,]*(?:\.\d+)?)\s*(千|百万|亿|万)\s*(?:美元|港元|港币|人民币|元)?$/.exec(answer.trim());
  if (match === null) return null;
  if (match[2] === target) return null;
  return `题干问的是「${target}」这个量级，你写的是「${match[2]}」。请按题干口径换算后再输出，数值本身不要变。`;
}