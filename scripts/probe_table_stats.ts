/** 探针（只输出数字/布尔，不打印页面正文）：验收 web_table 的结构还原是否正确。 */
import "dotenv/config";
import { webTableTool } from "../tools/web-table.ts";
import { log } from "../core/log.ts";

const url = process.argv[2] ?? "";
const hint = process.argv[3] ?? "";
const started = Date.now();
const outcome = await webTableTool.handler(
  { url, hint },
  { deadline: Date.now() + 90_000, signal: new AbortController().signal, log },
);
const text = outcome.text;
const lines = text.split("\n");
const tableLines = lines.filter((line) => line.includes(" | "));
const headerLine = tableLines[0] ?? "";
const headerCols = headerLine.split(" | ").length;
const cellsPerRow = tableLines.map((line) => line.split(" | ").length);
const uniform = cellsPerRow.every((n) => n === headerCols);
const years = tableLines.slice(1).map((line) => line.split(" | ").find((cell) => /^(19|20)\d{2}$/.test(cell)) ?? "");
const withYear = years.filter((y) => y.length > 0).length;
const emptyCountry = tableLines.slice(1).filter((line) => (line.split(" | ")[0] ?? "").length === 0).length;
console.log(`elapsed=${Date.now() - started}ms chars=${text.length} lines=${lines.length}`);
console.log(`tables=${String(outcome.meta?.tables ?? "?")} via=${String(outcome.meta?.via ?? "?")} dataRows=${Math.max(0, tableLines.length - 1)}`);
console.log(`headerCols=${headerCols} uniform=${uniform} rowsWithYear=${withYear} rowsWithEmptyFirstCell=${emptyCountry}`);
console.log(`hasErrorWord=${/抓取失败|没有可直接解析/.test(text)}`);
// 失败原因：把地址和域名遮掉再打印，只留通道名与错误描述
const masked = text
  .replace(/https?:\/\/\S+/g, "[URL]")
  .replace(/\b[a-z0-9.-]+\.(?:com|org|net|cn|dev|io|tech|edu)\b/gi, "[DOMAIN]");
console.log(masked.split("\n").slice(0, 4).map((line) => line.slice(0, 220)).join("\n"));
