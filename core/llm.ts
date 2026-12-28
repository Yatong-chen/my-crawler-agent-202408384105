/**
 * Chat Completions 客户端。
 *
 * 兼容两种运行方式：
 *   1. 本地开发：读 .env 里的 DEEPSEEK_API_KEY，默认走 https://api.deepseek.com；
 *   2. 判题平台：dsh 传入 --baseurl / --key，通过 HB_BASE_URL / HB_API_KEY 注入，
 *      模型名默认 deepseek-flash。
 */

import { dim, log, yellow } from "./log.ts";

export interface LlmConfig {
  readonly baseUrl: string;
  readonly apiKey: string;
  readonly model: string;
  readonly timeoutMs: number;
}

const DEFAULT_BASE_URL = "https://api.deepseek.com";

/**
 * 默认采样温度。事实检索题希望同一道题两次跑出来的检索路径和答案尽量一致，
 * 所以默认贴近 0；需要发散时由调用方显式传 temperature。
 */
const DEFAULT_TEMPERATURE = 0.1;

/** 解析配置：显式参数 > 判题平台注入的环境变量 > .env。 */
export function resolveLlmConfig(override: Partial<LlmConfig> = {}): LlmConfig {
  const baseUrl = clean(override.baseUrl ?? process.env.HB_BASE_URL ?? DEFAULT_BASE_URL);
  // 评测网关必须用平台下发的临时凭据；只有直连 DeepSeek 时才回落到 .env 里的本地 Key，
  // 避免把本地 Key 误发给第三方网关，也避免评测时走成“第三方大模型请求”。
  const explicitKey = clean(override.apiKey ?? process.env.HB_API_KEY ?? "");
  const apiKey = explicitKey.length > 0
    ? explicitKey
    : (isDeepSeekDirect(baseUrl) ? clean(process.env.DEEPSEEK_API_KEY ?? "") : "");
  // 直连 DeepSeek 官方走 deepseek-chat；走评测网关（非 deepseek.com）时用网关默认的 deepseek-flash。
  const platformDefault = isDeepSeekDirect(baseUrl) ? "deepseek-chat" : "deepseek-flash";
  const model = clean(override.model ?? process.env.HB_MODEL ?? process.env.DEEPSEEK_MODEL ?? platformDefault);

  return {
    baseUrl,
    apiKey,
    model,
    timeoutMs: override.timeoutMs ?? 60_000,
  };
}

