/**
 * 验收（Acceptance）：交卷前只判三件事——形状对不对、条目够不够、每一行有没有出处。
 *
 * 不判“对错”（判不了，也不该由代码判），只判“这答案能不能当答案交出去”。
 * 三条都来自契约与账本，没有任何题目信息：
 *   形状 ← contract（列名、缺值写法、是否表格）
 *   覆盖 ← contract.expectedItems
 *   出处 ← ledger（这一行的名称在检索材料里出现过吗）
 */

import { validateAnswer, type ContractIssue, type TaskContract } from "./contract.ts";
import { isGiveUp } from "./answer.ts";
import type { EvidenceLedger } from "./ledger.ts";

export interface Acceptance {
  readonly issues: readonly ContractIssue[];
  /** 答案里的数据行数。 */
  readonly rows: number;
  /** 在材料里找不到出处的行（只报前几条，够模型回查就行）。 */
  readonly unbound: readonly string[];
}

/** 从答案里切表格行（Markdown 竖线表 / TSV / 一行一条）。 */
function rowsOf(answer: string): string[][] {
  const rows: string[][] = [];
  for (const raw of answer.split("\n")) {
    const line = raw.trim();
    if (line.length === 0 || line.startsWith("```")) continue;
    if (/^\|?[\s:|-]+$/.test(line)) continue;
    if (line.includes("|")) {
      const cells = line.replace(/^\|/, "").replace(/\|$/, "").split("|").map((cell) => cell.trim());
      if (cells.length >= 2) rows.push(cells);
      continue;
    }
    if (line.includes("\t")) {
      const cells = line.split("\t").map((cell) => cell.trim());
      if (cells.length >= 2) rows.push(cells);
      continue;
    }
    rows.push([line]);
  }
  return rows;
}

/** 一行的“键”：第一个含字母/汉字的格子。数字、年份到处都是，不适合当键。 */
function keyOf(row: readonly string[]): string {
  for (const cell of row) {
    const value = cell.trim();
    if (value.length >= 4 && /[A-Za-z\u4e00-\u9fa5]/.test(value) && !/^[\d.,%()\s-]+$/.test(value)) return value;
  }
  return "";
}

/** 表头行（与契约列名高度重合）不算数据行。 */
function isHeaderRow(row: readonly string[], contract: TaskContract): boolean {
  if (contract.columns.length === 0) return false;
  const cells = row.map((cell) => cell.trim().toLowerCase());
  const hits = contract.columns.filter((column) => cells.some((cell) => cell.includes(column.toLowerCase().slice(0, 12))));
  return hits.length >= Math.max(2, Math.ceil(contract.columns.length / 2));
}

/** 数字答案后面允许跟的单位/量词：判“这一行是不是一个数”时先剥掉它们。 */
const NUMERIC_UNITS = "年月日号条人个次元块美元%％亿万千百倍分秒岁项名位户件台辆架艘吨公斤克米升度摄氏";

/**
 * 把“纯数值型答案”解析成数值（26 / 0.26 / 3% / 1,234.5 / 573.3亿美元）。
 *
 * 只认“整行就是一个数（可带单位）”的答案：题面要一个数，出处就该是同值的那个数。
 * 区间、日期段（2024-08-01）、换算写法（3.2×10^4）解析不出单值，继续走子串窗口判。
 */
function numericAnswerValues(value: string): number[] {
  const plain = value.replace(/[¥$€£~\s]/g, "").replace(/,/g, "").replace(/[%％]/g, "");
  const tokens = plain.match(/-?\d+(?:\.\d+)?/g) ?? [];
  if (tokens.length !== 1) return [];
  const rest = plain.replace(/-?\d+(?:\.\d+)?/g, "");
  if (!new RegExp(`^[${NUMERIC_UNITS}]*$`).test(rest)) return [];
  const parsed = Number(tokens[0]);
  return Number.isFinite(parsed) ? [parsed] : [];
}

