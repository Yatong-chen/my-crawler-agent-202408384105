/**
 * 通道可用性画像：一个域名对“匿名抓取”的态度，由**它自己的返回**记账得来。
 *
 * 为什么不是一份硬编码的登录墙域名表：
 *   - 表里写死的站点有时反而能读到公开部分（微博的公开帖、百科的部分词条），提前拒掉是白丢证据；
 *   - 表外的新站点一样会拦（返回验证码页、403、超时），静态表永远追不上；
 *   - 同一次运行里“这个站刚超时了”这种临时状况，静态表也表达不了。
 * 所以改成按返回特征记账：每次抓取结束写一条结论（正文拿到了 / 登录墙 / 验证码页 / 429 限流 /
 * 超时 / JS 壳），下次同一个域名先查画像——硬拒一次就跳过，超时和壳页要连续两次才跳过。
 * 画像落盘并被后续运行沿用，站点态度变了由 TTL 自然作废。
 */

import * as fs from "node:fs";
import * as path from "node:path";

export type ChannelVerdict =
  /** 拿到了能当证据的正文。 */
  | "ok"
  /** 需要登录 / 拒绝匿名访问（401/403/412/451）。 */
  | "login-wall"
  /** 返回验证码、人机验证、Cloudflare 挑战页这类拦截页。 */
  | "captcha"
  /** 429 限流。 */
  | "blocked"
  /** 连接超时。 */
  | "timeout"
  /** JS 渲染壳：正文只有一两百字、没有列表结构。 */
  | "js-shell"
  /** 其它失败（参数错、404、错误页…）：不据此跳过域名。 */
  | "error";

export interface ChannelProfileEntry {
  readonly verdict: ChannelVerdict;
  readonly reason: string;
  /** 最后一次判定时间（毫秒）。 */
  readonly at: number;
  /** 连续同类失败的次数（"ok" 会清零）。 */
  readonly failures: number;
}

/** 一次就跳过的判定：这两类是对端“整站/整 IP”的态度，换路径也没用。 */
const HARD_VERDICTS: readonly ChannelVerdict[] = ["captcha", "blocked"];
/**
 * 连续两次才跳过的判定。
 *
 * 超时、JS 壳、403 都可能是**单页**现象：一个域名下的某些路径被拦（付费墙文章、
 * 需要登录的详情页），别的路径仍然公开——大站尤其如此，一次 403 就把整站拉黑会白丢证据。
 * 所以这几类要连续两次同结论才升级成“可跳过”。
 */
const SOFT_VERDICTS: readonly ChannelVerdict[] = ["login-wall", "timeout", "js-shell"];

const PROFILE_VERSION = 1;
const MAX_HOSTS = 300;

function intEnv(name: string, fallback: number): number {
  const raw = Number(process.env[name] ?? "");
  return Number.isFinite(raw) && raw > 0 ? Math.trunc(raw) : fallback;
}

/** 画像有效期：过期即作废，站点改版/风控松动时能自动重新试探。 */
function ttlMs(): number {
  return intEnv("CHANNEL_PROFILE_TTL_MIN", 90) * 60_000;
}

/** 显式关掉画像读写（调试/对比实验用）。 */
function enabled(): boolean {
  return process.env.CHANNEL_PROFILE === "0" ? false : true;
}

function profilePath(): string {
  return path.resolve(process.env.CHANNEL_PROFILE_PATH ?? ".channel-profile.json");
}

interface ProfileFile {
  version: number;
  hosts: Record<string, ChannelProfileEntry>;
}

let cache: ProfileFile | null = null;

function load(): ProfileFile {
  if (cache !== null) return cache;
  if (!enabled()) {
    cache = { version: PROFILE_VERSION, hosts: {} };
    return cache;
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(profilePath(), "utf8")) as Partial<ProfileFile>;
    const hosts: Record<string, ChannelProfileEntry> = {};
    for (const [host, entry] of Object.entries(parsed.hosts ?? {})) {
      if (typeof entry?.verdict === "string" && typeof entry.at === "number") hosts[host] = entry;
    }
    cache = { version: PROFILE_VERSION, hosts };
  } catch {
    cache = { version: PROFILE_VERSION, hosts: {} };
  }
  return cache;
}

