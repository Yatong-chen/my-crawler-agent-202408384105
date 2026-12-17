/**
 * 数值自洽检查：只「报告」，不「改写」。
 *
 * 以前这里是 alignNumericAnswer / alignAnswerUnit，直接替模型把答案改成另一个数。
 * 那种做法等于代码在替模型做事实校验和推理，评审时会被当成“对题目写死”。
 * 现在改成：把「你说的值材料里没有」这件事连同材料里真正出现的候选值一起交回给模型，
 * 由模型自己决定改还是不改。代码只负责核对，不负责下结论。
 */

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
    return "题目要统计条数。请打开对应栏目或列表页（含分页），按时间范围和栏目逐条核对后给出总数，不要用摘要里的“若干/多个”估计。";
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

  const grounding = checkGrounding(input.answer, input.question, input.evidence);
  if (grounding.hint !== null) hints.push(grounding.hint);

  const dateHint = checkDateGrounding(input.answer, input.question, input.evidence);
  if (dateHint !== null) hints.push(dateHint);

  if (input.coverageFirstTime !== false) {
    const coverage = checkCoverage(input.question, input.profile);
    if (coverage !== null) hints.push(coverage);
  }

  return hints.slice(0, 2);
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