/**
 * 一段文字能不能在正文里站住。
 *
 * 出处核验不能按“整句逐字相等”判：材料里写 `来偷浮生的半日闲_`、页面上是「昵称：XXX」、
 * 或答案带了书名号/引号，整句比对都会判成“无出处”，于是把本来答对的题交成白卷——这是假阴性。
 * 所以用**连续子串窗口**：答案里只要有足够长的一段在材料中原样出现过，就算有出处。
 * 阈值取答案长度的六成（至少 3 字），既容忍前后缀与标点差异，又不至于让“随便两个字”蒙过去。
 * 出处只认正文页：检索摘要能挑 URL，但它自己不是证据。
 */
/**
 * 一段里的“强 token”：长外文词、成句的中文词、长数字/小数。
 *
 * 为什么不能只靠子串窗口：模型常把材料改写成自己的格式——
 * 材料写 `10^27 对应 ronna，符号 R`，答案写 `10^27：ronna，R`，整段子串一个都对不上，
 * 于是有出处的段落被当成编造剔掉（冒烟集上实测掉了一题）。强 token 只管“名字和数”：
 * 学名 Erinaceus 在材料里 0 次，就必须剔；ronna 在材料里有，就必须留。
 */
function strongTokens(text: string): string[] {
  const latin = text.match(/[A-Za-z][A-Za-z'’-]{3,}/g) ?? [];
  const cjk = text.match(/[\u4e00-\u9fa5]{3,}/g) ?? [];
  const numbers = text.match(/\d{4,}|\d+\.\d+/g) ?? [];
  return [...new Set([...latin, ...cjk, ...numbers].map((token) => token.toLowerCase()))];
}

function anchoredIn(text: string, ledger: EvidenceLedger): boolean {
  const probe = text.replace(/\s+/g, " ").slice(0, 80);
  /**
   * 单个数字不能走“单字豁免”。
   *
   * “2”“6”这种一位数在材料里到处都是（页码、日期、章节号），也正因为如此，
   * 它们要么在读数里真的读到过（图上第几个点），要么作为独立数字出现在正文里——
   * 否则就是凭印象写的（实测折线图题里模型报了两个没读到的 epoch，照样被放行）。
   */
  if (/^\d{1,3}$/.test(probe)) {
    const value = [Number(probe)];
    // 读过图就别拿正文凑：正文里的“2”多是页码/日期，正是要拦的假出处
    if (ledger.hasVision()) return ledger.supportsOrdinalFromVision(value) !== null;
    return ledger.supportsStandaloneNumber(value) !== null;
  }
  // 单字豁免：“是/无/中”到处都能撞上，核了也没有区分度
  if (probe.length < 2) return true;
  /**
   * 纯数值型答案改走数值核验：答案 26 与材料里的 0.26 是两个数，
   * 子串窗口会把后者当前者的出处；反过来 573.3 与 573.30 是同一个数，子串又判不出。
   * 百分数写成小数是同一个值（材料 0.03、答案 3%）；这条后门只给“答案自己带 %”的情况开——
   * 反方向（答案 26、材料 0.26）正是要拦的假出处。
   */
  const numeric = numericAnswerValues(probe);
  if (numeric.length > 0) {
    const variants: number[][] = [numeric];
    if (/[%％]/.test(probe)) variants.push(numeric.map((value) => value / 100));
    return variants.some((values) => ledger.supportsNumberFromPage(values) !== null);
  }
  if (ledger.supportsFromPage(probe, 2) !== null) return true;
  // 改写过的写法：整段子串对不上，但强 token 全都在材料里 → 算有出处
  const strong = strongTokens(probe);
  if (strong.length > 0 && strong.every((token) => ledger.supportsFromPage(token, 2) !== null)) return true;
  const window = Math.min(probe.length, Math.max(3, Math.ceil(probe.length * 0.6)));
  for (let start = 1; start + window <= probe.length; start += 1) {
    if (ledger.supportsFromPage(probe.slice(start, start + window), 2) !== null) return true;
  }
  return false;
}

/**
 * 答案里的“一个小问的答案”：按分号/句号切。顿号不切——“1、2 号钟”是一段，不是一个数一个数。
 *
 * 一段只有一个字时通常是噪声（“是”“无”），但**单个数字不是**：
 * 图上读数题交出来的就是“2；6”，把它滤成“一段都没有”，答案会被当成全段无出处清掉
 * （实测把已经读对的折线图题交成了白卷，再靠兜底把原答案顶回来）。
 */
export function answerSegments(answer: string): string[] {
  return answer
    .split(/[；;。\n]+/)
    .map((part) => part.trim())
    .filter((part) => part.length >= 2 || /^\d{1,3}$/.test(part));
}

/**
 * 一段的可用形态：原样 → 去括号补注 → 标点归一。
 *
 * 括号里常是“学名/原文/注释”这类补注：正文只说 hedgehogs，学名是模型自己的知识，
 * 那一段就该只剩俗名。标点归一让“1、2 号钟”和“1,2 号钟”算同一段。
 */
function segmentForms(segment: string): string[] {
  const stripped = segment.replace(/[（(][^）)]*[）)]/g, "").replace(/\s+/g, " ").trim();
  const plain = segment.replace(/[、，]/g, ",").replace(/[。]/g, ".").replace(/\s+/g, " ").trim();
  return [...new Set([segment, stripped, plain])].filter((form) => form.length >= 2);
}

/**
 * 常见中文姓氏的拉丁转写。
 *
 * 中文人名在英文材料里从来不逐字出现：OpenAlex/Crossref 的 authorships 记的是 `Zhen Wang`，
 * 答案写的是“王振”。只按字面核出处，就会把已经查到的正确答案当成幻觉删掉——
 * 实测“两篇 ESWA 论文第一作者中文姓名”那次，定位对了、作者名也读到了，就因为这一条被剔成只剩一个人。
 * 姓氏转写是固定映射，不随题目变；这里只覆盖高频姓氏，命中不了的仍按字面核。
 */
const SURNAME_ROMAN: Record<string, string> = {
  王: "wang", 李: "li", 张: "zhang", 刘: "liu", 陈: "chen", 杨: "yang", 黄: "huang",
  赵: "zhao", 吴: "wu", 周: "zhou", 徐: "xu", 孙: "sun", 马: "ma", 朱: "zhu",
  胡: "hu", 郭: "guo", 何: "he", 高: "gao", 林: "lin", 罗: "luo", 郑: "zheng",
  梁: "liang", 谢: "xie", 宋: "song", 唐: "tang", 许: "xu", 韩: "han", 冯: "feng",
  邓: "deng", 曹: "cao", 彭: "peng", 曾: "zeng", 萧: "xiao", 肖: "xiao", 田: "tian",
  董: "dong", 袁: "yuan", 潘: "pan", 于: "yu", 蒋: "jiang", 蔡: "cai", 余: "yu",
  杜: "du", 叶: "ye", 程: "cheng", 苏: "su", 魏: "wei", 吕: "lv", 丁: "ding",
  任: "ren", 沈: "shen", 姚: "yao", 卢: "lu", 姜: "jiang", 崔: "cui", 钟: "zhong",
  谭: "tan", 陆: "lu", 汪: "wang", 范: "fan", 金: "jin", 石: "shi", 廖: "liao",
  贾: "jia", 夏: "xia", 韦: "wei", 傅: "fu", 方: "fang", 白: "bai", 邹: "zou",
  孟: "meng", 熊: "xiong", 秦: "qin", 邱: "qiu", 江: "jiang", 尹: "yin", 薛: "xue",
  闫: "yan", 段: "duan", 雷: "lei", 侯: "hou", 龙: "long", 史: "shi", 陶: "tao",
  黎: "li", 贺: "he", 顾: "gu", 毛: "mao", 郝: "hao", 龚: "gong", 邵: "shao",
  万: "wan", 钱: "qian", 严: "yan", 覃: "qin", 武: "wu", 戴: "dai", 莫: "mo",
  孔: "kong", 向: "xiang", 汤: "tang", 常: "chang",
};

/**
 * 中文人名在英文正文里的出处。
 *
 * 只认“整词”的姓氏转写：材料里的 `wang` 不能从 `wangshang`、`zhangjiagang` 这类地名里撞出来。
 * 只对“整段就是一个人名”的段生效（可带括号补注），别的段仍走字面核——
 * 放宽到所有段等于把出处核验拆掉。
 */
function romanizedNameAnchored(segment: string, ledger: EvidenceLedger): boolean {
  const bare = segment.replace(/[（(][^（）()]*[）)]/g, "").trim();
  if (!/^[\u4e00-\u9fa5]{2,4}$/.test(bare)) return false;
  const roman = SURNAME_ROMAN[bare[0]];
  if (roman === undefined) return false;
  const word = new RegExp(`(^|[^a-z])${roman}([^a-z]|$)`, "i");
  for (const entry of ledger.all()) {
    if (entry.kind === "search") continue;
    if (word.test(entry.text)) return true;
  }
  return false;
}

/** 这一段能不能在正文里站住：任一形态有出处即可，返回站得住的写法。 */
/**
 * 答案里的“序号/坐标点集合”：`2、6`、`第 2、第 6 个`、`2,6`、`2 和 6`、`第 2 和第 6 个 epoch`。
 *
 * 图上读数题交出来就是这种写法（横轴第几个点、第几名、哪几期）。正文里没有“2、6”这三个字，
 * 按字面核一定判无出处——实测把一张已经读对的折线图答案清成了白卷。
 * 只认“整段除了数字和连接词之外没有别的字”，叙述句不走这条路（那些仍按字面核）。
 */
function ordinalValues(segment: string): number[] {
  const bare = segment
    .replace(/[（(][^）)]*[）)]/g, "")
    .replace(/第|个|点位|点|次|轮|号|位|名|epochs|epoch|eps|ep/gi, "")
    .replace(/和|与|及|以及|跟|、|,|，|;|；|\//g, ",")
    .replace(/\s+/g, "");
  if (!/^[0-9,]+$/.test(bare)) return [];
  const parts = bare.split(",").filter((part) => part.length > 0);
  if (parts.length === 0 || parts.some((part) => !/^\d{1,3}$/.test(part))) return [];
  return [...new Set(parts.map(Number))];
}

function anchoredForm(segment: string, ledger: EvidenceLedger): string | null {
  for (const form of segmentForms(segment)) {
    if (anchoredIn(form, ledger)) return form;
  }
  // 跨文字体系的人名：中文答案 ↔ 英文正文里的拉丁转写
  if (romanizedNameAnchored(segment, ledger)) return segment;
  // 图上读数得到的序号集合：出处落在“读数里读到过这个序号”上（见 supportsOrdinalFromVision）
  const ordinals = ordinalValues(segment);
  if (ordinals.length > 0) {
    if (ledger.supportsOrdinalFromVision(ordinals) !== null) return segment;
    // 一次图都没读的纯文本题：这些数作为独立数字出现在正文里也算出处（读过图就不许走这条）
    if (!ledger.hasVision() && ledger.supportsStandaloneNumber(ordinals) !== null) return segment;
  }
  return null;
}

export interface SegmentGrounding {
  /** 有出处的段（用站得住的写法，不做改写）。 */
  readonly kept: readonly string[];
  /** 找不到出处的段。 */
  readonly dropped: readonly string[];
}

/**
 * 逐段核出处：多小问的答案，每一段都要自己站得住。
 *
 * 实测 100+ 条轨迹里最危险的一种“答对”：段落在材料里全都有，答案却是几段拼的——
 * 第一段有出处，后面的补注/第二个字段没人核，于是“俗名对、学名编”这种半编答案照样交出去。
 * 判据仍然不看题目：这一段（或它去掉括号补注后的形态）在打开过的正文里出现过没有。
 */
export function dropUngroundedSegments(answer: string, contract: TaskContract, ledger: EvidenceLedger): SegmentGrounding {
  const segments = answerSegments(answer);
  // 没有一级正文可比对时不做剔除：只有摘要/失败壳的情况下，剔了等于把答案删空，
  // 而“摘要不算出处”这条仍由 accept 报出来（报而不删），严重程度不一样。
  if (contract.shape === "list" || ledger.pageCount === 0 || segments.length === 0 || isGiveUp(answer)) {
    return { kept: segments, dropped: [] };
  }
  const kept: string[] = [];
  const dropped: string[] = [];
  for (const segment of segments) {
    const form = anchoredForm(segment, ledger);
    if (form === null) dropped.push(segment);
    else kept.push(form);
  }
  return { kept, dropped };
}

export function accept(answer: string, contract: TaskContract, ledger: EvidenceLedger): Acceptance {
  const issues = [...validateAnswer(answer, contract)];
  const rows = rowsOf(answer);
  const data = contract.shape === "list" && rows.length > 0 && isHeaderRow(rows[0], contract) ? rows.slice(1) : rows;

  let unbound: string[] = [];
  // 单值题不查出处：答案本来就短，且“值”常常要换算（单位、年份写法），逐字匹配会误报。
  if (contract.shape === "list" && ledger.size > 0 && data.length > 0) {
    const keys = data.map(keyOf).filter((key) => key.length > 0);
    const missing = ledger.unboundKeys(keys);
    const tolerated = Math.max(2, Math.round(keys.length * 0.2));
    if (missing.length > tolerated) {
      unbound = missing.slice(0, 3);
      issues.push({
        code: "unbound-rows",
        detail: `有 ${missing.length}/${keys.length} 行的名称在检索材料里找不到原文（例：${unbound.join("；")}）`,
      });
    }
  }
  /**
   * 单值题也要查出处。
   *
   * 实测过一种最危险的“对”：一个微博昵称在 5 次工具结果全都不含该词的情况下被写进答案——
   * 那是模型凭训练记忆答的，看起来对，换一道没见过的题就崩。判据很朴素：答案主体在材料里出现过没有。
   * 不出现就不是检索得来的，先继续取证；真取不到就写“无法确认”，不拿印象冒充证据。
   *
   * 也不能只核第一段：多小问的答案常常第一段有出处、后面那几段没有——
   * “hedgehog（Erinaceus europaeus）”里俗名在正文、学名是模型自己的知识，只核首段就会放行。
   */
  // 注意这里判的是 ledger.size 而不是 pageCount：只有摘要、甚至只有失败壳时，
  // 答案同样“没有一级出处”，该报出来让模型去抓正文——摘要不算出处是既定口径。
  // 真正区别在出口：一段正文都没有时只报不剔（见 dropUngroundedSegments）。
  if (contract.shape !== "list" && ledger.size > 0 && !isGiveUp(answer)) {
    const ungrounded = answerSegments(answer).filter((segment) => anchoredForm(segment, ledger) === null);
    if (ungrounded.length > 0) {
      issues.push({
        code: "unsupported-answer",
        detail: `答案这些段在已抓到的材料里找不到出处（多半是凭印象写的）：${ungrounded.slice(0, 3).map((segment) => segment.slice(0, 20)).join("；")}——先打开含它的页面核对；核不到就删掉这段，别保留`,
      });
    }
  }
  return { issues, rows: data.length, unbound };
}

/**
 * 材料自报的行数 vs 答案行数。
 *
 * 这是“抓得全不全”唯一不依赖标准答案的判据：read_page 从页面上读出“共 N 行”，
 * 模型却只写了 M 行，那缺口就是确定的，不需要知道正确答案是什么。
 * 阈值留 5% 余量：表里混着合并行/小标题时，行数不总是严格相等。
 */
export function coverageHint(answer: string, contract: TaskContract, observedRows: number): ContractIssue[] {
  if (contract.shape !== "list" || observedRows < 10) return [];
  const rows = rowsOf(answer);
  const data = rows.length > 0 && isHeaderRow(rows[0], contract) ? rows.slice(1) : rows;
  const need = Math.ceil(observedRows * 0.95);
  if (data.length >= need) return [];
  return [{
    code: "short-of-material",
    detail: `材料里的那张表有 ${observedRows} 行，答案只有 ${data.length} 行——缺的 ${observedRows - data.length} 行是已经抓到的，补写进去（别重新搜）`,
  }];
}

/**
 * 整列几乎全是缺值 → 不是“原表没有”，而是“这一列没取到”。
 *
 * 单独拎出来的原因：模型填 NA 是照契约办事（题面允许缺值），所以它不会觉得自己错了；
 * 但一整列 80 行全 NA，几乎只能是抓取/抄写时丢了这一列。这是通用判据，与题目无关。
 */
/**
 * 充分性判定：这一版答案“够不够交”是一个明确的事实，而不是凭工具次数或时间线猜。
 *
 * 专业 Agent 的收口靠契约满足，不靠额度耗尽：要求的行数、列数、出处都齐 → 收；
 * 差几条 → 只对这几条定向补；补不到 → 显式标缺再交。三者在这里一次算清，
 * 主循环据此决定“继续”还是“落笔”，不再各自为政地看几个分散的报警。
 */
export interface SufficiencyVerdict {
  readonly enough: boolean;
  readonly missingRows: number;
  readonly emptyColumns: readonly string[];
  readonly directive: string | null;
}

function countRows(draft: string): number {
  const rows = draft.split("\n").filter((line) => line.trim().startsWith("|"));
  // 有表头时前两行是表头与分隔线
  return Math.max(0, rows.length - (rows.length >= 2 ? 2 : 0));
}

export function sufficiency(
  draft: string,
  contract: TaskContract,
  ledger: EvidenceLedger,
  observedRows: number,
): SufficiencyVerdict {
  const verdict = accept(draft, contract, ledger);
  const gaps = columnGaps(draft, contract);
  const coverage = coverageHint(draft, contract, observedRows);
  const rows = countRows(draft);
  const expected = contract.expectedItems ?? 0;
  const missingRows = expected > 0 ? Math.max(0, expected - rows) : 0;
  const emptyColumns = gaps.map((issue) => issue.detail);
  const enough = verdict.issues.length === 0 && gaps.length === 0 && coverage.length === 0 && missingRows === 0;
  const requests: string[] = [];
  if (missingRows > 0) requests.push(`还差 ${missingRows} 条（要求 ${expected} 条，已写 ${rows} 条）`);
  if (emptyColumns.length > 0) requests.push(`有整列没取到：${emptyColumns.join("；")}`);
  if (coverage.length > 0) requests.push(...coverage.map((issue) => issue.detail));
  const directive = enough || requests.length === 0
    ? null
    : [
      `还不够提交：${requests.join("；")}`,
      "只对上面这几处定向补：续取同一张表（read_page 用 offset/withTable）、或换一张含该列的表；不要重新检索别的话题。",
      "补不到就把这些格子写成缺值符，并在答案里保留其余已核到的条目——不要为了凑数编造。",
    ].join("\n");
  return { enough, missingRows, emptyColumns, directive };
}

export function columnGaps(
answer: string, contract: TaskContract): ContractIssue[] {
  if (contract.shape !== "list" || contract.missingToken.length === 0) return [];
  const rows = rowsOf(answer);
  const data = rows.length > 0 && isHeaderRow(rows[0], contract) ? rows.slice(1) : rows;
  if (data.length < 5) return [];
  const width = data.reduce((max, row) => Math.max(max, row.length), 0);
  for (let c = 0; c < width; c += 1) {
    const cells = data.map((row) => (row[c] ?? "").trim());
    const missing = cells.filter((cell) => cell.length === 0 || cell === contract.missingToken).length;
    if (missing >= Math.max(5, Math.ceil(cells.length * 0.6))) {
      const label = contract.columns[c] ?? `第 ${c + 1} 列`;
      return [{
        code: "column-missing",
        detail: `${label} 这一列有 ${missing}/${cells.length} 格是 ${contract.missingToken}——多半是没取到，不是原表没有；回原表逐行核对这一列，核到再写`,
      }];
    }
  }
  return [];
}
