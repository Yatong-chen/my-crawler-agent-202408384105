/**
 * 探针：索引/检索结果页不能当死路（P1）。
 *
 * 全用本地 HTTP 服务喂固定 HTML，不依赖外网与检索通道，随时可复跑：
 *   npx tsx scripts/probe_index.ts
 *
 * 判据（都与站点、题目无关，只看页面形状）：
 *   1. 检索式 URL + 有条目  → 解析成功、标成「索引/检索结果页」、条目可点
 *   2. 检索式 URL + 纯表单  → 失败文案说“缺查询参数”，且不能被记成验证码/拦截
 *   3. 非检索式 URL 的列表页 → 行为不变（不标索引页）
 *   4. 普通正文页           → 行为不变（不标索引页、正文正常）
 *   5. focus 关键词         → 条目按相关度排序，目标条目排到第一条
 *   6. 检索式 URL 只有 2 条 → 仍当索引用（门槛 1 条），不当“正文过短”
 */
import * as http from "node:http";

// 本地 fixture 不进通道画像：否则 127.0.0.1 的失败会留在 .channel-profile.json 里影响后续用例
process.env.CHANNEL_PROFILE = "0";

import { webFetchTool } from "../tools/web-fetch.ts";

const items = (rows: readonly { title: string; href: string; date: string }[]): string =>
  `<ul>${rows.map((row) => `<li><a href="${row.href}">${row.title}</a><span>${row.date}</span></li>`).join("")}</ul>`;

const ARTICLE = `<html><head><title>关于召开学术报告会的通知</title></head><body>
<div class="article"><h1>关于召开学术报告会的通知</h1>
<p>各位老师、同学：学院定于 2024 年 8 月 21 日下午三点在计算机学科楼 327 会议室举办学术报告会，报告人为方旭明博士。</p>
<p>报告题目为无线网络中的资源调度问题，欢迎感兴趣的师生准时参加。本次报告会由学院科研办公室组织，联系人张老师。</p>
<p>请参会人员提前十分钟入场，报告结束后有半小时交流时间。特此通知。</p></div></body></html>`;

/** 检索式 URL 上的一张索引页：8 条带日期的结果。 */
const SEARCH_LIST = `<html><head><title>检索结果 - 公告库</title></head><body>
<div class="search-box"><form><input name="q" /><button>搜索</button></form></div>
<div class="results">${items([
  { title: "2024年7月度经营情况公告", href: "/notice/2024/0708.html", date: "2024-07-08" },
  { title: "2024年8月度经营情况公告", href: "/notice/2024/0808.html", date: "2024-08-08" },
  { title: "2024年9月度经营情况公告", href: "/notice/2024/0908.html", date: "2024-09-08" },
  { title: "关于召开临时股东大会的通告", href: "/notice/2024/0915.html", date: "2024-09-15" },
  { title: "2024年中期业绩公告", href: "/notice/2024/0828.html", date: "2024-08-28" },
  { title: "董事会成员变更公告", href: "/notice/2024/0719.html", date: "2024-07-19" },
  { title: "股份回购进展公告", href: "/notice/2024/0920.html", date: "2024-09-20" },
  { title: "2023年年度报告", href: "/notice/2023/0328.html", date: "2023-03-28" },
])}</div></body></html>`;

/** 检索式 URL 上只有搜索框、没有任何结果。 */
const FORM_ONLY = `<html><head><title>标题搜寻</title></head><body>
<h2>标题搜寻</h2><form action="/titlesearch.xhtml" method="post">
<input name="searchType" /><input name="t1code" /><input name="t2code" /><button>搜寻</button></form>
<p>请选择搜寻条件后按“搜寻”。本页只提供服务入口，不列出任何结果。</p></body></html>`;

/** 检索式 URL，但只回来 2 条（门槛测试）。 */
const TWO_ITEMS = `<html><head><title>检索结果</title></head><body>
<div class="results">${items([
  { title: "关于调整办公时间的通知", href: "/notice/2024/0601.html", date: "2024-06-01" },
  { title: "关于暑期值班安排的通知", href: "/notice/2024/0701.html", date: "2024-07-01" },
])}</div></body></html>`;

/** 非检索式 URL 的普通栏目列表页（行为应与改动前一致）。 */
const COLUMN_LIST = `<html><head><title>通知公告</title></head><body>
<div class="col">${items([
  { title: "关于开展教学检查的通知", href: "/list/2024/0901.html", date: "2024-09-01" },
  { title: "关于申报科研项目的通知", href: "/list/2024/0905.html", date: "2024-09-05" },
  { title: "关于实验室安全检查的通知", href: "/list/2024/0908.html", date: "2024-09-08" },
  { title: "关于课程调整的通知", href: "/list/2024/0912.html", date: "2024-09-12" },
  { title: "关于举办运动会的通知", href: "/list/2024/0918.html", date: "2024-09-18" },
  { title: "关于评选奖学金的公告", href: "/list/2024/0922.html", date: "2024-09-22" },
])}</div></body></html>`;

