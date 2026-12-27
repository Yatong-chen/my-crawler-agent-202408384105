/**
 * 工具调用标记（DSML）解析。
 *
 * 背景：有些网关会把本该走 tool_calls 通道的调用直接写进正文，形状大致是
 *
 *   <|DSML|tool_calls>
 *   <|DSML|invoke name="web_search">
 *   <|DSML|parameter name="query" string="true">长安大学 海面目标检测</|DSML|parameter>
 *   </|DSML|invoke>
 *   </|DSML|tool_calls>
 *
 * 真机上竖线数量、全半角尖括号都不稳定（`<||DSML||`、`＜｜DSML｜`），
 * 所以先做一次归一化，再按 invoke / parameter 两级解析。
 *
 * 这里只做「把文本还原成结构化调用」，不判断该不该检索、不补检索词：
 * 拿回来的参数原样交给正常的工具执行链路，和模型走 tool_calls 通道时完全一致。
 */

/** 归一化后的标记前缀。 */
const MARK = "<|DSML|";
/**
 * 竖线串：真机上会出现 `|`、`||`、`<||DSML||`，还会被模型写成 `| |`（中间带空格）、
 * 全角 `｜ ｜`。这里统一用「一到四个竖线，允许中间夹空格」来匹配。
 */
const PIPE_RUN = "[|｜](?:[ \\t]*[|｜]){0,3}";

