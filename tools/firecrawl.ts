/**
 * Firecrawl 通道：检索补充（on-demand）+ 抓取兜底（反爬/JS 空壳）。
 *
 * 定位：**不是替换自研抓取**，而是在自研链路确实拿不到正文时补一刀。
 *
 * 为什么要有这一层：
 *   - v1 不限次数，但 v2 开始限次、v3 只有一次机会，所以必须先把「用了多少次、花在哪、
 *     哪些是白花的」记清楚，才能把额度留给真正需要的题；
 *   - 同一道题重跑、同一批题复跑时，相同 query / URL 直接命中本地缓存，不重复扣额度；
 *   - 一旦对端返回 402/429/401（额度耗尽、限流、key 失效），立刻熔断，
 *     后续全部走本地后端，不再重试——避免把 v3 唯一的一次机会耗在失败请求上。
 *
 * 缓存只存**原始响应**（搜索命中、页面 Markdown），从不存题目或答案。
 */

import * as fs from "node:fs";
import * as path from "node:path";

const SCRAPE_ENDPOINT = "https://api.firecrawl.dev/v2/scrape";
const SEARCH_ENDPOINT = "https://api.firecrawl.dev/v2/search";
/** 额度查询：不扣 credits，用来在降级前确认“key 还认、额度还有”。 */
const CREDIT_ENDPOINT = "https://api.firecrawl.dev/v2/team/credit-usage";

/** 额度用尽/限流后的冷却时间（毫秒），冷却期内不再发请求。 */
const DEFAULT_COOLDOWN_MS = 30 * 60_000;
/** 缓存条目上限，防止状态文件无限膨胀。 */
const MAX_CACHE_ENTRIES = 200;
/** 缓存里单条正文的上限（抓取结果本来就会被截断，存太长没意义）。 */
const MAX_CACHED_CHARS = 8_000;

export type FirecrawlMode = "off" | "on_demand" | "parallel";

export function firecrawlKey(): string | null {
  const key = process.env.FIRECRAWL_API_KEY?.trim();
  return key === undefined || key.length === 0 ? null : key;
}

export function hasFirecrawl(): boolean {
  return firecrawlKey() !== null;
}

/**
 * 三种用法：
 *   off       —— 完全不用（额度清零时）；
 *   on_demand —— 默认：本地后端结果够用就不调，不够才补一次搜索；抓取只在原生失败时兜底；
 *   parallel  —— 和本地后端并行跑（等同 v1 的行为，额度充足时可以用）。
 */
export function firecrawlMode(): FirecrawlMode {
  const explicit = process.env.FIRECRAWL_SEARCH_MODE?.trim().toLowerCase();
  if (explicit === "off" || explicit === "on_demand" || explicit === "parallel") return explicit;
  // 兼容老配置：FIRECRAWL_SEARCH=0 表示只做抓取兜底
  if (process.env.FIRECRAWL_SEARCH === "0") return "off";
  return "on_demand";
}

// ------------------------------------------------------------------ 状态文件

interface CacheEntry {
  readonly at: number;
  readonly payload: string;
}

interface FirecrawlState {
  /** 当日计数所属日期（YYYY-MM-DD），跨天自动清零。 */
  date: string;
  dayCalls: number;
  /** 熔断截止时间戳；0 表示未熔断。 */
  blockedUntil: number;
  /** 带 key 的额度耗尽后，降级到无 key 免费层的截止时间戳；0 表示不降级。 */
  anonUntil: number;
  /**
   * “带 key 被服务端明确拒绝”（401/402/403）的冷却截止时间戳。
   *
   * 只有在这段时间里才真的不带 Authorization 走匿名层。以前用 anonUntil 充当这个角色，
   * 但它 TTL 两小时、每次失败还会续期，关键是**不再验证 key 是否已恢复**：
   * 实测 key 明明有效（直接打 API 返回 200），进程却因为一份残留的 anonUntil 连续几小时
   * 带着空 auth 去撞匿名层的 429，日志上还写着“无 key 免费层”，把问题指向了完全错误的方向。
   */
  authDeadUntil: number;
  cache: Record<string, CacheEntry>;
}

