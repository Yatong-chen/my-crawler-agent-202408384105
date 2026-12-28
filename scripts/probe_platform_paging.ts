import "dotenv/config";
import { fetchPlatformApi, platformApiFor } from "../tools/platform-api.ts";

let pass = 0;
let fail = 0;
function check(name: string, ok: boolean, detail: string): void {
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${ok ? "" : ` | ${detail}`}`);
  if (ok) pass += 1;
  else fail += 1;
}

// 1. 时间线接口本身也能被认出并渲染（不再是一坨 30 万字符的原始 JSON）
const paging = platformApiFor("https://weibo.com/ajax/statuses/mymblog?uid=5999816956&page=9");
check("时间线接口地址被识别", paging !== null && paging.kind === "weibo-timeline", JSON.stringify(paging));
if (paging !== null) {
  const got = await fetchPlatformApi(paging, 25_000);
  const text = got?.text ?? "";
  check("第 9 页渲染出条目", /第 9~11 页/.test(text) && /RlILWhY0P/.test(text), text.slice(0, 120));
  check("给出下一页指引", /page=12/.test(text), text.slice(-160));
  check("目标期帖子出现在第 9 页", /RlILWhY0P/.test(text), "未在第 9 页找到该帖");
  check("渲染长度可控（不超 20 万字符）", text.length < 200_000, `长度 ${text.length}`);
}

// 2. 帖子配图给的是原图（/large/），不是会被视觉判 400 的 /orj960/
const post = platformApiFor("https://weibo.com/5999816956/RlILWhY0P");
if (post !== null) {
  const got = await fetchPlatformApi(post, 25_000);
  const images = got?.images ?? [];
  check("帖子配图可解析", images.length > 0, "无配图");
  check("配图地址已换成原图", images.every((url) => url.includes("/large/")), images.join(" "));
  check("提示已给原图说明", /原图地址/.test(got?.text ?? ""), "缺提示");
}

console.log(`\n通过 ${pass} / ${pass + fail}`);


