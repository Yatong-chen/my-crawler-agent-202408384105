/**
 * 统一日志出口。
 *
 * CLI 模式把日志写到 stdout（方便看工具调用过程）；
 * runner（判题链路）会切到 stderr，保证 stdout 上只有 <hb_result> 一段机器可解析的输出。
 */

export type LogSink = "stdout" | "stderr" | "silent";

let sink: LogSink = "stdout";

const colorEnabled = Boolean(process.stdout.isTTY)
  && process.env.NO_COLOR === undefined
  && process.env.TERM !== "dumb";

const paint = (code: string, text: string): string =>
  colorEnabled ? `\u001B[${code}m${text}\u001B[0m` : text;

export const bold = (text: string): string => paint("1", text);
export const dim = (text: string): string => paint("2", text);
export const red = (text: string): string => paint("31", text);
export const green = (text: string): string => paint("32", text);
export const yellow = (text: string): string => paint("33", text);
export const cyan = (text: string): string => paint("36", text);

/** 切换日志去向。 */
export function setLogSink(next: LogSink): void {
  sink = next;
}

/** 输出一行日志。 */
export function log(message = ""): void {
  if (sink === "silent") return;
  const stream = sink === "stderr" ? process.stderr : process.stdout;
  stream.write(`${message}\n`);
}

/** 工具调用统一格式：✓ web_search  {"query":"..."} */
export function logTool(name: string, detail: string): void {
  log(`${green("✓")} ${bold(name)} ${dim(detail)}`);
}