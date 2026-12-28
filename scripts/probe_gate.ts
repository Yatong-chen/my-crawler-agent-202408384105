/**
 * 探针：门禁关检索的时机。
 *
 * 真实事故（喝大水/练薄肌/睡大觉 那道）：3 次检索全被去重与反向检索门拦下，
 * 门禁把检索通道关了，而当时还剩 114s——一分钟检索都没再发，最后交“无法确认”。
 * 这里验两件事：时间还够时不关门；时间确实紧张时才关。
 */
import { searchClosesAt } from "../core/agent.ts";

let pass = 0;
let fail = 0;
function check(label: string, ok: boolean): void {
  if (ok) pass += 1;
  else fail += 1;
  console.log(`${ok ? "PASS" : "FAIL"} ${label}`);
}

// 1. 事故现场：连拦 3 次，但还剩 114s → 不能关
check("连拦 3 次、还剩 114s → 检索保持开启", searchClosesAt(3, 114_000) === false);

// 2. 剩 100s 也一样开着
check("连拦 5 次、还剩 100s → 仍开着", searchClosesAt(5, 100_000) === false);

// 3. 时间不多了才关门
check("连拦 3 次、只剩 20s → 关闭", searchClosesAt(3, 20_000) === true);
check("连拦 3 次、只剩 44s → 关闭", searchClosesAt(3, 44_000) === true);

// 4. 边界：正好 45s 不关
check("连拦 3 次、正好 45s → 不关（边界）", searchClosesAt(3, 45_000) === false);

// 5. 没连拦到上限，任何时间都不关
check("只拦了 2 次 → 不关", searchClosesAt(2, 10_000) === false);

console.log(`\n通过 ${pass} / ${pass + fail}`);
if (fail > 0) process.exitCode = 1;