let state: FirecrawlState | null = null;

function statePath(): string {
  return path.resolve(process.env.FIRECRAWL_STATE_PATH?.trim() || ".firecrawl-state.json");
}

function today(): string {
  return new Date().toISOString().slice(0, 10);
}

function emptyState(): FirecrawlState {
  return { date: today(), dayCalls: 0, blockedUntil: 0, anonUntil: 0, authDeadUntil: 0, cache: {} };
}

function loadState(): FirecrawlState {
  if (state !== null) return state;
  try {
    const raw = fs.readFileSync(statePath(), "utf-8");
    const parsed = JSON.parse(raw) as Partial<FirecrawlState>;
    state = {
      date: typeof parsed.date === "string" ? parsed.date : today(),
      dayCalls: typeof parsed.dayCalls === "number" ? parsed.dayCalls : 0,
      blockedUntil: typeof parsed.blockedUntil === "number" ? parsed.blockedUntil : 0,
      anonUntil: typeof parsed.anonUntil === "number" ? parsed.anonUntil : 0,
      // 老状态文件里没有这个字段：按 0 处理，等于“立刻用回带 key 的通道”，
      // 残留的 anonUntil 不再单独决定是否降级（见 authDeadUntil 的注释）
      authDeadUntil: typeof parsed.authDeadUntil === "number" ? parsed.authDeadUntil : 0,
      cache: parsed.cache !== undefined && parsed.cache !== null && typeof parsed.cache === "object"
        ? parsed.cache as Record<string, CacheEntry>
        : {},
    };
  } catch {
    state = emptyState();
  }
  if (state.date !== today()) {
    state.date = today();
    state.dayCalls = 0;
    // 跨天只清调用计数；匿名降级是服务端额度决定的，按自己的 TTL 到期
  }
  return state;
}

function saveState(): void {
  if (state === null) return;
  try {
    // 条目太多时丢最早的一半，保证文件不会一直变大
    const keys = Object.keys(state.cache);
    if (keys.length > MAX_CACHE_ENTRIES) {
      const sorted = keys
        .map((key) => ({ key, at: state?.cache[key]?.at ?? 0 }))
        .sort((a, b) => a.at - b.at);
      for (const item of sorted.slice(0, keys.length - MAX_CACHE_ENTRIES)) {
        delete state.cache[item.key];
      }
    }
    fs.writeFileSync(statePath(), JSON.stringify(state), "utf-8");
  } catch {
    // 状态文件写不了不影响主流程（例如只读目录、工作区不可写）
  }
}

// ------------------------------------------------------------------ 计数与配额

export interface FirecrawlStats {
  readonly mode: FirecrawlMode;
  /** 本进程拿到的命中缓存次数（不计入额度）。 */
  readonly cacheHits: number;
  /** 本进程实际发出的请求数。 */
  readonly calls: number;
  readonly search: number;
  readonly scrape: number;
  readonly failures: number;
  /** 当日累计请求数（跨进程持久化）。 */
  readonly dayCalls: number;
  readonly dayLimit: number;
  readonly runLimit: number;
  readonly blocked: boolean;
}

const counters = { cacheHits: 0, calls: 0, search: 0, scrape: 0, failures: 0 };

function intEnv(name: string, fallback: number): number {
  const raw = Number(process.env[name]);
  return Number.isFinite(raw) && raw >= 0 ? Math.trunc(raw) : fallback;
}

function dayLimit(): number {
  // v1 默认不限；v2 起把上限写进环境变量，代码不用改
  return intEnv("FIRECRAWL_MAX_CALLS_PER_DAY", 0);
}

function runLimit(): number {
  return intEnv("FIRECRAWL_MAX_CALLS_PER_RUN", 0);
}

