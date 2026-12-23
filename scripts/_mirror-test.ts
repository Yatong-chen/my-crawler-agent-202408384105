import { mirrorSiteQueries } from "../tools/web-search.ts";

const cases: readonly string[] = [
  "BILE比乐宠食 2026年9月 粉丝互动榜 第一名是哪个账号",
  "「王者世界包打听」2026年11月粉丝互动榜第一名是哪个账号",
  "微博博主「王者世界包打听」公布的2026年11月粉丝互动榜的第一名是谁",
  "2026年9月中国新能源汽车销量排名",
  "特斯拉 2026年第三季度 交付量是多少",
  "site:weibo.com 2026年11月 互动榜",
];

for (const query of cases) {
  console.log(query);
  const list = mirrorSiteQueries(query);
  console.log(list.length === 0 ? "  → []" : list.map((item) => `  → ${item}`).join("\n"));
}
