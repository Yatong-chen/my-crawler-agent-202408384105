/**
 * MinimalAgent —— 课程要求的「最小形态 Agent」。
 *
 * 只做三件事：
 *   1. 注册工具：name + JSON Schema + handler，全部放在一个 Map 里；
 *   2. 调模型：把对话 + 工具清单交给 Chat Completions；
 *   3. 执行工具：模型返回 tool_calls 就并行执行，把结果回灌，让模型继续判断，
 *      直到给出最终回答，或到达步数上限 / 时间预算。
 *
 * 判题链路上额外做一件事：进循环前先跑一次 web_search（预检索），
 * 保证「搜索 + 抓取」这条爬虫链路一定被执行到，不依赖模型是否主动调用工具。
 */

import { dim, log, logTool, yellow } from "./log.ts";
import type { LlmClient, LlmToolCall } from "./llm.ts";
import type { TraceRecorder } from "./trace.ts";
import type { AgentRunResult, Citation, ToolContext, ToolDefinition, ToolOutcome } from "./types.ts";

const DEFAULT_MAX_STEPS = 4;
const DEFAULT_BUDGET_MS = 45_000;
const MAX_TOOL_RESULT_CHARS = 4_000;
const MIN_STEP_MS = 4_000;

const DEFAULT_SYSTEM_PROMPT = `你是一个中文联网研究助手，回答必须建立在工具返回的真实网页材料上。

工作方式：
- 系统已自动完成一次检索，候选来源放在【系统预检索结果】里。信息足够就直接作答；不够再调用 web_search 换关键词，或用 web_fetch 打开具体页面核对细节。
- 涉及数字、日期、人名、机构等可核查事实时，以材料原文为准，禁止凭记忆编造。
- 材料明显跑题时（例如问数学猜想却匹配到同名软件、影视、商品），不要拿它凑答案：先换关键词（加引号、加英文原名、加“新闻/公告”）重新 web_search，仍找不到再说“未检索到可靠来源”。
- 材料里确实没有的，直接说“未检索到可靠来源”，并说明查过什么。

输出格式：
1. 第一行给出直接结论（一句话，包含关键数字或事实）。
2. 之后用 2-4 条要点写依据，每条末尾用 [1] [2] 标注来源序号。
3. 全文中文，不要复述问题，不要输出思考过程。`;

export interface AgentOptions {
  /** 整次运行的墙钟预算（毫秒）。 */
  readonly budgetMs?: number;
  /** 最多几轮模型调用。 */
  readonly maxSteps?: number;
  readonly systemPrompt?: string;
  /** 是否在进循环前先做一次检索（默认开）。 */
  readonly prefetch?: boolean;
  readonly prefetchLimit?: number;
  /** 预抓取几篇正文，0 表示关闭。 */
  readonly prefetchFetch?: number;
  /** 多轮对话历史。 */
  readonly history?: readonly { readonly role: "user" | "assistant"; readonly content: string }[];
}

interface ToolExecution {
  readonly id: string;
  readonly text: string;
  readonly citations: readonly Citation[];
}

export class MinimalAgent {
  private readonly tools = new Map<string, ToolDefinition>();

  constructor(
    private readonly llm: LlmClient,
    private readonly trace: TraceRecorder | null = null,
  ) {}

  /** 插件式注册：新增一个工具只需要实现 ToolDefinition。 */
  registerTool(tool: ToolDefinition): this {
    this.tools.set(tool.name, tool);
    return this;
  }

  get toolNames(): string[] {
    return [...this.tools.keys()];
  }

