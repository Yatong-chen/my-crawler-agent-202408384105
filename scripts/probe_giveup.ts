/**
 * 探针：放弃措辞的打回额度。
 *
 * 事故：同一道题里“答案只是占位/放弃措辞”被打回 3 次，每次一整轮模型调用 + 一轮工具，
 * 20 万 token 量级，最后答案还是靠材料抽取兜底。同一份材料下再重答一遍不会变出新东西，
 * 所以这条路只留一次额度。
 */
import { giveUpSelfCheckAllowed } from "../core/agent.ts";

let pass = 0;
let fail = 0;
function check(label: string, ok: boolean): void {
  if (ok) pass += 1;
  else fail += 1;
  console.log(`${ok ? "PASS" : "FAIL"} ${label}`);
}

check("第一次放弃措辞 → 允许打回重答", giveUpSelfCheckAllowed(0) === true);
check("已经打回过一次 → 仍允许第二次（但只读材料）", giveUpSelfCheckAllowed(1) === true);
check("已经打回过两次 → 不再重答", giveUpSelfCheckAllowed(2) === false);

console.log(`\n通过 ${pass} / ${pass + fail}`);
if (fail > 0) process.exitCode = 1;

