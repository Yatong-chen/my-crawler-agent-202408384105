/** 探针：数字答案的出处核验（数值等价 vs 子串撞号）。 */
import { accept } from "../core/acceptance.ts";
import { readContract } from "../core/contract.ts";
import { EvidenceLedger } from "../core/ledger.ts";

const contract = readContract("这个指标是多少？");

function check(label: string, answer: string, pages: string[], kind: "page" | "search" = "page"): void {
  const ledger = new EvidenceLedger();
  pages.forEach((text, index) => ledger.add({ url: `https://example.com/p${index}`, title: "样例", text, kind }));
  const verdict = accept(answer, contract, ledger);
  const codes = verdict.issues.map((issue) => issue.code).join(",") || "OK";
  console.log(`${label} | 答案=${answer} | ${codes}`);
}

check("1 撞大数：0.26 不该给 26 当出处", "26", ["本期增速 0.26 个百分点，环比回升。"]);
check("2 独立数字：共26条", "26", ["通知列表：共 26 条本科生通知。"]);
check("3 小数等价：573.30 与 573.3", "573.3", ["上市开支为 573.30 百万美元。"]);
check("4 数值不同：3.02% 不给 3% 当出处", "3%", ["本期占比 3.02%，与上月持平。"]);
check("4b 百分数↔小数：3% 与 0.03 同值", "3%", ["宽过滤移除了 0.03 的 token。"]);
check("4c 但 26 与 26% 不是同一个数", "26", ["命中率 26%。"]);
check("5 同值不同写法：1,234 与 1234", "1234", ["共有 1,234 名参与者。"]);
check("6 只出现在编号里：1044 不给 44", "44", ["页面编号 p39838c44910，列表 1044 行。"]);
check("7 摘要不算出处", "26", ["检索摘要里写了 26 条"], "search");
check("8 非数字答案照旧", "零售业管理", ["他主要做零售业管理咨询。"]);
check("9 单位换算仍走子串", "3.2×10^4", ["文中写作 3.2×10^4 次。"]);
