/**
 * DeepSeek Chat API 工具。
 */

import { fileURLToPath } from "node:url";
import { config } from "dotenv";
import * as cheerio from 'cheerio';

// 以模块位置为准加载项目根目录的 .env
config({
  path: fileURLToPath(new URL("../.env", import.meta.url)),
  quiet: true,
});

// ==========================================
// 【核心改动】：动态读取 Runner 传入的地址和 Key
// ==========================================
const DYNAMIC_BASE_URL = process.env.HB_BASE_URL || "https://api.deepseek.com";
const DYNAMIC_API_KEY = process.env.HB_API_KEY || process.env.DEEPSEEK_API_KEY;

// 智能拼接 URL
const CHAT_URL = DYNAMIC_BASE_URL.endsWith('/v1') 
    ? `${DYNAMIC_BASE_URL}/chat/completions` 
    : `${DYNAMIC_BASE_URL}/chat/completions`;

const DEEPSEEK_MODEL = "deepseek-flash";
const REQUEST_TIMEOUT_MS = 120_000;
const SYSTEM_PROMPT = "你是一个简洁、准确的中文助手。需要实时信息、新闻、价格、版本或可验证事实时，请使用联网搜索，并依据搜索结果回答；不确定时明确说明，不要编造事实。";

export type ChatJsonObject = Readonly<Record<string, unknown>>;

export interface ChatMessage {
  readonly role: "system" | "user" | "assistant";
  readonly content: string;
  readonly reasoning_content?: string;
  readonly server_tool_calls?: readonly ChatJsonObject[];
  readonly annotations?: readonly ChatJsonObject[];
}

export interface SearchSource {
  readonly url: string;
  readonly title: string;
  readonly snippet: string | null;
  readonly siteName: string | null;
  readonly publishedAt: string | null;
}

export interface Citation {
  readonly url: string;
  readonly title: string;
  readonly citedText: string | null;
  readonly startIndex: number | null;
  readonly endIndex: number | null;
}

export interface FailedSearch {
  readonly action: string;
  readonly code: string;
}

export interface WebSearchResult {
  readonly answer: string;
  readonly sources: readonly SearchSource[];
  readonly citations: readonly Citation[];
  readonly failedSearches: readonly FailedSearch[];
  readonly finishReason: string | null;
  readonly assistantMessage: ChatMessage;
}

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

export async function webSearch(query: string, history: ChatMessage[]): Promise<WebSearchResult> {
    // 获取平台注入的环境变量
    let baseUrl = process.env.HB_BASE_URL || "https://api.deepseek.com";
    const apiKey = process.env.HB_API_KEY || process.env.DEEPSEEK_API_KEY;
    
    // 规范化 URL，确保最后拼接 /chat/completions
    baseUrl = baseUrl.replace(/\/$/, ''); 
    if (!baseUrl.endsWith('/v1') && !baseUrl.endsWith('/v1/')) {
        // 有些代理平台的 URL 可能不需要 /v1，我们根据实际情况判断
        // 老师的文档里写了 /v1，所以我们先保留
    }
    const requestUrl = `${baseUrl}/chat/completions`;

    try {
        const response = await fetch(requestUrl, {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                "Authorization": `Bearer ${apiKey}`
            },
            body: JSON.stringify({
                model: "deepseek-flash", // 平台指定的模型
                messages: [
                    { role: "system", content: "你是一个智能助手。请直接回答用户问题。" },
                    ...history,
                    { role: "user", content: query }
                ],
                stream: false // 平台不希望流式输出
            }),
            signal: AbortSignal.timeout(20000) // 20秒超时，防止被平台强杀
        });

        if (!response.ok) {
            const errText = await response.text();
            throw new Error(`HTTP ${response.status}: ${errText}`);
        }

        const data: any = await response.json();
        const assistantMessage = data.choices[0].message;

        return {
            answer: assistantMessage.content || "无回答",
            sources: [],
            failedSearches: [],
            assistantMessage: assistantMessage,
            finishReason: data.choices[0].finish_reason,
            citations: []
        };

    } catch (error: any) {
        // 必须返回合法的结构，防止程序崩溃
        return {
            answer: `搜索遇到错误: ${error.message}`,
            sources: [],
            failedSearches: [{ action: "fetch", code: error.message }],
            assistantMessage: { role: 'assistant', content: error.message },
            citations: []
        };
    }
}