function save(): void {
  const state = load();
  if (!enabled()) return;
  try {
    // 只留最近的一批域名，避免一次运行把文件堆成垃圾场
    const entries = Object.entries(state.hosts).sort((left, right) => right[1].at - left[1].at).slice(0, MAX_HOSTS);
    fs.writeFileSync(profilePath(), `${JSON.stringify({ version: PROFILE_VERSION, hosts: Object.fromEntries(entries) }, null, 0)}\n`);
  } catch {
    // 画像只是加速与止损，写不进去不该影响抓取
  }
}

/** 从 URL 取主机名（小写、去掉 www.），取不到返回空串。 */
export function hostOfUrl(url: string): string {
  try {
    return new URL(url).hostname.toLowerCase().replace(/^www\./, "");
  } catch {
    return "";
  }
}

/** 判定的人话说明，直接给模型/日志看。 */
export function describeVerdict(verdict: ChannelVerdict): string {
  switch (verdict) {
    case "login-wall": return "该域名要求登录或拒绝匿名访问";
    case "captcha": return "该域名对匿名抓取返回验证码/人机验证页";
    case "blocked": return "该域名在限流（429），短时间内不会好";
    case "timeout": return "该域名连续连接超时";
    case "js-shell": return "该域名连续只回 JS 渲染壳（正文一两百字）";
    case "error": return "该域名上一次抓取失败";
    default: return "该域名可正常抓取";
  }
}

/**
 * 记一次抓取结论。
 *
 * "ok" 会把连续失败计数清零：站点偶尔抖一下不该被永久判死；
 * 连续两次同类软失败（超时/壳页）才升级成可跳过，避免“一次超时就把好站点拉黑”。
 */
export function recordOutcome(host: string, verdict: ChannelVerdict, reason = ""): void {
  if (host.length === 0) return;
  const state = load();
  const previous = state.hosts[host];
  if (verdict === "ok") {
    state.hosts[host] = { verdict: "ok", reason: "", at: Date.now(), failures: 0 };
    save();
    return;
  }
  const failures = previous !== undefined && previous.verdict === verdict ? previous.failures + 1 : 1;
  state.hosts[host] = { verdict, reason: reason.replace(/\s+/g, " ").slice(0, 140), at: Date.now(), failures };
  save();
}

/** 这个域名现在该不该跳过；该跳就给原因。 */
export function skipReason(url: string): { verdict: ChannelVerdict; reason: string } | null {
  if (!enabled()) return null;
  const host = hostOfUrl(url);
  if (host.length === 0) return null;
  const entry = load().hosts[host];
  if (entry === undefined) return null;
  if (Date.now() - entry.at > ttlMs()) return null;
  if (HARD_VERDICTS.includes(entry.verdict)) {
    return { verdict: entry.verdict, reason: entry.reason.length > 0 ? entry.reason : describeVerdict(entry.verdict) };
  }
  if (SOFT_VERDICTS.includes(entry.verdict) && entry.failures >= 2) {
    return { verdict: entry.verdict, reason: entry.reason.length > 0 ? entry.reason : describeVerdict(entry.verdict) };
  }
  return null;
}

/** 当前画像快照（探针/日志用）。 */
export function profileSnapshot(): Readonly<Record<string, ChannelProfileEntry>> {
  return { ...load().hosts };
}

/** 测试用：把画像清空（不落盘）。 */
export function resetProfile(): void {
  cache = { version: PROFILE_VERSION, hosts: {} };
  save();
}

/**
 * 页面是不是“拦截/验证”页。
 *
 * 这类页常常是 HTTP 200、正文一两百字，机器上看起来“抓到了”，内容却是“请完成验证/请开启 JS”。
 * 只有把它判成失败，模型才不会把“请完成安全验证”当成公告正文去读。
 */
const CHALLENGE_MARKERS: readonly RegExp[] = [
  /验证码|人机验证|安全验证|滑动验证|访问验证|请完成验证|身份验证/i,
  /Just a moment|Attention Required|Access denied|Access Denied|cf-browser-verification|challenge-platform/i,
  /Verify you are (a )?human|Enable JavaScript and cookies to continue|Checking your browser before accessing/i,
  /您的访问(频率|请求)过快|访问过于频繁|请求过于频繁|已被(安全|防火墙)拦截/,
];

export function looksLikeChallenge(text: string): boolean {
  if (text.length === 0 || text.length > 4_000) return false;
  const head = text.slice(0, 1_500);
  return CHALLENGE_MARKERS.some((pattern) => pattern.test(head));
}
