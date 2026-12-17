/** 工具注册表：Agent 只认 ToolDefinition，新增工具在这里挂一行即可。 */

import type { LlmClient } from "../core/llm.ts";
import type { ToolDefinition } from "../core/types.ts";
import { webSearchTool } from "./web-search.ts";
import { webFetchTool } from "./web-fetch.ts";
import { readChartTool } from "./vision.ts";

export { webSearchTool, webFetchTool, readChartTool };

/**
 * CLI 与 runner 共用同一套工具，保证「本地能演示的」和「判题跑的」是同一份代码。
 * read_chart 需要模型客户端（图片要交给支持图片输入的模型），没传就只注册检索/抓取两个。
 */
export function createTools(llm?: LlmClient): ToolDefinition[] {
  const tools: ToolDefinition[] = [webSearchTool, webFetchTool];
  if (llm !== undefined) tools.push(readChartTool(llm));
  return tools;
}