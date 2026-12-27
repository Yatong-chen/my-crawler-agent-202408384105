/**
 * 探针：对给定 URL 走 loadPage + 表格抽取，只打印统计数字（不打印 URL 内容）。
 * 用法：npx tsx scripts/probe_page.ts <url>
 */
import { loadPage } from "../tools/page.ts";
import * as cheerio from "cheerio";

const url = process.argv[2] ?? "";
const ctx = { deadline: Date.now() + 120_000, signal: new AbortController().signal, log: () => {} };

const started = Date.now();
const res = await loadPage(url, ctx as never, { prefer: "html" });
console.log("loadPage", Date.now() - started, "ms", "channel", res.page?.channel ?? "none",
  "html", res.page?.html?.length ?? 0, "md", res.page?.markdown?.length ?? 0, "notes", res.notes.join(" | "));

let md = res.page?.markdown ?? "";
if (md.length === 0) {
  const second = await loadPage(url, ctx as never, { prefer: "markdown" });
  md = second.page?.markdown ?? "";
  console.log("rendered", Date.now() - started, "ms", "md", md.length, "notes", second.notes.join(" | "));
}

// 按竖线表格切块，打印每块的规模
const lines = md.split("\n");
const runs: string[][] = [];
let run: string[] = [];
for (const line of lines) {
  if ((line.match(/\|/g) ?? []).length >= 3) run.push(line);
  else if (run.length > 0) { runs.push(run); run = []; }
}
if (run.length > 0) runs.push(run);
console.log("mdRuns", runs.length);
runs
  .map((r, i) => ({ i, n: r.length }))
  .sort((a, b) => b.n - a.n)
  .slice(0, 6)
  .forEach(({ i, n }) => {
    const r = runs[i];
    const cols = (r[0].match(/\|/g) ?? []).length - 1;
    console.log(`run#${i} rows=${n} cols≈${cols}`);
  });