const routes: Record<string, string> = {
  "/search/list": SEARCH_LIST,
  "/search/two": TWO_ITEMS,
  "/titlesearch/form.xhtml": FORM_ONLY,
  "/list/index.html": COLUMN_LIST,
  "/article/2024/0821.html": ARTICLE,
};

const server = http.createServer((request, response) => {
  const path = new URL(request.url ?? "/", "http://127.0.0.1").pathname;
  const body = routes[path];
  if (body === undefined) {
    response.writeHead(404, { "Content-Type": "text/html; charset=utf-8" });
    response.end("<html><body>not found</body></html>");
    return;
  }
  response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
  response.end(body);
});

await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
const port = (server.address() as { port: number }).port;
const base = `http://127.0.0.1:${port}`;

const ctx = (): never => ({ deadline: Date.now() + 60_000, log: () => {} }) as never;
const fetchIt = async (path: string, focus?: string) =>
  webFetchTool.handler({ url: `${base}${path}`, ...(focus !== undefined ? { focus } : {}) }, ctx());

let failures = 0;
const check = (name: string, condition: boolean, detail: string): void => {
  if (condition) {
    console.log(`PASS  ${name}`);
    return;
  }
  failures += 1;
  console.log(`FAIL  ${name}\n      ${detail}`);
};

// 1 + 5：检索式 URL 的索引页，带 focus 排序
const indexPage = await fetchIt("/search/list?q=2024", "2024年8月 月度报告");
const indexLines = indexPage.text.split("\n").filter((line) => line.startsWith("· "));
check("索引页解析成功", indexPage.meta?.ok === true, `ok=${String(indexPage.meta?.ok)} text=${indexPage.text.slice(0, 200)}`);
check("标成索引/检索结果页", indexPage.text.includes("索引/检索结果页"), indexPage.text.slice(0, 300));
check("条目数 >= 5", Number(indexPage.meta?.items ?? 0) >= 5, `items=${String(indexPage.meta?.items)}`);
check("meta.indexOnly=true", indexPage.meta?.indexOnly === true, JSON.stringify(indexPage.meta));
check("不再报“只有链接没有答案”", !indexPage.text.includes("只有链接没有答案"), indexPage.text.slice(0, 200));
check(
  "focus 把目标条目排到第一条",
  (indexLines[0] ?? "").includes("2024年8月"),
  `第一条=${indexLines[0] ?? "(空)"}`,
);
check("条目里带可点的详情地址", indexLines.some((line) => line.includes("/notice/2024/0808.html")), indexLines.slice(0, 3).join(" | "));

// 2：检索式 URL 的纯表单页
const formOnly = await fetchIt("/titlesearch/form.xhtml");
check("表单型索引页判失败", formOnly.meta?.ok === false, JSON.stringify(formOnly.meta));
check("失败原因说“缺查询参数”", formOnly.text.includes("缺查询参数"), formOnly.text.slice(0, 200));
check(
  "失败文案不会被记成验证码/拦截",
  !/验证码|人机验证|安全验证|访问验证|拦截/.test(formOnly.text),
  formOnly.text.slice(0, 200),
);

// 3：非检索式 URL 的栏目列表页（对照）
const columnList = await fetchIt("/list/index.html");
check("栏目列表页仍成功", columnList.meta?.ok === true, String(columnList.meta?.ok));
check("栏目列表页不标索引页", !columnList.text.includes("索引/检索结果页"), columnList.text.slice(0, 200));
check("栏目列表页仍给列表结构", columnList.text.includes("列表结构"), columnList.text.slice(0, 200));

// 4：普通正文页（对照）
const article = await fetchIt("/article/2024/0821.html");
check("正文页成功", article.meta?.ok === true, String(article.meta?.ok));
check("正文页不标索引页", !article.text.includes("索引/检索结果页"), article.text.slice(0, 200));
check("正文页正文长度正常", Number(article.meta?.chars ?? 0) >= 120, `chars=${String(article.meta?.chars)}`);

// 6：检索式 URL 只有 2 条，仍当索引用
const twoItems = await fetchIt("/search/two?q=x");
check("两条结果的索引页不判“正文过短”", twoItems.meta?.ok === true, JSON.stringify(twoItems.meta));
check("两条结果也列出来给模型挑", twoItems.text.includes("候选详情页"), twoItems.text.slice(0, 200));

server.close();
console.log(failures === 0 ? "\nALL PASS" : `\n${failures} FAILED`);
process.exit(failures === 0 ? 0 : 1);
