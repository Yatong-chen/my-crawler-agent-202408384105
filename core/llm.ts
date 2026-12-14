/**
 * Chat Completions 客户端。
 *
 * 兼容两种运行方式：
 *   1. 本地开发：读 .env 里的 DEEPSEEK_API_KEY，默认走 https://api.deepseek.com；
 *   2. 判题平台：dsh 传入 --baseurl / --key，通过 HB_BASE_URL / HB_API_KEY 注入，
 *      模型名默认 deepseek-flash。
 */

import { dim, log } from "./log.ts";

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
  readonly toolCalls: readonly LlmToolCall[];
  readonly finishReason: string | null;
}

export interface ChatOptions {
  readonly tools?: readonly unknown[];
  readonly toolChoice?: "auto" | "none";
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
    readonly tool_calls?: readonly RawToolCall[];
  };
  readonly finish_reason?: string | null;
}

export class LlmClient {
  readonly config: LlmConfig;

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
    if (!this.ready) throw new Error("缺少 API Key（DEEPSEEK_API_KEY 或 --key）");

    const timeoutMs = Math.max(3_000, Math.min(options.timeoutMs ?? this.config.timeoutMs, this.config.timeoutMs));
    const body: Record<string, unknown> = {
      model: this.config.model,
      messages,
      stream: false,
      temperature: options.temperature ?? 0.2,
    };
    if (options.tools !== undefined && options.tools.length > 0) {
      body.tools = options.tools;
      body.tool_choice = options.toolChoice ?? "auto";
    }

    let lastError: unknown;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        return await this.once(body, timeoutMs, options.signal);
      } catch (error) {
        lastError = error;
        if (options.signal?.aborted) break;
        // 只在还有余量时重试一次，避免把时间预算耗在重试上。
        if (attempt === 0 && timeoutMs > 6_000) {
          await sleep(500);
          continue;
        }
        break;
      }
    }
    throw lastError instanceof Error ? lastError : new Error(String(lastError));
  }

  private async once(body: Record<string, unknown>, timeoutMs: number, external?: AbortSignal): Promise<LlmReply> {
    const controller = new AbortController();
    const abort = (): void => controller.abort();
    external?.addEventListener("abort", abort);
    const timer = setTimeout(abort, timeoutMs);

    try {
      const response = await fetch(this.endpoint(), {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Authorization": `Bearer ${this.config.apiKey}`,
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      });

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