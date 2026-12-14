/**
 * 运行轨迹记录（严格按评测平台的校验规则输出）。
 *
 * 平台规则要点：
 *   - 每行一个完整 JSON，UTF-8，无空行；
 *   - seq 从 0 连续递增；turn 从 1 开始，首轮之前的系统提示用 0；
 *   - time 为 Unix 毫秒时间戳；
 *   - 角色只用 system / user / context / assistant；
 *   - 工具调用单独一条记录：role=tool + name + 对象 arguments + result（可带 end_time）；
 *   - 不允许出现多余字段、重复字段或 null 的协议字段。
 */

import * as fs from "node:fs";
import * as path from "node:path";

const RESULT_LIMIT = 4_000;
const CONTENT_LIMIT = 20_000;

export class TraceRecorder {
  readonly filePath: string;
  private readonly entries: Record<string, unknown>[] = [];
  private seq = 0;
  private turn = 1;

  constructor(filePath: string) {
    this.filePath = filePath;
  }

  get size(): number {
    return this.entries.length;
  }

  /** 每轮模型调用开始时调用，工具记录归到这一轮。 */
  beginTurn(turn: number): void {
    this.turn = Math.max(1, Math.trunc(turn));
  }

  /** 首轮之前的系统提示，turn 固定为 0。 */
  system(content: string): void {
    this.push(0, "system", { content: clampText(content, CONTENT_LIMIT) });
  }

  user(content: string): void {
    this.push(this.turn, "user", { content: clampText(content, CONTENT_LIMIT) });
  }

  /** 助手消息；只调用工具时正文可以是空字符串。 */
  assistant(content: string): void {
    this.push(this.turn, "assistant", { content: clampText(content ?? "", CONTENT_LIMIT) });
  }

  /** 工具调用记录：不带 content，只有 name / arguments / result。 */
  tool(name: string, args: unknown, result: string, endTime?: number): void {
    const extras: Record<string, unknown> = {
      name,
      arguments: asPlainObject(args),
      result: clampText(result, RESULT_LIMIT),
    };
    if (endTime !== undefined) extras.end_time = endTime;
    this.push(this.turn, "tool", extras);
  }

  /** 上下文补充（例如预检索摘要），source 为可选的来源标识。 */
  context(content: string, source?: string): void {
    const extras: Record<string, unknown> = { content: clampText(content, CONTENT_LIMIT) };
    if (source !== undefined && source.length > 0) extras.source = source;
    this.push(this.turn, "context", extras);
  }

  private push(turn: number, role: string, extras: Record<string, unknown>): void {
    this.entries.push({ seq: this.seq, turn, time: Date.now(), role, ...extras });
    this.seq += 1;
  }

  /** 写入磁盘，返回绝对路径。 */
  write(): string {
    const absolute = path.resolve(this.filePath);
    fs.mkdirSync(path.dirname(absolute), { recursive: true });

    if (this.entries.length === 0) {
      this.user("（本次运行没有产生记录）");
    }

    // 末尾不留空行，避免平台按行校验时把空行当格式错误。
    const body = this.entries.map((entry) => JSON.stringify(entry)).join("\n");
    fs.writeFileSync(absolute, body, "utf-8");
    return absolute;
  }

  /** 把已有内容渲染成字符串，供调试时打印。 */
  toText(): string {
    return this.entries.map((entry) => JSON.stringify(entry)).join("\n");
  }
}

/** arguments 必须是对象，模型偶尔给出数组或字符串时包一层，避免类型错误。 */
function asPlainObject(args: unknown): Record<string, unknown> {
  if (args !== null && typeof args === "object" && !Array.isArray(args)) {
    return args as Record<string, unknown>;
  }
  if (args === undefined || args === null) return {};
  return { input: args };
}

/** 按字符截断，避免把 emoji / 生僻字切成半个代理对导致出现乱码。 */
function clampText(text: string, limit: number): string {
  if (text.length <= limit) return text;
  let end = limit;
  const code = text.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  return `${text.slice(0, end)}…`;
}