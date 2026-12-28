/**
 * 输出契约（TaskContract）：从题面读出“这道题要交什么样的答案”，之后所有环节只读它。
 *
 * 为什么要有这一层：之前每遇到一种新题就加一个开关——
 *   `expectsLongAnswer()` 一套正则、`hiddenTools` 一张黑名单、11s/60s 两个收口预留、
 *   长答专用 prompt 段落……七个特例各自判断题型，加完能跑，但通用性没涨。
 * 换成“先把题面的输出要求解析成一份契约，再让工具披露、时间预算、答案整形、交卷校验
 * 全部从这一份契约推出来”，题型就不再是代码里的分支，而是数据。
 *
 * 解析只认“题面自己说的话”，不认任何具体题目/站点/人名：
 *   - 题面写了列名与顺序（"column names ... in order: Country, Name, ..."、题面里的 Markdown 表头）→ 列
 *   - 题面写了缺值写法（fill in "NA"、找不到填 NA）→ missingToken
 *   - 题面要的是一条目一行/一张表，还是单个值 → shape / format
 *   - 题面提到了总量（"共 35 处"、45 sites）→ expectedItems，用来估“要写多长”和校验完整性
 */

/** 答案形状：单个值（一行 30 字）还是整份清单（一条目一行）。 */
export type AnswerShape = "value" | "list";

/** 题目要求的能力：契约说需要什么，工具才被披露出来。 */
export type Capability = "table" | "vision";

export interface TaskContract {
  readonly shape: AnswerShape;
  /** 题面点名的列，按题面给的顺序；没点名就是空数组。 */
  readonly columns: readonly string[];
  readonly format: "value" | "lines" | "markdown-table";
  /** 缺值写法：题面要求填什么就填什么（"NA"、"未知"、空）。 */
  readonly missingToken: string;
  /** 题面提到的条目总量（"共 35 处"），没有就是 null。 */
  readonly expectedItems: number | null;
  readonly language: "zh" | "en" | "any";
  /** 本轮需要披露的能力。 */
  readonly needs: readonly Capability[];
  /**
   * 题面要的是“按某个指标排在最前的那一条”（最高赞/最多/第一/最贵/最早）。
   *
   * 这类题错起来特别像对的：模型会给一个人的“擅长领域画像”代替“他最高赞那一条的领域”。
   * 所以契约要把“排序取第 1”这件事显式标出来，落笔时不能退化成概括。
   */
  readonly wantsTop?: boolean;
  /**
   * 题面要的是“文件本身”的地址（图片/动图/视频/音频的直链），不是介绍这一页的网页。
   *
   * 和 wantsTop 同一类：从题面措辞里读出来的输出要求，下面所有环节只读它。
   * 拿到它之后，落笔要写文件直链，交卷要拦“拿网页地址顶替”的答案。
   */
  readonly wantsMedia?: boolean;
  /** 题面点名要的媒体类型（gif/动图 → animated，视频 → video）；没点名就是 undefined。 */
  readonly mediaKind?: "animated" | "video";
}

/** 输出基数的线索词：只说“要一条还是很多条”，不涉及任何主题。 */
const QUANTITY_CUES = /\blist\b|\ball\b|\bevery\b|\beach\b|所有|全部|逐一|逐一列出|各个|分别列出|清单|一览|列表|名单/i;
/** 反向线索：明确只要一个值的问法（“哪一年/是谁/多少个/哪个城市”）。 */
const SINGLE_VALUE_CUES = /哪一年|哪年|是哪一?个|是谁|多少|几几年|\bwhich\b|\bwho\b|\bwhen\b|\bhow many\b/i;

