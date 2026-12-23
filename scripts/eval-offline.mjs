#!/usr/bin/env node
/**
 * 离线评测：用自己准备的数据集反复调试 Agent，不消耗平台跑分次数。
 *
 * 用法（在仓库根目录）：
 *   node scripts/eval-offline.mjs --dataset eval/dataset.jsonl
 *   node scripts/eval-offline.mjs --dataset eval/websearch-v2.jsonl --limit 5 --budget 65000 --repeat 2
 *
 * 数据集格式（jsonl，一行一题）：
 *   {"id": "q01", "question": "……", "answer": "……"}
 *   - id 随手起，用于报告里对齐
 *   - answer 写成平台「标准答案」的样子（可以是多小问，用「；」分隔）
 *   - 可选 "note": "…"，写你自己的备注，报告里会原样带出来
 *
 * 每题的运行方式和平台一致：调用 ./dsh prompt "<问题>"，只认 stdout 里的 <hb_result>{...}</hb_result>。
 * 判定规则见 eval/README.md（归一化 + 数值容差 + 多小问全覆盖 + 字符二元组模糊匹配）。
 *
 * 输出：
 *   - 终端打印逐题结果与总体正确率
 *   - 完整报告写到 eval/report-<时间戳>.json（含每题的答案、判定理由、耗时、trace 路径）
 */

import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");

// ---------- 参数 ----------
function parseArgs(argv) {
  const out = { dataset: "eval/dataset.jsonl", limit: 0, budget: 65000, repeat: 1, out: "", only: "" };
  for (let i = 0; i < argv.length; i += 1) {
    const key = argv[i];
    const next = () => {
      i += 1;
      if (i >= argv.length) throw new Error(`${key} 缺少参数值`);
      return argv[i];
    };
    if (key === "--dataset") out.dataset = next();
    else if (key === "--limit") out.limit = Number(next());
    else if (key === "--budget") out.budget = Number(next());
    else if (key === "--repeat") out.repeat = Number(next());
    else if (key === "--out") out.out = next();
    else if (key === "--only") out.only = next();
    else if (key === "--ask") out.ask = next();
    else if (key === "--gold") out.gold = next();
    else if (key === "--help" || key === "-h") out.help = true;
    else throw new Error(`不认识的参数：${key}`);
  }
  return out;
}

