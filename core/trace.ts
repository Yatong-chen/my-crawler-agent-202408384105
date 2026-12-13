/**
 * 运行轨迹记录。
 *
 * 每一行是一个 JSON 对象，字段：seq / turn / time / role / content，
 * 工具调用额外带 name / arguments / result。判题平台要求 trace 是绝对路径的 .jsonl。
 */

import * as fs from "node:fs";
import * as path from "node:path";

export interface TraceEntry {
  readonly seq: number;
  readonly turn: number;
  readonly time: number;
  readonly role: "system" | "user" | "assistant" | "tool";
  readonly content: string;
  readonly name?: string;
  readonly arguments?: unknown;
  readonly result?: string;
  readonly meta?: Readonly<Record<string, unknown>>;
}

const RESULT_LIMIT = 1_200;

export class TraceRecorder {
  readonly filePath: string;
  private readonly entries: TraceEntry[] = [];
  private seq = 0;

  constructor(filePath: string) {
    this.filePath = filePath;
  }

  private append(entry: Omit<TraceEntry, "seq" | "time">): void {
    this.entries.push({ seq: this.seq, time: Date.now(), ...entry });
    this.seq += 1;
  }

  user(content: string): void {
    this.append({ turn: 1, role: "user", content });
  }

  system(content: string): void {
    this.append({ turn: 1, role: "system", content });
  }

  assistant(content: string, toolCalls?: readonly { name: string; arguments: string }[]): void {
    if (toolCalls !== undefined && toolCalls.length > 0) {
      for (const call of toolCalls) {
        this.append({ turn: 1, role: "assistant", content, name: call.name, arguments: safeJson(call.arguments) });
      }
      return;
    }
    this.append({ turn: 1, role: "assistant", content });
  }

  tool(name: string, args: unknown, result: string): void {
    const trimmed = truncateSafe(result, RESULT_LIMIT);
    this.append({
      turn: 1,
      role: "tool",
      content: trimmed,
      name,
      arguments: args,
      result: trimmed,
    });
  }

  note(message: string, meta?: Readonly<Record<string, unknown>>): void {
    this.append({ turn: 1, role: "system", content: message, meta });
  }

  /** 写入磁盘，返回绝对路径。 */
  write(): string {
    const absolute = path.resolve(this.filePath);
    fs.mkdirSync(path.dirname(absolute), { recursive: true });
    const body = this.entries.map((entry) => JSON.stringify(entry)).join("\n");
    fs.writeFileSync(absolute, `${body}\n`, "utf-8");
    return absolute;
  }
}

function safeJson(raw: string): unknown {
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return raw;
  }
}

/** 按字符截断，避免把 emoji / 生僻字切成半个代理对导致 JSONL 出现乱码。 */
function truncateSafe(text: string, limit: number): string {
  if (text.length <= limit) return text;
  let end = limit;
  const code = text.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  return `${text.slice(0, end)}…`;
}