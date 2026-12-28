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
import { CHART_QUESTION, MinimalAgent } from "./core/agent.ts";
import { isNonAnswer, unifyNumericListSeparators } from "./core/answer.ts";
import { hasImageAttachments } from "./core/attachment.ts";
import { stripToolCallMarkup } from "./core/dsml.ts";
import { LlmClient, llmUsage, resolveLlmConfig } from "./core/llm.ts";
import { log, setLogSink } from "./core/log.ts";
import { TraceRecorder } from "./core/trace.ts";
import { createTools } from "./tools/index.ts";
import { firecrawlSummary } from "./tools/firecrawl.ts";
import { visionSummary } from "./tools/vision.ts";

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
const startAt = Date.now();
/**
 * 单题预算。平台 final2024-bench 每题给 180s（跑分界面写的是“限时 180 s”），
 * 而早期 websearch-bench 的文本题实测在 38~40s 就被收掉——所以这里按“平台给多少就用多少”留足余量：
 * 文本题 165s（Agent 150s），图表/带图的题同样 165s（视觉调用在平台网关上单张要 7~19s）。
 * 早先把文本题压到 46s，是给 websearch-bench 调的；对着“列全部世界遗产并给出地点/类型/面积/年份”
 * 这种题，46s 只够搜两三次，最后只能交“无法确认”。
 */
const hasImage = hasImageAttachments(args.prompt);
const chartLike = !hasImage && CHART_QUESTION.test(args.prompt);
const budgetMs = hasImage
  ? clamp(Number(process.env.AGENT_BUDGET_MS ?? 165_000), 12_000, 175_000)
  : clamp(Number(process.env.AGENT_BUDGET_MS ?? (chartLike ? 160_000 : 165_000)), 12_000, 175_000);
/**
 * 平台比我们配的预算更早掐断：6 道题的原始 trace 里，进程在 43s / 52s / 55s / 56s / 62s 就没了，
 * 工具调用发出去了、结果永远收不到，Trace 里就是“未收到工具结果”+ 零分。
 * 所以真正交给 Agent 的预算要提前一截，保证 <hb_result> 一定在平台超时之前打出来。
 */
const platformMarginMs = hasImage ? 15_000 : chartLike ? 15_000 : 15_000;
const agentBudgetMs = Math.max(10_000, budgetMs - platformMarginMs);
const tracePath = path.resolve(process.env.HB_TRACE_PATH ?? "agent_trace.jsonl");
const trace = new TraceRecorder(tracePath);
const answerPath = path.resolve("answer.txt");

let finished = false;
let currentAnswer = "";
/** 看门狗触发时用它从已检索到的材料里抢救一个答案 */
let agent: MinimalAgent | null = null;

/**
 * 保活定时器（必须 ref，不能 unref）：
 * Node 在“事件循环已经空了、但顶层 await 还没结算”时会直接以 exit code 13 退出，
 * 平跑一轮就白丢一题（平台只报“Agent 执行失败 · exit status 13”）。
 * 挂一个 ref 的 interval，保证进程在 finalize 之前不会被事件循环提前收摊。
 */
const keepAlive = setInterval(() => undefined, 5_000);

/**
 * 诊断状态：任何出口（正常、异常、看门狗）都落一份，
 * 避免平台上出现“用量未知”这种连哪一步挂了都看不出来的题。
 */
const diagnostics = {
  phase: "start",
  model: "",
  budgetMs: 0,
  elapsedMs: 0,
  steps: 0,
  toolCalls: 0,
  answerChars: 0,
  notes: [] as string[],
};

