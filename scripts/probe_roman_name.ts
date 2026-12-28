/**
 * 探针：中文人名 ↔ 英文正文里的拉丁转写。
 *
 * 真实样本（两篇 ESWA 论文第一作者）：OpenAlex 的 authorships 写 `Zhen Wang`，
 * 答案写“王振”，字面核验判成“没出处”直接剔除，等于把查到的正确答案丢掉。
 * 反方向也要测：别的词里含 wang 不算出处；没对上姓氏的中文名也不能放行。
 */
import { accept, dropUngroundedSegments } from "../core/acceptance.ts";
import { readContract } from "../core/contract.ts";
import { EvidenceLedger } from "../core/ledger.ts";

const contract = readContract("这两篇论文的第一作者中文姓名分别是什么？");
const PAD =
  "。该页其余内容为论文摘要、关键词、参考文献与页脚导航，与本题所问无关；页面上还有期刊信息、作者单位、收稿日期等常规区块，字数足够构成一条正常的正文。";

let pass = 0;
let fail = 0;

function check(label: string, answer: string, pages: string[], keptExpected: string[]): void {
  const ledger = new EvidenceLedger();
  pages.forEach((text, index) =>
    ledger.add({ url: `https://example.com/p${index}`, title: "样例", text: text + PAD + PAD, kind: "page" }),
  );
  const grounding = dropUngroundedSegments(answer, contract, ledger);
  const verdict = accept(answer, contract, ledger);
  const keptOk = JSON.stringify(grounding.kept) === JSON.stringify(keptExpected);
  const issueOk = keptExpected.length > 0 ? verdict.issues.every((issue) => issue.code !== "unsupported-answer") : true;
  const ok = keptOk && issueOk;
  if (ok) pass += 1;
  else fail += 1;
  console.log(`${ok ? "PASS" : "FAIL"} ${label}`);
  console.log(`     答案=${answer} | 交出去=${JSON.stringify(grounding.kept)} | 剔除=${JSON.stringify(grounding.dropped)}`);
  if (!ok) console.log(`     期望 kept=${JSON.stringify(keptExpected)}`);
}

// 1. 英文正文里的 Zhen Wang 要给“王振”当出处（本次真实失败样本）
check(
  "英文 authorships 里的 Zhen Wang 认作“王振”的出处",
  "王振",
  ["Dynamic cooperative lane changing for connected automated vehicles. Authors: Zhen Wang, Xiangmo Zhao, ..."],
  ["王振"],
);

// 2. 带括号补注的中文名同样成立
check(
  "带拼音补注的中文名照样站得住",
  "丁建刚（Jiangang Ding）",
  ["Sea surface object detection via Sw-YoloX. Authors: Jiangang Ding, Wei Li, ..."],
  ["丁建刚（Jiangang Ding）"],
);

// 3. 反方向：wang 藏在别的词里不算出处
check(
  "wang 只出现在 wangshang/zhangjiagang 这类词里不算出处",
  "王振",
  ["The port of Zhangjiagang and the district of Wangshang are both mentioned in this report."],
  [],
);

// 4. 姓氏都没对上，不许借别人的姓放行
check(
  "材料里没有 zhao，赵姓答案不放行",
  "赵六",
  ["Authors: Zhen Wang, Jiangang Ding, Wei Li."],
  [],
);

// 5. 非人名的中文段不受这条影响，仍按字面核
check(
  "普通中文段仍按字面核出处",
  "海岸带生态修复",
  ["Authors: Zhen Wang. Topic: coastal restoration."],
  [],
);

console.log(`\n通过 ${pass} / ${pass + fail}`);
if (fail > 0) process.exitCode = 1;
