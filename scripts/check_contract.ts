/** 契约解析回归：只断言“从题面读出来的契约”，不依赖任何具体答案。 */
import {
  answerReserveMs,
  budgetFor,
  contractInstructions,
  expectedOutputTokens,
  readContract,
  validateAnswer,
} from "../core/contract.ts";

const q5 =
  'Please provide a complete list, up to 2024 (excluding 2024), of UNESCO World Heritage sites located in North America '
  + "(namely US, Canada, and Mexico) , including their location (the main county/city where the sites are located in), "
  + 'type (cultural, natural, or mixed), area (in hectares), and the year of their recognition.  For any information not found online, please fill in "NA".\n\n'
  + "Please output the organized data in a single Markdown table. The column names in the table should be as follows, in order:\n"
  + "Country, Name of the Heritage Site, Type of Heritage, Location, Area, Year of Recognition\n\n"
  + "Don't ask me any questions, just output the results according to the columns without omitting cells arbitrarily.";

const q3 = "List all the films that featured both the second-oldest member of the Them There group and the winner of the Best Actress award at the 91st Academy Awards.";

const qZhList = "请列出 2023 年全部获得国家最高科学技术奖的获奖者，并按“姓名、所属单位、研究方向”三列用 Markdown 表格输出，查不到的填 NA。";

const short1 = "珠穆朗玛峰 2020 年中尼联合测量的雪面高程是多少米？";
const short2 = "2022 年第 27 届国际计量大会新增的 4 个 SI 前缀分别是什么？";
const short3 = "Who played the lead role in the 2019 film Joker?";

for (const [label, question] of [
  ["Q5 UNESCO 表", q5],
  ["Q3 影片清单", q3],
  ["中文三列清单", qZhList],
  ["珠峰高程", short1],
  ["SI 前缀", short2],
  ["Joker 主演", short3],
] as const) {
  const contract = readContract(question);
  console.log(`\n[${label}]`);
  console.log(`  shape=${contract.shape} format=${contract.format} cols=${contract.columns.length} missing=${contract.missingToken || "-"} items=${contract.expectedItems ?? "-"} needs=${contract.needs.join(",") || "-"}`);
  if (contract.columns.length > 0) console.log(`  columns=${contract.columns.join(" | ")}`);
  console.log(`  tokens=${expectedOutputTokens(contract)} reserve=${answerReserveMs(contract)}ms budget=${JSON.stringify(budgetFor(contract))}`);
}

// 用真机上交过的一份表做形状校验（只检查结构，不判断对错）
const realAnswer = [
  "| Country | Name of the Heritage Site | Type of Heritage | Location | Area | Year of Recognition |",
  "| --- | --- | --- | --- | --- | --- |",
  "| United States | Mesa Verde National Park | Cultural | Montezuma County, Colorado | 7843 | 1978 |",
  "| Canada | L'Anse aux Meadows | Cultural | Newfoundland | 8 | 1978 |",
].join("\n");
console.log("\n[结构校验：合格表]", validateAnswer(realAnswer, readContract(q5)));
console.log("[结构校验：缺列/空值]", validateAnswer("| United States | Mesa Verde |  |\n| Canada | L'Anse |  |", readContract(q5)));
console.log("[结构校验：单值答案不被查]", validateAnswer("8848.86", readContract(short1)));
console.log("\n--- 契约渲染（截取前 5 行）---");
console.log(contractInstructions(readContract(q5)).split("\n").slice(0, 5).join("\n"));
