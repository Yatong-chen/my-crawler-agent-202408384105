/**
 * r2 机制的自检脚本（只测新逻辑，不联网、不跑模型）。
 * 用法：npx tsx scripts/check-r2.ts
 */
import { planSubjects, searchSubjectGap, subjectCoverageHint } from "../core/subjects.ts";
import { checkEntityRole } from "../core/verify.ts";
import { fieldFacts } from "../core/excerpt.ts";

const questions = [
  "2017年，方旭明博士和盛胜利教授分别在南京邮电大学仙林校区计算机学科楼 327 会议室进行过学术报告。这两场报告分别在哪天举行？",
  "请分别给出 A 公司和 B 公司 2024 年的营收。",
  "知乎大 V「王武帝」获赞最高的回答涉及什么领域？",
  "《三体》和《活着》这两本书分别是谁写的？",
  "中国的首都是哪里？",
  // 误报回归：被问的属性（向量/分数/术语）不能当主体，否则会拿剩余预算去补搜无关页
  "在自注意力示意图里，查询向量、点积分数和 Softmax 分别表示什么？",
  "The Illustrated Transformer 一文里，“Query”“Key”两个矩阵分别是多少行？",
];

for (const question of questions) {
  const plan = planSubjects(question);
  console.log(`Q: ${question.slice(0, 40)}…`);
  console.log(`   multiTarget=${plan.multiTarget} subjects=[${plan.subjects.join(", ")}]`);
  console.log(`   gap=${JSON.stringify(searchSubjectGap(plan.subjects, ["南京邮电大学 学术报告"]))}`);
  console.log(`   hint=${subjectCoverageHint(question, "方旭明的那场在 2017-05-24") ?? "null"}`);
}

// 误报回归：短答案（判分要的就是“值；值”）、正常作答的主体+属性，都不该被打回
const multiQ = "《三体》和《活着》这两本书的作者分别是谁？";
console.log("\n误报回归:");
console.log(" 短答案 coverage:", subjectCoverageHint(multiQ, "刘慈欣；余华") ?? "null");
console.log(" 长叙述只讲一人:", subjectCoverageHint(
  "2017年，方旭明博士和盛胜利教授分别在南京邮电大学进行过学术报告，这两场分别在哪天举行？",
  "方旭明的报告在2017年5月24日举行，地点在计算机楼327会议室，当天到场听众很多，报告持续了一个小时。",
) ?? "null");
console.log(" 主体+属性作答 entityRole:", checkEntityRole(multiQ, "《三体》作者刘慈欣；《活着》作者余华") ?? "null");
console.log(" 纯主体作答 entityRole:", checkEntityRole("知乎用户「王武帝」的昵称是什么？", "王武帝") ?? "null");

const page = [  "发布时间：2017-05-20 10:12",
  "报告时间：2017年5月24日（周三）16:00-17:00 地点：计算机楼327",
  "来源：南京邮电大学计算机学院 作者：张三 责任编辑：李四",
  "浏览量：1234 点赞数：56 播放量：8.9万",
  "编号：NJUPT-2017-0524",
  "无关正文一段，讲的是别的事情，没有任何字段。",
].join("\n");
console.log("\n字段线索:\n" + fieldFacts(page));
