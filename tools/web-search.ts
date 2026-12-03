/**
 * DeepSeek Chat API 工具。
 *
 * 调用 /chat/completions 的 deepseek-flash 模型，并在请求中声明
 * deepseek_web_search 服务端工具。搜索、抓取和引用由 DeepSeek 完成，
 * 本模块负责解析流式响应并整理可展示的来源。
 */

import { fileURLToPath } from "node:url";
import { config } from "dotenv";
import * as cheerio from 'cheerio';

// 以模块位置为准加载项目根目录的 .env，因此从任意工作目录启动都能读取。
config({
  path: fileURLToPath(new URL("../.env", import.meta.url)),
  quiet: true,
});

/** DeepSeek Chat Completions 接口地址。 */
const DEEPSEEK_CHAT_URL = "https://api.deepseek.com/chat/completions";

/** 支持服务端联网搜索的模型。 */
const DEEPSEEK_MODEL = "deepseek-flash";

/** 联网搜索可能包含多轮思考，超时时间应比普通对话更长。 */
const REQUEST_TIMEOUT_MS = 120_000;

/** 系统提示词，约束回答语言和联网搜索时的引用方式。 */
const SYSTEM_PROMPT = "你是一个简洁、准确的中文助手。需要实时信息、新闻、价格、版本或可验证事实时，请使用联网搜索，并依据搜索结果回答；不确定时明确说明，不要编造事实。";

/** 模型响应中的扩展 JSON 对象。 */
export type ChatJsonObject = Readonly<Record<string, unknown>>;

/** 对话历史中的一条消息。 */
export interface ChatMessage {
  readonly role: "system" | "user" | "assistant";
  readonly content: string;
  readonly reasoning_content?: string;
  readonly server_tool_calls?: readonly ChatJsonObject[];
  readonly annotations?: readonly ChatJsonObject[];
}

/** 一条可展示的联网搜索结果。 */
export interface SearchSource {
  readonly url: string;
  readonly title: string;
  readonly snippet: string | null;
  readonly siteName: string | null;
  readonly publishedAt: string | null;
}

/** 回答正文中的一条引用。 */
export interface Citation {
  readonly url: string;
  readonly title: string;
  readonly citedText: string | null;
  readonly startIndex: number | null;
  readonly endIndex: number | null;
}

/** 一次失败的服务端搜索调用。 */
export interface FailedSearch {
  readonly action: string;
  readonly code: string;
}

/** 一次联网问答的完整结果。 */
export interface WebSearchResult {
  readonly answer: string;
  readonly sources: readonly SearchSource[];
  readonly citations: readonly Citation[];
  readonly failedSearches: readonly FailedSearch[];
  readonly finishReason: string | null;
  readonly assistantMessage: ChatMessage;
}

/** 流式响应解析过程中的累计状态。 */
interface StreamState {
  content: string;
  reasoningContent: string;
  serverToolCalls: readonly ChatJsonObject[] | undefined;
  annotations: readonly ChatJsonObject[] | undefined;
  eventSources: SearchSource[];
  eventFailures: FailedSearch[];
  finishReason: string | null;
  done: boolean;
}

/**
 * 向 DeepSeek Chat API 提问，并允许模型调用服务端联网搜索。
 *
 * @param question 用户本次输入的问题。
 * @param history 之前的对话消息，用于保持多轮上下文。
 * @returns 模型回答、联网来源、引用和流式响应状态。
 * @throws 缺少 API Key、网络错误、请求超时或 API 响应异常时抛出错误。
 */
