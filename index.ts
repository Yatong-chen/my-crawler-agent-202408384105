/**
 * 命令行聊天入口（课程要求的「命令行聊天形式」）。
 *
 * 交互方式和普通聊天工具一样：
 *   你 › 问题
 *        └─ ✓ web_search {...}
 *        └─ ✓ web_fetch {...}
 *   Agent · 3.2s
 *   最终答案
 *   ◆ 联网搜索 · 5 条来源
 *
 * 支持 /help /clear /exit，上下文保留最近 8 轮问答。
 */

import { fileURLToPath } from "node:url";
import { config as loadEnv } from "dotenv";
import prompts from "prompts";
import { MinimalAgent } from "./core/agent.ts";
import { LlmClient, resolveLlmConfig } from "./core/llm.ts";
import { bold, cyan, dim, green, log, red, yellow } from "./core/log.ts";
import type { Citation } from "./core/types.ts";
import { createTools } from "./tools/index.ts";
import { firecrawlSummary } from "./tools/firecrawl.ts";
import { searchMode } from "./tools/web-search.ts";
import { visionSummary } from "./tools/vision.ts";

loadEnv({ path: fileURLToPath(new URL("./.env", import.meta.url)), quiet: true });

const EXIT_COMMANDS = new Set(["/exit", "/quit", "exit", "quit", "q"]);
const CLEAR_COMMANDS = new Set(["/clear", "clear"]);
const HELP_COMMANDS = new Set(["/help", "help", "?"]);
const STATS_COMMANDS = new Set(["/stats", "stats"]);
const MAX_HISTORY_MESSAGES = 16;
const INTERACTIVE_BUDGET_MS = 90_000;

const history: { role: "user" | "assistant"; content: string }[] = [];

function printBanner(): void {
  if (process.stdout.isTTY) console.clear();
  log();
  log(`${cyan("◆")} ${bold("MY CRAWLER AGENT")} ${dim("· 多后端搜索 + 正文抓取")}`);
  log(dim(`  工具: web_search（百度 / Bing / 360 融合，被风控时自动熔断换通道）· web_fetch（正文 / 列表 / 图片与数据链接）· read_chart（图表读数）`));
  log(dim(`  /help 帮助 · /stats 额度用量 · /clear 清空上下文 · /exit 退出`));
  log(dim(`  ${"─".repeat(56)}`));
  log();
}

function printHelp(): void {
  log(`${cyan("◆")} ${bold("使用说明")}`);
  log(`  直接输入问题，Agent 会自动检索、抓取网页再回答。`);
  log(`  想看抓取细节，可输入网址，例如：https://www.gov.cn/yaowen/liebiao/`);
  log(dim(`  命令: /help · /stats · /clear · /exit`));
  log();
}

/** 额度是 v2/v3 的硬约束，这里随时能看“这一轮花了多少、花在哪”。 */
function printStats(): void {
  log(`${cyan("◆")} ${bold("运行状态")}`);
  log(`  搜索模式: ${searchMode()}`);
  log(`  本地后端: ${process.env.SEARCH_BACKENDS ?? "baidu,bing,so360"}`);
  log(`  备用后端: ${process.env.SEARCH_FALLBACK_BACKENDS ?? "duckduckgo"}（主后端被风控时启用）`);
  log(`  ${firecrawlSummary()}`);
  log(`  ${visionSummary()}（上限 ${process.env.VISION_MAX_CALLS_PER_RUN ?? "3"} 次/题）`);
  log(dim(`  状态文件: ${process.env.FIRECRAWL_STATE_PATH ?? ".firecrawl-state.json"}（可删，删了就是清缓存+清当日计数）`));
  log();
}

function printSources(citations: readonly Citation[]): void {
  if (citations.length === 0) return;
  log(`\n${cyan("◆")} ${bold("参考来源")} ${dim(`· ${citations.length} 条`)}`);
  citations.forEach((item, index) => {
    const meta = [item.siteName, item.publishedAt].filter((part): part is string => Boolean(part)).join(" · ");
    log(`${dim(`${index + 1}.`)} ${bold(item.title)}`);
    if (meta.length > 0) log(`   ${dim(meta)}`);
    log(`   ${cyan(item.url)}`);
  });
}

async function askQuestion(): Promise<string | null> {
  let cancelled = false;
  const answer = await prompts<"question">(
    {
      type: "text",
      name: "question",
      message: cyan("你"),
      hint: dim("输入问题或网址，回车发送"),
      validate: (value: string) => (value.trim().length > 0 ? true : "请输入内容"),
    },
    { onCancel: () => { cancelled = true; return false; } },
  );
  if (cancelled) return null;
  const value: unknown = answer.question;
  return typeof value === "string" ? value.trim() : null;
}

function startSpinner(label: string): () => void {
  if (!process.stdout.isTTY || process.env.NO_COLOR !== undefined) {
    log(dim(`  ${label}…`));
    return () => undefined;
  }
  const frames = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
  let index = 0;
  const timer = setInterval(() => {
    process.stdout.write(`\r\u001B[2K${cyan(frames[index % frames.length])} ${dim(label)}`);
    index += 1;
  }, 80);
  return () => {
    clearInterval(timer);
    process.stdout.write("\r\u001B[2K");
  };
}

function remember(question: string, answer: string): void {
  history.push({ role: "user", content: question }, { role: "assistant", content: answer });
  const overflow = history.length - MAX_HISTORY_MESSAGES;
  if (overflow > 0) history.splice(0, overflow);
}

async function main(): Promise<void> {
  const llmConfig = resolveLlmConfig();
  if (!llmConfig.apiKey) {
    console.error(`${red("✖")} 未找到 DEEPSEEK_API_KEY，请在项目根目录 .env 中配置。`);
    process.exitCode = 1;
    return;
  }

  const llm = new LlmClient(llmConfig);
  const agent = new MinimalAgent(llm);
  for (const tool of createTools(llm)) agent.registerTool(tool);

  printBanner();
  log(dim(`  模型: ${llmConfig.model} · 后端: ${process.env.SEARCH_BACKENDS ?? "baidu,bing,so360"}`));
  log();

  while (true) {
    const question = await askQuestion();
    if (question === null || EXIT_COMMANDS.has(question.toLowerCase())) {
      log(dim("\n再见。"));
      return;
    }
    if (CLEAR_COMMANDS.has(question.toLowerCase())) {
      history.length = 0;
      printBanner();
      log(`${yellow("!")} 上下文已清空。\n`);
      continue;
    }
    if (HELP_COMMANDS.has(question.toLowerCase())) {
      printHelp();
      continue;
    }
    if (STATS_COMMANDS.has(question.toLowerCase())) {
      printStats();
      continue;
    }

    const stopSpinner = startSpinner("正在检索与抓取");
    try {
      const result = await agent.run(question, {
        budgetMs: INTERACTIVE_BUDGET_MS,
        history,
      });
      stopSpinner();
      log(`\n${green("Agent")} ${dim(`· ${(result.elapsedMs / 1000).toFixed(1)}s · 工具调用 ${result.toolCalls} 次`)}`);
      log(result.answer);
      printSources(result.citations);
      remember(question, result.answer);
      log(dim(`\n  ${"─".repeat(56)}\n`));
    } catch (error) {
      stopSpinner();
      log(`${red("✖")} ${error instanceof Error ? error.message : String(error)}\n`);
    }
  }
}

await main();