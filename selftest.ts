/**
 * 爬虫链路自检（不依赖大模型）。
 *
 * 用法：
 *   npm run selftest            # 用内置示例问题
 *   npm run selftest -- "关键词"  # 指定检索词
 *
 * 输出：各后端命中情况 → RRF 融合排序 → 前三条页面的抓取结果（标题/字数/方式）。
 * 中期检查时可以现场跑这一条命令，直接证明 search 与 fetch 的进度。
 */

import { bold, cyan, dim, green, log, red, yellow } from "./core/log.ts";
import { fetchPage } from "./tools/web-fetch.ts";
import { multiSearch } from "./tools/web-search.ts";

const query = process.argv.slice(2).join(" ").trim() || "知乎 赵泠 回答 数量";

async function main(): Promise<void> {
  log(`${cyan("◆")} ${bold("爬虫链路自检")} ${dim(`· 检索词: ${query}`)}`);
  log(dim(`  后端: ${process.env.SEARCH_BACKENDS ?? "baidu,bing,so360"}`));
  log();

  const startedAt = Date.now();
  const report = await multiSearch(query, { limit: 8 });
  const searchMs = Date.now() - startedAt;

  log(`${bold("1. 多后端检索")} ${dim(`· ${searchMs}ms`)}`);
  for (const backend of report.backends) {
    const status = backend.ok ? green("OK") : red("FAIL");
    const detail = backend.ok ? `${backend.count} 条 / ${backend.ms}ms` : `${backend.error ?? "unknown"}`;
    log(`   ${status} ${backend.name.padEnd(10)} ${detail}`);
  }

  log();
  log(`${bold("2. RRF 融合结果")} ${dim(`· ${report.hits.length} 条`)}`);
  report.hits.forEach((hit, index) => {
    log(`   ${dim(`${index + 1}.`)} ${hit.title}`);
    log(`      ${dim(`score=${hit.score.toFixed(3)} · 命中=${hit.backends.join("/")} · ${hit.siteName ?? ""}`)}`);
    log(`      ${cyan(hit.url)}`);
  });

  log();
  log(`${bold("3. 正文抓取")} ${dim("· 前三名")}`);
  const targets = report.hits.slice(0, 3);
  const results = await Promise.all(
    targets.map(async (hit) => {
      const started = Date.now();
      const page = await fetchPage(hit.url, { timeoutMs: 12_000, maxChars: 1_200 });
      return { hit, page, ms: Date.now() - started };
    }),
  );

  for (const item of results) {
    const status = item.page.ok ? green("OK") : yellow("FAIL");
    const detail = item.page.ok
      ? `${item.page.chars} 字 · ${item.ms}ms · ${item.page.via}`
      : `${item.page.error ?? "未知原因"} · ${item.ms}ms`;
    log(`   ${status} ${item.hit.siteName ?? ""} ${detail}`);
    log(`      ${dim(item.hit.url)}`);
    if (item.page.ok) {
      const preview = item.page.text.replace(/\s+/g, " ").slice(0, 120);
      log(`      ${dim(preview)}…`);
    }
  }

  const ok = results.filter((item) => item.page.ok).length;
  log();
  log(`${bold("汇总")} ${dim(`检索 ${report.hits.length} 条 · 抓取成功 ${ok}/${results.length} · 总耗时 ${Date.now() - startedAt}ms`)}`);
}

await main();