/**
 * 证据账本（Evidence Ledger）：模型写下的每个值，都要能在这里找到出处。
 *
 * 为什么需要它：检索问答 Agent 最大的失败不是“没搜到”，而是“搜到了别的、又编了一段像真的”。
 * 靠提示词写“不要编造”没有约束力；靠正则核验又只能覆盖少数句式。账本把约束变成数据：
 * 每次工具返回都记一条（URL + 标题 + 原文），落笔后核对“这一行/这个值在账本里出现过吗”，
 * 找不到的行标出来，让模型自己回查或删掉——这是唯一不依赖句式、也不针对具体题目的办法。
 */

export interface LedgerEntry {
  readonly url: string;
  readonly title: string;
  /** 工具返回的原文（截断到合理长度）。绑定核对就是在这段文字里找答案的键。 */
  readonly text: string;
  readonly kind: "search" | "page" | "table" | "vision" | "notice";
}

/**
 * 抓取层的“失败壳”：工具没拿到正文，只回了一句提示。
 * 这些也会被记进账本（记账不做区分），但绝不能当成“我读过这一页”。
 */
const FAILURE_NOTICE = /^(抓取失败|这个链接本次已经抓取过|检索通道已关闭|检索已关闭|正文过短|缺少查询参数|站点拒绝|该链接不是)/;

/** 归一化：去掉大小写、空白、标点差异，只留“字”本身。中英文都适用。 */
function normalize(value: string): string {
  return value
    .toLowerCase()
    .replace(/[\s\u00a0\u3000]+/g, "")
    .replace(/[，。、；：！？“”‘’（）()【】\[\]《》<>·—–\-,.;:!?'"`|/\\_*#~]/g, "");
}

/**
 * 文本里的数字 token（允许千分位与小数）。
 *
 * 数字必须整段取出来比较，这是“26 不是 0.26 的出处”的根据：
 * 子串判法把 `0.26` 里那两位认成 26，也把 `1044` 里的后两位认成 44，凭空给出处。
 */
const NUMBER_TOKEN = /-?\d{1,3}(?:,\d{3})+(?:\.\d+)?|-?\d+(?:\.\d+)?/g;

/** 数字 token → 可比较的数值（去千分位；573.30 与 573.3 视为同一个数）。 */
function numberOf(token: string): number | null {
  const value = Number(token.replace(/,/g, ""));
  return Number.isFinite(value) ? value : null;
}

/** 一段文字里出现过的所有数值。 */
function numbersIn(text: string): Set<number> {
  const found = new Set<number>();
  for (const match of text.matchAll(NUMBER_TOKEN)) {
    const value = numberOf(match[0]);
    if (value !== null) found.add(value);
  }
  return found;
}

export class EvidenceLedger {
  private readonly entries: LedgerEntry[] = [];
  /** 归一化后的正文，按条缓存，避免每核对一行都重算一遍几十 KB 字符串。 */
  private readonly normalized: string[] = [];

  get size(): number {
    return this.entries.length;
  }

  /**
   * 有多少条“一级正文”（真打开过、且不是失败壳的页面）。
   *
   * 用来区分两种完全不同的失败：材料里确实没有这个答案（该弃权），
   * 和这一轮根本没抓到任何正文（不该因为“无出处”把答案剔掉）。
   * 记账时工具返回什么都记，所以失败壳（“抓取失败”“已抓取过”“正文过短”）也在里面；
   * 这里按形态排除：一条正文至少要有 120 字，且不是这些提示语。
   */
  get pageCount(): number {
    return this.entries.filter((entry) => entry.kind === "page"
      && entry.text.length >= 120
      && !FAILURE_NOTICE.test(entry.text)).length;
  }

  /** 新题开始时清空：账本只对“本题”负责，跨题保留会让出处核对失真。 */
  clear(): void {
    this.entries.length = 0;
    this.normalized.length = 0;
    this.seen.clear();
  }

  all(): readonly LedgerEntry[] {
    return this.entries;
  }

  /** 记一条证据。同一个 URL + 同一段开头视为同一条，避免分页/重抓把账本撑爆。 */
  add(entry: { url: string; title?: string; text: string; kind: LedgerEntry["kind"] }): void {
    const text = entry.text.trim();
    if (text.length === 0) return;
    const key = `${entry.url}\u0000${text.slice(0, 120)}`;
    if (this.seen.has(key)) return;
    this.seen.add(key);
    this.entries.push({ url: entry.url, title: entry.title ?? "", text, kind: entry.kind });
    this.normalized.push(normalize(text));
  }

  private readonly seen = new Set<string>();

  /**
   * 这个值在账本里有没有出处。
   * 只在“够长、够具体”时才判：一个字的答案（“是”“无”）到处都能匹配上，核了也没意义。
   */
  supports(value: string): LedgerEntry | null {
    const needle = normalize(value);
    if (needle.length < 4) return null;
    for (let i = 0; i < this.entries.length; i += 1) {
      if (this.normalized[i].includes(needle)) return this.entries[i];
    }
    return null;
  }

  /**
   * 只认“打开过的正文”里的出处。
   *
   * 检索摘要的作用是挑 URL，不是当事实来源：摘要里出现过的词，题面上往往也有，
   * 但页面一次都没打开过。实测过这种假答案——正文两条通道全被拒，模型从摘要里凑了
   * “历史”交卷，字符串核验照样通过。所以正文类证据（page/table/vision）才作数。
   */
  supportsFromPage(value: string, minLen = 4): LedgerEntry | null {
    const needle = normalize(value);
    if (needle.length < minLen) return null;
    for (let i = 0; i < this.entries.length; i += 1) {
      if (this.entries[i].kind === "search") continue;
      if (this.normalized[i].includes(needle)) return this.entries[i];
    }
    return null;
  }

  /**
   * 数字型答案的出处：按“数值相等”判，而不是按子串撞。
   *
   * 数据是怎么来的：11 条数字答案的轨迹里，只有 1 条是“材料里到处是这两个字、但都不是这个数”——
   * 答案 44 在材料里的 92 次出现全嵌在别的数里（页码、日期、编号），真出处其实没有。
   * 这就是子串判法的硬伤：`0.26` 给 26 当出处、`1044` 给 44 当出处。
   *
   * 另一头也不能只会放行“一模一样的写法”：材料写 `573.30`、答案写 `573.3`，
   * 材料写 `1,234`、答案写 `1234`，都是同一个数，按字符串比反而判成没出处。
   * 所以这里只比数值。数值不同就是不同的数：0.26 不能给 26 当出处。
   */
  supportsNumberFromPage(values: readonly number[]): LedgerEntry | null {
    if (values.length === 0) return null;
    for (let i = 0; i < this.entries.length; i += 1) {
      if (this.entries[i].kind === "search") continue;
      const found = numbersIn(this.entries[i].text);
      if (values.every((value) => found.has(value))) return this.entries[i];
    }
    return null;
  }

  /**
   * 一张表/一份清单里，有多少行的“名称列”在账本里找不到。
   * 名称列取该行第一个含字母或汉字的格子：数字、年份、面积这类格子到处都能撞上，不适合当键。
   */
  unboundKeys(keys: readonly string[]): string[] {
    const missing: string[] = [];
    for (const key of keys) {
      const value = key.trim();
      if (value.length < 4) continue;
      if (this.supports(value) === null) missing.push(value);
    }
    return missing;
  }
}