  async run(query: string, options: AgentOptions = {}): Promise<AgentRunResult> {
    const budgetMs = options.budgetMs ?? DEFAULT_BUDGET_MS;
    const maxSteps = options.maxSteps ?? DEFAULT_MAX_STEPS;
    const deadline = Date.now() + budgetMs;
    const startedAt = Date.now();

    const notes: string[] = [];
    const citations: Citation[] = [];
    let toolCalls = 0;
    let steps = 0;
    let answer = "";
    let tracedAnswer = "";

    const recordAssistant = (text: string): void => {
      tracedAnswer = text;
      this.trace?.assistant(text);
    };

    const systemPrompt = options.systemPrompt ?? DEFAULT_SYSTEM_PROMPT;
    const conversation: Record<string, unknown>[] = [
      { role: "system", content: systemPrompt },
    ];
    this.trace?.system(systemPrompt);
    this.trace?.user(query);
    this.trace?.beginTurn(1);

    // ---- 预检索：保证爬虫链路一定被执行 ----
    if (options.prefetch !== false) {
      const search = this.tools.get("web_search");
      if (search !== undefined) {
        const outcome = await this.invoke(
          search,
          { query, limit: options.prefetchLimit ?? 8 },
          deadline,
          notes,
        );
        toolCalls += 1;
        if (outcome !== null) {
          citations.push(...(outcome.citations ?? []));
          conversation.push({
            role: "system",
            content: `【系统预检索结果】web_search 已返回以下候选来源，可直接使用；信息不足时再调用工具补充。\n\n${outcome.text}`,
          });
          notes.push(`预检索命中 ${outcome.citations?.length ?? 0} 条来源`);
        }

        // 预抓取：保证 web_fetch 也一定被执行，并把真实正文放进上下文
        const fetch = this.tools.get("web_fetch");
        const targets = pickFetchTargets(citations, options.prefetchFetch ?? 3);
        if (fetch !== undefined && targets.length > 0) {
          const pages = await Promise.all(
            targets.map((url) => this.invoke(fetch, { url, maxChars: 1_800 }, deadline, notes)),
          );
          toolCalls += pages.length;
          const evidence: string[] = [];
          pages.forEach((page, index) => {
            if (page === null) return;
            citations.push(...(page.citations ?? []));
            const source = page.citations?.[0];
            const label = source === undefined ? targets[index] : `${source.title}｜${source.siteName ?? hostOfUrl(source.url)}`;
            evidence.push(`【网页 ${index + 1}】${label}\n${page.text.slice(0, 2_400)}`);
          });
          if (evidence.length > 0) {
            conversation.push({
              role: "system",
              content: `【系统预抓取正文】以下正文由 web_fetch 自动抓取，优先据此回答；需要更多细节再调用工具。\n\n${evidence.join("\n\n")}`,
            });
            notes.push(`预抓取 ${evidence.length} 篇正文`);
          }
        }
      }
    }

    for (const turn of options.history ?? []) {
      conversation.push({ role: turn.role, content: turn.content });
    }
    conversation.push({ role: "user", content: query });

    // ---- 模型 ⇄ 工具循环 ----
    while (steps < maxSteps) {
      const remaining = deadline - Date.now();
      if (remaining < MIN_STEP_MS) {
        notes.push(`剩余预算 ${remaining}ms，停止工具调用`);
        break;
      }
      steps += 1;
      this.trace?.beginTurn(steps);

      let reply;
      try {
        reply = await this.llm.chat(conversation, {
          tools: this.specs(),
          timeoutMs: Math.min(remaining - 500, 30_000),
        });
      } catch (error) {
        notes.push(`第 ${steps} 轮模型调用失败：${describe(error)}`);
        break;
      }
      this.trace?.assistant(reply.content ?? "");
      if ((reply.content ?? "").length > 0) tracedAnswer = reply.content;

      if (reply.toolCalls.length === 0) {
        answer = reply.content;
        break;
      }

      conversation.push({
        role: "assistant",
        content: reply.content,
        tool_calls: reply.toolCalls.map((call) => ({
          id: call.id,
          type: "function",
          function: { name: call.name, arguments: call.arguments },
        })),
      });

      const executions = await Promise.all(
        reply.toolCalls.map((call) => this.execute(call, deadline, notes)),
      );
      for (const execution of executions) {
        toolCalls += 1;
        conversation.push({ role: "tool", tool_call_id: execution.id, content: execution.text });
        citations.push(...execution.citations);
      }
    }

    // ---- 兜底：还有预算就逼模型给最终答案 ----
    if (answer.trim().length === 0) {
      const remaining = deadline - Date.now();
      if (remaining > 3_000) {
        try {
          const reply = await this.llm.chat(
            [...conversation, { role: "user", content: "请基于上面的材料直接给出最终答案，不要再调用工具。" }],
            { timeoutMs: Math.min(remaining - 500, 25_000) },
          );
          answer = reply.content;
          recordAssistant(answer);
        } catch (error) {
          notes.push(`兜底作答失败：${describe(error)}`);
        }
      }
    }

    if (answer.trim().length === 0) {
      answer = this.fallbackAnswer(citations, notes);
      notes.push("使用本地兜底答案");
      if (tracedAnswer !== answer) recordAssistant(answer);
    }

    const elapsedMs = Date.now() - startedAt;
    const unique = dedupeCitations(citations);
    return { answer: answer.trim(), citations: unique, steps, toolCalls, elapsedMs, notes };
  }

  /** 转成 OpenAI function calling 的 tools 描述。 */
  private specs(): unknown[] {
    return [...this.tools.values()].map((tool) => ({
      type: "function",
      function: { name: tool.name, description: tool.description, parameters: tool.parameters },
    }));
  }

