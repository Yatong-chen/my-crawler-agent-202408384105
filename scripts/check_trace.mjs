#!/usr/bin/env node
/**
 * 本地校验：模拟评分平台对 trace / hb_result 的严格检查。
 * 用法: node check_trace.mjs <trace.jsonl>
 */
import fs from "node:fs";

const file = process.argv[2];
if (!file) {
  console.error("用法: node check_trace.mjs <trace.jsonl>");
  process.exit(2);
}

const raw = fs.readFileSync(file, "utf8");
const errors = [];
const lines = raw.split("\n");

if (raw.trim().length === 0) errors.push("文件为空，至少要有一条记录");
if (raw.endsWith("\n")) lines.pop(); // 末尾换行不算空行
lines.forEach((line, index) => {
  if (line.trim().length === 0) errors.push(`第 ${index + 1} 行是空行`);
});

const ALLOWED_KEYS = new Set(["seq", "turn", "time", "role", "content", "name", "arguments", "result", "source", "end_time"]);
const ROLES = new Set(["system", "user", "context", "assistant", "tool"]);

let expectedSeq = 0;
let count = 0;
for (const [index, line] of lines.entries()) {
  if (line.trim().length === 0) continue;
  count += 1;
  let obj;
  try {
    obj = JSON.parse(line);
  } catch {
    errors.push(`第 ${index + 1} 行不是合法 JSON`);
    continue;
  }
  if (Array.isArray(obj) || typeof obj !== "object" || obj === null) {
    errors.push(`第 ${index + 1} 行不是 JSON 对象`);
    continue;
  }
  for (const key of Object.keys(obj)) {
    if (!ALLOWED_KEYS.has(key)) errors.push(`第 ${index + 1} 行有多余字段 ${key}`);
  }
  if (obj.seq !== expectedSeq) errors.push(`第 ${index + 1} 行 seq 应为 ${expectedSeq}，实际 ${obj.seq}`);
  expectedSeq += 1;

  if (!Number.isInteger(obj.turn) || obj.turn < 0) errors.push(`第 ${index + 1} 行 turn 非法: ${obj.turn}`);
  if (!Number.isInteger(obj.time) || obj.time < 1e12) errors.push(`第 ${index + 1} 行 time 不是毫秒时间戳: ${obj.time}`);
  if (typeof obj.role !== "string" || !ROLES.has(obj.role)) errors.push(`第 ${index + 1} 行 role 非法: ${obj.role}`);

  for (const key of ["seq", "turn", "time", "role", "content", "name", "arguments", "result", "source"]) {
    if (key in obj && obj[key] === null) errors.push(`第 ${index + 1} 行协议字段 ${key} 为 null`);
  }

  if (obj.role === "tool") {
    if (typeof obj.name !== "string" || obj.name.length === 0) errors.push(`第 ${index + 1} 行 tool 缺少 name`);
    if (typeof obj.arguments !== "object" || obj.arguments === null || Array.isArray(obj.arguments)) {
      errors.push(`第 ${index + 1} 行 tool 的 arguments 必须是对象`);
    }
    if (typeof obj.result !== "string") errors.push(`第 ${index + 1} 行 tool 缺少字符串 result`);
    if ("content" in obj) errors.push(`第 ${index + 1} 行 tool 记录不应带 content`);
  } else if (typeof obj.content !== "string") {
    errors.push(`第 ${index + 1} 行 ${obj.role} 缺少字符串 content`);
  }
  if (obj.role === "assistant" && typeof obj.content === "string" && obj.content.length === 0) {
    // 允许：仅调用工具时正文可为空
  }
}

if (count === 0) errors.push("没有任何记录");
if (raw.length > 4 * 1024 * 1024) errors.push(`文件超过 4MiB（当前 ${raw.length} 字节）`);

if (errors.length > 0) {
  console.error("❌ 校验失败：");
  for (const item of errors) console.error("  - " + item);
  process.exit(1);
}
console.log(`✅ trace 校验通过：${count} 条记录，${raw.length} 字节`);