/** invoke 开头：`<|DSML|invoke name="web_search">`（尾部尖括号可能缺失）。 */
const INVOKE_RE = /<\|DSML\|[\s]*invoke\s+name\s*=\s*["“”']?([\w.:-]+)["“”']?[^>]{0,200}?>/gi;
/** invoke 开头但尖括号被截断时的退化写法。 */
const INVOKE_BARE_RE = /<\|DSML\|[\s]*invoke\s+name\s*=\s*["“”']?([\w.:-]+)/gi;
/** invoke 结束：`</|DSML|invoke>`（归一化后是 `<|DSML|/invoke>` 或 `<|DSML|invoke>` 收尾）。 */
const INVOKE_END_RE = /^<\|DSML\|[\s]*\/?\s*invoke/;
/** parameter：`<|DSML|parameter name="query" string="true">值</|DSML|parameter>`。 */
const PARAM_RE = /<\|DSML\|[\s]*parameter\s+name\s*=\s*["“”']?([\w.:-]+)["“”']?[^>]{0,200}?>\s*([\s\S]*?)\s*<\|DSML\|[\s]*\/?\s*parameter\s*>/gi;
/**
 * 参数被截断（缺少结束标签、或模型写到一半被掐断）时的宽松匹配：
 * 值一直取到下一个标记之前，够把半截 URL/检索词救回来。
 */
const PARAM_LOOSE_RE = /<\|DSML\|[\s]*parameter\s+name\s*=\s*["“”']?([\w.:-]+)["“”']?[^>]{0,200}?>\s*([\s\S]*?)(?=<\|DSML\||$)/gi;

export interface RecoveredCall {
  readonly name: string;
  /** 已经序列化成 JSON 的参数串，直接塞进 LlmToolCall 即可。 */
  readonly arguments: string;
}

export interface DsmlParse {
  /** 解析出来的调用（可能为空）。 */
  readonly calls: readonly RecoveredCall[];
  /** 去掉这些标记之后剩下的正文，可能为空。 */
  readonly residual: string;
}

/**
 * 把各种写法的标记统一成 `<|DSML|`。
 * 顺序很重要：先吃掉 `<`（或全角 `＜`）和可选的 `/`，再处理裸竖线形式，
 * 避免把已经归一化好的前缀二次替换。
 */
function canonicalize(text: string): string {
  return text
    .replace(new RegExp(`[＜<]\\s*[\\/／]?\\s*${PIPE_RUN}\\s*DSML\\s*${PIPE_RUN}`, "gi"), MARK)
    .replace(new RegExp(`(?<![<＜])${PIPE_RUN}\\s*DSML\\s*${PIPE_RUN}`, "gi"), MARK)
    .replace(/[＜<]\s*[\/／]\s*\|DSML\|/g, MARK);
}

/**
 * 没有 DSML 前缀、但仍然是“工具调用被写进正文”的痕迹：
 * `tool_calls>`、`calls>`、`invoke name=`、`parameter name=`。
 * 这些一旦混进答案就是零分，所以判定要宽，清洗时也要一并切掉。
 */
const BARE_MARKUP = /\b(?:tool_)?calls\s*[>＞]|\binvoke\s+name\s*=|\bparameter\s+name\s*=/i;

/** 正文里是否出现了工具调用标记（宁可多判一次重写，也不要把标记当答案交上去）。 */
export function hasToolCallMarkup(text: string): boolean {
  if (text.length === 0) return false;
  const canonical = canonicalize(text);
  return canonical.includes(MARK)
    || BARE_MARKUP.test(text)
    || /<\/?\s*[|｜]{1,2}\s*(tool_calls|invoke|parameter)/i.test(text);
}

/** 参数值清洗：去掉包裹引号、还原常见转义、压掉多余空白。 */
function cleanValue(raw: string): string {
  let value = raw.trim();
  value = value.replace(/^["“”']|["“”']$/g, "").trim();
  value = value
    .replace(/\\"/g, "\"")
    .replace(/\\n/g, " ")
    .replace(/\\t/g, " ")
    .replace(/\\u([0-9a-fA-F]{4})/g, (_, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)));
  return value.replace(/\s+/g, " ").trim();
}

/** 数值型参数保持 number，避免工具侧再做一次字符串判断。 */
const NUMERIC_PARAMS = new Set(["limit", "maxChars", "maxCharsPerPage", "top"]);

function toArguments(params: ReadonlyMap<string, string>): string {
  const args: Record<string, unknown> = {};
  for (const [key, raw] of params) {
    if (raw.length === 0) continue;
    if (NUMERIC_PARAMS.has(key) && /^\d{1,6}$/.test(raw)) {
      args[key] = Number(raw);
      continue;
    }
    args[key] = raw;
  }
  return JSON.stringify(args);
}

/** 有些模型会把调用写成 JSON：`{"name":"web_search","arguments":{"query":"…"}}`。 */
const JSON_CALL_RE = /["“]?name["”]?\s*:\s*["“]([\w.:-]+)["”][\s\S]{0,40}?["”]?(?:arguments|parameters)["”]?\s*:\s*(\{[\s\S]{0,800}?\})/g;

/**
 * 从一段正文里回收工具调用。
 * 只认工具名 + 参数都齐全的调用；残缺块直接丢掉，剩下的文字当正文返回。
 */
export function parseDsmlToolCalls(text: string): DsmlParse {
  const empty: DsmlParse = { calls: [], residual: stripToolCallMarkup(text) };
  if (text.length === 0) return empty;

  const canonical = canonicalize(text);
  if (!canonical.includes(MARK)) {
    // 没有 DSML 前缀时还可能是 JSON 形式的调用，试一次再放弃
    const jsonCalls = parseJsonToolCalls(text);
    if (jsonCalls.length > 0) return { calls: jsonCalls, residual: stripToolCallMarkup(text) };
    return { calls: [], residual: text.trim() };
  }

  const starts: { name: string; index: number; end: number }[] = [];
  INVOKE_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = INVOKE_RE.exec(canonical)) !== null) {
    starts.push({ name: match[1], index: match.index, end: match.index + match[0].length });
  }
  // 尖括号被截断（`<|DSML|invoke name="web_fetch"` 后面直接换行）时补一轮退化匹配
  if (starts.length === 0) {
    INVOKE_BARE_RE.lastIndex = 0;
    while ((match = INVOKE_BARE_RE.exec(canonical)) !== null) {
      starts.push({ name: match[1], index: match.index, end: match.index + match[0].length });
    }
  }
  if (starts.length === 0) return empty;

  const calls: RecoveredCall[] = [];
  for (const [position, item] of starts.entries()) {
    const next = starts[position + 1];
    const block = canonical.slice(item.end, next === undefined ? canonical.length : next.index);
    const params = new Map<string, string>();
    PARAM_RE.lastIndex = 0;
    let param: RegExpExecArray | null;
    while ((param = PARAM_RE.exec(block)) !== null) {
      const key = param[1];
      const value = cleanValue(param[2]);
      if (key.length > 0 && value.length > 0 && !params.has(key)) params.set(key, value);
    }
    // 严格匹配漏掉的参数（结束标签缺失/被截断）再补一遍，能救回半截 URL 或检索词
    PARAM_LOOSE_RE.lastIndex = 0;
    while ((param = PARAM_LOOSE_RE.exec(block)) !== null) {
      const key = param[1];
      const value = cleanValue(param[2].replace(/<\|DSML\|[\s\S]*$/, ""));
      if (key.length > 0 && value.length > 0 && !params.has(key)) params.set(key, value);
    }
    // 没有参数的调用无法执行（例如只有 invoke 头就被截断），跳过
    if (params.size === 0) continue;
    calls.push({ name: item.name, arguments: toArguments(params) });
  }

  const residual = stripToolCallMarkup(canonical);
  return { calls: calls.length > 0 ? calls : [], residual };
}

/** 把 JSON 形式的调用转成标准 arguments 串；解析不了的整条丢掉。 */
function parseJsonToolCalls(text: string): RecoveredCall[] {
  const calls: RecoveredCall[] = [];
  JSON_CALL_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = JSON_CALL_RE.exec(text)) !== null) {
    const name = match[1];
    const rawArgs = match[2];
    try {
      const parsed: unknown = JSON.parse(rawArgs);
      if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) continue;
      calls.push({ name, arguments: JSON.stringify(parsed) });
    } catch {
      continue;
    }
  }
  return calls;
}

