/**
 * 抽取器（Extractors）：把一页材料变成**结构化视图**——表格的行列、清单的条目。
 *
 * 这一层存在的理由：模型擅长“选择与改写”，不擅长“从一坨文字里重建列对应关系”。
 * 所以代码负责把页面变成有行列、有字段的东西（table / list），模型负责挑哪张表、
 * 归并、换算、落笔。抽取器只认结构，不认站点、不认题目。
 *
 * 视图统一带 `offset/limit` 分页：大表先给表头 + 若干行 + 剩余量，需要再续取。
 * 这样“给模型多少内容”就变成可调的，而不是一次性塞满或直接截断。
 */

import * as cheerio from "cheerio";
import type { LoadedPage } from "./page.ts";

/** 单格最多留这么多字：Description 这种长段落会把整行撑爆，挤掉别的行。
 *  但别压太狠：名录表常把多个字段塞进一格（“Criteria: (vii); Area: 898,349 ha”），
 *  90 字会把后面那个子字段直接切掉，答案里就只剩 NA。 */
const MAX_CELL_CHARS = 220;
/** 少于这个行数的不算清单表，多半是信息框。 */
const MIN_ROWS = 3;

type CheerioLike = any;

export interface TableView {
  readonly header: string[];
  readonly rows: string[][];
  readonly score: number;
}

export interface ListView {
  readonly items: string[];
}

export type View =
  | { readonly kind: "table"; readonly tables: readonly TableView[] }
  | { readonly kind: "list"; readonly view: ListView };