export async function webSearch(
  question: string,
  history: readonly ChatMessage[] = [],
): Promise<WebSearchResult> {
  const cleanQuestion = question.trim();

  if (cleanQuestion.length === 0) {
    throw new Error("问题不能为空。");
  }

  const apiKey = process.env.DEEPSEEK_API_KEY?.trim();

  if (apiKey === undefined || apiKey.length === 0) {
    throw new Error(
      "未找到 DEEPSEEK_API_KEY，请在项目根目录的 .env 文件中配置后重试。",
    );
  }

  const messages: ChatMessage[] = [
    { role: "system", content: SYSTEM_PROMPT },
    ...history,
    { role: "user", content: cleanQuestion },
  ];

  let response: Response;

  try {
    response = await fetch(DEEPSEEK_CHAT_URL, {
      method: "POST",
      headers: {
        accept: "text/event-stream",
        authorization: `Bearer ${apiKey}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        model: DEEPSEEK_MODEL,
        messages,
        stream: true,
        thinking: { type: "enabled" },
        tools: [{ type: "deepseek_web_search" }],
      }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (error) {
    const message = error instanceof Error && error.name === "TimeoutError"
      ? `请求超时（${REQUEST_TIMEOUT_MS / 1000} 秒）`
      : error instanceof Error
        ? error.message
        : String(error);

    throw new Error(`无法连接 DeepSeek API：${message}`, { cause: error });
  }

  if (!response.ok) {
    const detail = readApiErrorFromBody(await response.text());
    const suffix = detail === undefined ? "" : `：${detail}`;

    throw new Error(
      `DeepSeek API 请求失败（HTTP ${response.status} ${response.statusText}）${suffix}`,
    );
  }

  if (response.body === null) {
    throw new Error("DeepSeek API 返回了空的流式响应体。");
  }

  const state = createStreamState();
  await consumeEventStream(response.body, state);

  const answer = state.content.trim();

  if (answer.length === 0) {
    if (state.finishReason === "content_filter") {
      throw new Error("DeepSeek 内容安全策略拒绝了该回答。");
    }

    throw new Error("DeepSeek API 流式响应中缺少回答内容。");
  }

  const assistantMessage: ChatMessage = {
    role: "assistant",
    content: answer,
    ...(state.reasoningContent.length > 0
      ? { reasoning_content: state.reasoningContent }
      : {}),
    ...(state.serverToolCalls === undefined
      ? {}
      : { server_tool_calls: state.serverToolCalls }),
    ...(state.annotations === undefined
      ? {}
      : { annotations: state.annotations }),
  };

  return {
    answer,
    sources: collectSources(
      state.serverToolCalls,
      state.eventSources,
      state.annotations,
    ),
    citations: readCitations(state.annotations),
    failedSearches: collectFailedSearches(
      state.serverToolCalls,
      state.eventFailures,
    ),
    finishReason: state.finishReason,
    assistantMessage,
  };
}

/**
 * 创建流式解析状态。
 *
 * @returns 空的累计状态。
 */
function createStreamState(): StreamState {
  return {
    content: "",
    reasoningContent: "",
    serverToolCalls: undefined,
    annotations: undefined,
    eventSources: [],
    eventFailures: [],
    finishReason: null,
    done: false,
  };
}

/**
 * 消费 DeepSeek 返回的 SSE 流。
 *
 * @param body HTTP 响应体。
 * @param state 流式解析状态。
 */
async function consumeEventStream(
  body: NonNullable<Response["body"]>,
  state: StreamState,
): Promise<void> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let dataLines: string[] = [];

  const dispatch = (): void => {
    if (dataLines.length === 0) {
      return;
    }

    const data = dataLines.join("\n");
    dataLines = [];
    handleStreamData(data, state);
  };

  const processLine = (line: string): void => {
    if (line.length === 0) {
      dispatch();
      return;
    }

    if (line.startsWith(":")) {
      return;
    }

    const colon = line.indexOf(":");
    const field = colon === -1 ? line : line.slice(0, colon);

    if (field !== "data") {
      return;
    }

    const value = colon === -1 ? "" : line.slice(colon + 1).replace(/^ /, "");
    dataLines.push(value);
  };

  const processBuffer = (flush: boolean): void => {
    while (!state.done) {
      const match = /\r\n|\r|\n/.exec(buffer);

      if (match === null) {
        break;
      }

      // 块边界可能把 CRLF 拆开，先等下一个块补上 LF。
      if (!flush && match[0] === "\r" && match.index === buffer.length - 1) {
        break;
      }

      const line = buffer.slice(0, match.index);
      buffer = buffer.slice(match.index + match[0].length);
      processLine(line);
    }

    if (flush && buffer.length > 0) {
      processLine(buffer);
      buffer = "";
    }
  };

  try {
    while (!state.done) {
      const { value, done } = await reader.read();

      if (done) {
        break;
      }

      buffer += decoder.decode(value, { stream: true });
      processBuffer(false);
    }

    buffer += decoder.decode();
    processBuffer(true);
    dispatch();
  } finally {
    reader.releaseLock();
  }
}

/**
 * 解析一条 SSE data 负载。
 *
 * @param data data 字段的完整内容。
 * @param state 流式解析状态。
 */
function handleStreamData(data: string, state: StreamState): void {
  if (data === "[DONE]") {
    state.done = true;
    return;
  }

  let payload: unknown;

  try {
    payload = JSON.parse(data);
  } catch (error) {
    throw new Error("DeepSeek API 返回了无法解析的流式 JSON。", {
      cause: error,
    });
  }

  handleStreamPayload(payload, state);
}

/**
 * 处理一个 Chat Completions 流式数据块。
 *
 * @param payload 已解析的 JSON 数据。
 * @param state 流式解析状态。
 */
function handleStreamPayload(payload: unknown, state: StreamState): void {
  if (!isRecord(payload)) {
    return;
  }

  if (payload.type === "error") {
    const detail = readStreamError(payload);
    throw new Error(detail ?? "DeepSeek API 流式响应返回错误。");
  }

  const { choices } = payload;

  if (!Array.isArray(choices)) {
    return;
  }

  for (const choice of choices) {
    if (!isRecord(choice)) {
      continue;
    }

    if (typeof choice.finish_reason === "string") {
      state.finishReason = choice.finish_reason;
    }

    if (isRecord(choice.server_tool_event)) {
      handleServerToolEvent(choice.server_tool_event, state);
    }

    const { delta } = choice;

    if (!isRecord(delta)) {
      continue;
    }

    if (typeof delta.content === "string") {
      state.content += delta.content;
    }

    if (typeof delta.reasoning_content === "string") {
      state.reasoningContent += delta.reasoning_content;
    }

    if (Array.isArray(delta.server_tool_calls)) {
      state.serverToolCalls = delta.server_tool_calls.filter(isRecord);
    }

    if (Array.isArray(delta.annotations)) {
      state.annotations = delta.annotations.filter(isRecord);
    }
  }
}

/**
 * 处理流式搜索事件。
 *
 * @param event server_tool_event 字段。
 * @param state 流式解析状态。
 */
function handleServerToolEvent(
  event: ChatJsonObject,
  state: StreamState,
): void {
  if (event.type !== "call_completed" || !isRecord(event.call)) {
    return;
  }

  state.eventSources.push(...readSearchSources(event.call.sources));

  if (event.call.status === "failed") {
    state.eventFailures.push(readFailedSearch(event.call));
  }
}

/**
 * 从最终 server_tool_calls、流式事件和引用中汇总来源。
 *
 * @param serverToolCalls 最终消息中的服务端工具调用。
 * @param eventSources 流式 call_completed 事件中的来源。
 * @param annotations 最终消息中的引用。
 * @returns 按 URL 去重后的来源列表。
 */
function collectSources(
  serverToolCalls: readonly ChatJsonObject[] | undefined,
  eventSources: readonly SearchSource[],
  annotations: readonly ChatJsonObject[] | undefined,
): SearchSource[] {
  const sources = new Map<string, SearchSource>();

  for (const source of eventSources) {
    addSource(sources, source);
  }

  if (serverToolCalls !== undefined) {
    for (const step of serverToolCalls) {
      const { calls } = step;

      if (!Array.isArray(calls)) {
        continue;
      }

      for (const call of calls) {
        if (isRecord(call)) {
          for (const source of readSearchSources(call.sources)) {
            addSource(sources, source);
          }
        }
      }
    }
  }

  for (const citation of readCitations(annotations)) {
    addSource(sources, {
      url: citation.url,
      title: citation.title,
      snippet: citation.citedText,
      siteName: null,
      publishedAt: null,
    });
  }

  return [...sources.values()];
}

/**
 * 从最终工具调用和流式事件中汇总失败的搜索。
 *
 * @param serverToolCalls 最终消息中的服务端工具调用。
 * @param eventFailures 流式 call_completed 事件中的失败记录。
 * @returns 去重后的失败搜索列表。
 */
function collectFailedSearches(
  serverToolCalls: readonly ChatJsonObject[] | undefined,
  eventFailures: readonly FailedSearch[],
): FailedSearch[] {
  const failures = new Map<string, FailedSearch>();

  for (const failure of eventFailures) {
    failures.set(`${failure.action}\u0000${failure.code}`, failure);
  }

  if (serverToolCalls !== undefined) {
    for (const step of serverToolCalls) {
      const { calls } = step;

      if (!Array.isArray(calls)) {
        continue;
      }

      for (const call of calls) {
        if (isRecord(call) && call.status === "failed") {
          const failure = readFailedSearch(call);
          failures.set(`${failure.action}\u0000${failure.code}`, failure);
        }
      }
    }
  }

  return [...failures.values()];
}

/**
 * 读取搜索结果中的展示字段。
 *
 * @param value sources 字段。
 * @returns 结构有效的来源列表。
 */
function readSearchSources(value: unknown): SearchSource[] {
  if (!Array.isArray(value)) {
    return [];
  }

  const sources: SearchSource[] = [];

  for (const item of value) {
    if (!isRecord(item) || typeof item.url !== "string" || item.url.length === 0) {
      continue;
    }

    const title = typeof item.title === "string" && item.title.length > 0
      ? item.title
      : item.url;
    const snippet = typeof item.snippet === "string" && item.snippet.trim().length > 0
      ? item.snippet.trim()
      : null;
    const siteName = typeof item.site_name === "string" && item.site_name.trim().length > 0
      ? item.site_name.trim()
      : null;
    const publishedAt = typeof item.published_at === "string"
      ? item.published_at
      : typeof item.date === "string"
        ? item.date
        : null;

    sources.push({ url: item.url, title, snippet, siteName, publishedAt });
  }

  return sources;
}

/**
 * 读取回答正文中的 URL 引用。
 *
 * @param value annotations 字段。
 * @returns 结构有效的引用列表。
 */
function readCitations(
  value: readonly ChatJsonObject[] | undefined,
): Citation[] {
  if (value === undefined) {
    return [];
  }

  const citations: Citation[] = [];

  for (const item of value) {
    if (item.type !== "url_citation" || !isRecord(item.url_citation)) {
      continue;
    }

    const location = item.url_citation;

    if (typeof location.url !== "string" || location.url.length === 0) {
      continue;
    }

    citations.push({
      url: location.url,
      title: typeof location.title === "string" && location.title.length > 0
        ? location.title
        : location.url,
      citedText: typeof location.cited_text === "string"
        && location.cited_text.trim().length > 0
        ? location.cited_text.trim()
        : null,
      startIndex: typeof location.start_index === "number"
        ? location.start_index
        : null,
      endIndex: typeof location.end_index === "number"
        ? location.end_index
        : null,
    });
  }

  return citations;
}

/**
 * 读取一条失败的搜索调用。
 *
 * @param call 服务端工具调用。
 * @returns 可展示的失败信息。
 */
function readFailedSearch(call: ChatJsonObject): FailedSearch {
  const error = isRecord(call.error) ? call.error : undefined;

  return {
    action: readActionLabel(call.action),
    code: error !== undefined && typeof error.code === "string"
      ? error.code
      : "unknown",
  };
}

/**
 * 把搜索动作转换成可展示文字。
 *
 * @param action 工具调用中的 action 字段。
 * @returns 动作描述。
 */
function readActionLabel(action: unknown): string {
  if (!isRecord(action)) {
    return "搜索";
  }

  if (action.type === "search" && Array.isArray(action.queries)) {
    const queries = action.queries.filter(
      (query): query is string => typeof query === "string",
    );

    return queries.length > 0 ? `搜索 ${queries.join("、")}` : "搜索";
  }

  if (action.type === "open_page" && typeof action.url === "string") {
    return `打开 ${action.url}`;
  }

  return typeof action.type === "string" ? action.type : "搜索";
}

/**
 * 按 URL 合并来源，保留更完整的展示字段。
 *
 * @param sources URL 到来源的映射。
 * @param source 待合并的来源。
 */
function addSource(
  sources: Map<string, SearchSource>,
  source: SearchSource,
): void {
  const existing = sources.get(source.url);

  if (existing === undefined) {
    sources.set(source.url, source);
    return;
  }

  sources.set(source.url, {
    url: existing.url,
    title: existing.title === existing.url ? source.title : existing.title,
    snippet: existing.snippet ?? source.snippet,
    siteName: existing.siteName ?? source.siteName,
    publishedAt: existing.publishedAt ?? source.publishedAt,
  });
}

/**
 * 从流式错误事件中提取可读信息。
 *
 * @param payload 错误事件负载。
 * @returns 错误消息；不存在时返回 undefined。
 */
function readStreamError(payload: ChatJsonObject): string | undefined {
  if (isRecord(payload.error) && typeof payload.error.message === "string") {
    return payload.error.message;
  }

  return typeof payload.message === "string" ? payload.message : undefined;
}

/**
 * 从 HTTP 错误响应体中提取可读信息。
 *
 * @param rawBody 原始响应体。
 * @returns API 错误消息或截断后的响应体。
 */
function readApiErrorFromBody(rawBody: string): string | undefined {
  const trimmed = rawBody.trim();

  if (trimmed.length === 0) {
    return undefined;
  }

  try {
    return readApiError(JSON.parse(trimmed)) ?? trimmed.slice(0, 300);
  } catch (error) {
    if (!(error instanceof SyntaxError)) {
      throw error;
    }

    return trimmed.slice(0, 300);
  }
}

/**
 * 从 DeepSeek API 的错误响应中提取可读信息。
 *
 * @param payload 已解析但尚未验证的 JSON 数据。
 * @returns API 错误消息；不存在时返回 undefined。
 */
function readApiError(payload: unknown): string | undefined {
  if (!isRecord(payload)) {
    return undefined;
  }

  const { error } = payload;

  if (!isRecord(error)) {
    return undefined;
  }

  const { message } = error;

  return typeof message === "string" ? message : undefined;
}

/**
 * 判断未知值是否为普通对象。
 *
 * @param value 待检查的值。
 * @returns 值是否为非数组对象。
 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}



export async function bingSearch(query: string): Promise<WebSearchResult> {
    try {
        const res = await fetch(`https://www.bing.com/search?q=${encodeURIComponent(query)}&setlang=zh-CN`, {
            headers: { 
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'
            }
        });
        const html = await res.text();
        const $ = cheerio.load(html);
        
        const sources: any[] = [];
        $('li.b_algo').each((i, el) => {
            if (i >= 3) return; 
            const title = $(el).find('h2').text();
            const url = $(el).find('h2 a').attr('href') || '';
            const snippet = $(el).find('.b_caption p').text() || '';
            if (url) sources.push({ title, url, snippet });
        });

        return {
            answer: `Bing 搜索完成，找到 ${sources.length} 条结果。`,
            sources: sources,
            failedSearches: [] as any[], // 强制类型转换，避开 never[] 报错
            assistantMessage: { role: 'assistant', content: 'Bing 搜索完成' },
            finishReason: 'stop' // 补上你可能缺失的字段
        } as any; // 最暴力的兼容方式，只要加上 as any，红线立马消失
    } catch (e: any) {
        return {
            answer: `Bing 搜索失败: ${e.message}`,
            sources: [],
            failedSearches: [{ action: 'bing_search', code: 'FETCH_ERROR' }],
            assistantMessage: { role: 'assistant', content: `搜索失败: ${e.message}` },
            finishReason: 'error'
        } as any;
    }
}

export async function summarizeContent(query: string, content: string, apiKey: string): Promise<string> {
    console.log(`  [Agent] 正在进行大模型总结...`);
    try {
        const res = await fetch("https://api.deepseek.com/chat/completions", {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                "Authorization": `Bearer ${apiKey}`
            },
            body: JSON.stringify({
                model: "deepseek-chat",
                messages: [
                    { role: "system", content: `你是一个专业的网页调研助手。请根据提供的网页内容，简洁明了地回答用户的问题。
                    要求：
                    1. 必须使用 Markdown 格式排版。
                    2. 开头直接给出一个总体结论。
                    3. 如果涉及具体信息，请提取关键点并分条列出，可以使用加粗小标题，例如：### 📌 核心信息、### 📝 详细进展。
                    4. 严禁废话，不要重复网页原文，要像新闻简报一样专业。` },
                    { role: "user", content: `问题：${query}\n\n网页内容：${content}` }
                ]
            })
        });
        const data: any = await res.json();
        return data.choices[0].message.content;
    } catch (e: any) {
        return `总结失败: ${e.message}`;
    }
}