export function firecrawlStats(): FirecrawlStats {
  const current = loadState();
  return {
    mode: hasFirecrawl() ? firecrawlMode() : "off",
    cacheHits: counters.cacheHits,
    calls: counters.calls,
    search: counters.search,
    scrape: counters.scrape,
    failures: counters.failures,
    dayCalls: current.dayCalls,
    dayLimit: dayLimit(),
    runLimit: runLimit(),
    blocked: current.blockedUntil > Date.now(),
  };
}

/** 一行摘要，CLI / trace 复盘用。 */
export function firecrawlSummary(): string {
  const s = firecrawlStats();
  if (s.mode === "off") return "firecrawl 未启用";
  const day = s.dayLimit > 0 ? `${s.dayCalls}/${s.dayLimit}` : `${s.dayCalls}`;
  return [
    `firecrawl ${s.mode}`,
    isAnonymousMode() ? "无 key 免费层" : "",
    `调用 ${s.calls} 次(搜${s.search}/抓${s.scrape})`,
    `缓存命中 ${s.cacheHits}`,
    `失败 ${s.failures}`,
    `今日 ${day}`,
    s.blocked ? "已熔断" : "",
  ].filter((part) => part.length > 0).join(" · ");
}

/** 熔断：对端说额度没了/被限流，就别再敲了。 */
function trip(reason: string): void {
  const current = loadState();
  const cooldown = intEnv("FIRECRAWL_COOLDOWN_MIN", DEFAULT_COOLDOWN_MS / 60_000) * 60_000;
  current.blockedUntil = Date.now() + Math.max(cooldown, 60_000);
  saveState();
  console.warn(`[firecrawl] 熔断 ${Math.round(Math.max(cooldown, 60_000) / 60_000)} 分钟：${reason}`);
}

/**
 * 限流型冷却：只歇一小会儿，不是把整条通道停半小时。
 *
 * 429 在**额度充足时**通常只是速率限制（免费层按分钟限并发），撞一次就锁 30 分钟，
 * 会让后面十几道题全部退化成“只有检索摘要”。重试已经用尽还 429，才按短冷却等一波。
 */
function tripRateLimited(reason: string): void {
  const current = loadState();
  const cooldown = Math.max(intEnv("FIRECRAWL_429_COOLDOWN_MIN", 2), 1) * 60_000;
  current.blockedUntil = Date.now() + cooldown;
  saveState();
  console.warn(`[firecrawl] 限流冷却 ${Math.round(cooldown / 60_000)} 分钟（重试已用尽）：${reason}`);
}

/**
 * 额度耗尽时是否允许降级到无 key 免费层。
 *
 * 带 key 的套餐额度是**月度**周期（不是每天重置），额度一满，整条通道会被熔断挡住，
 * 但同一个接口去掉 Authorization 头仍然可用（只有速率限制）。所以默认降级，
 * 用 FIRECRAWL_KEYLESS_FALLBACK=0 可以关掉。
 */
function keylessFallbackEnabled(): boolean {
  return process.env.FIRECRAWL_KEYLESS_FALLBACK?.trim() !== "0";
}

/** 现在是不是在走无 key 免费层。 */
function isAnonymousMode(): boolean {
  const current = loadState();
  return current.authDeadUntil > Date.now() && keylessFallbackEnabled();
}

/** 带 key 的通道被服务端明确拒绝：短冷却后自动再用回 key，而不是长期不带 auth。 */
function switchToAnonymous(reason: string): void {
  const current = loadState();
  const ttlMinutes = Math.max(intEnv("FIRECRAWL_AUTH_DEAD_MIN", 30), 5);
  current.authDeadUntil = Date.now() + ttlMinutes * 60_000;
  // 老的 anonUntil 只留作观测，不再参与判定
  current.anonUntil = current.authDeadUntil;
  // 降级后原熔断就没必要留着了，否则 guard 会继续挡住请求
  current.blockedUntil = 0;
  saveState();
  console.warn(`[firecrawl] 带 key 通道被拒（${reason}），${ttlMinutes} 分钟内改走无 key 免费层，之后自动重试带 key`);
}

