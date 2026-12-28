/**
 * 探针：长文档的截断顺序（截断只作用于展示，字段与关键词定位走全文）。
 *
 *   npx tsx scripts/probe_truncate.ts
 *
 * 用例：一个 2 万多字的正文页，关键字段（报告时间 / 上市开支）故意放在**最尾部**——
 * 也就是 maxChars=4000 截断之外。
 *   1. 不给 focus：展示必须仍被截断（省 token 行为不变），尾部的值看不到；
 *   2. 给 focus：展示里必须出现尾部那句（从全文定位，而不是只看前 4000 字）；
 *   3. 字段线索必须来自全文（「报告时间」这类“字段名：值”即便在尾部也要抽到）；
 *   4. 短页行为不变：正文完整、不额外加“截断”说明。
 */
import * as http from "node:http";

// 探针不写真实画像：本地 fixture 会被记进 .channel-profile.json，反过来污染后续用例
process.env.CHANNEL_PROFILE = "0";

import { webFetchTool } from "../tools/web-fetch.ts";

const FILLER = "本段为无信息量的说明文字，用于把关键字段推到截断之外。";
const filler = Array.from({ length: 260 }, (_, index) => `<p>${FILLER}（第 ${index + 1} 段）</p>`).join("");

/** 长页：关键值在尾部。 */
const LONG_PAGE = `<html><head><title>某公司 2026 年中期业绩公告</title></head><body>
<div class="content"><h1>某公司 2026 年中期业绩公告</h1>
${filler}
<p>报告时间：2017年5月24日</p>
<p>上市开支：573.3 百万美元</p>
<p>金额：1,203.5 百万美元</p>
<p>公司秘书：陈某某</p>
</div></body></html>`;

/** 短页：正文本来就在预算内。 */
const SHORT_PAGE = `<html><head><title>关于调整办公时间的通知</title></head><body>
<div class="article"><h1>关于调整办公时间的通知</h1>
<p>为提高办事效率、方便师生来访，经学院办公室研究，自 2024 年 9 月 1 日起办公时间调整为上午九点至下午五点半，午休一小时。</p>
<p>调整后每周三下午为集中业务办理时段，其余时间可预约办理。请各部门提前通知到人，避免来访人员空等。</p>
<p>本通知自下发之日起执行，此前发布的作息时间安排同时废止。特此通知。</p></div></body></html>`;

const routes: Record<string, string> = {
  "/news/long": LONG_PAGE,
  "/news/short": SHORT_PAGE,
};

const server = http.createServer((request, response) => {
  const path = new URL(request.url ?? "/", "http://127.0.0.1").pathname;
  const body = routes[path];
  if (body === undefined) {
    response.writeHead(404);
    response.end("not found");
    return;
  }
  response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
  response.end(body);
});

await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
const port = (server.address() as { port: number }).port;
const base = `http://127.0.0.1:${port}`;
const fetchIt = async (path: string, focus?: string) =>
  webFetchTool.handler(
    { url: `${base}${path}`, ...(focus !== undefined ? { focus } : {}) },
    { deadline: Date.now() + 60_000, log: () => {} } as never,
  );

/** 取“正文:”之后展示给模型的那段长度。 */
const shownBody = (text: string): string => {
  const marker = text.indexOf("正文:\n");
  return marker < 0 ? "" : text.slice(marker + 4);
};

let failures = 0;
const check = (name: string, condition: boolean, detail: string): void => {
  if (condition) {
    console.log(`PASS  ${name}`);
    return;
  }
  failures += 1;
  console.log(`FAIL  ${name}\n      ${detail}`);
};

// 1：不给 focus —— 展示仍截断，尾部的值看不到
const plain = await fetchIt("/news/long");
const plainBody = shownBody(plain.text);
check("长页抓取成功", plain.meta?.ok === true, String(plain.meta?.ok));
check("全文长度确实超预算", Number(plain.meta?.chars ?? 0) > 8_000, `chars=${String(plain.meta?.chars)}`);
check("展示被截断（省 token 行为不变）", plainBody.length <= 4_600, `展示长度=${plainBody.length}`);
check("截断说明还在", plainBody.includes("正文已截断"), plainBody.slice(-120));
check("不给 focus 时看不到尾部值（问题确实存在）", !plainBody.includes("573.3"), plainBody.slice(-120));
check(
  "字段线索来自全文：报告时间在尾部也能抽到",
  plain.text.includes("报告时间：2017年5月24日"),
  plain.text.split("\n").filter((line) => line.includes("字段线索") || line.includes("报告时间")).join(" | ").slice(0, 200),
);
check(
  "字段线索来自全文：金额类字段在尾部也能抽到",
  plain.text.includes("1,203.5") || plain.text.includes("1203.5"),
  plain.text.split("\n").filter((line) => line.includes("金额") || line.includes("开支")).join(" | ").slice(0, 200),
);

// 2：给 focus —— 尾部那句必须被定位进展示
const focused = await fetchIt("/news/long", "上市开支 573.3 百万美元");
const focusedBody = shownBody(focused.text);
check("给 focus 后展示里出现尾部值", focusedBody.includes("573.3"), focusedBody.slice(0, 300));
check("定位片段带“非连续段落”标注", focusedBody.includes("非连续段落"), focusedBody.slice(0, 120));
check("定位后的展示仍不超预算", focusedBody.length <= 4_600, `展示长度=${focusedBody.length}`);

// 3：短页行为不变
const short = await fetchIt("/news/short", "办公时间");
const shortBody = shownBody(short.text);
check("短页抓取成功", short.meta?.ok === true, String(short.meta?.ok));
check("短页正文完整（不被当成截断处理）", shortBody.length > 80, shortBody);
check("短页不出现“正文已截断”", !shortBody.includes("正文已截断"), shortBody);

server.close();
console.log(failures === 0 ? "\nALL PASS" : `\n${failures} FAILED`);
process.exit(failures === 0 ? 0 : 1);
