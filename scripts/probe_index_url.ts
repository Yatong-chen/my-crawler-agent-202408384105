/**
 * 探针：拿文件里列出的真实地址，跑一遍抓取，看索引页是被当入口还是判死。
 *   npx tsx scripts/probe_index_url.ts /tmp/urls_index.txt
 */
import * as fs from "node:fs";
import { webFetchTool } from "../tools/web-fetch.ts";

const file = process.argv[2] ?? "";
const urls = fs.readFileSync(file, "utf8").split("\n").map((line) => line.trim()).filter((line) => line.length > 0);
for (const url of urls) {
  const out = await webFetchTool.handler({ url }, { deadline: Date.now() + 60_000, log: () => {} } as never);
  const meta = out.meta ?? {};
  console.log(`\n===== ${url.slice(0, 90)}`);
  console.log(`ok=${String(meta.ok)} items=${String(meta.items)} indexOnly=${String(meta.indexOnly)} chars=${String(meta.chars)}`);
  console.log(out.text.split("\n").filter((line) => line.length > 0).slice(0, 14).join("\n").slice(0, 1_400));
}