/** 带 key 的请求成功了：把“被拒”状态清掉，后面的请求立刻恢复用 key。 */
function clearAuthDead(): void {
  const current = loadState();
  if (current.authDeadUntil === 0) return;
  current.authDeadUntil = 0;
  current.anonUntil = 0;
  saveState();
  console.warn("[firecrawl] 带 key 通道已恢复，后续请求重新使用 API key");
}

/** 这次请求该用哪个 Authorization：匿名模式返回 null。 */
function extraHeaders(): Record<string, string> {
  if (isAnonymousMode()) return {};
  const apiKey = firecrawlKey();
  return apiKey === null ? {} : { "Authorization": `Bearer ${apiKey}` };
}

/** 判断这次能不能发请求；返回 null 表示可以，否则返回不可用原因。 */
function guard(kind: "search" | "scrape"): string | null {
  if (!hasFirecrawl()) return "未配置 FIRECRAWL_API_KEY";
  const mode = firecrawlMode();
  if (mode === "off") return "Firecrawl 已关闭（FIRECRAWL_SEARCH_MODE=off）";

  const current = loadState();
  // 熔断期内只有“已降级到无 key 免费层”才放行：那条路不吃套餐额度
  if (current.blockedUntil > Date.now() && !isAnonymousMode()) {
    const minutes = Math.ceil((current.blockedUntil - Date.now()) / 60_000);
    return `Firecrawl 处于熔断状态（约 ${minutes} 分钟后解除）`;
  }

  const limit = runLimit();
  if (limit > 0 && counters.calls >= limit) {
    return `本次运行 Firecrawl 调用已达上限（${limit} 次）`;
  }
  const day = dayLimit();
  if (day > 0 && current.dayCalls >= day) {
    return `今日 Firecrawl 调用已达上限（${day} 次）`;
  }

  current.dayCalls += 1;
  counters.calls += 1;
  counters[kind] += 1;
  saveState();
  return null;
}

/** HTTP 状态是否意味着“别再试了”。 */
function isFatalStatus(status: number): boolean {
  return status === 401 || status === 402 || status === 403 || status === 429;
}

/**
 * 致命状态之后该做什么：这是一条**纯决策函数**，探针可以直接覆盖整个取值矩阵。
 *
 * 取值：
 *   - "anonymous"：判定 key 真的不能用了（401/402/403 且额度也查不出来/已为 0），降级到无 key 免费层；
 *   - "coolDown"：只是这一次请求的问题（429，或 key 仍然有效），短冷却后继续用 key；
 *   - "trip"：整条通道都不行了（已经身处匿名层还失败，或配额接口也说没额度），熔断。
 *
 * 为什么要单独抽出来：降级是最贵的动作。实测一次来源不明的 403 就把 keyed 通道降级 30 分钟，
 * 之后每次都打匿名层 → 429 → 再熔断 30 分钟，而同一时刻额度接口 200、剩余 1194 credits。
 * 一场 20 题只剩一次提交，不能凭单次失败就断定凭证失效。
 */
export function demotionFor(
  status: number,
  anonymous: boolean,
  keylessAllowed: boolean,
  health: { readonly ok: boolean; readonly credits: number } | null,
): "anonymous" | "coolDown" | "trip" {
  // 限流：歇一小会儿就够，从来不该动 key
  if (status === 429) return anonymous ? "trip" : "coolDown";
  // 已经在匿名层还失败：免费层也走不通，只能熔断
  if (anonymous) return "trip";
  // 关掉了无 key 回退：没有降级这条路，只能短冷却等对端恢复
  if (!keylessAllowed) return "coolDown";
  // 凭证验不出来（网络问题）：不据此降级，先短冷却，下一题还能用 key
  if (health === null) return "coolDown";
  // key 还认、额度还有：这次失败是单次请求的问题，别升级成“凭证失效”
  if (health.ok && health.credits > 0) return "coolDown";
  return "anonymous";
}

/**
 * 降级前验一次凭证：调免费额度接口（不扣 credits）。
 * 返回 null 表示这次验不出来（网络问题），调用方不得据此降级。
 */
