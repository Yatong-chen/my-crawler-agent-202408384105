/** 工具注册表：Agent 只认 ToolDefinition，新增工具在这里挂一行即可。 */

import type { LlmClient } from "../core/llm.ts";
import type { ToolDefinition } from "../core/types.ts";
import { webSearchTool } from "./web-search.ts";
import { webFetchTool } from "./web-fetch.ts";
import { readPageTool } from "./read-page.ts";
import { readChartTool } from "./vision.ts";

export { webSearchTool, webFetchTool, readPageTool, readChartTool };

/**
 * CLI 与 runner 共用同一套工具，保证「本地能演示的」和「判题跑的」是同一份代码。
 * read_chart 需要模型客户端（图片要交给支持图片输入的模型），没传就只注册检索/抓取/读页。
 * 披露哪些工具由工具自己的能力声明 + 本题契约 + 当前阶段决定（core/agent.ts 的 specs()），注册表不做筛。
 */
export function createTools(llm?: LlmClient): ToolDefinition[] {
  const tools: ToolDefinition[] = [webSearchTool, webFetchTool, readPageTool];
  if (llm !== undefined) tools.push(readChartTool(llm));
  return tools;
}