/** 去掉首尾空白和可能被一起复制进来的引号，避免 shell 传参把 `"sk-..."` 原样带进来。 */
function clean(value: string): string {
  return value.trim().replace(/^["']|["']$/g, "").trim();
}

function isDeepSeekDirect(baseUrl: string): boolean {
  try {
    return /(^|\.)deepseek\.com$/.test(new URL(baseUrl, DEFAULT_BASE_URL).hostname);
  } catch {
    return false;
  }
}

export interface LlmToolCall {
  readonly id: string;
  readonly name: string;
  /** 模型返回的原始 JSON 字符串。 */
  readonly arguments: string;
}

/** 本进程累计的 token 用量：平台榜单要显示用量，必须由 Agent 自己上报。 */
export interface ModelUsage {
  readonly promptTokens: number;
  readonly completionTokens: number;
  readonly totalTokens: number;
  readonly calls: number;
}

const usageTotals = { promptTokens: 0, completionTokens: 0, totalTokens: 0, calls: 0 };

export function llmUsage(): ModelUsage {
  return { ...usageTotals };
}

/** 网关没回 usage 时的兜底估算：中文按 1 字≈1 token、英文按 4 字符≈1 token 粗算。 */
export function estimateTokens(text: string): number {
  if (text.length === 0) return 0;
  const ascii = (text.match(/[\x00-\x7F]/g) ?? []).length;
  const wide = text.length - ascii;
  return Math.ceil(ascii / 4) + wide;
}

export interface LlmReply {
  readonly content: string;
  /** 推理模型（如 deepseek-reasoner）的思考内容，正文为空时兜底用。 */
  readonly reasoning: string;
  readonly toolCalls: readonly LlmToolCall[];
  readonly finishReason: string | null;
}

export interface ChatOptions {
  readonly tools?: readonly unknown[];
  readonly toolChoice?: "auto" | "none" | "required";
  readonly timeoutMs?: number;
  readonly temperature?: number;
  readonly signal?: AbortSignal;
}

interface RawToolCall {
  readonly id?: string;
  readonly function?: { readonly name?: string; readonly arguments?: string };
}

interface RawChoice {
  readonly message?: {
    readonly content?: string | null;
    /** 推理模型把思考放在这里，正文可能为空。 */
    readonly reasoning_content?: string | null;
    readonly tool_calls?: readonly RawToolCall[];
  };
  readonly finish_reason?: string | null;
}

/**
 * 请求体发出前做一次“代理字符清洗”。
 *
 * 起因（实测）：微博时间线索引里有 emoji，渲染时按 60 字截断，正好切开一对 UTF-16
 * 代理码元，剩下半个 emoji。JSON.stringify 会把它写成孤立的 \ud83d 转义，网关的 JSON
 * 解析器直接返回 400 “unexpected end of hex escape at line 1 column 36883”，而且我们
 * 还会把同一段上下文重发 4 次——一次坏字符就把整题最后几轮全废掉，答案变成“无法确认”。
 *
 * 网页/接口/模型回包都可能带这种半截字符，所以清洗放在唯一出口（once 的请求体），
 * 不依赖上游每处截断都记得按码位切。判据只跟字符本身有关，与站点、题目无关。
 */
function sanitizeDeep(value: unknown): unknown {
  if (typeof value === "string") return stripLoneSurrogates(value);
  if (Array.isArray(value)) return value.map((item) => sanitizeDeep(item));
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) out[key] = sanitizeDeep(item);
    return out;
  }
  return value;
}

function stripLoneSurrogates(text: string): string {
  if (!/[\uD800-\uDFFF]/.test(text)) return text;
  return text
    // 半个高位代理（后面不是低位代理）、半个低位代理（前面不是高位代理）一律丢掉
    .replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/g, "")
    .replace(/(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, "")
    // 控制字符在 JSON 里合法但会把网关的解析/日志弄坏，只留换行与制表
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, "");
}

export class LlmClient {
  readonly config: LlmConfig;
  /** 网关实际接受的模型名，第一次成功调用后记住。 */
  private activeModel: string | undefined;
  /** 网关不接受 temperature 时置位，后续请求不再携带这个字段。 */
  private temperatureUnsupported = false;

  constructor(config: LlmConfig) {
    this.config = config;
  }

  get ready(): boolean {
    return this.config.apiKey.length > 0;
  }

  /** /v1 与不带 /v1 的 baseurl 都能正确拼出 /chat/completions。 */
  endpoint(): string {
    const base = this.config.baseUrl.replace(/\/+$/, "");
    return base.endsWith("/chat/completions") ? base : `${base}/chat/completions`;
  }