/** 题面里“列名清单”的几种常见写法，按可信度从前到后。 */
const COLUMN_INTROS: RegExp[] = [
  // The column names in the table should be as follows, in order: A, B, C
  /column(?:s)?\s+names?[^:：\n]{0,60}[:：]\s*([^\n]+)/i,
  // with the following columns / columns: A | B | C
  /columns?\s*(?:should\s+be|are)?\s*[:：]\s*([^\n]+)/i,
  // 字段为：A、B、C ／ 按 A、B、C 输出
  /(?:字段|列名)(?:为|是|：|:)\s*([^\n。；;]+)/,
  // 按“姓名、所属单位、研究方向”三列输出
  /按[“"「']([^”"」']+)[”"」']/,
  // 分为三列：姓名、单位、方向 ／ 按 姓名、单位、方向 三列
  /(?:分为|分成|按)\s*([^\n。；;：:]{2,80}?)\s*(?:[两三四五六七八九十\d]\s*列|各列)/,
  // including their location, type, area (in hectares), and the year of their recognition
  /\bincluding\s+(?:their|its|the)\s+([^\n.]+)/i,
  // 包含其地点、类型、面积和入选年份
  /(?:包含|包括)(?:其|该)?([^\n。；;]*?(?:、|，)[^\n。；;]*)/,
];

