/** 探针：直接调用 web_fetch，看目标页抽出来的正文长什么样（不花模型 token）。 */
import "dotenv/config";
import { webFetchTool } from "../tools/web-fetch.ts";
import { log } from "../core/log.ts";

const url = process.argv[2];
const started = Date.now();
const outcome = await webFetchTool.handler(
  { url },
  { deadline: Date.now() + 60_000, signal: new AbortController().signal, log },
);
console.log(`=== ${url} · ${Date.now() - started}ms · ${outcome.text.length} 字符`);
console.log(outcome.text);