async function credentialHealth(): Promise<{ ok: boolean; credits: number } | null> {
  const apiKey = firecrawlKey();
  if (apiKey === null) return { ok: false, credits: 0 };
  try {
    const response = await fetch(CREDIT_ENDPOINT, {
      headers: { "Authorization": `Bearer ${apiKey}` },
      signal: AbortSignal.timeout(6_000),
    });
    if (!response.ok) return { ok: false, credits: 0 };
    const payload = (await response.json().catch(() => null)) as { data?: { remainingCredits?: number } } | null;
    return { ok: true, credits: Number(payload?.data?.remainingCredits ?? 0) };
  } catch {
    return null;
  }
}

/**
 * 致命状态的处理：
 *   - 402/401/403（额度耗尽、key 失效）→ 先验凭证：真失效才降级到无 key 免费层；
 *   - 429（限流）→ 只做短冷却，等速率窗口过去；
 *   - 已经身在匿名模式还失败 → 说明免费层也不可用，只能熔断。
 */
async function handleFatal(status: number, reason: string): Promise<void> {
  // 先把真实状态码打出来：以前只知道“熔断/降级”，却看不出到底是 401/402/403/429，
  // 排查时只能靠猜（实测 key 有效、额度也有，却被一份降级结论架空了几个小时）。
  console.warn(`[firecrawl] 致命状态 HTTP ${status}：${reason.replace(/\s+/g, " ").slice(0, 160)}`);
  const anonymous = isAnonymousMode();
  const health = status === 429 || anonymous ? null : await credentialHealth();
  const action = demotionFor(status, anonymous, keylessFallbackEnabled(), health);
  if (action === "anonymous") {
    switchToAnonymous(`${status === 402 ? "额度耗尽" : `HTTP ${status}`}：${reason.replace(/\s+/g, " ").slice(0, 120)}`);
    return;
  }
  if (health !== null) {
    console.warn(`[firecrawl] 凭证仍有效（剩余 ${health.credits} credits），按单次请求失败处理，不降级、不动 key`);
  }
  if (action === "coolDown") tripRateLimited(reason);
  else trip(reason);
}

// ------------------------------------------------------------------ 缓存

/** 缓存关闭 / TTL 过期 / 未命中都返回 null。 */
function cacheGet(key: string): string | null {
  if (process.env.FIRECRAWL_CACHE === "0") return null;
  const ttlMinutes = intEnv("FIRECRAWL_CACHE_TTL_MIN", 720);
  if (ttlMinutes === 0) return null;

  const entry = loadState().cache[key];
  if (entry === undefined) return null;
  if (Date.now() - entry.at > ttlMinutes * 60_000) return null;
  counters.cacheHits += 1;
  return entry.payload;
}

function cacheSet(key: string, payload: unknown): void {
  if (process.env.FIRECRAWL_CACHE === "0") return;
  if (intEnv("FIRECRAWL_CACHE_TTL_MIN", 720) === 0) return;
  const current = loadState();
  current.cache[key] = { at: Date.now(), payload: JSON.stringify(payload) };
  saveState();
}

