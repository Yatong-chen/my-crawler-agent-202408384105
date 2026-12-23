/**
 * 临时自测：只验证“放弃措辞识别 / 线索抽取 / 缺口提示”这三件通用能力，
 * 用例全部是构造出来的句子，不含任何评测题目的答案。
 */
import { splitGiveUpAnswer, isPlaceholderAnswer, isNonAnswer } from "../core/answer.ts";
import {
  chineseNameHints,
  collectAnchors,
  gapHints,
  orgNamesFromQuestion,
  planGap,
} from "../core/gap.ts";
import {
  checkAnswerOrder,
  checkMultiValueCompleteness,
  checkNameGrounding,
  requiredSubAnswers,
} from "../core/verify.ts";

let failed = 0;
function expect(name: string, actual: unknown, want: unknown): void {
  const ok = JSON.stringify(actual) === JSON.stringify(want);
  if (!ok) failed += 1;
  console.log(`${ok ? "PASS" : "FAIL"} ${name} -> ${JSON.stringify(actual)}${ok ? "" : ` (want ${JSON.stringify(want)})`}`);
}

// 1. 多小问逐段放弃：长度超过 24 字也必须算占位
const multi = "某方向论文第一作者未在材料中给出；另一方向论文第一作者未在材料中给出";
expect("两段都放弃", splitGiveUpAnswer(multi).allGiveUp, true);
expect("两段都放弃=占位", isPlaceholderAnswer(multi), true);
expect("两段都放弃=非答案", isNonAnswer(multi), true);

// 2. 一半有值、一半放弃：不算“整条都放弃”，但要被提示补上
const half = "张三；另一个未在材料中给出";
expect("半答", splitGiveUpAnswer(half).allGiveUp, false);
// 短答案 + 放弃措辞仍然按占位处理（旧规则保留：15 字的半答也是半个白卷）
expect("半答仍会被打回", isPlaceholderAnswer(half), true);

// 3. 正常答案不能被误判
const group = "(112, 96), (14, 12), (0.88, 0.12)";
expect("成组数值", splitGiveUpAnswer(group).allGiveUp, false);
const sentence = "该成果于2024年7月被列入《世界遗产名录》，编号1333";
expect("含数值叙述", splitGiveUpAnswer(sentence).allGiveUp, false);
const short = "不详";
expect("短放弃", isPlaceholderAnswer(short), true);

// 4. 字段类型判定
const q1 = "请分别找出这两篇论文的第一作者中文姓名。";
expect("姓名+中文", planGap(q1), { asksName: true, wantsChinese: true, kind: "person_name" });
const q2 = "该榜单第一名是谁？";
expect("是谁", planGap(q2).asksName, true);
const q3 = "该数据集包含多少个样本？";
expect("数量", planGap(q3).kind, "count");

// 5. 线索抽取（材料片段是工具自己输出的结构化写法）
const evidence = [
  "[3] Sw-YoloX: An anchor-free detector based transformer for sea surface detection\n"
  + "    作者: Jiangang Ding、Wei Li、A. Author\n"
  + "    期刊/来源: Expert Systems with Applications｜年份: 2023｜DOI: 10.1016/j.eswa.2023.119560\n"
  + "    地址: https://api.example.org/works",
  "    作者: 未给出",
];
const anchors = collectAnchors(evidence);
const kinds = anchors.map((anchor) => anchor.kind).sort();
expect("线索类型", kinds, ["doi", "person", "title", "venue"]);
expect("占位不当线索", anchors.some((anchor) => anchor.value === "未给出"), false);

// 6. 缺口提示：必须引用材料里的题名/署名，且不出现具体题目内容
const hints = gapHints({ question: q1, answer: multi, evidence, diagnostics: { fetchBlocked: 3 } });
expect("有缺口提示", hints.length > 0, true);
expect("提示含题名检索式", hints.some((hint) => hint.includes("Sw-YoloX")), true);
expect("提示含抓取状态", hints.some((hint) => hint.includes("3")), true);
expect("正常答案无提示", gapHints({ question: q1, answer: "丁某；王某", evidence }).length, 0);
expect("关于数量的题也能提示", gapHints({ question: "该数据集包含多少个样本？", answer: "材料中没有给出", evidence }).length > 0, true);

// 7. 顺序枚举题：项数要求与顺序提示
const qa = "某学院发表两篇论文，一篇研究甲方向，另一篇研究乙方向。请分别找出这两篇论文的第一作者中文姓名。";
expect("两项要求", requiredSubAnswers(qa), 2);
expect("只答一项", checkAnswerOrder(qa, "丁某") !== null, true);
expect("答全但需确认顺序", checkAnswerOrder(qa, "丁某；王某") !== null, true);
expect("非枚举题不管顺序", checkAnswerOrder("该论文的第一作者是谁？", "丁某"), null);

// 8. 姓名必须有出处：音译/编造的名字要被打回
const nameEvidence = ["机构新闻：丁某以第一作者身份发表该论文；另一篇由李某主持。"];
expect("姓名有出处", checkNameGrounding(qa, "丁某；李某", nameEvidence), null);
expect("姓名无出处", checkNameGrounding(qa, "丁某；王某", nameEvidence) !== null, true);
expect("带注写写法", checkNameGrounding(qa, "丁某（Ding Mou）", nameEvidence), null);
expect("英文署名照抄不判", checkNameGrounding(qa, "Ding Mou", nameEvidence), null);

// 9. 题目要中文写法、答案只给拉丁署名：必须给出取证路径（机构名 + 题名/署名），不能只说“去核对”
const qorg = "某大学某学院曾在某期刊发表两篇论文，一篇研究甲方向，另一篇研究乙方向。请分别找出这两篇论文的第一作者中文姓名。";
const cn = chineseNameHints({ question: qorg, answer: "丁某；Zhen Wang", evidence });
expect("有中文写法提示", cn.length > 0, true);
expect("提示引用材料里的题名", cn[0].includes("Sw-YoloX"), true);
expect("提示检索式带机构名", cn[0].includes("某大学某学院"), true);
expect("提示引用材料里的署名", cn[0].includes("Zhen Wang"), true);
expect("中文写法齐了不提示", chineseNameHints({ question: qorg, answer: "丁某；王某", evidence }).length, 0);
expect("没要求中文不提示", chineseNameHints({ question: "这两篇论文的第一作者是谁？", answer: "丁某；Zhen Wang", evidence }).length, 0);
expect("机构名抽取", orgNamesFromQuestion(qorg), ["某大学某学院"]);

// 10. 多值核对只提示一次：单值题不该被反复催“还有别的”
const qmulti = "折线图上高于另一条曲线的是哪几个点？";
expect("首次会提示复核", checkMultiValueCompleteness(qmulti, "第 6 个点") !== null, true);
expect("不再重复提示", checkMultiValueCompleteness(qmulti, "第 6 个点", { firstTime: false }), null);
expect("多值答案不提示", checkMultiValueCompleteness(qmulti, "2, 4"), null);

// 11. 顺序项数缺口必须每次都拦；只是“再核对顺序”第二次就不必说
expect("项数不够仍拦", checkAnswerOrder(qorg, "丁某", { firstTime: false }) !== null, true);
expect("项数够且非首次不啰嗦", checkAnswerOrder(qorg, "丁某；王某", { firstTime: false }), null);
expect("项数够首次提醒一次", checkAnswerOrder(qorg, "丁某；王某", { firstTime: true }) !== null, true);

console.log(failed === 0 ? "ALL PASS" : `${failed} FAILED`);