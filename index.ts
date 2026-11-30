/**
 * DeepSeek 终端对话 TUI。
 *
 * 基于 MinimalAgent 极简核心构建，展示插件化工具注册与路由机制。
 */

import prompts from "prompts";
import {
  webSearch,
  bingSearch,
  type ChatMessage,
  type WebSearchResult,
} from "./tools/web-search.ts";
import { MinimalAgent } from './core/index.ts';
import { webFetch } from './tools/web-fetch.ts';

/** 退出命令。 */
const EXIT_COMMANDS = new Set(["/exit", "/quit", "exit", "quit", "q"]);

/** 清空上下文的命令。 */
const CLEAR_COMMANDS = new Set(["/clear", "clear"]);

/** 最多保留的历史消息数量，避免上下文无限增长。 */
const MAX_HISTORY_MESSAGES = 16;

/** 终端支持颜色时启用 ANSI 样式。 */
const colorEnabled = Boolean(process.stdout.isTTY)
  && process.env.NO_COLOR === undefined
  && process.env.TERM !== "dumb";

/** 生成 ANSI 颜色函数；不支持颜色时原样返回文本。 */
function ansi(code: string): (text: string) => string {
  return (text) => colorEnabled ? `\u001B[${code}m${text}\u001B[0m` : text;
}

const bold = ansi("1");
const dim = ansi("2");
const red = ansi("31");
const green = ansi("32");
const yellow = ansi("33");
const cyan = ansi("36");
const white = ansi("37");

/** 当前进程内的多轮对话历史。 */
const history: ChatMessage[] = [];

/** 实例化极简 Agent 核心 */
const agent = new MinimalAgent();

// ==========================================
// 核心：将工具作为“插件”注册到 Agent 中
// ==========================================
agent.registerTool('web_search', async (query: string) => {
    // 默认使用 bing，如果你想用回花钱的 deepseek，可以在终端输入 export SEARCH_BACKEND=deepseek
    const backend = process.env.SEARCH_BACKEND || 'bing'; 
    
    if (backend === 'bing') {
        console.log(`\n[Agent 迭代] 正在使用免费 Bing 搜索: ${query}...`);
        const searchResult = await bingSearch(query);
        
        if (searchResult.sources.length === 0) {
            return searchResult;
        }
        
        const targetUrl = searchResult.sources[0].url;
        console.log(`[Agent 迭代] 抓取排名第一的网页正文: ${targetUrl}...`);
        const pageContent = await webFetch(targetUrl);
        
        return {
            answer: `【深度爬取结果】\n我抓取了排名第一的网页 (${targetUrl})，提取到的正文如下：\n\n${pageContent.substring(0, 800)}...`,
            sources: searchResult.sources,
            failedSearches: []
        };
    } else {
        return await webSearch(query, history);
    }
});

agent.registerTool('web_fetch', async (url: string) => {
  // 调用我们写好的网页抓取工具
  const text = await webFetch(url);
  return { answer: text, sources: [], failedSearches: [] }; 
});

/**
 * 打印启动横幅。
 */
function printBanner(): void {
  if (process.stdout.isTTY) {
    console.clear();
  }

  console.log();
  console.log(`${cyan("◆")} ${bold(white("DEEPSEEK CHAT"))} ${dim("· TypeScript TUI")}`);
  console.log(dim("  基于 MinimalAgent 极简架构；/clear 清空上下文，/exit 退出。"));
  console.log(dim(`  ${"─".repeat(52)}`));
  console.log();
}

/**
 * 请求用户输入一条消息。
 */
async function askQuestion(): Promise<string | null> {
  let cancelled = false;

  const answer = await prompts<"question">(
    {
      type: "text",
      name: "question",
      message: cyan("你"),
      hint: dim("输入问题或网址回车"),
      validate: (value: string) => value.trim().length > 0
        ? true
        : "请输入一个非空问题。",
    },
    {
      onCancel: () => {
        cancelled = true;
        return false;
      },
    },
  );

  if (cancelled) {
    return null;
  }

  const value: unknown = answer.question;
  return typeof value === "string" ? value.trim() : null;
}

