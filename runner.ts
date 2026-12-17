/**
 * 判题 / 评测入口。
 *
 * 调用方式（由 dsh 包装脚本传入）：
 *   dsh --baseurl https://xxx/model/v1 --key <token> prompt <问题>
 *
 * 行为：
 *   1. 用平台给的 baseurl/key 建模型客户端；
 *   2. 走真正的 MinimalAgent：模型自己检索 → 工具循环（web_search / web_fetch）→ 最终答案；
 *   3. 把过程写进 trace（绝对路径 .jsonl），答案写 answer.txt；
 *   4. 在 stdout 输出机器可解析的 <hb_result> 块，诊断日志一律走 stderr。
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { config as loadEnv } from "dotenv";
import { MinimalAgent } from "./core/agent.ts";
import { LlmClient, resolveLlmConfig } from "./core/llm.ts";
import { log, setLogSink } from "./core/log.ts";
import { TraceRecorder } from "./core/trace.ts";
import { createTools } from "./tools/index.ts";
import { firecrawlSummary } from "./tools/firecrawl.ts";

loadEnv({ path: fileURLToPath(new URL("./.env", import.meta.url)), quiet: true });
setLogSink("stderr");

interface RunnerArgs {
  baseUrl?: string;
  apiKey?: string;
  model?: string;
  prompt: string;
}

function parseArgs(argv: string[]): RunnerArgs {
  const result: RunnerArgs = { prompt: "" };
  const positional: string[] = [];

  const readValue = (token: string, flag: string, argvList: string[], index: number): { value?: string; next: number } => {
    if (token === flag) return { value: argvList[index + 1], next: index + 1 };
    if (token.startsWith(`${flag}=`)) return { value: token.slice(flag.length + 1), next: index };
    return { next: index };
  };

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];

    const base = readValue(token, "--baseurl", argv, i);
    if (base.value !== undefined) { result.baseUrl = base.value; i = base.next; continue; }

    const key = readValue(token, "--key", argv, i);
    if (key.value !== undefined) { result.apiKey = key.value; i = key.next; continue; }

    const model = readValue(token, "--model", argv, i);
    if (model.value !== undefined) { result.model = model.value; i = model.next; continue; }

    if (token === "prompt" || token === "--prompt") {
      result.prompt = argv.slice(i + 1).join(" ");
      break;
    }
    positional.push(token);
  }

  if (result.prompt.length === 0 && positional.length > 0) result.prompt = positional.join(" ");
  return result;
}

const args = parseArgs(process.argv.slice(2));
const budgetMs = clamp(Number(process.env.AGENT_BUDGET_MS ?? 48_000), 10_000, 110_000);
const tracePath = path.resolve(process.env.HB_TRACE_PATH ?? "agent_trace.jsonl");
const trace = new TraceRecorder(tracePath);
const answerPath = path.resolve("answer.txt");

let finished = false;
let currentAnswer = "";
/** 看门狗触发时用它从已检索到的材料里抢救一个答案 */
let agent: MinimalAgent | null = null;

/** 唯一出口：写 answer.txt + trace，打印 <hb_result>。可被看门狗强制调用。 */
function finalize(answer: string): void {
  if (finished) return;
  finished = true;

  const text = answer.trim().length > 0 ? answer.trim() : "无法确定";

  // 产物：写失败就不提交，避免平台读到不可读的文件
  const outputs: { path: string; content: string }[] = [];
  try {
    fs.writeFileSync(answerPath, text, "utf-8");
    outputs.push({ path: "answer.txt", content: `最终答案，共 ${text.length} 字` });
  } catch (error) {
    log(`[runner] 写 answer.txt 失败: ${String(error)}`);
  }

  let written = tracePath;
  try {
    written = trace.write();
  } catch (error) {
    log(`[runner] 写 trace 失败: ${String(error)}`);
  }

  const payload = { answer: text, outputs, trace: written };

  process.stdout.write(`<hb_result>\n${JSON.stringify(payload)}\n</hb_result>\n`);
  process.exit(0);
}

const watchdog = setTimeout(() => {
  log("[runner] 触发硬超时看门狗");
  // 看门狗只负责“别被平台杀掉”，答案尽量用已经拿到的最可信候选，而不是致歉文本
  const rescued = currentAnswer.trim().length > 0 ? currentAnswer : (agent?.salvage() ?? "");
  finalize(rescued.length > 0 ? rescued : "无法确定");
}, budgetMs + 6_000);
watchdog.unref();

async function main(): Promise<void> {
  if (args.prompt.trim().length === 0) {
    finalize("缺少题目：请用 `prompt <问题>` 传入。");
    return;
  }

  const config = resolveLlmConfig({ baseUrl: args.baseUrl, apiKey: args.apiKey, model: args.model });
  log(`[runner] model=${config.model} budget=${budgetMs}ms`);

  if (!config.apiKey) {
    finalize("缺少 API Key：请通过 --key 或 DEEPSEEK_API_KEY 提供。");
    return;
  }

  const llm = new LlmClient(config);
  agent = new MinimalAgent(llm, trace);
  for (const tool of createTools()) agent.registerTool(tool);

  try {
    const result = await agent.run(args.prompt, { budgetMs });
    currentAnswer = result.answer;
    log(`[runner] 完成 ${result.elapsedMs}ms · 模型轮次 ${result.steps} · 工具 ${result.toolCalls} 次 · 来源 ${result.citations.length} 条`);
    log(`[runner] ${firecrawlSummary()}`);
    for (const note of result.notes) log(`[runner] 备注: ${note}`);
    finalize(result.answer);
  } catch (error) {
    const message = redact(error instanceof Error ? error.message : String(error));

    // 兜底：至少给一个直答，避免整题空答案。
    let answer = `运行失败：${message}`;
    try {
      const reply = await llm.chat(
        [
          { role: "system", content: "你是简洁准确的中文助手。" },
          { role: "user", content: args.prompt },
        ],
        { timeoutMs: 15_000 },
      );
      if (reply.content.length > 0) answer = reply.content;
    } catch {
      // 忽略：保留错误信息即可
    }
    finalize(answer);
  }
}

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(Math.max(Math.trunc(value), min), max);
}

/** 错误信息里可能带上凭据或一长串 HTML，统一脱敏 + 截断后再写日志/答案。 */
function redact(text: string): string {
  let out = text.replace(/\s+/g, " ").trim();
  for (const secret of [args.apiKey, process.env.HB_API_KEY, process.env.DEEPSEEK_API_KEY]) {
    if (typeof secret === "string" && secret.trim().length >= 6) {
      out = out.split(secret.trim()).join("***");
    }
  }
  return out.length > 300 ? `${out.slice(0, 300)}…` : out;
}

await main();