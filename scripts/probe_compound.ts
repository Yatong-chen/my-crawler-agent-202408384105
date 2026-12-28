/**
 * 探针：复合答案的逐段出处核验。
 *
 * 验的是“半编答案能不能过”：一段有出处、另一段凭印象，以前只核首段就全线放行。
 * 两个出口都要测：accept 的报警（驱动模型回查）与 dropUngroundedSegments（真正决定交什么）。
 * 同时验“没拿到正文”与“正文里没有”必须分开：抓取全失败时不该把答案剔成弃权。
 */
import { accept, dropUngroundedSegments } from "../core/acceptance.ts";
import { readContract } from "../core/contract.ts";
import { EvidenceLedger } from "../core/ledger.ts";

const contract = readContract("这个指标是多少？");
let pass = 0;
let fail = 0;
/** 真实页面不会只有一句话；补齐到 120 字以上，才符合“一条一级正文”的形态。 */
const PAD = "。该页其余内容为背景介绍、相关条目与页脚导航，与本题所问无关；页面上还有栏目索引、推荐阅读、版权声明等常规区块，字数足够构成一条正常的正文。";

function check(label: string, answer: string, pages: string[], expect: { issue: boolean; kept: string[] }, kind: "page" | "search" | "notice" = "page"): void {
  const ledger = new EvidenceLedger();
  pages.forEach((text, index) => ledger.add({
    url: `https://example.com/p${index}`,
    title: "样例",
    text: kind === "page" ? text + PAD + PAD : text,
    kind,
  }));
  const verdict = accept(answer, contract, ledger);
  const grounding = dropUngroundedSegments(answer, contract, ledger);
  const flagged = verdict.issues.some((issue) => issue.code === "unsupported-answer");
  const keptOk = JSON.stringify(grounding.kept) === JSON.stringify(expect.kept);
  const issueOk = flagged === expect.issue;
  const ok = keptOk && issueOk;
  if (ok) pass += 1; else fail += 1;
  const codes = verdict.issues.map((issue) => issue.code).join(",") || "OK";
  console.log(`${ok ? "PASS" : "FAIL"} ${label}`);
  console.log(`     答案=${answer} | accept=${codes} | 一级正文=${ledger.pageCount} | 交出去=${JSON.stringify(grounding.kept)} | 剔除=${JSON.stringify(grounding.dropped)}`);
  if (!ok) console.log(`     期望 issue=${expect.issue} kept=${JSON.stringify(expect.kept)}`);
}

// 曼大真实样本：正文只出现一次 hedgehogs（泛泛一句），学名在材料里 0 次
const manchester = "This includes opportunities for wildlife, including pollinators, birds and hedgehogs to flourish and aims to promote the development of an estate that embraces nature.";

check("1 俗名有出处、括号里的学名没有 → 只交俗名", "hedgehog（Erinaceus europaeus）", [manchester], { issue: false, kept: ["hedgehog"] });
check("2 两段全编 → 一段都不交（按无法确认落盘）", "Pipistrellus pipistrellus；Erinaceus europaeus", [manchester], { issue: true, kept: [] });
check("3 第一段有出处、第二段编 → 只剔第二段", "hedgehog；Pipistrellus pipistrellus", [manchester], { issue: true, kept: ["hedgehog"] });
check("4 全段有出处 → 不误报、不改写", "hedgehog；pollinators", [manchester], { issue: false, kept: ["hedgehog", "pollinators"] });
check("5 只剩摘要：报无出处但不删（无正文可比对）", "hedgehog", ["检索摘要：曼大计划里唯一哺乳动物是 hedgehog"], { issue: true, kept: ["hedgehog"] }, "search");
check("6 数值段走数值等价，不按子串", "573.3", ["上市开支为 573.30 百万美元。"], { issue: false, kept: ["573.3"] });
check("7 百分数↔小数同值", "3%", ["宽过滤移除了 0.03 的 token。"], { issue: false, kept: ["3%"] });
check("8 数字撞号仍要拦：0.26 不给 26 当出处", "26", ["本期增速 0.26 个百分点，环比回升。"], { issue: true, kept: [] });
// Dove 题形态：日期与 Source 在正文，钟架编号那两段不在材料里
const dove = "2009-09-05 Arundel Castle Chapel of Our Lady 1-3 frame numbers added. Source: Rod Bickerton, 00008070";
check("9 日期+Source 有出处、缺项段被剔", "2009-09-05；Rod Bickerton,00008070；1、2号钟", [dove], { issue: true, kept: ["2009-09-05", "Rod Bickerton,00008070"] });
check("10 只有日期与 Source → 原样通过", "2009-09-05；Rod Bickerton,00008070", [dove], { issue: false, kept: ["2009-09-05", "Rod Bickerton,00008070"] });
// 放弃措辞没有段落可核：不能被当成“每段都无出处”再记一次假账（实测会打出误导备注）
check("11 放弃措辞直接跳过（不报错、不改写成空）", "无法确认", [dove], { issue: false, kept: ["无法确认"] });
/**
 * 12/13 是川普耳朵题的真实场景：firecrawl 429 熔断、每页只回 200~350 字的失败壳，
 * 模型答了“右耳”却因“无出处”被判弃权。没拿到正文 ≠ 正文里没有。
 */
const shell = "抓取失败：站点拒绝非浏览器请求（可能需要登录 Cookie 或 JS 渲染）";
check("12 只有失败壳 → 报无出处但不删（无正文可比对）", "右耳", [shell], { issue: true, kept: ["右耳"] }, "notice");
check("13 失败壳不会被当成读过一页（pageCount=0）", "右耳", [shell], { issue: true, kept: ["右耳"] }, "notice");
check("14 一条材料都没有 → 无从核，原样放过", "右耳", [], { issue: false, kept: ["右耳"] });

console.log(`\n通过 ${pass} / ${pass + fail}`);
process.exit(fail === 0 ? 0 : 1);
