/**
 * 数值自洽检查：只「报告」，不「改写」。
 *
 * 以前这里是 alignNumericAnswer / alignAnswerUnit，直接替模型把答案改成另一个数。
 * 那种做法等于代码在替模型做事实校验和推理，评审时会被当成“对题目写死”。
 * 现在改成：把「你说的值材料里没有」这件事连同材料里真正出现的候选值一起交回给模型，
 * 由模型自己决定改还是不改。代码只负责核对，不负责下结论。
 */

import { isPlaceholderAnswer } from "./answer.ts";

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
const EVENT_TIME_QUESTION = /举行|举办|召开|开展|实际|当天|生效|开始|结束|开幕|报告时间/;
/** 材料里表示“发布/更新”的措辞。 */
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

// ------------------------------------------------------------------ 覆盖度核对

/** 题目要求逐项给出多个对象的结果。 */
const MULTI_TARGET_QUESTION = /分别|各自|各是|两篇|两场|两位|两个|两项|三篇|三场|三位|多个|逐项|每一项/;
/** 题目要求统计条数/个数。 */
const COUNT_QUESTION = /多少(条|个|篇|场|次|所|家|项|份|位|人|名)|共(有|计)?\s*多少|总数|数量是/;

/** 页面自己声明的总数：“共 16 条”“共计 8 项”“共 2 页”。 */
const DECLARED_TOTAL = /共\s*(?:计)?\s*(\d{1,4})\s*(条|项|篇|个|场|次|份|人|位|名|所|家)/g;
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

  if (COUNT_QUESTION.test(question)) {
    const unit = /(条|项|篇|个|场|次|份|人|位|名|所|家)/.exec(question)?.[1];
    if (unit !== undefined) {
      DECLARED_TOTAL.lastIndex = 0;
      let match: RegExpExecArray | null;
      while ((match = DECLARED_TOTAL.exec(haystack)) !== null) {
        if (match[2] === unit) return String(Number(match[1]));
      }
      const listed = new RegExp(`本页\\s*(\\d{1,4})\\s*${unit}`).exec(haystack);
      if (listed !== null) return String(Number(listed[1]));
    }
  }

  if (PERCENT_QUESTION.test(question)) {
    const percent = /(\d[\d,]*(?:\.\d+)?)\s*[%％]/.exec(haystack);
    if (percent !== null) return `${percent[1]}%`;
  }

  // 时间题：优先取页面里“活动/报告时间”这类实际发生时间，没有就取第一个完整年月日
  if (TIME_QUESTION.test(question)) {
    const event = /(报告时间|讲座时间|活动时间|会议时间|举行时间|举办时间|答辩时间)[^\d]{0,10}(20\d{2}\s*[-/年]\s*\d{1,2}\s*[-/月]\s*\d{1,2})/.exec(haystack);
    if (event !== null) return normalizeDate(event[2]);
    const first = datesIn(haystack)[0];
    if (first !== undefined) return first.iso;
  }

  return "";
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
    if (subject === value || subject.includes(value) || value.includes(subject)) {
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

export function checkMultiValueCompleteness(question: string, answer: string): string | null {
  if (!MULTI_VALUE_QUESTION.test(question)) return null;
  const value = answer.trim().replace(/[。.]$/, "");
  if (value.length === 0) return null;
  // 只要答案里的数值只有一个，就值得提醒：“第6个epoch”“2 个”这种都算一个值
  const numbers = value.match(/[+\-]?\d[\d,]*(?:\.\d+)?/g) ?? [];
  if (numbers.length !== 1) return null;
  // 太长的一般是句子而不是答案，不做这一条判断
  if (value.length > 30) return null;
  return `题目问的是“哪几个/哪些点”，答案通常不止一个值，而你只给了一个（${value}）。请回到图表或列表，把符合条件的每个值都列出来（用逗号分隔），不要只报第一个读到的。`;
}

/** 本次运行的取证强度：给覆盖度判断用，和题目内容无关。 */
export interface EvidenceProfile {
  /** 成功执行过的检索次数。 */
  searches: number;
  /** 成功打开的正文页数量。 */
  fetches: number;
  /** 其中带列表结构（≥5 条带标题链接）的页数。 */
  listPages: number;
}

/**
 * 覆盖度核对：只判断“证据够不够支撑这类问题”，不判断答案对错。
 * 返回一句行动建议，没有问题就返回 null。
 */
export function checkCoverage(question: string, profile: EvidenceProfile): string | null {
  if (profile.fetches === 0) {
    return "你还没有打开任何像样的正文页（要么没打开，要么只拿到几百字的壳页），手上只有检索摘要。摘要会漏掉正文里的数字、日期、名单和分页；请先打开候选页面核对原文，再作答。";
  }
  if (MULTI_TARGET_QUESTION.test(question) && profile.fetches < 2) {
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
export function reviewAnswer(input: {
  readonly answer: string;
  readonly question: string;
  readonly evidence: readonly string[];
  readonly profile: EvidenceProfile;
  /** 取证覆盖只提醒一次：重复催“去开正文页”会把预算烧光，反而交不出答案。 */
  readonly coverageFirstTime?: boolean;
}): string[] {
  const hints: string[] = [];

  // 占位答案排在第一位：它比“数值没出处”严重得多，等同于交白卷
  if (isPlaceholderAnswer(input.answer)) {
    hints.push(
      "这条内容不是答案（“未标注/未知/暂无/1、2、3”这类占位或放弃措辞，判分等于白卷）。"
      + "请换一个角度继续取证：换关键词或中英文切换、用 site: 限定站点、打开机构官网的通知公告栏目/站内检索页、"
      + "改用第三方汇总文章；论文类问题可直接抓 Crossref 或 OpenAlex 的 JSON 元数据。确认后再给出具体答案。",
    );
  }

  // 答案形态（数量题没数字 / 时间题没日期 / 多对象只答一半）排在第二：这类“答非所问”比数值口径错更致命
  const shapeHint = checkAnswerShape(input.question, input.answer);
  if (shapeHint !== null) hints.push(shapeHint);

  // 数量/金额题写成“4万余个”“约1000万美元”这种约数：判分要精确值，必须回页面找声明总数
  const exactHint = checkExactNumber(input.answer, input.question);
  if (exactHint !== null) hints.push(exactHint);

  // “哪几个”只给了一个值：多半是漏读了图上的其他数据点
  const multiHint = checkMultiValueCompleteness(input.question, input.answer);
  if (multiHint !== null) hints.push(multiHint);

  // 问属性却答主体（问“粉丝昵称”答成博主名）：这是最隐蔽的错，专门拦一道
  const roleHint = checkEntityRole(input.question, input.answer);
  if (roleHint !== null) hints.push(roleHint);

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