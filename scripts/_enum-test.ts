import { normalizeEnumerationAnswer as n, normalizeGroupedAnswer as g } from "../core/answer.ts";

const cases: readonly (readonly [string, string])[] = [
  ["第 2、6 个 epoch", "2；6"],
  ["第2、6个", "2；6"],
  ["第 2 和第 6 个 epoch", "2；6"],
  ["2、6 个 epoch", "2；6"],
  ["2、6", "2、6"],
  ["2、6 岁", "2、6 岁"],
  ["(112, 96), (14, 12), (0.88, 0.12)", "(112, 96), (14, 12), (0.88, 0.12)"],
  ["112 和 96；14 和 12；0.88 和 0.12", "112 和 96；14 和 12；0.88 和 0.12"],
  ["来偷浮生的半日闲", "来偷浮生的半日闲"],
  ["29岁；成都", "29岁；成都"],
  ["3 个 epoch", "3 个 epoch"],
];
for (const [input, expected] of cases) {
  const got = n(input);
  console.log(`${got === expected ? "OK  " : "FAIL"} ${JSON.stringify(input)} -> ${JSON.stringify(got)}${got === expected ? "" : ` (expect ${JSON.stringify(expected)})`}`);
}
const grouped = g("112 和 96；14 和 12；0.88 和 0.12", "分别写出三组指标");
console.log("grouped:", JSON.stringify(grouped));