function cleanFieldName(raw: string): string {
  return raw
    .replace(/^[\s"'“”‘’\-–—*]+/, "")
    .replace(/[\s"'“”‘’*]+$/, "")
    .replace(/[（(][^）)]*[）)]\s*$/, "")
    .replace(/^(?:the|its|their|a|an)\s+/i, "")
    .trim();
}

/** 从一段文字里切出列名：逗号/顿号/竖线分隔，去掉“and”“和”“以及”。 */
function splitFields(text: string): string[] {
  const parts = text
    .replace(/\s+and\s+/gi, ",")
    .replace(/以及|和(?=[^，,]*$)/g, ",")
    .split(/[,，、|]/)
    .map(cleanFieldName)
    .filter((field) => field.length > 0 && field.length <= 40);
  // 连续分句只是说明、不是列名时（出现“请/必须/不要”这种动词），直接丢掉
  return parts.filter((field) => !/请|必须|不要|注意|please|must|should/i.test(field));
}

/** 题面里直接画了表头（| Country | Name |）时，以它为准——这是最不含糊的契约。 */
function columnsFromTemplate(question: string): string[] {
  const lines = question.split("\n").map((line) => line.trim());
  for (const line of lines) {
    if ((line.match(/\|/g) ?? []).length < 2) continue;
    const cells = line.replace(/^\|/, "").replace(/\|$/, "").split("|").map(cleanFieldName);
    const real = cells.filter((cell) => cell.length > 0 && !/^[-:\s]+$/.test(cell));
    if (real.length >= 2 && !/。|\.$/.test(real.join(""))) return real;
  }
  return [];
}

/** 解析列名：模板表头 > “in order:” > “columns:” > “including …”。 */
export function readColumns(question: string): string[] {
  const template = columnsFromTemplate(question);
  if (template.length >= 2) return template.slice(0, 12);
  for (const pattern of COLUMN_INTROS) {
    const match = pattern.exec(question);
    if (match === null) continue;
    const fields = splitFields(match[1] ?? "");
    // 一项要至少有 2 个字段才算“多列清单”，否则只是“包含某某”这种定语
    if (fields.length >= 2) return fields.slice(0, 12);
  }
  return [];
}

/** 缺值写法：题面怎么说就怎么填；没说但要求表格时默认 NA。 */
export function readMissingToken(question: string, wantsTable: boolean): string {
  const quoted = /(?:fill\s+in|write|use|填|写)\s*["“'']([A-Za-z\u4e00-\u9fa5_-]{1,8})["”'']/i.exec(question);
  if (quoted !== null) return quoted[1];
  const bare = /(?:not found|missing|找不到|未找到|缺失)[^.\n。]{0,12}?(?:fill\s+in\s+)?["“'']?([A-Za-z]{2,6})["”'']?/i.exec(question);
  if (bare !== null && /^n\/?a$|^null$|^none$|^未知$/i.test(bare[1])) return bare[1].toUpperCase();
  return wantsTable ? "NA" : "";
}

/** 题面提到的总量：“共 35 处”“45 sites”。用来估输出长度、也用来提醒别只写一行。 */
export function readExpectedItems(question: string): number | null {
  const zh = /共\s*(\d{1,4})\s*(?:处|个|条|项|座)/.exec(question);
  if (zh !== null) return Number(zh[1]);
  const en = /\b(\d{1,4})\s+(?:sites|items|entries|rows|films|titles|species|countries)\b/i.exec(question);
  if (en !== null) return Number(en[1]);
  return null;
}

function readFormat(question: string, columns: number): TaskContract["format"] {
  if (/markdown\s*(?:table|表格)|```markdown|\|\s*-{2,}/i.test(question) || (/\btable\b|表格/i.test(question) && columns >= 2)) {
    return "markdown-table";
  }
  if (/one\s+(?:item\s+)?per\s+line|一行一个|一条一行|每条一行|line\s+by\s+line/i.test(question)) return "lines";
  return "value";
}

function readShape(question: string, format: TaskContract["format"], columns: number): AnswerShape {
  if (format !== "value") return "list";
  if (columns >= 2) return "list";
  const quantity = QUANTITY_CUES.test(question);
  if (!quantity) return "value";
  // “一共多少个/哪几个/是谁”这种带基数线索但实质要单值的问法，仍按单值处理
  if (SINGLE_VALUE_CUES.test(question) && !/\blist\b|列出|逐一|一览|名单/i.test(question)) return "value";
  return "list";
}

function readLanguage(question: string): TaskContract["language"] {
  if (/[\u4e00-\u9fa5]/.test(question)) return "zh";
  if (/[A-Za-z]{3,}/.test(question)) return "en";
  return "any";
}

/** 契约入口：只读题面本身。hasImage 由调用方给（题面里的图片标记不算文字线索）。 */
export function readContract(question: string, options: { hasImage?: boolean } = {}): TaskContract {
  const columns = readColumns(question);
  const format = readFormat(question, columns.length);
  const shape = readShape(question, format, columns.length);
  const wantsTable = format === "markdown-table" || columns.length >= 2;
  const needs: Capability[] = [];
  // 清单题的数据几乎都长在表里（官方名录、统计表、List of …），所以只要是清单就披露表格工具；
  // 单值题不披露——给了它，模型会把预算花在找一张其实不需要的表上。
  if (shape === "list") needs.push("table");
  if (options.hasImage === true) needs.push("vision");
  return {
    shape,
    columns,
    format,
    missingToken: readMissingToken(question, wantsTable),
    expectedItems: readExpectedItems(question),
    language: readLanguage(question),
    needs,
    wantsTop: readWantsTop(question),
    wantsMedia: readWantsMedia(question),
    mediaKind: readMediaKind(question) ?? undefined,
  };
}

/**
 * 题面点名的媒体类型。
 *
 * 只读题面用词：写“gif/动图/动态图”就是要会动的，写“视频/mp4”就是要片子。
 * 按扩展名判类型是通用做法——一条 .jpg 缩略图冒充“gif 图”，点开就不是那张动图。
 */
function readMediaKind(question: string): "animated" | "video" | null {
  if (/(?:gif|动图|动态图|会动的图|动图表情)/i.test(question)) return "animated";
  if (/(?:视频|短片|录屏|mp4|webm|录像)/i.test(question)) return "video";
  return null;
}

/**
 * 题面要的是不是“文件本身”的地址。
 *
 * 只看题面自己的措辞：一处说要链接/地址/直链/下载，另一处点名要的是图/动图/gif/视频/壁纸
 * 这类文件型媒体。两句都在才成立——“年报的下载地址”是文件（PDF）但不属于这里的媒体范畴，
 * 由 web_fetch 的 PDF 通道处理；反过来“看这张图里写了什么”没有链接诉求，也不算。
 */
function readWantsMedia(question: string): boolean {
  const wantsLink = /(?:链接|地址|直链|网址|url|link|下载)/i.test(question);
  const mediaNoun = /(?:gif|apng|动图|图片|图像|图链接|图地址|照片|壁纸|表情包|截图|原图|封面图|视频|短片|音频|mp3|mp4|webm)/i;
  return wantsLink && mediaNoun.test(question);
}

/**
 * 判断题面要的是“排在最前的那一条”。
 *
 * 只看题面自己的措辞，不认任何具体题目：出现“最高/最多/第一/最早/最贵/排名第 1/获赞最高/销量第一”
 * 这类比较级或序数，就意味着答案必须来自**按该指标排序后的第 1 条**，不能是概括或范围。
 */
function readWantsTop(question: string): boolean {
  return /最(?:高|多|大|少|小|贵|便宜|早|晚|新|重|长|短)|第一(?:名|位)?|排名第\s*[1一]|获赞最高|点赞最多|销量第一|最受关注/i.test(question);
}

/** 兼容旧调用点：要整份清单就是“长答案题”。 */
export function expectsLongAnswer(question: string): boolean {
  return readContract(question).shape === "list";
}

/**
 * 按契约给资源额度：清单题要多轮、多抓、长结果；单值题收紧，避免在反爬站上打转。
 * 数字集中在这里，agent 里不再各写一个常量。
 */
export interface ToolBudget {
  readonly maxSteps: number;
  readonly maxToolCalls: number;
  readonly maxSearches: number;
  readonly maxToolChars: number;
  readonly maxAnswerChars: number;
}

export function budgetFor(contract: TaskContract): ToolBudget {
  // 清单题的额度要撑得住“整张表搬进上下文、再整张表写出去”；
  // 单值题收紧，避免在反爬站上打转。工具结果上限略高于 read_page 的单次视图预算，
  // 否则“表尾那一行 + 继续取提示”正好会被整段截掉。
  return contract.shape === "list"
    ? { maxSteps: 20, maxToolCalls: 60, maxSearches: 24, maxToolChars: 24_000, maxAnswerChars: 14_000 }
    : { maxSteps: 8, maxToolCalls: 30, maxSearches: 10, maxToolChars: 3_200, maxAnswerChars: 80 };
}

/** 预计输出 token 数：由“条目量 × 列数”推出，不再拍一个固定秒数。 */
export function expectedOutputTokens(contract: TaskContract): number {
  if (contract.shape === "value") return 60;
  const rows = Math.min(200, Math.max(3, contract.expectedItems ?? 40));
  const cols = Math.max(1, contract.columns.length > 0 ? contract.columns.length : 2);
  // 每格按 8 token（英文短语/数字），每行再加分隔与换行
  return Math.round(rows * (cols * 8 + 6) + 80);
}

/**
 * 收口预留：模型把答案“写出来”要的时间。
 *
 * 这个数原先按 22ms/token 估（一张 6 列 82 行的表要留 55s）。实测网关写出整张表只花了
 * 10~15s，留 55s 等于把三成预算锁死：模型明明还有“补 5 行/补一列”的机会，却被落笔线挡住，
 * 工具调用被拒（trace 里就是“回复到达时仅剩 56s，本轮工具调用不执行”）。
 * 改成 12ms/token + 8s 组织时间，夹在 8~40s——留够写，又不至于把取证提前掐死。
 * 平台网关把这条前提推翻了：一次调用实测 20~55s，留 8s 等于让最后一次作答在半空被 abort。
 * 现在夹在 30~45s（对齐网关单次调用耗时），仍由总预算的 40% 兜底。
 */
export function answerReserveMs(contract: TaskContract): number {
  const raw = expectedOutputTokens(contract) * 12 + 12_000;
  return Math.min(45_000, Math.max(30_000, raw));
}

/** 把契约渲染成系统提示里的一段：格式要求由题面解析结果生成，不是另写一套死提示词。 */
export function contractInstructions(contract: TaskContract): string {
  if (contract.shape === "value") {
    if (contract.wantsMedia === true) return MEDIA_LINK_INSTRUCTIONS;
    return "";
  }
  const lines: string[] = [
    "输出契约（由题面解析得到，逐条执行）：",
    "- 形状：一条目一行，不要写成一段话；第一条就是数据，前面不要“以下是……”。",
  ];
  if (contract.columns.length > 0) {
    lines.push(`- 列（按题面顺序，一格不能少）：${contract.columns.join(" | ")}`);
  }
  if (contract.format === "markdown-table") {
    lines.push("- 输出为 Markdown 表格：第一行表头，第二行分隔线，之后每行一条数据。");
    if (contract.columns.length > 0) lines.push(`- 表头就写：| ${contract.columns.join(" | ")} |`);
  }
  if (contract.missingToken.length > 0) {
    lines.push(`- 原表没有的格子填 ${contract.missingToken}，不要因为一格缺值就整条不写。`);
  }
  if (contract.expectedItems !== null) {
    lines.push(`- 题面提到总量约 ${contract.expectedItems} 条：写全，不要只给前几条。`);
  }
  if (contract.wantsTop === true) {
    lines.push(
      "- 这题要的是“排在最前的那一条”，不是范围、也不是画像：先把候选连同指标一起列出来（是谁、多少、何时），按指标排序，取第 1 条，只回答那一条的字段。",
      "- 禁止用“主要涉及……”“大致属于……”“涉及 A、B、C”这类概括代替那一条的具体内容；也不要顺带列第二名。",
    );
  }
  lines.push(
    "- 数据优先取自表格页：这类清单几乎都有现成的表（官方名录、统计表、百科整理页）。",
    "- 拿到名录/目录页就直接 read_page(url, want=\"table\") 取行列；同一个地址不要再用 web_fetch 抓一遍（正文抽取会把表压平，列对应关系就没了）。",
    "- read_page 说“已给第 a–b 行，共 N 行”时，若 N 比你写出的条目多，用 offset 续取，不要跳过。",
    "- 素材只覆盖一部分时，把核到的条目全部写出，末尾不写“其余未找到”；一行都不写才是零分。",
  );
  return lines.join("\n");
}

/**
 * 题面要文件直链时的落笔要求：只写文件地址本身。
 * 这条不是“某类题的提示词”，而是契约（wantsMedia）的渲染结果。
 */
const MEDIA_LINK_INSTRUCTIONS = [
  "输出契约（由题面解析得到，逐条执行）：",
  "- 题面要的是文件本身（图片/动图/视频）的地址：答案只写那一条文件直链（http… 结尾是 .gif/.jpg/.mp4 这种），不要写介绍页的网页地址，不要写 Markdown 图片语法，也不要附解释。",
  "- 文件直链在 web_fetch 返回的“页面图片/媒体直链”一段里；题面点名的是“动图/gif”，就挑那一段里标着「动图」「视频」的那条，别拿静态图或网页顶替。",
  "- 扩展名要和题面一致：要 gif/动图就只交 .gif/.apng，要视频就只交 .mp4/.webm；这一页没有对得上的，就换一页找，别用 .jpg 缩略图充数。",
  "- 挑哪一条要能对上题面的词：页面里若有小标题/图注说明这张图是什么（比如各版本的名字），按它来选；对不上就换一条，实在没有就写“无法确认”。",
].join("\n");

/** 文件型媒体的扩展名：用来判“这行答案是不是一条能直接打开的文件直链”。 */
const MEDIA_FILE_EXT = /\.(gif|apng|png|jpe?g|webp|avif|bmp|tiff?|mp4|webm|mov|m4v|mkv|mp3|m4a|ogg|wav)(?:$|[?#])/i;
const ANIMATED_FILE_EXT = /\.(gif|apng)(?:$|[?#])/i;
const VIDEO_FILE_EXT = /\.(mp4|webm|mov|m4v|mkv|m3u8)(?:$|[?#])/i;

export interface ContractIssue {
  readonly code: string;
  readonly detail: string;
}

/** 从答案里切出表格行（Markdown 竖线表、TSV 都认）。 */
function tableRows(answer: string): string[][] {
  const rows: string[][] = [];
  for (const raw of answer.split("\n")) {
    const line = raw.trim();
    if (line.length === 0) continue;
    if (line.includes("|")) {
      if (/^\|?[\s:|-]+$/.test(line)) continue;
      const cells = line.replace(/^\|/, "").replace(/\|$/, "").split("|").map((cell) => cell.trim());
      if (cells.length >= 2) rows.push(cells);
      continue;
    }
    if (line.includes("\t")) {
      const cells = line.split("\t").map((cell) => cell.trim());
      if (cells.length >= 2) rows.push(cells);
    }
  }
  return rows;
}

/**
 * 交卷前按契约自检：不判对错，只判“形状对不对”。
 * 形状不对时，模型通常还来得及补一轮——比交一张缺列的表更有价值。
 */
export function validateAnswer(answer: string, contract: TaskContract): ContractIssue[] {
  const issues: ContractIssue[] = [];
  /**
   * 题面要的是文件本身，交上来的却是网页地址：形状不对，但还能补。
   * 判据只看“这行是不是文件型地址”，与站点无关；没有链接（写的是“无法确认”）就不判。
   */
  if (contract.wantsMedia === true) {
    const link = /https?:\/\/[^\s，。；、)）"'<>]+/.exec(answer)?.[0] ?? "";
    const path = link.length > 0 && !MEDIA_FILE_EXT.test(link) ? link.slice(0, 70) : "";
    if (path.length > 0) {
      issues.push({
        code: "not-media-file",
        detail: `题面要的是图片/动图/视频文件本身，而这行写的是网页地址（${path}）：改成“页面图片/媒体直链”里那条文件 URL（.gif/.jpg/.mp4 这种），不要用页面地址顶替`,
      });
    }
    /**
     * 类型也要对上：题面写“gif/动图”却交了 .jpg，点开是一张静态图；
     * 写“视频”却交了 .gif，同样不是题面要的东西。判据只有扩展名，不看站点。
     */
    if (contract.mediaKind !== undefined && path.length === 0 && link.length > 0) {
      const wanted = contract.mediaKind === "animated" ? ANIMATED_FILE_EXT : VIDEO_FILE_EXT;
      if (!wanted.test(link)) {
        issues.push({
          code: "media-kind-mismatch",
          detail: `题面要的是${contract.mediaKind === "animated" ? "动图（gif）" : "视频"}，这行是 ${link.slice(-40)}：换那条扩展名对得上的直链（${contract.mediaKind === "animated" ? ".gif/.apng" : ".mp4/.webm"}），页面里没有就换一页找`,
        });
      }
    }
  }
  if (contract.shape === "value") return issues;
  let rows = tableRows(answer);
  // 没有明确列要求的清单（“列出全部影片”），答案就是一行一条，不必是表格
  if (rows.length === 0 && contract.columns.length === 0) {
    rows = answer
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.length > 0 && !line.startsWith("```") && !/^[-=*]{3,}$/.test(line))
      .map((line) => [line]);
  }
  if (rows.length === 0) {
    issues.push({ code: "no-rows", detail: "答案里没有可识别的条目行（每条数据应独占一行）" });
    return issues;
  }
  if (contract.columns.length >= 2) {
    const headerLike = rows.slice(0, 2);
    const wide = rows.filter((row) => row.length >= 2);
    if (wide.length > 0) {
      const widths = new Map<number, number>();
      for (const row of wide) widths.set(row.length, (widths.get(row.length) ?? 0) + 1);
      const mainWidth = [...widths.entries()].sort((a, b) => b[1] - a[1])[0][0];
      if (mainWidth < Math.min(contract.columns.length, 3)) {
        issues.push({
          code: "too-few-columns",
          detail: `多数行只有 ${mainWidth} 格，题面要求 ${contract.columns.length} 列（${contract.columns.join(" / ")}）`,
        });
      }
      const ragged = wide.filter((row) => row.length !== mainWidth).length;
      if (ragged > Math.max(2, Math.round(wide.length * 0.1))) {
        issues.push({ code: "ragged", detail: `有 ${ragged} 行的格数与其它行不一致` });
      }
      void headerLike;
    }
  }
  if (contract.missingToken.length > 0) {
    const empties = rows.flat().filter((cell) => cell.length === 0).length;
    if (empties > 0) {
      issues.push({ code: "empty-cells", detail: `有 ${empties} 格是空的，题面要求缺值填 ${contract.missingToken}` });
    }
  }
  if (contract.expectedItems !== null) {
    const data = contract.format === "markdown-table" ? Math.max(0, rows.length - 1) : rows.length;
    if (data * 2 < contract.expectedItems) {
      issues.push({
        code: "too-few-items",
        detail: `只写了 ${data} 条，题面提到约 ${contract.expectedItems} 条`,
      });
    }
  }
  return issues;
}