// ==========================================
// 补全的底层解析函数
// ==========================================

function createStreamState(): StreamState {
  return { content: "", reasoningContent: "", serverToolCalls: undefined, annotations: undefined, eventSources: [], eventFailures: [], finishReason: null, done: false };
}

async function consumeEventStream(body: NonNullable<Response["body"]>, state: StreamState): Promise<void> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let dataLines: string[] = [];

  const dispatch = (): void => {
    if (dataLines.length === 0) return;
    const data = dataLines.join("\n");
    dataLines = [];
    handleStreamData(data, state);
  };

  const processLine = (line: string): void => {
    if (line.length === 0) { dispatch(); return; }
    if (line.startsWith(":")) return;
    const colon = line.indexOf(":");
    const field = colon === -1 ? line : line.slice(0, colon);
    if (field !== "data") return;
    const value = colon === -1 ? "" : line.slice(colon + 1).replace(/^ /, "");
    dataLines.push(value);
  };

  const processBuffer = (flush: boolean): void => {
    while (!state.done) {
      const match = /\r\n|\r|\n/.exec(buffer);
      if (match === null) break;
      if (!flush && match[0] === "\r" && match.index === buffer.length - 1) break;
      const line = buffer.slice(0, match.index);
      buffer = buffer.slice(match.index + match[0].length);
      processLine(line);
    }
    if (flush && buffer.length > 0) { processLine(buffer); buffer = ""; }
  };

  try {
    while (!state.done) {
      const { value, done } = await reader.read();
      if (done) break;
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

function handleStreamData(data: string, state: StreamState): void {
  if (data === "[DONE]") { state.done = true; return; }
  try {
    const payload = JSON.parse(data);
    handleStreamPayload(payload, state);
  } catch (error) {
    throw new Error("API 返回了无法解析的流式 JSON。", { cause: error });
  }
}

function handleStreamPayload(payload: unknown, state: StreamState): void {
  if (!isRecord(payload) || payload.type === "error") return;
  const { choices } = payload;
  if (!Array.isArray(choices)) return;
  for (const choice of choices) {
    if (!isRecord(choice)) continue;
    if (typeof choice.finish_reason === "string") state.finishReason = choice.finish_reason;
    if (isRecord(choice.server_tool_event)) handleServerToolEvent(choice.server_tool_event, state);
    const { delta } = choice;
    if (!isRecord(delta)) continue;
    if (typeof delta.content === "string") state.content += delta.content;
    if (typeof delta.reasoning_content === "string") state.reasoningContent += delta.reasoning_content;
    if (Array.isArray(delta.server_tool_calls)) state.serverToolCalls = delta.server_tool_calls.filter(isRecord);
    if (Array.isArray(delta.annotations)) state.annotations = delta.annotations.filter(isRecord);
  }
}

function handleServerToolEvent(event: ChatJsonObject, state: StreamState): void {
  if (event.type !== "call_completed" || !isRecord(event.call)) return;
  state.eventSources.push(...readSearchSources(event.call.sources));
  if (event.call.status === "failed") state.eventFailures.push(readFailedSearch(event.call));
}

function collectSources(serverToolCalls: readonly ChatJsonObject[] | undefined, eventSources: readonly SearchSource[], annotations: readonly ChatJsonObject[] | undefined): SearchSource[] {
  const sources = new Map<string, SearchSource>();
  for (const source of eventSources) addSource(sources, source);
  if (serverToolCalls !== undefined) {
    for (const step of serverToolCalls) {
      const { calls } = step;
      if (!Array.isArray(calls)) continue;
      for (const call of calls) {
        if (isRecord(call)) for (const source of readSearchSources(call.sources)) addSource(sources, source);
      }
    }
  }
  for (const citation of readCitations(annotations)) {
    addSource(sources, { url: citation.url, title: citation.title, snippet: citation.citedText, siteName: null, publishedAt: null });
  }
  return [...sources.values()];
}

function collectFailedSearches(serverToolCalls: readonly ChatJsonObject[] | undefined, eventFailures: readonly FailedSearch[]): FailedSearch[] {
  const failures = new Map<string, FailedSearch>();
  for (const failure of eventFailures) failures.set(`${failure.action}\u0000${failure.code}`, failure);
  if (serverToolCalls !== undefined) {
    for (const step of serverToolCalls) {
      const { calls } = step;
      if (!Array.isArray(calls)) continue;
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

function readSearchSources(value: unknown): SearchSource[] {
  if (!Array.isArray(value)) return [];
  const sources: SearchSource[] = [];
  for (const item of value) {
    if (!isRecord(item) || typeof item.url !== "string" || item.url.length === 0) continue;
    const title = typeof item.title === "string" && item.title.length > 0 ? item.title : item.url;
    const snippet = typeof item.snippet === "string" && item.snippet.trim().length > 0 ? item.snippet.trim() : null;
    const siteName = typeof item.site_name === "string" && item.site_name.trim().length > 0 ? item.site_name.trim() : null;
    const publishedAt = typeof item.published_at === "string" ? item.published_at : typeof item.date === "string" ? item.date : null;
    sources.push({ url: item.url, title, snippet, siteName, publishedAt });
  }
  return sources;
}

function readCitations(value: readonly ChatJsonObject[] | undefined): Citation[] {
  if (value === undefined) return [];
  const citations: Citation[] = [];
  for (const item of value) {
    if (item.type !== "url_citation" || !isRecord(item.url_citation)) continue;
    const location = item.url_citation;
    if (typeof location.url !== "string" || location.url.length === 0) continue;
    citations.push({
      url: location.url,
      title: typeof location.title === "string" && location.title.length > 0 ? location.title : location.url,
      citedText: typeof location.cited_text === "string" && location.cited_text.trim().length > 0 ? location.cited_text.trim() : null,
      startIndex: typeof location.start_index === "number" ? location.start_index : null,
      endIndex: typeof location.end_index === "number" ? location.end_index : null,
    });
  }
  return citations;
}

function readFailedSearch(call: ChatJsonObject): FailedSearch {
  const error = isRecord(call.error) ? call.error : undefined;
  return {
    action: readActionLabel(call.action),
    code: error !== undefined && typeof error.code === "string" ? error.code : "unknown",
  };
}

function readActionLabel(action: unknown): string {
  if (!isRecord(action)) return "搜索";
  if (action.type === "search" && Array.isArray(action.queries)) {
    const queries = action.queries.filter((query): query is string => typeof query === "string");
    return queries.length > 0 ? `搜索 ${queries.join("、")}` : "搜索";
  }
  if (action.type === "open_page" && typeof action.url === "string") return `打开 ${action.url}`;
  return typeof action.type === "string" ? action.type : "搜索";
}

function addSource(sources: Map<string, SearchSource>, source: SearchSource): void {
  const existing = sources.get(source.url);
  if (existing === undefined) { sources.set(source.url, source); return; }
  sources.set(source.url, {
    url: existing.url,
    title: existing.title === existing.url ? source.title : existing.title,
    snippet: existing.snippet ?? source.snippet,
    siteName: existing.siteName ?? source.siteName,
    publishedAt: existing.publishedAt ?? source.publishedAt,
  });
}

function readApiErrorFromBody(rawBody: string): string | undefined {
  const trimmed = rawBody.trim();
  if (trimmed.length === 0) return undefined;
  try {
    const parsed = JSON.parse(trimmed);
    if (isRecord(parsed) && isRecord(parsed.error) && typeof parsed.error.message === "string") return parsed.error.message;
    return trimmed.slice(0, 300);
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return trimmed.slice(0, 300);
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// ==========================================
// Bing 搜索和总结函数
// ==========================================

export async function bingSearch(query: string): Promise<WebSearchResult> {
    try {
        const res = await fetch(`https://www.bing.com/search?q=${encodeURIComponent(query)}&setlang=zh-CN`, {
            headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36' }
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
            failedSearches: [] as any[],
            assistantMessage: { role: 'assistant', content: 'Bing 搜索完成' },
            finishReason: 'stop'
        } as any;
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
        const res = await fetch(CHAT_URL, {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                "Authorization": `Bearer ${DYNAMIC_API_KEY}`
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