// ---------- .env ----------
function loadEnv() {
  const file = path.join(ROOT, ".env");
  if (!fs.existsSync(file)) return {};
  const env = {};
  for (const line of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
    const match = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/.exec(line);
    if (match === null) continue;
    env[match[1]] = match[2].replace(/^['"]|['"]$/g, "");
  }
  return env;
}

// ---------- 归一化与判定 ----------
/** 全角转半角、去空白、去标点、去模糊词、英文小写。 */
function normalize(text) {
  let value = String(text ?? "");
  value = value.replace(/[\uFF01-\uFF5E]/g, (ch) =>
    String.fromCharCode(ch.charCodeAt(0) - 0xfee0),
  );
  value = value.replace(/（/g, "(").replace(/）/g, ")").replace(/，/g, ",").replace(/；/g, ";");
  value = value.replace(/[。！？、]/g, " ");
  value = value.replace(/[“”"']/g, "");
  // 日期统一成 YYYY-MM-DD：2009年9月5日 / 2009/9/5 / 2009.9.5 都等价于 2009-09-05
  value = value.replace(
    /(\d{4})\s*[年\/.]\s*(\d{1,2})\s*[月\/.]\s*(\d{1,2})\s*日?/g,
    (_, y, mo, d) => `${y}-${String(mo).padStart(2, "0")}-${String(d).padStart(2, "0")}`,
  );
  value = value.replace(/^\s*(约|大约|约为|大概是)\s*/, "");
  value = value.replace(/(大约|约|左右|上下|余)/g, "");
  value = value.replace(/\s+/g, "");
  return value.toLowerCase();
}

/** 归一化后只保留数字串（用于数值题比较）。 */
function numbersIn(text) {
  const found = [];
  const re = /-?\d[\d,]*(?:\.\d+)?/g;
  let match;
  while ((match = re.exec(text)) !== null) {
    const raw = match[0].replace(/,/g, "");
    const value = Number(raw);
    if (Number.isFinite(value)) found.push({ raw, value, start: match.index });
  }
  return found;
}

/** 多小问答案拆段：只要有两段以上就当成多值题，单字符段（如符号 R、q）也保留。 */
function splitParts(gold) {
  const parts = normalize(gold)
    .split(/[;]/)
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
  return parts.length >= 2 ? parts : [];
}

/**
 * 某一段是否出现在答案里。
 * 两字符以上按子串匹配；单字符（符号 R、q 之类）必须是独立 token，
 * 否则 "r" 藏在 "ronna" 里会被误判成写到了符号。
 */
function containsPart(answer, part) {
  if (part.length >= 2) return answer.includes(part);
  const escaped = part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(^|[^a-z0-9])${escaped}([^a-z0-9]|$)`).test(answer);
}

/** 字符二元组 Jaccard：处理“换了语序/多了修饰”的同一事实。 */
function bigrams(text) {
  const set = new Set();
  for (let i = 0; i < text.length - 1; i += 1) set.add(text.slice(i, i + 2));
  return set;
}

function similarity(a, b) {
  if (a.size === 0 || b.size === 0) return 0;
  let shared = 0;
  for (const gram of a) if (b.has(gram)) shared += 1;
  return shared / (a.size + b.size - shared);
}

/**
 * 判对判错。返回 { matched, reason }，reason 用来人工复核，不写进答案。
 * 规则顺序：纯数值 → 多小问逐段覆盖 → 包含关系 → 二元组相似度。
 */
function judge(gold, answer) {
  const g = normalize(gold);
  const a = normalize(answer);
  if (a.length === 0) return { matched: false, reason: "答案为空" };

  // 1) 纯数值题：允许相对误差 0.5%（四舍五入/单位换算的常见差异）
  // 多小问不用这条：像「29岁；成都」这种短答案会被误判成纯数值，只剩年龄在比
  const parts = splitParts(gold);
  const goldNumbers = numbersIn(g);
  const goldIsNumeric =
    parts.length === 0 && goldNumbers.length === 1 && g.replace(/[^\d.,-]/g, "").length >= g.length - 4;
  if (goldIsNumeric) {
    const target = goldNumbers[0].value;
    const candidates = numbersIn(a);
    for (const item of candidates) {
      const diff = Math.abs(item.value - target);
      const rel = target === 0 ? diff : diff / Math.abs(target);
      if (diff === 0 || rel <= 0.005) {
        return { matched: true, reason: `数值命中 ${item.raw}≈${goldNumbers[0].raw}` };
      }
    }
    return { matched: false, reason: `没找到数值 ${goldNumbers[0].raw}` };
  }

  // 2) 多小问：每一段都要在答案里出现（顺序不限）
  if (parts.length > 0) {
    const missing = parts.filter((part) => !containsPart(a, part));
    if (missing.length === 0) return { matched: true, reason: `多小问全部命中（${parts.length} 段）` };
    return { matched: false, reason: `缺少：${missing.join(" / ")}` };
  }

  // 3) 包含关系：短答案互相包含即算命中
  if (a.includes(g) || g.includes(a)) return { matched: true, reason: "包含命中" };

  // 4) 模糊：二元组相似度 ≥0.75（写法规整但语序不同）
  const score = similarity(bigrams(g), bigrams(a));
  if (score >= 0.75) return { matched: true, reason: `相似度 ${score.toFixed(2)}` };
  return { matched: false, reason: `不匹配（相似度 ${score.toFixed(2)}）` };
}

// ---------- 跑一题 ----------
/**
 * 跑一题。每跑完把工作目录下的 agent_trace.jsonl 拷到 eval/traces/，
 * 否则下一题会把同一个文件覆盖掉，报告里的 trace 路径全都指向最后一题。
 */
function runOne(question, budgetMs, tag) {
  return new Promise((resolve) => {
    const startedAt = Date.now();
    const env = { ...process.env, ...loadEnv(), AGENT_BUDGET_MS: String(budgetMs) };
    const child = spawn("./dsh", ["prompt", question], {
      cwd: ROOT,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";
    // 平台是 180s 硬上限，这里多留 30s 余量再杀，避免线程卡死把整轮拖住
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
    }, budgetMs + 30_000);

    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString();
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString();
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      const elapsedMs = Date.now() - startedAt;
      const match = /<hb_result>\s*([\s\S]*?)\s*<\/hb_result>/.exec(stdout);
      let answer = "";
      let trace = "";
      let parseError = "";
      if (match === null) {
        parseError = "stdout 里没有 <hb_result> 块";
      } else {
        try {
          const payload = JSON.parse(match[1]);
          answer = String(payload.answer ?? "");
          trace = String(payload.trace ?? "");
        } catch (error) {
          parseError = `hb_result 不是合法 JSON：${error.message}`;
        }
      }
      // 归档本题 trace：agent_trace.jsonl 是固定文件名，不拷走就会被下一题覆盖
      try {
        const live = path.join(ROOT, "agent_trace.jsonl");
        if (fs.existsSync(live)) {
          const dir = path.join(ROOT, "eval", "traces");
          fs.mkdirSync(dir, { recursive: true });
          const stamp = new Date().toISOString().replace(/[:T]/g, "-").slice(0, 19);
          const safeTag = String(tag ?? "run").replace(/[^\w.-]/g, "_");
          const dest = path.join(dir, `${safeTag}-${stamp}.jsonl`);
          fs.copyFileSync(live, dest);
          trace = dest;
        }
      } catch {
        // 归档失败不影响判分，报告里保留 dsh 自己给的 trace 路径
      }
      resolve({ answer, trace, elapsedMs, exitCode: code, parseError, stderrTail: stderr.slice(-1500) });
    });
  });
}

// ---------- 主流程 ----------
const args = parseArgs(process.argv.slice(2));
if (args.help) {
  console.log(
    [
      "用法:",
      '  node scripts/eval-offline.mjs --dataset eval/dataset.jsonl [--limit N] [--repeat 2] [--only q01]',
      '  node scripts/eval-offline.mjs --ask "问题" --gold "标准答案"   # 临时单题，跑完直接判',
      "参数: --dataset --limit --budget(默认65000) --repeat --out --only --ask --gold",
    ].join("\n"),
  );
  process.exit(0);
}

let items;
let datasetLabel;
if (args.ask) {
  datasetLabel = "单题(--ask)";
  items = [{ index: 1, id: "ask", question: args.ask, answer: args.gold ?? "", note: "" }];
} else {
  const datasetPath = path.resolve(ROOT, args.dataset);
  if (!fs.existsSync(datasetPath)) {
    console.error(`数据集不存在：${datasetPath}`);
    process.exit(1);
  }
  datasetLabel = path.basename(datasetPath);
  items = fs
    .readFileSync(datasetPath, "utf8")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .map((line, index) => {
      try {
        return { index: index + 1, ...JSON.parse(line) };
      } catch (error) {
        throw new Error(`数据集第 ${index + 1} 行不是合法 JSON：${error.message}`);
      }
    })
    .filter((item) => typeof item.question === "string" && item.question.trim().length > 0);
}

const selected = args.only
  ? items.filter((item) => String(item.id ?? "") === args.only)
  : (args.limit > 0 ? items.slice(0, args.limit) : items);

console.log(`数据集: ${datasetLabel}  题数: ${selected.length}  单题预算: ${args.budget}ms  重复: ${args.repeat}`);
console.log("─".repeat(72));

const records = [];
let total = 0;
let matchedCount = 0;

for (const item of selected) {
  for (let round = 1; round <= args.repeat; round += 1) {
    const id = String(item.id ?? `#${item.index}`);
    const goldText = String(item.answer ?? "").trim();
    process.stdout.write(`[${id}${args.repeat > 1 ? ` r${round}` : ""}] `);
    const run = await runOne(item.question, args.budget, `${id}-r${round}`);
    if (goldText.length === 0) {
      // 没给标准答案就只回显，不判分（--ask 不带 --gold 时走这里）
      records.push({
        id,
        round,
        question: item.question,
        gold: "",
        answer: run.answer,
        matched: null,
        reason: "未提供标准答案，仅回显",
        elapsedMs: run.elapsedMs,
        exitCode: run.exitCode,
        trace: run.trace,
        note: item.note ?? "",
      });
      console.log(`· ${(run.elapsedMs / 1000).toFixed(1)}s  未判分（只回显）`);
      console.log(`      回答: ${run.answer}`);
      continue;
    }
    const verdict = run.parseError
      ? { matched: false, reason: run.parseError }
      : judge(goldText, run.answer);
    total += 1;
    if (verdict.matched) matchedCount += 1;
    records.push({
      id,
      round,
      question: item.question,
      gold: String(item.answer ?? ""),
      answer: run.answer,
      matched: verdict.matched,
      reason: verdict.reason,
      elapsedMs: run.elapsedMs,
      exitCode: run.exitCode,
      trace: run.trace,
      note: item.note ?? "",
    });
    const mark = verdict.matched ? "✓" : "✗";
    console.log(`${mark} ${(run.elapsedMs / 1000).toFixed(1)}s  ${verdict.reason}`);
    console.log(`      标准: ${item.answer}`);
    console.log(`      回答: ${run.answer}`);
  }
}

const accuracy = total === 0 ? 0 : (matchedCount / total) * 100;
console.log("─".repeat(72));
console.log(total === 0 ? "本次没有可判分的题目（没给标准答案）" : `正确 ${matchedCount}/${total}  ·  ${accuracy.toFixed(2)}%`);

const stamp = new Date().toISOString().replace(/[:T]/g, "-").slice(0, 19);
const reportPath = path.resolve(ROOT, args.out || `eval/report-${stamp}.json`);
fs.mkdirSync(path.dirname(reportPath), { recursive: true });
fs.writeFileSync(
  reportPath,
  `${JSON.stringify({ dataset: datasetLabel, budgetMs: args.budget, repeat: args.repeat, total, matched: matchedCount, accuracy, records }, null, 2)}\n`,
  "utf8",
);
console.log(`报告: ${reportPath}`);
process.exit(0);
