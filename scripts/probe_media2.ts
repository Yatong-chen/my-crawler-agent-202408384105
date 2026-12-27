/** 探针：媒体契约 + 交卷校验 + 工具输出里的直链段（不依赖检索通道）。 */
import { contractInstructions, readContract, validateAnswer } from "../core/contract.ts";
import { webFetchTool } from "../tools/web-fetch.ts";

const question = "奶娃闪身步gif图链接";
const contract = readContract(question);
console.log("contract:", JSON.stringify({ shape: contract.shape, wantsMedia: contract.wantsMedia, columns: contract.columns }));
console.log("--- 契约指令 ---");
console.log(contractInstructions(contract));
console.log("--- 交卷校验 ---");
for (const answer of [
  "https://img.pdan.com.cn/pdan/2026/10/A5.gif",
  "https://pdan.com.cn/13543.html",
  "https://tu.duoduocdn.com/v/img/261011/2297367_01210528452.jpg",
  "无法确认",
]) {
  console.log(JSON.stringify(answer), "=>", JSON.stringify(validateAnswer(answer, contract)));
}

console.log("--- 反例（不该被判成媒体题）---");
for (const other of [
  "国家统计局 2025 年 GDP 数据公布页面的链接",
  "《Nature》杂志创刊于哪一年？",
  "请给出这张图的出处",
]) {
  const c = readContract(other);
  console.log(JSON.stringify(other), "wantsMedia=", c.wantsMedia, "shape=", c.shape);
}

const url = (process.argv[2] ?? "").trim();
if (url.length > 0) {
  console.log("--- 工具输出 ---");
  const out = await webFetchTool.handler({ url, focus: "奶娃闪身步 图链接" }, {
    deadline: Date.now() + 60_000,
    log: () => {},
  } as never);
  console.log(out.text.slice(0, 3_000));
}
