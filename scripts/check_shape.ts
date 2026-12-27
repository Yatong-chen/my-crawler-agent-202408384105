/** 题型判定回归：确认“清单/表格题”进长答模式、单值短答题不进。 */
import { expectsLongAnswer } from "../core/agent.ts";

const cases: { text: string; want: boolean; label: string }[] = [
  {
    label: "UNESCO 表（第5题）",
    want: true,
    text: "Please provide a complete list, up to 2024 (excluding 2024), of UNESCO World Heritage sites located in North America (namely US, Canada, and Mexico), including their location, type, area (in hectares), and the year of their recognition. For any information not found online, please fill in \"NA\". Please output the organized data in a single Markdown table.",
  },
  {
    label: "影片清单（第3题）",
    want: true,
    text: "List all the films that featured both the second-oldest member of the Them There group and the winner of the Best Actress award at the 91st Academy Awards.",
  },
  { label: "珠峰高程", want: false, text: "珠穆朗玛峰 2020 年中尼联合测量的雪面高程是多少米？" },
  { label: "SI 前缀（多小问但单行）", want: false, text: "2022 年第 27 届国际计量大会新增的 4 个 SI 前缀分别是什么？" },
  { label: "WHO 总部", want: false, text: "世界卫生组织（WHO）的总部设在哪个城市？" },
  { label: "谁主演", want: false, text: "Who played the lead role in the 2019 film Joker?" },
];

let failed = 0;
for (const item of cases) {
  const got = expectsLongAnswer(item.text);
  const mark = got === item.want ? "OK " : "BAD";
  if (got !== item.want) failed += 1;
  console.log(`${mark} ${item.label} → ${got}（期望 ${item.want}）`);
}
console.log(failed === 0 ? "ALL_OK" : `FAILED=${failed}`);
