/**
 * Firecrawl 连通性自检：不依赖 Agent，单独验证 key 是否可用、能否抓到反爬页面。
 * 用法：node scripts/check_firecrawl.mjs [url]
 */

const key = process.env.FIRECRAWL_API_KEY?.trim();
if (!key) {
  console.error("✗ 没有 FIRECRAWL_API_KEY，先在 .env 里配置或 export 出来");
  process.exit(1);
}

const url = process.argv[2] ?? "https://whc.unesco.org/en/list/1714";

const res = await fetch("https://api.firecrawl.dev/v2/scrape", {
  method: "POST",
  headers: { "Authorization": `Bearer ${key}`, "Content-Type": "application/json" },
  body: JSON.stringify({ url, formats: ["markdown"], onlyMainContent: true, timeout: 20000 }),
});

const payload = await res.json().catch(() => null);
if (!res.ok || !payload?.success) {
  console.error("✗ 失败：", res.status, JSON.stringify(payload).slice(0, 300));
  process.exit(1);
}

const markdown = payload.data?.markdown ?? "";
console.log(`✓ 抓取成功：${url}`);
console.log(`  标题：${payload.data?.metadata?.title ?? "(无)"}`);
console.log(`  正文字数：${markdown.length}`);
console.log("  前 200 字：", markdown.slice(0, 200).replace(/\s+/g, " "));