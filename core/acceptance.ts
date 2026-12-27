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
   */
  if (contract.shape !== "list" && ledger.size > 0) {
    /**
     * 出处核验不能按“整句逐字相等”判。
     *
     * 材料里写 `来偷浮生的半日闲_`、页面上是「昵称：XXX」、或答案带了书名号/引号，
     * 整句比对都会判成“无出处”，于是把本来答对的题交成白卷——这是假阴性，比记忆直答更亏。
     * 所以退一步用**连续子串窗口**：答案里只要有足够长的一段在材料中原样出现过，就算有出处。
     * 阈值取答案长度的六成（至少 3 字），既容忍前后缀与标点差异，又不至于让“随便两个字”蒙过去。
     */
    const firstLine = answer.split(/[；;。\n]+/).map((part) => part.trim()).find((part) => part.length >= 2) ?? answer.trim();
    const probe = firstLine.replace(/\s+/g, " ").slice(0, 80);
    const window = Math.min(probe.length, Math.max(3, Math.ceil(probe.length * 0.6)));
    // 出处只认正文页：检索摘要能挑 URL，但它自己不是证据（摘要里有、正文没打开＝没有）。
    // 短答案（“历史”“四川”“3%”）以前直接免检：2 字够不着 4 字门槛，摘要凑出来也能过。
    // 现在正文类核验降到 2 字——单字仍豁免（“是/无”到处都能撞上），两字以上必须在打开过的正文里出现。
    /**
     * 纯数值型答案改走数值核验：答案 26 与材料里的 0.26 是两个数，
     * 子串窗口会把后者当前者的出处；反过来 573.3 与 573.30 是同一个数，子串又判不出。
     * 数值题不退回子串判法——否则等于没改。
     */
    const numeric = numericAnswerValues(firstLine);
    let anchored = false;
    if (numeric.length > 0) {
      /**
       * 百分数写成小数是同一个值：材料 `0.03`、答案 `3%`。
       * 这条后门只给“答案自己带 %”的情况开——反方向（答案 26、材料 0.26）正是要拦的假出处。
       */
      const variants: number[][] = [numeric];
      if (/[%％]/.test(firstLine)) variants.push(numeric.map((value) => value / 100));
      anchored = variants.some((values) => ledger.supportsNumberFromPage(values) !== null);
    } else {
      anchored = probe.length > 0 && ledger.supportsFromPage(probe, 2) !== null;
      for (let start = 1; !anchored && start + window <= probe.length; start += 1) {
        anchored = ledger.supportsFromPage(probe.slice(start, start + window), 2) !== null;
      }
    }
    if (probe.length >= 2 && !anchored) {
      issues.push({
        code: "unsupported-answer",
        detail: "答案这句话在已抓到的材料里找不到出处（多半是凭印象写的）：先打开含它的页面核对；核不到就写“无法确认”",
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