  private async execute(
    call: LlmToolCall,
    deadline: number,
    notes: string[],
  ): Promise<ToolExecution> {
    const tool = this.tools.get(call.name);
    if (tool === undefined) {
      const text = `未注册的工具：${call.name}`;
      notes.push(text);
      this.trace?.tool(call.name, call.arguments, text);
      return { id: call.id, text, citations: [] };
    }

    let args: Record<string, unknown> = {};
    try {
      args = JSON.parse(call.arguments) as Record<string, unknown>;
    } catch {
      notes.push(`${call.name} 的参数不是合法 JSON：${call.arguments.slice(0, 120)}`);
    }

    const outcome = await this.invoke(tool, args, deadline, notes);
    if (outcome === null) {
      return { id: call.id, text: "工具执行失败，请换一种方式或直接基于已有材料作答。", citations: [] };
    }

    const text = outcome.text.length > MAX_TOOL_RESULT_CHARS
      ? `${outcome.text.slice(0, MAX_TOOL_RESULT_CHARS)}\n…（结果已截断）`
      : outcome.text;
    return { id: call.id, text, citations: outcome.citations ?? [] };
  }

  private async invoke(
    tool: ToolDefinition,
    args: Record<string, unknown>,
    deadline: number,
    notes: string[],
  ): Promise<ToolOutcome | null> {
    const startedAt = Date.now();
    const budget = Math.max(1_000, deadline - startedAt);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), budget);
    const ctx: ToolContext = { deadline, signal: controller.signal, log };

    logTool(tool.name, JSON.stringify(args).slice(0, 140));

    try {
      const outcome = await tool.handler(args, ctx);
      const cost = Date.now() - startedAt;
      log(dim(`  ${tool.name} 完成 · ${cost}ms · ${outcome.text.length} 字符`));
      this.trace?.tool(tool.name, args, outcome.text);
      return outcome;
    } catch (error) {
      const message = describe(error);
      notes.push(`${tool.name} 失败：${message}`);
      this.trace?.tool(tool.name, args, `执行失败：${message}`);
      log(yellow(`  ${tool.name} 失败：${message}`));
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  private fallbackAnswer(citations: readonly Citation[], notes: readonly string[]): string {
    if (citations.length === 0) {
      return "未检索到可靠来源，暂无法给出结论。";
    }
    const lines = citations.slice(0, 5).map((item, index) => `[${index + 1}] ${item.title} — ${item.url}`);
    return [
      "本次运行未能在时间预算内完成答案整理，已检索到的相关来源如下：",
      ...lines,
      notes.length > 0 ? `（运行备注：${notes.slice(-2).join("；")}）` : "",
    ].filter(Boolean).join("\n");
  }
}

/** 强反爬站点，预抓取时先跳过，避免把时间预算花在 403 上。 */
const BLOCKED_HOSTS: readonly RegExp[] = [
  /(^|\.)zhihu\.com$/,
  /(^|\.)baike\.baidu\.com$/,
  /(^|\.)zhidao\.baidu\.com$/,
  /(^|\.)weibo\.com$/,
  /(^|\.)xiaohongshu\.com$/,
  /(^|\.)douban\.com$/,
  // 视频站首页大多是 JS 壳，抓下来没有正文
  /(^|\.)v\.qq\.com$/,
  /(^|\.)v\.youku\.com$/,
  /(^|\.)m\.iqiyi\.com$/,
  /(^|\.)image\.baidu\.com$/,
  /(^|\.)image\.so\.com$/,
  // 文库/问答聚合页，正文靠 JS 拼装
  /(^|\.)wenku\.so\.com$/,
  /(^|\.)wenku\.baidu\.com$/,
  /(^|\.)zhidao\.so\.com$/,
];

/** 从检索结果里挑出可以抓取的页面：跳过跳转链接、反爬站点，同域名只取一条。 */
function pickFetchTargets(citations: readonly Citation[], count: number): string[] {
  const picked: string[] = [];
  const hosts = new Set<string>();

  for (const item of citations) {
    if (picked.length >= count) break;
    if (/(so\.com\/link|bing\.com\/ck|duckduckgo\.com\/l)/.test(item.url)) continue;

    let host = "";
    try {
      host = new URL(item.url).hostname.replace(/^www\./, "");
    } catch {
      continue;
    }
    if (host.length === 0 || hosts.has(host)) continue;
    if (BLOCKED_HOSTS.some((pattern) => pattern.test(host))) continue;

    hosts.add(host);
    picked.push(item.url);
  }

  return picked;
}

function hostOfUrl(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return url;
  }
}

function dedupeCitations(citations: readonly Citation[]): Citation[] {
  const seen = new Set<string>();
  const result: Citation[] = [];
  for (const item of citations) {
    const key = item.url.replace(/^https?:\/\//, "").replace(/\/+$/, "");
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(item);
    if (result.length >= 10) break;
  }
  return result;
}

function describe(error: unknown): string {
  if (error instanceof Error) {
    if (error.name === "AbortError") return "超时中止";
    return error.message;
  }
  return String(error);
}