/** 唯一出口：清洗答案 → 写 answer.txt + trace + 诊断 → 打印 <hb_result>。可被看门狗强制调用。 */
function finalize(answer: string): void {
  if (finished) return;
  finished = true;
  // 保活定时器必须在这里停掉，否则进程不会退出
  clearInterval(keepAlive);

  // 交卷前最后一道清洗：工具调用标记、计划句、空串都不许当答案交上去
  // 出口这道清洗不能压掉换行：答案本来就是多行时（清单/表格），压成一行等于把表毁了
  const cleaned = stripToolCallMarkup(answer, { keepLines: answer.includes("\n") }).trim();
  let text = cleaned.length > 0 ? cleaned : answer.trim();
  if (text.length === 0 || isNonAnswer(text)) {
    /**
     * 验收已经判过“答案在材料里无出处”时，出口不许再捞任何东西。
     *
     * 这一层以前是反幻觉的漏口：agent 里判无出处→清成“无法确认”，
     * 走到这里又被“模型此前说过的短答”顶回去，平台看到的是一个没有任何出处的值
     * （实测知乎题交出去的就是摘要里凑的“历史”）。
     */
    if (agent?.evidenceVetoed === true) {
      diagnostics.notes.push("验收已判定答案在材料里无出处，出口不再回填旧草稿，按无法确认交付");
      text = "无法确认";
    } else {
      // 先退回模型此前说过的短答，再从材料里抽一个可核对的字面值，最后才认输
      const rescued = agent?.salvage() ?? "";
      if (rescued.length > 0 && !isNonAnswer(rescued)) {
        diagnostics.notes.push("出口答案不是有效答案，已改用模型此前说出的短答");
        text = rescued;
      } else {
        const literal = agent?.literalAnswer() ?? "";
        if (literal.length > 0 && !isNonAnswer(literal)) {
          diagnostics.notes.push("出口答案不是有效答案，已改用材料里出现过的字面值");
          text = literal;
        }
      }
    }
  }
  if (text.length === 0) text = "无法确定";
  // 纯数值并列答案的分隔符在这一层也统一一次：不管答案从哪条路走到出口
  // （收口、兜底、看门狗），判分看到的形式都该是“2、6”而不是“2；6”
  text = unifyNumericListSeparators(text);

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

  diagnostics.answerChars = text.length;
  writeDiagnostics();

  const payload = {
    answer: text,
    outputs,
    trace: written,
    // 注意：平台只允许 answer/outputs/trace 三个字段，多写任何字段都会预检失败。
    // token 用量不在这里上报，只写进 agent_diagnostics.json 和 stderr 日志。
  };

  process.stdout.write(`<hb_result>\n${JSON.stringify(payload)}\n</hb_result>\n`);
  process.exit(0);
}

setTimeout(() => {
  log("[runner] 触发硬超时看门狗");
  diagnostics.phase = "watchdog";
  diagnostics.notes.push("触发硬超时看门狗，按已有材料收口");
  diagnostics.elapsedMs = agentBudgetMs + 1_000;
  // 看门狗只负责“别被平台杀掉”，答案尽量用已经拿到的最可信候选，而不是致歉文本
  const rescued = currentAnswer.trim().length > 0 ? currentAnswer : (agent?.literalAnswer() ?? "");
  finalize(rescued.length > 0 ? rescued : "无法确定");
}, agentBudgetMs + 3_000);
// 注意：这里不能 unref()，否则事件循环可能在 finalize 之前收摊（exit code 13 就是这么来的）

/**
 * 最后一道保险：进程级异常/未处理的 Promise 拒绝也不许“静默退出”。
 * 任何一条路都先落一个答案，再退出——平台拿不到 <hb_result> 就整题作废。
 */
process.on("unhandledRejection", (reason) => {
  const message = redact(reason instanceof Error ? reason.message : String(reason));
  log(`[runner] 未处理的 Promise 拒绝：${message}`);
  diagnostics.phase = "error";
  diagnostics.notes.push(`未处理的 Promise 拒绝：${message}`);
  finalize(currentAnswer.trim().length > 0 ? currentAnswer : (agent?.literalAnswer() ?? ""));
});

process.on("uncaughtException", (error) => {
  const message = redact(error instanceof Error ? error.message : String(error));
  log(`[runner] 未捕获异常：${message}`);
  diagnostics.phase = "error";
  diagnostics.notes.push(`未捕获异常：${message}`);
  finalize(currentAnswer.trim().length > 0 ? currentAnswer : (agent?.literalAnswer() ?? ""));
});

