/** 探针：通道可用性画像（按返回特征记账，替掉硬编码域名黑名单）。 */
import * as fs from "node:fs";
import { looksLikeChallenge, profileSnapshot, recordOutcome, resetProfile, skipReason } from "../core/channel.ts";
import { webFetchTool } from "../tools/web-fetch.ts";

const temp = "/tmp/channel_probe.json";
process.env.CHANNEL_PROFILE_PATH = temp;
if (fs.existsSync(temp)) fs.unlinkSync(temp);

console.log("1 登录墙一次不跳、两次才跳:", (() => {
  recordOutcome("wall.example", "login-wall", "需要登录才能看内容");
  const first = skipReason("https://wall.example/a")?.verdict ?? "未跳";
  recordOutcome("wall.example", "login-wall", "需要登录才能看内容");
  const second = skipReason("https://wall.example/a")?.verdict ?? "未跳";
  return `${first} → ${second}`;
})());

console.log("1b 验证码页一次就跳:", (() => {
  recordOutcome("captcha.example", "captcha", "返回验证码页");
  return skipReason("https://captcha.example/a")?.verdict ?? "未跳";
})());

console.log("2 超时一次不跳:", (() => {
  recordOutcome("slow.example", "timeout", "请求超时");
  return skipReason("https://slow.example/a")?.verdict ?? "未跳";
})());

console.log("3 超时两次才跳:", (() => {
  recordOutcome("slow.example", "timeout", "请求超时");
  return skipReason("https://slow.example/a")?.verdict ?? "未跳";
})());

console.log("4 成功后清零:", (() => {
  recordOutcome("slow.example", "ok");
  return skipReason("https://slow.example/a")?.verdict ?? "未跳";
})());

console.log("5 429 硬跳:", (() => {
  recordOutcome("rate.example", "blocked", "HTTP 429");
  return skipReason("https://rate.example/a")?.verdict ?? "未跳";
})());

console.log("6 普通失败不跳:", (() => {
  recordOutcome("bad.example", "error", "HTTP 404");
  return skipReason("https://bad.example/a")?.verdict ?? "未跳";
})());

console.log("7 验证页识别:", looksLikeChallenge("请完成下方安全验证后继续访问"), looksLikeChallenge("2024 年公司实现营业收入 12.3 亿元。"), looksLikeChallenge("Just a moment..."));

console.log("8 画像落盘:", Object.keys(profileSnapshot()).sort().join(","), fs.existsSync(temp));

resetProfile();
console.log("9 重置后为空:", Object.keys(profileSnapshot()).length === 0);

const url = (process.argv[2] ?? "").trim();
if (url.length > 0) {
  console.log("--- 真抓一次，看记账 ---");
  const out = await webFetchTool.handler({ url }, { deadline: Date.now() + 60_000, log: () => {} } as never);
  console.log(out.text.slice(0, 400));
  console.log("画像:", JSON.stringify(profileSnapshot()));

  console.log("--- 连续两次记成登录墙，再抓一次（应直接跳过并给镜像建议）---");
  const host = new URL(url).hostname.replace(/^www\./, "");
  recordOutcome(host, "login-wall", "需要登录才能看内容");
  recordOutcome(host, "login-wall", "需要登录才能看内容");
  const second = await webFetchTool.handler({ url }, { deadline: Date.now() + 60_000, log: () => {} } as never);
  console.log(second.text.slice(0, 500));
}
