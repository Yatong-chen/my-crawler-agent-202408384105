/** 工具注册表：Agent 只认 ToolDefinition，新增工具在这里挂一行即可。 */

import type { ToolDefinition } from "../core/types.ts";
import { webSearchTool } from "./web-search.ts";
import { webFetchTool } from "./web-fetch.ts";

export { webSearchTool, webFetchTool };

/** CLI 与 runner 共用同一套工具，保证「本地能演示的」和「判题跑的」是同一份代码。 */
export function createTools(): ToolDefinition[] {
  return [webSearchTool, webFetchTool];
}