/** 单元格清洗：去引用角标 [12]、[a]、[citation needed]，压空白。 */
export function cleanCell(text: string): string {
  return text
    .replace(/\[\s*(?:\d{1,3}|[a-z]|note\s*\d+|citation needed|edit)\s*\]/gi, "")
    .replace(/[\u200b\u00a0\u202f]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** Markdown 单元格清洗：链接留文字、去粗斜体星号、去图片。 */
function cleanMarkdownCell(text: string): string {
  return cleanCell(
    text
      .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
      .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
      .replace(/\*\*|__/g, ""),
  );
}

type Carry = { text: string; rows: number };

/**
 * 把 <table> 展开成二维网格。
 * rowspan 必须往下延展，否则“国家”这种合并单元格只在第一行出现，
 * 后面几十行的 Country 列全是空——模型只能靠猜，等于白读。
 */
function gridOf($: CheerioLike, table: unknown): string[][] {
  const grid: string[][] = [];
  const carry: Carry[] = [];

  $("tr", table).each((_: number, tr: unknown) => {
    const row: string[] = [];
    let col = 0;
    const drain = (): void => {
      while (carry[col] !== undefined && carry[col].rows > 0) {
        row[col] = carry[col].text;
        carry[col].rows -= 1;
        col += 1;
      }
    };
    drain();
    $(tr).children("th,td").each((__: number, cell: unknown) => {
      drain();
      const $cell = $(cell);
      // 嵌套表（信息框里套表）会把内层文字也算进来，先剔掉内层表格
      const inner = $cell.find("table").length > 0 ? $cell.clone().find("table").remove().end() : $cell;
      const text = cleanCell(inner.text());
      const colspan = Math.max(1, Math.min(10, Number($cell.attr("colspan") ?? "1") || 1));
      const rowspan = Math.max(1, Math.min(60, Number($cell.attr("rowspan") ?? "1") || 1));
      for (let i = 0; i < colspan; i += 1) {
        row[col] = text;
        if (rowspan > 1) carry[col] = { text, rows: rowspan - 1 };
        col += 1;
      }
    });
    for (let c = col; c < carry.length; c += 1) {
      if (carry[c] !== undefined && carry[c].rows > 0) {
        row[c] = carry[c].text;
        carry[c].rows -= 1;
      }
    }
    if (row.length > 0) grid.push(row);
  });
  return grid;
}

/** 去掉“图片列/引用列”这类几乎全空的列，表格立刻瘦一半。 */
function dropEmptyColumns(grid: string[][]): string[][] {
  const width = grid.reduce((max, row) => Math.max(max, row.length), 0);
  const kept: number[] = [];
  for (let c = 0; c < width; c += 1) {
    const filled = grid.filter((row) => (row[c] ?? "").length > 0).length;
    if (filled >= Math.max(1, Math.ceil(grid.length * 0.15))) kept.push(c);
  }
  return grid.map((row) => kept.map((c) => row[c] ?? ""));
}

/** 题干关键词命中次数：用来在多张表里挑“最像题目要的那张”。 */
function keywordHits(header: string[], hint: string[]): number {
  if (hint.length === 0) return 0;
  const joined = header.join(" ").toLowerCase();
  let hits = 0;
  for (const word of hint) {
    if (word.length >= 2 && joined.includes(word.toLowerCase())) hits += 1;
  }
  return hits;
}

/** 把二维网格归一成“表头 + 数据行”，并算一个“像不像清单表”的分。 */
function toTableView(grid: string[][], hint: string[], bonus: number): TableView | null {
  if (grid.length < MIN_ROWS) return null;
  const slim = dropEmptyColumns(grid);
  if (slim.length < MIN_ROWS) return null;
  const first = slim[0] ?? [];
  if (first.length < 2) return null;
  // 表头：第一行大部分单元格是“非纯数字文字”就当表头，否则补一行占位列名
  const textCells = first.filter((cell) => cell.length > 0 && !/^[\d.,%]+$/.test(cell)).length;
  const hasHeader = textCells >= Math.ceil(first.length / 2);
  const header = hasHeader ? first : first.map((__, i) => `列${i + 1}`);
  const rows = (hasHeader ? slim.slice(1) : slim).filter((row) => row.some((cell) => cell.length > 0));
  if (rows.length < 2) return null;
  const score = rows.length + keywordHits(header, hint) * 25 + (first.length >= 3 ? 5 : 0) + bonus;
  return { header, rows, score };
}

function tablesFromHtml(html: string, hint: string[]): TableView[] {
  const $: CheerioLike = cheerio.load(html);
  const tables: TableView[] = [];
  $("table").each((index: number, table: unknown) => {
    const view = toTableView(gridOf($, table), hint, index === 0 ? 2 : 0);
    if (view !== null) tables.push(view);
  });
  return tables.sort((a, b) => b.score - a.score);
}

/** 竖线表格（| a | b |）→ 二维网格；Markdown 是跨境站点唯一还能保住列结构的形态。 */
function tablesFromMarkdown(markdown: string, hint: string[]): TableView[] {
  const lines = markdown.split("\n");
  const isPipeRow = (line: string): boolean => (line.match(/\|/g) ?? []).length >= 3;
  const tables: TableView[] = [];
  let run: string[] = [];
  const flush = (): void => {
    if (run.length >= MIN_ROWS) {
      const grid = run
        .filter((line) => !/^\s*\|?[\s:|-]+\|?\s*$/.test(line))
        .map((line) => line.replace(/^\s*\|/, "").replace(/\|\s*$/, "").split("|").map(cleanMarkdownCell));
      const view = toTableView(grid, hint, grid.length);
      if (view !== null) tables.push(view);
    }
    run = [];
  };
  for (const line of lines) {
    if (isPipeRow(line)) run.push(line);
    else flush();
  }
  flush();
  return tables.sort((a, b) => b.score - a.score);
}

/**
 * 条目清单：链接型列表（栏目页、目录页、名单页）。
 * 只取“有文字、有一定长度”的条目，标题与链接合成一行，供模型按日期/编号核对。
 */
function listFromHtml(html: string): ListView {
  const $: CheerioLike = cheerio.load(html);
  const items: string[] = [];
  $("li").each((_: number, li: unknown) => {
    const $li = $(li);
    if ($li.find("li").length > 0) return; // 只取最内层条目
    const text = cleanCell($li.text());
    if (text.length < 8 || text.length > 300) return;
    const href = $li.find("a").first().attr("href") ?? "";
    items.push(href.length > 0 ? `${text} ← ${href}` : text);
  });
  return { items };
}

function listFromMarkdown(markdown: string): ListView {
  const items: string[] = [];
  for (const raw of markdown.split("\n")) {
    const line = raw.trim();
    const bullet = /^(?:[-*+]|\d{1,3}[.、)])\s+(.*)$/.exec(line);
    if (bullet === null) continue;
    const text = cleanMarkdownCell(bullet[1]);
    // 目录/导航里的词组不算条目：太短、或只有标签没有信息
    if (text.length < 8 || text.length > 300) continue;
    items.push(text);
  }
  return { items };
}

/**
 * 子字段拆列：题面要的列在表里没有独立表头，而是塞在某一格里（“Criteria: (vii)(ix); Area: 898,349 ha”）。
 *
 * 这是名录/统计表的常见形态，不是某一页的特例：拆出来模型才不用去每格里找。
 * 只有当这一列里超过六成的行都能匹配到 `列名: 值` 时才拆，避免误伤正文型单元格。
 */
function deriveColumns(table: TableView, hint: string[]): TableView {
  if (hint.length === 0) return table;
  const headerLower = table.header.map((cell) => cell.toLowerCase());
  const extra: { label: string; values: string[] }[] = [];
  for (const label of hint) {
    const key = label.toLowerCase().trim();
    if (key.length < 2 || headerLower.some((cell) => cell.includes(key))) continue;
    const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    // 允许 “Area:”“面积：”“Area (ha):” 这几种写法
    const pattern = new RegExp(`${escaped}[^:：；;|]{0,12}[:：]\\s*([^;；|]+)`, "i");
    const values = table.rows.map((row) => {
      for (const cell of row) {
        const hit = pattern.exec(cell);
        if (hit !== null) return hit[1].replace(/\s+/g, " ").trim();
      }
      return "";
    });
    const filled = values.filter((value) => value.length > 0).length;
    if (filled >= Math.max(3, Math.ceil(table.rows.length * 0.6))) extra.push({ label, values });
  }
  if (extra.length === 0) return table;
  return {
    header: [...table.header, ...extra.map((item) => item.label)],
    rows: table.rows.map((row, index) => [...row, ...extra.map((item) => item.values[index] ?? "")]),
    score: table.score,
  };
}

/** 把一页材料按所需视图抽出来。`want` 决定先试哪个抽取器。 */
export function extractView(page: LoadedPage, want: "table" | "list" | "auto", hint: string[]): View | null {
  const html = page.html;
  const markdown = page.markdown ?? "";

  const tryTable = (): View | null => {
    const tables = html !== null ? tablesFromHtml(html, hint) : tablesFromMarkdown(markdown, hint);
    if (tables.length === 0) return null;
    return { kind: "table", tables: tables.map((table) => deriveColumns(table, hint)) };
  };
  const tryList = (): View | null => {
    const view = html !== null ? listFromHtml(html) : listFromMarkdown(markdown);
    return view.items.length >= 5 ? { kind: "list", view } : null;
  };

  if (want === "table") return tryTable();
  if (want === "list") return tryList();
  // auto：表格太小（信息框那种）说明这页的价值在条目清单上，先给清单，表作为兜底
  const table = tryTable();
  if (table !== null && table.kind === "table" && table.tables[0].rows.length >= 5) return table;
  return tryList() ?? table;
}

/**
 * 视图 → 文本，带分页。
 * 分页是“内容层披露”的落点：先给一部分 + 总量，模型需要再按 offset 续取，
 * 不再出现“表太长被截断，结尾几行永远看不到”。
 */
export function renderView(
  view: View,
  options: { withTable?: number; offset: number; limit: number; budget: number },
): { readonly text: string; readonly total: number } {
  if (view.kind === "table") {
    const table = view.tables[Math.min(options.withTable ?? 0, view.tables.length - 1)] ?? view.tables[0];
    const lines: string[] = [];
    lines.push(`表：${table.rows.length} 行 × ${table.header.length} 列（本页共 ${view.tables.length} 张清单表）`);
    lines.push(`表头: ${table.header.join(" | ")}`);
    /**
     * 字段完整度：把“哪一列本页取不到值”摊在取证这一步，而不是等答案里写满 NA 才发现。
     * 逐列数非空单元格，空的列直接点名，并说清该列该怎么补——这是列级的事实，不是答案级的补救。
     */
    const emptyColumns: string[] = [];
    const filled = table.header.map((label, index) => {
      const count = table.rows.reduce((sum, row) => sum + ((row[index] ?? "").trim().length > 0 ? 1 : 0), 0);
      if (count === 0) emptyColumns.push(label);
      return `${label} ${count}/${table.rows.length}`;
    });
    lines.push(`列完整度: ${filled.join("；")}`);
    if (emptyColumns.length > 0) {
      lines.push(
        `注意：${emptyColumns.join("、")} 这一列本页全无值（源表里就没有，或只写在别的格的子字段里）。要这一列就换一张含它的表（withTable 或换页），别在这一页反复重抓。`,
      );
    }
    const start = Math.max(0, options.offset);
    const end = Math.min(table.rows.length, start + Math.max(1, options.limit));
    let used = 0;
    let shown = 0;
    for (const row of table.rows.slice(start, end)) {
      const line = row
        .map((cell) => (cell.length > MAX_CELL_CHARS ? `${cell.slice(0, MAX_CELL_CHARS)}…` : cell))
        .join(" | ");
      if (used + line.length + 1 > options.budget) break;
      used += line.length + 1;
      shown += 1;
      lines.push(line);
    }
    const reached = start + shown;
    if (reached < table.rows.length) {
      lines.push(
        `（已给第 ${start + 1}–${reached} 行，共 ${table.rows.length} 行。继续取：offset=${reached}；换下一张表：withTable=${(options.withTable ?? 0) + 1}）`,
      );
    } else {
      lines.push(`（第 ${start + 1}–${reached} 行已给完，共 ${table.rows.length} 行）`);
    }
    return { text: lines.join("\n"), total: table.rows.length };
  }

  const items = view.view.items;
  const start = Math.max(0, options.offset);
  const end = Math.min(items.length, start + Math.max(1, options.limit));
  const lines = [`条目清单：共 ${items.length} 条`];
  lines.push(...items.slice(start, end));
  if (end < items.length) lines.push(`（已给第 ${start + 1}–${end} 条，继续取：offset=${end}）`);
  return { text: lines.join("\n"), total: items.length };
}