/**
 * 启动加载动画。
 */
function startSpinner(label: string): () => void {
  if (!process.stdout.isTTY || !colorEnabled) {
    console.log(dim(`  ${label}…`));
    return () => undefined;
  }

  const frames = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
  let frameIndex = 0;

  const timer = setInterval(() => {
    const frame = frames[frameIndex % frames.length];
    process.stdout.write(`\r\u001B[2K${cyan(frame)} ${dim(label)}`);
    frameIndex += 1;
  }, 80);

  return () => {
    clearInterval(timer);
    process.stdout.write("\r\u001B[2K");
  };
}

/**
 * 保存一轮问答，并限制历史长度。
 */
function remember(question: string, assistantMessage: ChatMessage): void {
  history.push(
    { role: "user", content: question },
    assistantMessage,
  );

  const overflow = history.length - MAX_HISTORY_MESSAGES;
  if (overflow > 0) {
    history.splice(0, overflow);
  }
}

/**
 * 打印联网搜索的来源链接和摘要。
 */
function printSearchResults(result: WebSearchResult): void {
  for (const failure of result.failedSearches) {
    console.log(`${yellow("!")} 联网搜索失败：${failure.action}（${failure.code}）`);
  }

  if (result.sources.length === 0) return;

  console.log(
    `\n${cyan("◆")} ${bold("联网搜索")} ${dim(`· ${result.sources.length} 条来源`)}`,
  );

  result.sources.forEach((source, index) => {
    const metadata = [
      source.siteName,
      source.publishedAt === null ? null : source.publishedAt.slice(0, 10),
    ].filter((value): value is string => value !== null);

    console.log(`\n${dim(`${index + 1}.`)} ${bold(source.title)}`);

    if (metadata.length > 0) {
      console.log(`   ${dim(metadata.join(" · "))}`);
    }

    console.log(`   ${cyan(source.url)}`);

    if (source.snippet !== null) {
      console.log(`   ${source.snippet}`);
    }
  });
}

/**
 * 从异常中提取可展示的错误消息。
 */
function toErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * 启动对话循环。
 */
async function main(): Promise<void> {
  if (!process.env.DEEPSEEK_API_KEY?.trim()) {
    console.error(`${red("✖")} 未找到 DEEPSEEK_API_KEY。`);
    console.error(dim("  请在项目根目录的 .env 文件中配置 DEEPSEEK_API_KEY。"));
    process.exitCode = 1;
    return;
  }

  printBanner();

  while (true) {
    const question = await askQuestion();

    if (question === null || EXIT_COMMANDS.has(question.toLowerCase())) {
      console.log(dim("\n再见。"));
      return;
    }

    if (CLEAR_COMMANDS.has(question.toLowerCase())) {
      history.length = 0;
      printBanner();
      console.log(`${yellow("!")} 对话上下文已清空。\n`);
      continue;
    }

    const stopSpinner = startSpinner("Agent 正在思考与调用工具");
    const startedAt = performance.now();

    try {
      // 【核心改动】将用户输入统一交给 MinimalAgent 处理
      const result = await agent.run(question);
      const elapsedMs = Math.round(performance.now() - startedAt);

      stopSpinner();

      if (result.answer) {
        remember(question, { role: "assistant", content: result.answer });
        console.log(`\n${green("Agent")} ${dim(`· ${elapsedMs} ms`)}`);
        console.log(result.answer);
      }

      if (result.sources && result.sources.length > 0) {
        printSearchResults(result as WebSearchResult);
      }

      console.log(dim(`  ${"─".repeat(52)}`));
      console.log();
    } catch (error) {
      stopSpinner();
      console.error(`${red("✖")} ${toErrorMessage(error)}`);
      console.log();
    }
  }
}

await main();