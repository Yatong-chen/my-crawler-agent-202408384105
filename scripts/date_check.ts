import { normalizeDateAnswer, normalizeGroupedAnswer } from "../core/answer.ts";

const cases: Array<[string, string]> = [
  ["2017年5月24日；2017年6月30日", "2017-05-24；2017-06-30"],
  ["2017年5月24日", "2017-05-24"],
  ["2017-05-24；2017-06-30", "2017-05-24；2017-06-30"],
  ["2009年9月5日；1号；3号；2.X1", "2009年9月5日；1号；3号；2.X1"],
  ["报告一：2017年5月24日", "报告一：2017年5月24日"],
  ["2、6", "2；6"],
  ["第 2、6 个 epoch", "2；6"],
  ["23岁；长沙", "23岁；长沙"],
];

let bad = 0;
for (const [input, want] of cases) {
  const got = normalizeGroupedAnswer(input, "");
  const dateOnly = normalizeDateAnswer(input);
  const ok = got === want;
  if (!ok) bad += 1;
  console.log(`${ok ? "ok  " : "FAIL"} ${JSON.stringify(input)} -> ${JSON.stringify(got)} (dateOnly=${JSON.stringify(dateOnly)})  want ${JSON.stringify(want)}`);
}
console.log(bad === 0 ? "ALL_OK" : `FAILED ${bad}`);
