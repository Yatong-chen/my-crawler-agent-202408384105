/**
 * DeepSeek 终端对话 TUI。
 *
 * 基于 MinimalAgent 极简核心构建，展示插件化工具注册与路由机制。
 */

import prompts from "prompts";
import {
  webSearch,
  bingSearch,
  summarizeContent,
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
    const backend = process.env.SEARCH_BACKEND || 'deepseek'; 
    console.log(`\n\x1b[32m✓ web-search\x1b[0m {"query": "${query}"}`);
    
    // 拿到搜索数据
    const searchResult = backend === 'bing' ? await bingSearch(query) : await webSearch(query, history);
    
    // 【核心改动1】限制最多展示 10 条搜索结果
    const keywords = query.split(/\s+|的/).filter(k => k.length > 1);

    // 2. 根据关键词进行过滤
    const filteredSources = searchResult.sources.filter(source => {
      const textToCheck = (source.title + " " + (source.snippet || "")).toLowerCase();
      // 只要结果里包含任何一个关键词，就保留
      return keywords.some(kw => textToCheck.includes(kw.toLowerCase()));
    });

    // 3. 如果过滤后一条都不剩，就退回原始结果；否则用过滤后的
    let sources = filteredSources.length > 0 ? filteredSources : searchResult.sources;
    // 【关键操作】：截断前 10 条，并直接重新赋值给 sources 变量！
    sources = sources.slice(0, 10); 

    console.log(`\x1b[32m✓ web-search\x1b[0m 检索到 ${sources.length} 条结果`);
    console.log(`\x1b[32m✓ web-search\x1b[0m 检索到 ${sources.length} 条结果 (已截断至前10条)`);

    if (sources.length === 0) return { answer: "未找到相关结果", sources: [], failedSearches: [] };

    let finalContent = "";
    let fetchedUrls: string[] = [];

    // 【核心改动2】多轮工具调用：尝试抓取前两条，直到有一条成功提取出正文
    for (let i = 0; i < Math.min(2, sources.length); i++) {
        const targetUrl = sources[i].url;
        console.log(`\x1b[32m✓ web-fetch\x1b[0m {"url": "${targetUrl}"} (尝试第 ${i+1} 条)`);
        
        const pageContent = await webFetch(targetUrl);
        console.log(`\x1b[32m✓ web-fetch\x1b[0m 抓取完成，提取字符: ${pageContent.length}`);
        
        if (!pageContent.startsWith("抓取失败") && pageContent.length > 50) {
            finalContent = pageContent;
            fetchedUrls.push(targetUrl);
            break; // 抓到一个成功的就停止，进入总结
        } else {
            console.log(`  \x1b[33m[Agent] 网页内容无效或拦截，自动尝试下一条...\x1b[0m`);
        }
    }

    // 生成结论
    let finalAnswer = "";
    if (finalContent) {
        finalAnswer = `【Agent 结论】\n经过多轮抓取，成功提取到网页正文，内容如下：\n\n${finalContent.substring(0, 800)}...`;
    } else {
        finalAnswer = `【Agent 结论】\n尝试抓取多个网页均被拦截。基于搜索引述，结论如下：\n\n${searchResult.answer}`;
    }

    return {
        answer: finalAnswer,
        sources: sources, // 返回截断后的 10 条数据
        failedSearches: []
    };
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
      source.publishedAt ? source.publishedAt.slice(0, 10) : null,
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