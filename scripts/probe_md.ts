/** 探针：看 Firecrawl 的 markdown 里有没有可还原的竖线表格（只输出计数，不打印正文）。 */
import "dotenv/config";
import { firecrawlScrape } from "../tools/firecrawl.ts";

const url = process.argv[2] ?? "";
const started = Date.now();
const result = await firecrawlScrape(url, 25_000, { maxChars: 400_000, cacheable: false, ignoreCache: true });
console.log(`ok=${result.ok} elapsed=${Date.now() - started}ms err=${result.error ?? ""} chars=${result.markdown.length}`);
const lines = result.markdown.split("\n");
const pipeLines = lines.filter((line) => (line.match(/\|/g) ?? []).length >= 3);
console.log(`lines=${lines.length} pipeLines=${pipeLines.length}`);
let blocks = 0;
let previous = -2;
pipeLines.forEach((_, index) => {
  // 粗略统计连续块数
  if (index !== 0 && pipeLines[index] === pipeLines[index - 1] && previous === index - 1) blocks += 0;
});
// 用行号连续性数块
const indexes = lines.map((line, i) => ((line.match(/\|/g) ?? []).length >= 3 ? i : -1)).filter((i) => i >= 0);
let runs = 0;
for (let i = 0; i < indexes.length; i += 1) if (i === 0 || indexes[i] !== indexes[i - 1] + 1) runs += 1;
console.log(`tableRuns≈${runs} longestRun≈${(() => {
  let best = 0;
  let current = 0;
  for (let i = 0; i < indexes.length; i += 1) {
    current = i === 0 || indexes[i] !== indexes[i - 1] + 1 ? 1 : current + 1;
    if (current > best) best = current;
  }
  return best;
})()}`);
const sample = pipeLines.find((line) => /---/.test(line)) ?? pipeLines[0] ?? "";
console.log(`sampleCols=${(sample.match(/\|/g) ?? []).length - 1}`);