async function main(): Promise<void> {
  if (args.prompt.trim().length === 0) {
    finalize("缺少题目：请用 `prompt <问题>` 传入。");
    return;
  }

  const config = resolveLlmConfig({
    baseUrl: args.baseUrl,
    apiKey: args.apiKey,
    model: args.model,
    timeoutMs: Number(process.env.AGENT_LLM_TIMEOUT_MS ?? 60_000),
  });
  diagnostics.model = config.model;
  diagnostics.budgetMs = agentBudgetMs;
  log(`[runner] model=${config.model} budget=${agentBudgetMs}ms（平台预算 ${budgetMs}ms，预留 ${platformMarginMs}ms 收尾）`);

  if (!config.apiKey) {
    finalize("缺少 API Key：请通过 --key 或 DEEPSEEK_API_KEY 提供。");
    return;
  }

  const llm = new LlmClient(config);

  /**
   * 应急单发模式（AGENT_MINIMAL=1）：整题只发一次模型调用，不存在第二个请求。
   *
   * 起因：平台上这道题连续被判「Token 用量异常或尚未结算」，而每次失败的答题过程里
   * 都至少有一个请求是被我们自己掐断的（超时/截止）。被掐断的请求平台结算不掉，
   * 整题的账就一直是“未结算”。这个模式用最少的请求把这一题重新落账：
   * 答案可能不准，但至少能计入，不至于整轮卡在第一题。
   */
  if (process.env.AGENT_MINIMAL === "1") {
    diagnostics.phase = "minimal";
    diagnostics.elapsedMs = Date.now() - startAt;
    try {
      const reply = await llm.chat(
        [
          {
            role: "system",
            content: "你是检索问答助手。只输出答案本身，不解释、不寒暄；不确定也要给出最可能的答案，越短越好。",
          },
          { role: "user", content: args.prompt },
        ],
        { timeoutMs: Math.max(30_000, agentBudgetMs - 10_000) },
      );
      const text = reply.content.trim();
      diagnostics.notes.push(`单发模式：答案 ${text.length} 字`);
      finalize(text.length > 0 ? text : "无法确认");
    } catch (error) {
      const message = redact(error instanceof Error ? error.message : String(error));
      diagnostics.notes.push(`单发模式失败：${message}`);
      finalize("无法确认");
    }
    return;
  }

  agent = new MinimalAgent(llm, trace);
  for (const tool of createTools(llm)) agent.registerTool(tool);

  try {
    const result = await agent.run(args.prompt, { budgetMs: agentBudgetMs });
    currentAnswer = result.answer;
    log(`[runner] 完成 ${result.elapsedMs}ms · 模型轮次 ${result.steps} · 工具 ${result.toolCalls} 次 · 来源 ${result.citations.length} 条`);
    log(`[runner] ${firecrawlSummary()} · ${visionSummary()}`);
    // 用量只打 stderr 日志、写诊断文件；hb_result 只允许 answer/outputs/trace
    const usage = llmUsage();
    log(`[runner] token: prompt=${usage.promptTokens} completion=${usage.completionTokens} total=${usage.totalTokens}`);
    for (const note of result.notes) log(`[runner] 备注: ${note}`);
    diagnostics.phase = "run";
    diagnostics.elapsedMs = result.elapsedMs;
    diagnostics.steps = result.steps;
    diagnostics.toolCalls = result.toolCalls;
    diagnostics.notes = [...result.notes];
    finalize(result.answer);
  } catch (error) {
    const message = redact(error instanceof Error ? error.message : String(error));

    diagnostics.phase = "error";
    diagnostics.elapsedMs = Date.now() - startAt;
    diagnostics.notes.push(`运行异常：${message}`);

    // 兜底：至少给一个直答，避免整题空答案；材料里已有的字面值优先于错误文案
    let answer = agent?.literalAnswer() ?? "";
    if (answer.length === 0) answer = `运行失败：${message}`;
    try {
      const reply = await llm.chat(
        [
          { role: "system", content: "你是简洁准确的中文助手。" },
          { role: "user", content: args.prompt },
        ],
        { timeoutMs: 15_000 },
      );
      // 只有“材料里什么都没抽到”时才用这次直答顶上去，否则别覆盖已有字面值
      const replied = stripToolCallMarkup(reply.content).trim();
      if (replied.length > 0 && !isNonAnswer(replied) && answer.startsWith("运行失败")) answer = replied;
    } catch {
      // 忽略：保留错误信息即可
    }
    finalize(answer);
  }
}

/**
 * 失败归因：每题的用量、通道状况和备注都落一份本地文件。
 * 跑完能直接看出“这题是检索被拦、抓取失败、读图失败，还是模型自己编的”，
 * 复盘时不必再靠猜。正常/异常/看门狗三条出口都会调用它。
 */
function writeDiagnostics(): void {
  const usage = llmUsage();
  try {
    fs.writeFileSync(path.resolve("agent_diagnostics.json"), JSON.stringify({
      model: diagnostics.model,
      phase: diagnostics.phase,
      budgetMs: diagnostics.budgetMs,
      elapsedMs: diagnostics.elapsedMs,
      steps: diagnostics.steps,
      toolCalls: diagnostics.toolCalls,
      answerChars: diagnostics.answerChars,
      usage: {
        prompt_tokens: usage.promptTokens,
        completion_tokens: usage.completionTokens,
        total_tokens: usage.totalTokens,
        calls: usage.calls,
      },
      firecrawl: firecrawlSummary(),
      vision: visionSummary(),
      notes: diagnostics.notes,
    }, null, 2), "utf-8");
  } catch (error) {
    log(`[runner] 写诊断文件失败: ${String(error)}`);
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