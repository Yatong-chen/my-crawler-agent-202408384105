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

export class LlmClient {
  readonly config: LlmConfig;
  /** 网关实际接受的模型名，第一次成功调用后记住。 */
  private activeModel: string | undefined;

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
      temperature: options.temperature ?? 0.2,
    };
    if (options.tools !== undefined && options.tools.length > 0) {
      base.tools = options.tools;
      base.tool_choice = options.toolChoice ?? "auto";
    }

    let lastError: unknown;
    for (const model of this.candidates()) {
      const body = { ...base, model };
      for (let attempt = 0; attempt < 2; attempt += 1) {
        try {
          const reply = await this.once(body, timeoutMs, options.signal);
          if (model !== this.config.model) log(dim(`  [llm] 网关接受模型 ${model}`));
          this.activeModel = model;
          return reply;
        } catch (error) {
          lastError = error;
          if (options.signal?.aborted) break;
          // 模型名不被网关接受时换成下一个候选，不要浪费时间重试
          if (isModelRejection(error)) break;
          // 只在还有余量时重试一次，避免把时间预算耗在重试上。
          if (attempt === 0 && timeoutMs > 6_000) {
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
        body: JSON.stringify(body),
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

      const payload = await response.json() as { choices?: readonly RawChoice[] };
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

/** 模型名不被网关接受（400/404/422 且提到 model）时，换下一个候选模型。 */
function isModelRejection(error: unknown): boolean {
  const text = error instanceof Error ? error.message : String(error);
  if (!/HTTP (400|404|422|500)/.test(text)) return false;
  return /model|模型|not found|invalid/i.test(text);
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