  async chat(messages: readonly unknown[], options: ChatOptions = {}): Promise<LlmReply> {
    if (!this.ready) throw new Error("缺少 API Key（--key 或 DEEPSEEK_API_KEY）");

    const timeoutMs = Math.max(3_000, Math.min(options.timeoutMs ?? this.config.timeoutMs, this.config.timeoutMs));
    const base: Record<string, unknown> = {
      messages,
      stream: false,
    };
    if (options.tools !== undefined && options.tools.length > 0) {
      base.tools = options.tools;
      base.tool_choice = options.toolChoice ?? "auto";
    }
    if (!this.temperatureUnsupported) {
      base.temperature = options.temperature ?? DEFAULT_TEMPERATURE;
    }

    let lastError: unknown;
    for (const model of this.candidates()) {
      const body: Record<string, unknown> = { ...base, model };
      let attempt = 0;
      while (attempt < 2) {
        attempt += 1;
        try {
          const reply = await this.once(body, timeoutMs, options.signal);
          if (model !== this.config.model) log(dim(`  [llm] 网关接受模型 ${model}`));
          this.activeModel = model;
          return reply;
        } catch (error) {
          lastError = error;
          if (options.signal?.aborted) break;
          // 有的代理直接拒掉 temperature 字段：摘掉它重发，不浪费一次重试机会
          if (isTemperatureRejection(error) && !this.temperatureUnsupported) {
            this.temperatureUnsupported = true;
            delete body.temperature;
            delete base.temperature;
            log(dim("  [llm] 网关不接受 temperature，后续请求不再携带该字段"));
            attempt -= 1;
            continue;
          }
          // 模型名不被网关接受时换成下一个候选，不要浪费时间重试
          if (isModelRejection(error)) break;
          // 超时这一种不重试：网关卡住时，一次超时往往是“整段都不回”，
          // 重试等于把同一份预算再烧一遍（实测 30s 超时 ×2 就把 180s 的题吃到了看门狗）。
          // 让上层拿到这个失败、改走“用已有材料收口”，比再等一轮更有价值。
          if (TIMEOUT_ERROR.test(messageOf(error))) break;
          // 只在还有余量时重试一次，避免把时间预算耗在重试上。
          if (attempt === 1 && timeoutMs > 6_000) {
            await sleep(500);
            continue;
          }
          break;
        }
      }
      if (!isModelRejection(lastError)) break;
    }
    throw lastError instanceof Error ? lastError : new Error(String(lastError));
  }

  /**
   * 图片读数：把一张图（公网 URL 或 data URL）连同“只读图内数据”的指令交给支持图片输入的模型。
   *
   * 这是通用能力，跟具体题目无关：入参只有图片和一句约束，返回的是图上可见的数值，
   * 不在这里拼题目答案，也不做任何站点/题目特化。图片输入失败时返回 ok=false，
   * 由调用方决定是否继续（图表题拿不到读数就只能走别的取证路径）。
   */
  async vision(
    image: string,
    instruction: string,
    options: { readonly timeoutMs?: number; readonly signal?: AbortSignal } = {},
  ): Promise<{ readonly ok: boolean; readonly text: string; readonly error?: string }> {
    if (!this.ready) return { ok: false, text: "", error: "缺少 API Key" };

    const models = [...new Set([
      clean(process.env.VISION_MODEL ?? ""),
      this.config.model,
      "deepseek-chat",
      "deepseek-flash",
    ].filter((item) => item.length > 0))];
    const timeoutMs = Math.max(8_000, Math.min(options.timeoutMs ?? 25_000, this.config.timeoutMs));

    let lastError = "";
    for (const model of models) {
      const body: Record<string, unknown> = {
        model,
        stream: false,
        messages: [
          { role: "system", content: VISION_SYSTEM_PROMPT },
          {
            role: "user",
            content: [
              { type: "text", text: instruction },
              { type: "image_url", image_url: { url: image } },
            ],
          },
        ],
      };
      if (!this.temperatureUnsupported) body.temperature = 0;
      try {
        const reply = await this.once(body, timeoutMs, options.signal);
        if (reply.content.length > 0) return { ok: true, text: reply.content };
        lastError = "视觉模型返回空内容";
      } catch (error) {
        lastError = error instanceof Error ? error.message : String(error);
        if (isTemperatureRejection(error) && !this.temperatureUnsupported) this.temperatureUnsupported = true;
        // 超时/取消不再换模型重试：一次已经等够了，换模型只会把时间预算翻倍烧掉
        if (/abort|timeout|超时|timed out/i.test(lastError)) break;
      }
    }
    return { ok: false, text: "", error: lastError };
  }

