/**
 * 探针：通道记账的分类边界（不依赖真网络，喂合成结果）。
 *
 *   npx tsx scripts/probe_channel_classify.ts
 *
 * 覆盖两个实测踩到的坑：
 *   1. 「正文过短，可能是 JS 渲染页或反爬拦截页」被当成验证页 → captcha 是一次就跳的硬判定，
 *      一个短页面就把整站拉黑。它应该是 js-shell（连续两次才跳）。
 *   2. 被画像跳过的抓取（根本没发请求）又记了一次账 → 跳过文案里带着上次原因，
 *      再记就层层套娃，错误信息越滚越长，域名还永远跳不过去。
 */
process.env.CHANNEL_PROFILE = "1";
process.env.CHANNEL_PROFILE_PATH = "/tmp/probe_channel_classify.json";

import * as fs from "node:fs";
import { recordChannelOutcome } from "../tools/web-fetch.ts";
import { hostOfUrl, profileSnapshot, resetProfile, skipReason } from "../core/channel.ts";

const base = {
  ok: false,
  url: "https://example-probe.test/page",
  finalUrl: "https://example-probe.test/page",
  status: 0,
  title: "",
  siteName: null,
  publishedAt: null,
  eventDate: null,
  text: "",
  chars: 0,
  via: "none" as const,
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

const host = hostOfUrl(base.url);
const verdictOf = (): string => profileSnapshot()[host]?.verdict ?? "(无记录)";
const reasonOf = (): string => profileSnapshot()[host]?.reason ?? "";

if (fs.existsSync(process.env.CHANNEL_PROFILE_PATH)) fs.unlinkSync(process.env.CHANNEL_PROFILE_PATH);
resetProfile();

// 1：短页 → js-shell，不是 captcha，也不该立刻可跳过
recordChannelOutcome({ ...base, error: "正文过短，可能是 JS 渲染页或反爬拦截页" });
check("短页记成 js-shell（不是 captcha）", verdictOf() === "js-shell", `verdict=${verdictOf()}`);
check("单次短页不足以跳过域名", skipReason(base.url) === null, JSON.stringify(skipReason(base.url)));

recordChannelOutcome({ ...base, error: "正文过短，可能是 JS 渲染页或反爬拦截页" });
const second = skipReason(base.url);
check("连续两次短页才跳过", second !== null && second.verdict === "js-shell", JSON.stringify(second));

// 2：被画像跳过的结果不记账（原因不套娃）
const before = reasonOf();
const nested = `该域名对匿名抓取返回验证码/人机验证页（本域名最近一次：${before}）。这不是换 id/换路径能解决的……`;
recordChannelOutcome({ ...base, error: nested, channelSkipped: true });
check("跳过结果不再记账：原因长度没膨胀", reasonOf() === before, `before=${before.length} after=${reasonOf().length}`);
check("跳过结果不改变判定", verdictOf() === "js-shell", `verdict=${verdictOf()}`);

// 3：真验证页仍然一次就跳
const captchaHost = "captcha-probe.test";
recordChannelOutcome({
  ...base,
  url: `https://${captchaHost}/x`,
  finalUrl: `https://${captchaHost}/x`,
  error: "该站点对匿名抓取返回了验证码/人机验证页（不是正文）",
});
check("验证页记成 captcha", profileSnapshot()[captchaHost]?.verdict === "captcha", JSON.stringify(profileSnapshot()[captchaHost]));
check("验证页一次就跳过", skipReason(`https://${captchaHost}/x`) !== null, String(skipReason(`https://${captchaHost}/x`)));

// 4：真验证页的判定不受“泛词拦截”影响
recordChannelOutcome({
  ...base,
  url: "https://error-probe.test/y",
  finalUrl: "https://error-probe.test/y",
  error: "HTTP 500",
});
check("普通失败只记成 error（不跳域名）", profileSnapshot()["error-probe.test"]?.verdict === "error", JSON.stringify(profileSnapshot()["error-probe.test"]));
check("error 不触发跳过", skipReason("https://error-probe.test/y") === null, String(skipReason("https://error-probe.test/y")));

console.log(failures === 0 ? "\nALL PASS" : `\n${failures} FAILED`);
process.exit(failures === 0 ? 0 : 1);