/** URL 归一成缓存键：去掉协议、www、末尾斜杠和常见跟踪参数。 */
function urlKey(url: string): string {
  try {
    const parsed = new URL(url);
    const host = parsed.hostname.replace(/^www\./, "");
    for (const name of ["utm_source", "utm_medium", "utm_campaign", "spm", "from"]) {
      parsed.searchParams.delete(name);
    }
    const search = parsed.searchParams.toString();
    const pathname = parsed.pathname.replace(/\/+$/, "");
    return `${host}${pathname}${search.length > 0 ? `?${search}` : ""}`;
  } catch {
    return url.replace(/^https?:\/\//, "").replace(/^www\./, "").replace(/\/+$/, "");
  }
}

// ------------------------------------------------------------------ 抓取

export interface ScrapeResult {
  readonly ok: boolean;
  readonly markdown: string;
  readonly title: string;
  readonly publishedAt: string | null;
  readonly error?: string;
  readonly cached?: boolean;
}

/** 抓一个页面，返回清洗后的 Markdown。失败返回 ok=false，不抛异常。 */
import { cookieHeaderFor } from "./http.ts";

export async function firecrawlScrape(
  url: string,
  timeoutMs = 15_000,
  options: {
    readonly waitForMs?: number;
    readonly ignoreCache?: boolean;
    readonly minimalBody?: boolean;
    /** 返回正文的最大字符数；列表页要整页条目，默认值会把后面的条目截掉。 */
    readonly maxChars?: number;
    /** 是否写入本地缓存；超大正文（列表页全量）默认不缓存，避免状态文件膨胀。 */
    readonly cacheable?: boolean;
    /** 失败后的额外重试次数（只对“换一次就可能好”的失败生效），默认 1。 */
    readonly retries?: number;
  } = {},
): Promise<ScrapeResult> {
  const key = `scrape:${urlKey(url)}`;
  const cached = options.ignoreCache === true ? null : cacheGet(key);
  if (cached !== null) {
    try {
      const parsed = JSON.parse(cached) as ScrapeResult;
      return { ...parsed, cached: true };
    } catch {
      // 缓存坏了就当成没命中
    }
  }

  const blocked = guard("scrape");
  if (blocked !== null) {
    return { ok: false, markdown: "", title: "", publishedAt: null, error: blocked };
  }

  const apiKey = firecrawlKey();
  if (apiKey === null) {
    return { ok: false, markdown: "", title: "", publishedAt: null, error: "未配置 FIRECRAWL_API_KEY" };
  }

  // 无 key 免费层本来就慢且不稳，再重试只是把预算再烧一遍（实测一次登录墙抓取能被重试拖到 21 秒）
  const maxAttempts = isAnonymousMode() ? 1 : 1 + Math.max(0, Math.trunc(options.retries ?? 1));
  let last: ScrapeResult = { ok: false, markdown: "", title: "", publishedAt: null, error: "Firecrawl 未返回结果" };

  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    // 重试是真的再发一次请求，额度按真实请求记账，不虚报也不漏记
    if (attempt > 0) {
      counters.calls += 1;
      counters.scrape += 1;
      await pause(300 * attempt);
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetch(SCRAPE_ENDPOINT, {
        method: "POST",
        signal: controller.signal,
        headers: {
          ...extraHeaders(),
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          url,
          formats: ["markdown"],
          onlyMainContent: true,
          /**
           * 渲染通道也要带登录态：登录墙挡的是“未登录的陌生访客”，
           * 配了 FETCH_COOKIES 却只给直连通道用，等于把这个口子白留。
           * 按域名后缀匹配，没有配置就不传——不改变匿名路径的行为。
           */
          ...(cookieHeaderFor(url) !== null ? { headers: { Cookie: cookieHeaderFor(url) as string } } : {}),
          // 让对端自己控制渲染等待，避免我们等太久。
          // minimalBody 时不传 timeout：列表页要和“普通抓取”共用同一份渲染缓存，
          // 参数一改缓存键就变，反而拿到更浅的半截结果。
          ...(options.minimalBody === true ? {} : { timeout: Math.max(5_000, timeoutMs - 2_000) }),
          // 列表页/懒加载页要等 JS 把条目挂上去，否则拿到的只是页面骨架
          ...(options.waitForMs !== undefined && options.waitForMs > 0 ? { waitFor: options.waitForMs } : {}),
        }),
      });

      const payload = (await response.json().catch(() => null)) as
        | {
          success?: boolean;
          error?: string;
          data?: {
            markdown?: string;
            metadata?: { title?: string; publishedTime?: string; statusCode?: number };
          };
        }
        | null;

      /**
       * 判成功只看“有没有正文”。
       * 实测 v2 会出现 `success:false` 却带着完整 markdown 的情况（长列表页尤其常见），
       * 过去一律按失败处理，于是同一页在被判“HTTP 200”之后又被重抓一遍，白烧几十秒。
       */
      const hasBody = ((payload?.data?.markdown ?? "") as string).trim().length > 0;
      if (!response.ok || payload === null || (payload.success === false && !hasBody)) {
        const reason = payload?.error ?? (hasBody ? "" : `HTTP ${response.status}`);
        counters.failures += 1;
        const willRetry = attempt + 1 < maxAttempts && retryableStatus(response.status);
        /**
         * 429 先退回重试，重试仍被限才短冷却。
         * 过去只要见到 429 就当场熔断 30 分钟，等于把“一次磕碰”升级成“半场休息”。
         */
        if (isFatalStatus(response.status) && !willRetry) await handleFatal(response.status, reason);
        last = { ok: false, markdown: "", title: "", publishedAt: null, error: reason.length > 0 ? reason : "Firecrawl 返回空正文" };
        // 5xx/408 是对端临时不可用，429 是速率窗口没过去，都等一会儿再试；其余 4xx 重试也是白搭
        if (willRetry) {
          await pause(response.status === 429 ? 2_000 * (attempt + 1) : 300 * (attempt + 1));
          continue;
        }
        return last;
      }

      const markdown = (payload.data?.markdown ?? "").trim();
      if (markdown.length === 0) {
        counters.failures += 1;
        last = { ok: false, markdown: "", title: "", publishedAt: null, error: "Firecrawl 返回空正文" };
        // 空正文多半是渲染还没把内容挂上，隔一下再要一次
        if (attempt + 1 < maxAttempts) continue;
        return last;
      }

      const keep = Math.max(MAX_CACHED_CHARS, Math.trunc(options.maxChars ?? MAX_CACHED_CHARS));
      // 这一路是用 key 打通的（没在降级期）：把“被拒”状态立刻清掉，别让旧结论继续架空 key
      if (!isAnonymousMode()) clearAuthDead();
      const result: ScrapeResult = {
        ok: true,
        markdown: markdown.slice(0, keep),
        title: payload.data?.metadata?.title ?? "",
        publishedAt: payload.data?.metadata?.publishedTime?.slice(0, 10) ?? null,
      };
      if (options.cacheable !== false) cacheSet(key, result);
      return result;
    } catch (error) {
      counters.failures += 1;
      const reason = error instanceof Error
        ? (error.name === "AbortError" ? "Firecrawl 超时" : error.message)
        : String(error);
      last = { ok: false, markdown: "", title: "", publishedAt: null, error: reason };
      // 超时不重试：时间已经花掉一整段，再试一次等于把预算翻倍烧掉
      if (attempt + 1 < maxAttempts && retryableFailure(error)) continue;
      return last;
    } finally {
      clearTimeout(timer);
    }
  }

  return last;
}