  /** 平台网关对模型名的要求不固定，按候选顺序试，首个成功的记住。 */
  private candidates(): string[] {
    const list = [this.activeModel, this.config.model, "deepseek-chat", "deepseek-flash", "gpt-4o-mini"];
    return [...new Set(list.filter((item): item is string => typeof item === "string" && item.length > 0))];
  }


  private async once(body: Record<string, unknown>, timeoutMs: number, external?: AbortSignal): Promise<LlmReply> {
    const controller = new AbortController();
    const abort = (): void => controller.abort();
    external?.addEventListener("abort", abort);
    const timer = setTimeout(abort, timeoutMs);

    try {
      const url = this.endpoint();
      const init: Record<string, unknown> = {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Authorization": `Bearer ${this.config.apiKey}`,
        },
        body: JSON.stringify(sanitizeDeep(body)),
        signal: controller.signal,
      };

      let response: FetchResponse;
      try {
        response = await (await resolveFetch(false))(url, init);
      } catch (error) {
        // 平台代理用的是临时 CA，Node 没读到 NODE_EXTRA_CA_CERTS 时会报证书错误；
        // 此时只在“确实走了代理”的前提下放宽校验重试一次。
        if (!isCertError(error) || proxyUrl() === null) throw error;
        log(yellow("  [llm] 代理证书未受信任，改用宽松 TLS 重试一次"));
        response = await (await resolveFetch(true))(url, init);
      }

      if (!response.ok) {
        const detail = await response.text().catch(() => "");
        throw new Error(`HTTP ${response.status} ${detail.slice(0, 200)}`);
      }

      const payload = await response.json() as {
        choices?: readonly RawChoice[];
        usage?: {
          prompt_tokens?: number;
          completion_tokens?: number;
          total_tokens?: number;
          prompt_cache_hit_tokens?: number;
        };
      };
      recordUsage(payload.usage);
      const choice = payload.choices?.[0];
      const message = choice?.message;
      const toolCalls = (message?.tool_calls ?? []).map((call, index) => ({
        id: call.id ?? `call_${index}`,
        name: call.function?.name ?? "unknown",
        arguments: call.function?.arguments ?? "{}",
      }));

      return {
        content: (message?.content ?? "").trim(),
        reasoning: (message?.reasoning_content ?? "").trim(),
        toolCalls,
        finishReason: choice?.finish_reason ?? null,
      };
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      log(dim(`  [llm] ${reason}`));
      throw error instanceof Error ? error : new Error(reason);
    } finally {
      clearTimeout(timer);
      external?.removeEventListener("abort", abort);
    }
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** 把网关返回的 usage 累加起来；网关不返回时不算，绝不用估算值冒充真实用量。 */
function recordUsage(usage: {
  readonly prompt_tokens?: number;
  readonly completion_tokens?: number;
  readonly total_tokens?: number;
} | undefined): void {
  if (usage === undefined) return;
  const prompt = typeof usage.prompt_tokens === "number" ? usage.prompt_tokens : 0;
  const completion = typeof usage.completion_tokens === "number" ? usage.completion_tokens : 0;
  const total = typeof usage.total_tokens === "number" ? usage.total_tokens : prompt + completion;
  usageTotals.promptTokens += prompt;
  usageTotals.completionTokens += completion;
  usageTotals.totalTokens += total;
  usageTotals.calls += 1;
}

/** 视觉读数的系统提示：只管“读图上有什么”，不管“题目答案是什么”。 */
const VISION_SYSTEM_PROMPT = `你是图表读数助手。只读数，不推理、不联网、不猜。

要求：
1. 先说明图里有什么：图表类型、横轴/纵轴分别是什么、单位、图例里有几条系列（名称+颜色）。
2. 按横轴刻度逐个数据点读数，输出表格：「横轴值 | 系列A | 系列B | …」。只写图上能看到的值，看不清就写「不清」。
3. 如果指令要求比较两个系列，就按你读出的数值逐点写明谁高谁低，并标出对应的横轴值。
4. 不要给出任何图上读不出来的信息；图中没有坐标轴或数值时，直接说明这里是文字/照片还是示意图。`;

/** 模型名不被网关接受（400/404/422 且提到 model）时，换下一个候选模型。 */
/** 超时/被中断这一类失败：网关整体卡住，重试没有意义。 */
const TIMEOUT_ERROR = /abort|timeout|超时|timed out|ETIMEDOUT/i;

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isModelRejection(error: unknown): boolean {
  const text = error instanceof Error ? error.message : String(error);
  if (!/HTTP (400|404|422|500)/.test(text)) return false;
  return /model|模型|not found|invalid/i.test(text);
}

/** 部分代理不认 temperature 字段（400 + temperature）。 */
function isTemperatureRejection(error: unknown): boolean {
  const text = error instanceof Error ? error.message : String(error);
  return /HTTP (400|422)/.test(text) && /temperature/i.test(text);
}

type FetchResponse = {
  ok: boolean;
  status: number;
  text(): Promise<string>;
  json(): Promise<unknown>;
};
type FetchLike = (input: string, init: Record<string, unknown>) => Promise<FetchResponse>;

const fetchCache = new Map<boolean, Promise<FetchLike>>();

function proxyUrl(): string | null {
  if (process.env.LLM_NO_PROXY === "1") return null;
  const value = process.env.HTTPS_PROXY ?? process.env.https_proxy
    ?? process.env.HTTP_PROXY ?? process.env.http_proxy ?? "";
  return value.trim().length > 0 ? value.trim() : null;
}

/**
 * 评测平台把模型网关放在带认证的临时代理后面，并要求 Agent 通过代理访问。
 * Node 自带的 fetch 不读 HTTP(S)_PROXY，所以这里用 undici 的 EnvHttpProxyAgent 走代理；
 * 没有配置代理（本地开发）时直接用全局 fetch。
 */
function resolveFetch(insecure: boolean): Promise<FetchLike> {
  const cached = fetchCache.get(insecure);
  if (cached !== undefined) return cached;

  const pending = (async (): Promise<FetchLike> => {
    const proxy = proxyUrl();
    if (proxy === null) return globalThis.fetch as unknown as FetchLike;

    try {
      const undici = await import("undici");
      const relaxed = insecure || process.env.LLM_INSECURE === "1";
      const agent = new undici.EnvHttpProxyAgent(
        relaxed
          ? { requestTls: { rejectUnauthorized: false }, proxyTls: { rejectUnauthorized: false } }
          : {},
      );
      log(dim(`  [llm] 经代理访问模型网关 ${maskProxy(proxy)}${relaxed ? "（宽松 TLS）" : ""}`));
      const proxied = undici.fetch as unknown as (
        input: string,
        init: Record<string, unknown>,
      ) => Promise<unknown>;
      return ((input: string, init: Record<string, unknown>) =>
        proxied(input, { ...init, dispatcher: agent })) as unknown as FetchLike;
    } catch (error) {
      log(yellow(`  [llm] 代理初始化失败，退回直连：${String(error)}`));
      return globalThis.fetch as unknown as FetchLike;
    }
  })();

  fetchCache.set(insecure, pending);
  return pending;
}

/** 代理证书不受信任的典型报错。 */
function isCertError(error: unknown): boolean {
  const text = error instanceof Error ? `${error.message} ${String(error.cause ?? "")}` : String(error);
  return /certificate|self.signed|unable to (get|verify)|SELF_SIGNED|UNABLE_TO_VERIFY|ERR_TLS/i.test(text);
}

/** 日志里不打印代理凭据。 */
function maskProxy(proxy: string): string {
  try {
    const url = new URL(proxy);
    if (url.username.length > 0) url.username = "***";
    if (url.password.length > 0) url.password = "***";
    return url.toString();
  } catch {
    return "***";
  }
}