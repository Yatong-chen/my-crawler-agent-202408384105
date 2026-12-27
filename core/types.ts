/** 全项目共用的类型定义。 */

/** 一条来源（搜索结果或抓取到的网页）。 */
export interface Citation {
  readonly title: string;
  readonly url: string;
  readonly siteName: string | null;
  readonly snippet: string | null;
  readonly publishedAt: string | null;
}

/** 融合后的搜索命中，带打分信息，便于调试多后端融合效果。 */
export interface SearchHit extends Citation {
  /** RRF 融合分。 */
  readonly score: number;
  /** 命中该结果的搜索引擎。 */
  readonly backends: readonly string[];
}

/** 工具执行结果：text 给模型看，citations 给上层做引用展示。 */
export interface ToolOutcome {
  readonly text: string;
  readonly citations?: readonly Citation[];
  readonly meta?: Readonly<Record<string, unknown>>;
}

/** 工具执行上下文。 */
export interface ToolContext {
  /** 本次运行的绝对截止时间（毫秒时间戳），工具应据此收敛耗时。 */
  readonly deadline: number;
  readonly signal?: AbortSignal;
  readonly log: (message: string) => void;
}

/** 一个可注册给 Agent 的工具。 */
export interface ToolDefinition {
  readonly name: string;
  readonly description: string;
  /** OpenAI function calling 的 JSON Schema。 */
  readonly parameters: Readonly<Record<string, unknown>>;
  /**
   * 这个工具提供什么能力（"table"、"vision"……）。
   *
   * 渐进式披露靠它工作：Agent 拿到本题的输出契约后，只把“契约需要的能力”对应的工具
   * 摆到模型面前。留空表示“任何题都可能要用”（检索、抓取这种基础设施），常驻披露。
   */
  readonly capabilities?: readonly string[];
  readonly handler: (args: Record<string, unknown>, ctx: ToolContext) => Promise<ToolOutcome>;
}

/** 一次 Agent 运行的产物。 */
export interface AgentRunResult {
  readonly answer: string;
  readonly citations: readonly Citation[];
  readonly steps: number;
  readonly toolCalls: number;
  readonly elapsedMs: number;
  /** 降级、超时、工具失败等运行时备注，写进 trace 便于复盘。 */
  readonly notes: readonly string[];
}