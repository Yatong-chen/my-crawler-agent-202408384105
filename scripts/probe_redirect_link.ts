/**
 * 探针：搜索引擎跳转链接的识别。
 *
 * 事故：bing 结果里有两条百度跳转链接，被“反爬域名 baidu.com”按宿主一并跳过，
 * 一条正文都没落下。跳转链接的宿主是搜索引擎，它指向的真实站点没被封，必须放行。
 * 反方向也要测：普通页面别被误判成跳转链接，否则拉黑门等于失效。
 */
import { isEngineRedirectLink } from "../tools/web-fetch.ts";

let pass = 0;
let fail = 0;
function check(label: string, ok: boolean): void {
  if (ok) pass += 1;
  else fail += 1;
  console.log(`${ok ? "PASS" : "FAIL"} ${label}`);
}

check(
  "百度 /link?url= 判为跳转链接",
  isEngineRedirectLink("https://www.baidu.com/link?url=YTSwbv5fiZZl1ziam02CokPQS8fcTVVqzv") === true,
);
check(
  "Google /url?q= 判为跳转链接",
  isEngineRedirectLink("https://www.google.com/url?q=https%3A%2F%2Fexample.org%2Fpaper%2F42") === true,
);
check(
  "360 /link?m= 判为跳转链接",
  isEngineRedirectLink("https://www.so.com/link?m=a1b2c3d4e5f6g7h8") === true,
);
check(
  "普通正文页不是跳转链接",
  isEngineRedirectLink("https://news.qq.com/rain/a/20261106A03LBR00") === false,
);
check(
  "带 id 的正文页不是跳转链接（/link 不在路径里）",
  isEngineRedirectLink("https://example.org/article?id=123456789") === false,
);
check(
  "搜索引擎的结果列表页不是跳转链接",
  isEngineRedirectLink("https://www.baidu.com/s?wd=%E5%96%9D%E5%A4%A7%E6%B0%B4") === false,
);
check(
  "参数太短（不是真地址）不算跳转链接",
  isEngineRedirectLink("https://www.baidu.com/link?url=abc") === false,
);
check(
  "非 http/https 的串不抛错",
  isEngineRedirectLink("not-a-url") === false,
);

console.log(`\n通过 ${pass} / ${pass + fail}`);
if (fail > 0) process.exitCode = 1;
