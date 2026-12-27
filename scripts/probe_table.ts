/** 探针：直接调用 web_table，只打印结构摘要，避免整页正文刷屏。 */
import "dotenv/config";
import { webTableTool } from "../tools/web-table.ts";
import { log } from "../core/log.ts";

const url = process.argv[2] ?? "";
const hint = process.argv[3] ?? "";
const started = Date.now();
const outcome = await webTableTool.handler(
  { url, hint },
  { deadline: Date.now() + 60_000, signal: new AbortController().signal, log },
);
const lines = outcome.text.split("\n");
console.log(`=== ${Date.now() - started}ms · ${outcome.text.length} 字符 · ${lines.length} 行`);
for (const line of lines.slice(0, 14)) console.log(line.slice(0, 400));
console.log("……（余下省略）");