/**
 * 去掉正文里的调用标记，留下真正的文字。
 * 标记之后的内容一律丢弃：那通常是模型在“模拟”工具返回，混进答案只会判错。
 *
 * keepLines：形状由调用方的输出契约决定。
 *   - false（单值题）：所有空白压成一个空格，答案落成一行；
 *   - true（清单/表格题）：只压行内空白，行与行原样保留——
 *     原来这里无条件 `.replace(/\s+/g, " ")`，整张表会被压成一行，判分按行比对时等于零分。
 */
export function stripToolCallMarkup(text: string, options: { keepLines?: boolean } = {}): string {
  if (text.length === 0) return "";
  const keepLines = options.keepLines === true;
  const normalized = canonicalize(text);
  const markCut = normalized.indexOf(MARK);
  const bare = BARE_MARKUP.exec(normalized);
  let cut = normalized.length;
  if (markCut >= 0) cut = markCut;
  if (bare !== null && bare.index < cut) cut = bare.index;
  const head = normalized.slice(0, cut);
  const filler = keepLines ? "" : " ";
  const stripped = head
    // 顺手清掉残留的伪标签（`<|tool_calls|>`、`invoke` 尾巴）
    .replace(/[＜<]\s*[\/／]?\s*[|｜]{1,4}[^>]{0,40}[|｜]{1,4}\s*[＞>]?/g, filler)
    .replace(INVOKE_END_RE, filler)
    .replace(PARAM_RE, filler);
  if (!keepLines) return stripped.replace(/\s+/g, " ").trim();
  return stripped
    .split("\n")
    .map((line) => line.replace(/[ \t\u00a0\u3000]+/g, " ").trim())
    .filter((line) => line.length > 0)
    .join("\n")
    .trim();
}