/** 5xx / 408 属于“对端临时不行”，换一次就可能好；4xx 重试没有意义。 */
function retryableStatus(status: number): boolean {
  return status === 408 || status === 429 || status >= 500;
}

/**
 * 只有“连接层面的抖动”才值得重试：连接重置、连接超时、DNS 抖动。
 * 请求超时（AbortError）不算——那一段预算已经花掉了。
 */
function retryableFailure(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if (error.name === "AbortError") return false;
  const code = (error as NodeJS.ErrnoException).code ?? "";
  if (/ECONNRESET|ECONNREFUSED|EPIPE|ENETUNREACH|EAI_AGAIN|UND_ERR_SOCKET|UND_ERR_CONNECT_TIMEOUT|ETIMEDOUT/i.test(code)) {
    return true;
  }
  return /fetch failed|socket|network|terminated|other side closed/i.test(error.message);
}

function pause(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ------------------------------------------------------------------ 搜索

export interface FirecrawlHit {
  readonly title: string;
  readonly url: string;
  readonly snippet: string;
}

interface FirecrawlRow {
  readonly title?: string;
  readonly url?: string;
  readonly description?: string;
  readonly markdown?: string;
}

export interface FirecrawlSearchResult {
  readonly ok: boolean;
  readonly hits: readonly FirecrawlHit[];
  readonly error?: string;
  readonly cached?: boolean;
}

/** 用 Firecrawl 的搜索接口补一轮检索（本地后端结果不够用时）。 */
export async function firecrawlSearch(
  query: string,
  limit = 8,
  timeoutMs = 15_000,
): Promise<FirecrawlSearchResult> {
  const key = `search:${query.trim().toLowerCase()}:${limit}`;
  const cached = cacheGet(key);
  if (cached !== null) {
    try {
      const hits = JSON.parse(cached) as FirecrawlHit[];
      return { ok: true, hits, cached: true };
    } catch {
      // 缓存坏了就当成没命中
    }
  }

  const blocked = guard("search");
  if (blocked !== null) return { ok: false, hits: [], error: blocked };

  const apiKey = firecrawlKey();
  if (apiKey === null) return { ok: false, hits: [], error: "未配置 FIRECRAWL_API_KEY" };

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    /**
     * 检索也要能扛住一次限流：429 在额度充足时多为速率窗口，退避一次常常就通。
     * 重试用尽仍 429 才交给 handleFatal 做短冷却。
     */
    let response = await fetch(SEARCH_ENDPOINT, {
      method: "POST",
      signal: controller.signal,
      headers: {
        ...extraHeaders(),
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ query, limit, lang: "zh" }),
    });
    for (let retry = 1; retry <= 2 && response.status === 429; retry += 1) {
      await pause(2_000 * retry);
      counters.calls += 1;
      counters.search += 1;
      response = await fetch(SEARCH_ENDPOINT, {
        method: "POST",
        signal: controller.signal,
        headers: {
          ...extraHeaders(),
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ query, limit, lang: "zh" }),
      });
    }

    const payload = (await response.json().catch(() => null)) as
      | {
        success?: boolean;
        error?: string;
        // v2 的返回是 { data: { web: [...] } }，也兼容 data 直接是数组的老结构
        data?: readonly FirecrawlRow[] | { web?: readonly FirecrawlRow[]; news?: readonly FirecrawlRow[] };
        web?: readonly FirecrawlRow[];
      }
      | null;

    if (!response.ok || payload === null) {
      counters.failures += 1;
      if (isFatalStatus(response.status)) await handleFatal(response.status, `HTTP ${response.status}`);
      return { ok: false, hits: [], error: `HTTP ${response.status}` };
    }

    const raw = payload.data;
    const rows: readonly FirecrawlRow[] = Array.isArray(raw)
      ? (raw as readonly FirecrawlRow[])
      : [
        ...((raw as { web?: readonly FirecrawlRow[] } | undefined)?.web ?? []),
        ...((raw as { news?: readonly FirecrawlRow[] } | undefined)?.news ?? []),
        ...(payload.web ?? []),
      ];
    const hits: FirecrawlHit[] = [];
    for (const row of rows) {
      if (typeof row.url !== "string" || row.url.length === 0) continue;
      hits.push({
        title: (row.title ?? row.url).trim(),
        url: row.url,
        snippet: (row.description ?? row.markdown ?? "").replace(/\s+/g, " ").trim().slice(0, 320),
      });
      if (hits.length >= limit) break;
    }
    if (hits.length > 0) cacheSet(key, hits);
    // 搜索这条路用 key 打通了：同样立刻清掉“被拒”状态
    if (!isAnonymousMode()) clearAuthDead();
    return { ok: true, hits };
  } catch (error) {
    counters.failures += 1;
    const reason = error instanceof Error
      ? (error.name === "AbortError" ? "Firecrawl 搜索超时" : error.message)
      : String(error);
    return { ok: false, hits: [], error: reason };
  } finally {
    clearTimeout(timer);
  }
}

/** Markdown 转纯文本：去掉图片、链接语法、代码块围栏和多余空行，省 token。 */
export function markdownToText(markdown: string): string {
  return markdown
    .replace(/!\[[^\]]*\]\([^)]*\)/g, " ")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/^[ \t]*[>#\-*+]+[ \t]*/gm, "")
    .replace(/\|/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .replace(/[ \t]{2,}/g, " ")
    .trim();
}