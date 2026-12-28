/**
 * 答案格式归一：只做与题目内容无关的机械处理。
 *
 * 边界（很重要）：
 *   - 这里不判断题目类型，不猜答案，不换算单位，不改数值；
 *   - 只把模型输出整理成「可直接判分的一行」：去 Markdown、去引用编号、压行、去掉叙述主语。
 *   - 任何“这个值不太对，我替模型改成另一个值”的逻辑都不允许出现在这个文件里。
 */

import { stripToolCallMarkup } from "./dsml.ts";

/**
 * 模型明确表示“查不到”的措辞，命中说明这次没给出有效答案。
 * “未提供/未给出/未包含”这类写法同样是交白卷：它们看着像事实陈述，
 * 实际是在说“材料里没有”，判分时和“不知道”完全等价。
 */
export const GIVE_UP_PATTERN = /无法确认|无法核实|确认不了|未检索到|无法确定|无法判断|没有找到|未找到|不知道|不明确|不详|未知|不确定|暂无|未标注|未提及|未说明|未公开|未提供|未给出|未包含|未列出|没有提供|没有给出|未获证据|未获取|未取得|未获知|没有证据|缺乏证据|证据不足|查不到|未查到|尚未找到|资料不足|材料里没有|材料中没有|材料未提及|材料未提供|图中没有|待确认|无相关|候选值|候选答案|只能推测|无法给出|没有具体|未具体|未在.{0,10}?(?:给出|提供|列出|标注|提及|说明|公开|披露|包含|找到|查到|检索到|获取)|(?:材料|资料|原文|文中|页面|检索结果|结果|摘要|报道)(?:中|里|内|上)?(?:没有|未见|未|找不到|不含|缺)/;

export function isGiveUp(text: string): boolean {
  return GIVE_UP_PATTERN.test(text);
}

/** 一条答案按小问切开后的放弃判定。 */
export interface GiveUpSplit {
  /** 整条答案每一段都在说“材料里没有”（多小问时逐段都放弃）。 */
  readonly allGiveUp: boolean;
  /** 被判定为放弃的片段。 */
  readonly giveUpParts: readonly string[];
  /** 有实际内容的片段。 */
  readonly solidParts: readonly string[];
}

/** 单段长度上限：再长的多半是叙述句，不按“放弃片段”处理。 */
const GIVE_UP_PART_MAX = 48;

/**
 * 一段是不是“放弃片段”。
 *
 * 只看两件事：①命中放弃/缺失措辞；②通篇没有任何具体值（数字、日期、引号专名、英文署名）。
 * 后者是关键：真实答案通常带着一个值，而“XX论文第一作者未在材料中给出”这种解释性措辞
 * 一个值都没有——它是在说“没查到”，不是“不存在”。
 */
function looksLikeGiveUpPart(part: string): boolean {
  if (!GIVE_UP_PATTERN.test(part)) return false;
  if (/\d/.test(part)) return false;
  if (/[「『“"《][^」』”"》]{2,}/.test(part)) return false;
  return part.replace(/\s/g, "").length <= GIVE_UP_PART_MAX;
}

/**
 * 按小问切分答案并判断每段是不是放弃。
 *
 * 原来只按“整条答案 ≤24 字且含放弃措辞”判断，两个小问各写一句“未在材料中给出”
 * 加起来 39 字就漏过去了——明明一句有效信息都没有，却被当成正常答案交卷。
 */
export function splitGiveUpAnswer(text: string): GiveUpSplit {
  const value = (text ?? "").trim();
  const parts = value
    .split(/[；;。\n]+/)
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  const giveUpParts: string[] = [];
  const solidParts: string[] = [];
  for (const part of parts) {
    if (looksLikeGiveUpPart(part)) giveUpParts.push(part);
    else solidParts.push(part);
  }
  return {
    allGiveUp: parts.length > 0 && giveUpParts.length === parts.length,
    giveUpParts,
    solidParts,
  };
}

/** 完全放弃的短答（整句就是一句放弃措辞）。 */
const BARE_GIVE_UP = /^(未标注|未提及|未说明|未公开|未知|不详|暂无|待确认|无数据|暂无数据|无|n\/?a|none)[\s。.]*$/i;

/** 纯枚举形态：数字（含全角、中文序号）用顿号/逗号/分号连起来。 */
const ENUM_LIST = /^[\d０-９一二三四五六七八九十]{1,2}(?:\s*[、,，;；.．]\s*[\d０-９一二三四五六七八九十]{1,2})+$/;

const CN_NUMERAL: Readonly<Record<string, number>> = {
  一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10,
};

/** 把“2、6”拆成 [2, 6]；“一、二、三”也认；有非数字项就返回 null。 */
function enumItems(value: string): number[] | null {
  const parts = value
    .split(/[、,，;；.．]/)
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  const items: number[] = [];
  for (const part of parts) {
    const halfWidth = part.replace(/[０-９]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0));
    if (/^\d+$/.test(halfWidth)) {
      items.push(Number(halfWidth));
      continue;
    }
    if (part.length === 1 && CN_NUMERAL[part] !== undefined) {
      items.push(CN_NUMERAL[part]);
      continue;
    }
    return null;
  }
  return items;
}

/** 枚举里的每个数字都能在已取证材料里找到（尾数对齐），说明它有据可依。 */
function enumHasEvidence(items: readonly number[], evidence: readonly string[] | undefined): boolean {
  if (evidence === undefined || evidence.length === 0) return false;
  const haystack = evidence.join("\n");
  return items.every((item) => new RegExp(`(?:^|[^\\d])${item}(?:[^\\d]|$)`).test(haystack));
}

/**
 * “1、2、3、4…”这种从 1 开始、连续递增的短序号才是占位。
 *
 * 上一版只看“数字＋顿号＋数字”的形态：fast.ai 折线题正确答案“2、6”被连打回两次，
 * 最后靠“保留原答案”才没把对的改错。真实答案（2、6 / 2, 4 / 1、3、5）都带间隔，
 * 所以判据要落在“是否像序号占位”上，而不是“有没有数字”。
 */
function isEnumPlaceholder(value: string, evidence?: readonly string[]): boolean {
  if (!ENUM_LIST.test(value)) return false;
  const items = enumItems(value);
  if (items === null || items.length < 3) return false;
  if (enumHasEvidence(items, evidence)) return false;
  return items.every((item, index) => item === index + 1);
}

export interface PlaceholderContext {
  /** 题面原文（保留给需要“题面是不是要求枚举”的判断用）。 */
  readonly question?: string;
  /** 已取证材料：答案里的数字在材料里出现过，就不再按占位处理。 */
  readonly evidence?: readonly string[];
}

/**
 * 占位答案：看起来“有输出”，实际没答任何东西。
 * 这类答案在判分里等价于白卷，必须触发“换来源重新取证”，不能直接收口。
 */
export function isPlaceholderAnswer(text: string, context?: PlaceholderContext): boolean {
  const value = (text ?? "").trim();
  if (value.length === 0) return true;
  if (BARE_GIVE_UP.test(value)) return true;
  // 只保留“真放弃”的强措辞：正常答案里偶尔出现“未提及”属于描述，不算占位
  if (isGiveUp(value) && value.length <= 24) return true;
  // 多小问逐段放弃（“A 未在材料中给出；B 未在材料中给出”）：没有任何一段给出值
  if (splitGiveUpAnswer(value).allGiveUp) return true;
  if (isEnumPlaceholder(value, context?.evidence)) return true;
  // 全是单字片段（“张；李”）说明是硬凑的，等于没答。
  // 纯数字片段要排除：正确答案“2、6”切出来也是两段单字，但它是有内容的枚举。
  const segments = value.split(/[；;、,，\s]+/).filter((segment) => segment.length > 0);
  if (segments.length >= 2
    && segments.every((segment) => segment.length <= 1 && !/^[\d０-９]$/.test(segment))) {
    return true;
  }
  return false;
}

/**
 * 判分格式上限。
 * 原来定 40，结果把“10^27 对应 ronna，符号 R；10^-30 对应 quecto，符号 q”这种
 * 两小问答案的后半截直接切掉了——内容全对却因为截断判错。多小问的题目本身就需要 60~80 字，
 * 所以放到 80，并且优先在条目分隔符处断开，不要再把最后一项切成半句。
 */
export const MAX_ANSWER_CHARS = 80;

/**
 * 工具调用标记的残留：`<|DSML|`、`invoke name=`、`parameter name=`、`tool_calls>`。
 * 这类内容一旦被当答案交上去，平台解析不到，等于空手。
 */
const MARKUP_RESIDUE = /[|｜](?:[ \t]*[|｜]){0,3}\s*DSML\s*[|｜](?:[ \t]*[|｜]){0,3}|invoke\s+name\s*=|parameter\s+name\s*=|\b(?:tool_)?calls\s*[>＞]/i;

export function hasMarkupResidue(text: string): boolean {
  return MARKUP_RESIDUE.test(text ?? "");
}

/** 计划句的开头：我、我们、接下来、首先、让我…… */
const PLAN_HEAD = /^(?:那么|好的?|嗯|接下来|下面|现在|首先|然后|我|我们|让我|先)/;
/** 动作动词：出现在计划句里表示“还没做/准备去做”。 */
const ACTION_VERB = /查看|打开|检索|搜索|抓取|访问|浏览|核对|确认|查找|进入|阅读|获取|尝试|跟进|翻页|点开|查一下|搜一下|去查/;
/** 以动作动词开头的短句（“打开通知公告栏目看看”）。 */
const ACTION_START = /^(?:查看|打开|检索|搜索|抓取|访问|浏览|核对|确认|查找|进入|阅读|获取|尝试)/;
/** 句尾落在“页/栏目/列表/网站”上：这是行动目标，不是答案。 */
const PLAN_TAIL = /(?:列表页|栏目页|栏目|页面|网站|站内搜索|下一页|分页|入口)\s*[。.]?$/;
/** 这些词出现时说明问的是“方法/流程”，即使带动作动词也不是计划句。 */
const PROCEDURE_WORD = /方法|步骤|流程|方式|技巧|原理|定义|含义|区别|原因|影响|作用/;

/**
 * “我会查看该学院的本科生通知列表页”这类过程描述：看起来有内容，实际不是答案。
 * 判分只看最终字符串，交计划句必错，必须打回去重新落笔。
 */
export function isPlanSentence(text: string): boolean {
  const value = (text ?? "").trim();
  if (value.length < 6) return false;
  if (PROCEDURE_WORD.test(value)) return false;
  const first = value.split(/[。；;，,\n]/)[0]?.trim() ?? value;
  if (first.length < 6) return false;
  if (!ACTION_VERB.test(first)) return false;
  // 带数字/日期/成组结构的句子更像结论；计划句通常一个具体值都没有
  if (/\d|(?:19|20)\d{2}/.test(first)) return false;
  if (PLAN_HEAD.test(first) || ACTION_START.test(first)) return true;
  // 没有主语但句尾落在“列表页/栏目/网站”上，同样是“准备去哪看”，不是答案
  return PLAN_TAIL.test(first);
}

/**
 * 不能直接交卷的草稿：空、占位、工具标记残留、计划句。
 * 与 isPlaceholderAnswer 的区别是：这里也管“有内容但答非所问”的过程描述。
 */
export function isNonAnswer(text: string): boolean {
  const value = (text ?? "").trim();
  if (value.length === 0) return true;
  if (isPlaceholderAnswer(value)) return true;
  if (hasMarkupResidue(value)) return true;
  return isPlanSentence(value);
}

/**
 * 纯数值并列答案的分隔符统一成顿号（“2；6”→“2、6”，“2,6”→“2、6”）。
 *
 * 判分要的是那几个序号本身，模型换行时写成分号只是习惯。
 * 只在“整行只有数字和分隔符”时动手：`1,234.5`、`2024-08-01` 这类含小数点/连字符的写法一律不碰。
 */
export function unifyNumericListSeparators(text: string): string {
  if (!/^[\d\s；;，,、]+$/.test(text) || !/\d/.test(text)) return text;
  return text.replace(/\s*[；;，,]\s*/g, "、").replace(/\s+/g, "");
}

/**
 * 把模型输出压成「可直接判分」的一行答案。
 * 判分只看答案本身，长篇解释、引用编号、分点都会导致匹配失败。
 */
export function toTerseAnswer(raw: string): string {
  // 先剥掉工具调用标记：模型偶尔把调用写进正文，带着标记交上去等于空卷
  const withoutMarkup = stripToolCallMarkup(raw ?? "");
  let text = (withoutMarkup.length > 0 ? withoutMarkup : (raw ?? "")).trim();
  if (text.length === 0) return "";

  text = text
    .replace(/```[a-zA-Z]*\n?/g, "")
    .replace(/\*\*|__/g, "")
    .replace(/\[\d+\]/g, "")
    .replace(/^[ \t]*[>#\-*•]+[ \t]*/gm, "")
    .replace(/^(最终答案|答案|答|结论)[:：]\s*/i, "")
    // 判分要精确值，"约 5.6 万"这类模糊前缀先去掉
    .replace(/^(约|大约|约为|大概是|接近|超过|多于|不到|近)\s*/, "")
    .trim();

  // 纯数值并列答案（“2；6”“2,6”“2 和 6”整理后的写法）统一成分隔符：
  // 判分要的是那几个序号本身，模型换行时写成分号只是习惯，不该改变答案形态。
  text = unifyNumericListSeparators(text);

  text = stripNarrativeHead(text)
    .replace(/[。]\s*$/, "")
    .replace(/(左右|上下|余)$/, "")
    .trim();
  text = stripUnitTail(text);

  const firstLine = text.split(/\n+/).find((line) => line.trim().length > 0)?.trim() ?? "";
  if (firstLine.length === 0) return "";

  // 答案后面常被模型塞上“（就读于xx大学）”这类补充说明，判分只认前半段；
  // 但“（112, 96）”这种纯数值括号是答案结构本身，不能当括注删掉
  const withoutTail = stripTailNote(firstLine);
  if (withoutTail.length > 0 && withoutTail.length <= MAX_ANSWER_CHARS) return withoutTail;
  if (firstLine.length <= MAX_ANSWER_CHARS) return firstLine;

  const sentence = firstLine.split(/[。！？!?]/)[0]?.trim() ?? "";
  if (sentence.length > 0 && sentence.length <= MAX_ANSWER_CHARS) return sentence;
  // 还是超长：尽量在条目分隔符处断开，别把最后一项切成“符号”这种半截
  const head = firstLine.slice(0, MAX_ANSWER_CHARS);
  const cut = Math.max(head.lastIndexOf("；"), head.lastIndexOf(";"), head.lastIndexOf("，"), head.lastIndexOf(","), head.lastIndexOf("、"));
  if (cut > MAX_ANSWER_CHARS / 2) return head.slice(0, cut).trim();
  return head.trim();
}

/**
 * “0.1% 的 token”“16 条通知里的本科生通知”这类带量词尾巴的写法，
 * 判分只要前面那个带单位的数，后面的定语掐掉；不是“数值+单位+的”结构就不动。
 */
function stripUnitTail(text: string): string {
  const match = /^([+\-]?\d[\d.,]*\s*(?:%|％|万|亿|千|百|元|美元|港元|人民币|人|条|个|篇|次|家|名|位))\s*的\s*.{1,24}$/u.exec(text);
  return match === null ? text : match[1].trim();
}

/**
 * 去掉答案末尾的说明性括注（“……（画家）”“5 万（人民币）”）。
 * 括号里只有数字、小数点、逗号这类符号时视为答案结构，原样保留；
 * 只有一两个字母的同样是结构——“quecto（q）”里的 q 是题目要的符号，
 * “32（位）”里的字也是答案的一部分，当成说明删掉会把第二小问直接吃掉。
 */
function stripTailNote(line: string): string {
  const match = /^(.*?)\s*[（(]([^（()）]{0,40})[)）]\s*[。．.]?$/u.exec(line);
  if (match === null) return line;
  const note = match[2].trim();
  if (!/[\u4e00-\u9fa5A-Za-z]/.test(note)) return line;
  // 括号里是纯符号/单位/版本号（q、R、kg、v2、±0.5）：属于答案本身，别删
  if (/^[A-Za-z0-9%‰°℃^_/+\-.·\s]{1,4}$/.test(note)) return line;
  const head = match[1].trim();
  return head.length > 0 ? head : line;
}

/**
 * 把“112 和 96；14 和 12；0.88 和 0.12”这种成组叙述整理成标准成组写法。
 *
 * 只在两个条件同时成立时动手：
 *   1. 题目明确要求成组对应（含“分别/各自/对应”）；
 *   2. 答案本身已经是「若干组、每组两个纯数值」的结构，只是用“和”连接。
 * 任何一步不满足都原样返回——这不是改答案，只是把已有的分组换一种标点写法。
 */
/**
 * 计数题写成中文数字（“五个”“十二人”）时换成阿拉伯数字。
 * 判分按数值比，五个 vs 5 会被当成答错；这只是同一数值的另一种写法，不是改答案。
 * 只对“问数量”的题动手，且答案本身必须是纯数字词（可选带量词）。
 */
const COUNT_QUESTION = /几(?:个|人|位|条|名|家|次|项|篇|所|台|种|部|款)|多少(?:个|人|位|条|名|家|次|项|篇|所|台|种|部|款)?|数量|共有|共计|总共|总数/;
const CN_COUNT = /^([一二三四五六七八九十百两]{1,4})\s*(个|人|位|条|名|家|次|项|篇|所|台|种|部|款)?$/;

function cnToInt(sequence: string): number | null {
  const digit: Record<string, number> = { 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
  let total = 0;
  let current = 0;
  for (const ch of sequence) {
    if (ch === "十" || ch === "百") {
      const unit = ch === "十" ? 10 : 100;
      total += (current === 0 ? 1 : current) * unit;
      current = 0;
      continue;
    }
    const value = digit[ch];
    if (value === undefined) return null;
    current = value;
  }
  const result = total + current;
  return result > 0 ? result : null;
}

export function normalizeCountAnswer(answer: string, question: string): string {
  if (!COUNT_QUESTION.test(question)) return answer;
  const match = CN_COUNT.exec(answer.trim().replace(/[。.]$/, ""));
  if (match === null) return answer;
  const value = cnToInt(match[1]);
  if (value === null) return answer;
  return `${value}${match[2] ?? ""}`;
}

/**
 * 枚举题的答案常被写成“第 2、6 个 epoch”这种带序号、量词的自然句。
 * 判分要的是那几个值本身，而且多值题要求每个值都是独立 token
 * （“2”紧挨着“6”会被当成一个数字，整段判为未答）。
 *
 * 这里只做“剥掉序号/量词外壳 + 换分隔符”，数值一个不动：
 *   第 2、6 个 epoch  →  2；6
 *   epoch 2、6        →  2；6
 * 触发条件收得很紧——整条答案必须就是“若干数字用顿号/逗号/和连着”，
 * 前面最多一个“第”或一个英文量词（epoch/top 这类），每个数字后最多一个量词、
 * 末尾最多一个英文名词（题目问的那个词）。
 * 只要答案里还有别的内容（单位、比较词、括号分组、多个小问的叙述），原样返回。
 */
const ENUM_LIST_ANSWER = new RegExp(
  "^([A-Za-z][A-Za-z.\\-]{0,11}\\s*)?第?\\s*([+-]?\\d[\\d,]*(?:\\.\\d+)?)\\s*(?:个|名|位|条|次|项|篇|所|台|种|部|款)?"
  + "((?:\\s*[、,，和与]\\s*第?\\s*[+-]?\\d[\\d,]*(?:\\.\\d+)?\\s*(?:个|名|位|条|次|项|篇|所|台|种|部|款)?)+)"
  + "\\s*(?:[A-Za-z]{0,12})?$",
);

/**
 * 只命中一个点时的写法（“第2个 epoch”“epoch 2”）。
 * 判分要的是裸值，留着“第…个 epoch”这层外壳会被当成整段未命中。
 * 只在答案里带英文单位词（epoch/step/iteration 这类）时才剥壳——
 * “第3名”这种名次写法不动，那是名次题答案本身的一部分。
 */
const SINGLE_ENUM_ANSWER = new RegExp(
  "^(?:[A-Za-z][A-Za-z.\\-]{0,11}\\s*)?第?\\s*([+-]?\\d[\\d,]*(?:\\.\\d+)?)"
  + "\\s*(?:个|名|位|条|次|项|篇|所|台|种|部|款)?\\s*[A-Za-z]{0,12}$",
);

export function normalizeEnumerationAnswer(answer: string): string {
  const text = answer.trim().replace(/[。.]$/, "");
  const match = ENUM_LIST_ANSWER.exec(text);
  if (match === null) {
    const single = SINGLE_ENUM_ANSWER.exec(text);
    if (single !== null && /[A-Za-z]/.test(text)) return single[1].replace(/,/g, "");
    return answer;
  }
  // 参考答案里多段答案一律用「；」分开（`2；6`、`2017-05-24；2017-06-30`），
  // 模型偶尔写成「2、6」，按「；」切段判分时会被当成一整段，所以裸值列表也只换分隔符。
  const values = [match[2].replace(/,/g, "")];
  for (const item of match[3].matchAll(/[+-]?\d[\d,]*(?:\.\d+)?/g)) values.push(item[0].replace(/,/g, ""));
  if (values.length < 2) return answer;
  return values.join("；");
}

/**
 * 中文日期写法 → ISO：`2017年5月24日` → `2017-05-24`。
 *
 * 参考答案里的日期一律写成 `YYYY-MM-DD`（`2017-05-24；2017-06-30`），
 * 模型却常按中文习惯写「2017年5月24日」——月份不补零、分隔符不同，逐字比就是错的。
 * 只在「整条答案按「；」切段后每一段都是纯日期」时才改，带叙述或混合别的内容一律原样返回。
 */
const CN_DATE_SEGMENT = /^([12]\d{3})\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*[日号]$/;

function isoDateSegment(segment: string): string | null {
  const match = CN_DATE_SEGMENT.exec(segment.trim());
  if (match === null) return null;
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  return `${match[1]}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

export function normalizeDateAnswer(answer: string): string {
  const segments = answer.split(/[；;]/).map((segment) => segment.trim()).filter((segment) => segment.length > 0);
  if (segments.length === 0) return answer;
  const iso = segments.map(isoDateSegment);
  if (iso.some((value) => value === null)) return answer;
  return iso.join("；");
}

export function normalizeGroupedAnswer(answer: string, question: string): string {
  // 先剥“第…个/前…名”这类枚举外壳，再走后面的成组整理
  const text = normalizeEnumerationAnswer(normalizeCountAnswer(normalizeDateAnswer(answer.trim()), question));
  if (text.length === 0) return answer;
  // 注意：这里的提前返回也要返回 text（已经是“中文数字→阿拉伯数字”之后的写法），
  // 返回原始 answer 会把归一化结果丢掉（“五个”又变回五个，判分照样不认）。
  if (!/分别|各自|对应/.test(question)) return text;
  if (/^[(（]/.test(text)) return text;

  const groups = text.split(/[；;]+/).map((group) => group.trim()).filter((group) => group.length > 0);
  if (groups.length < 2) return text;

  const formatted: string[] = [];
  for (const group of groups) {
    const parts = group
      .split(/\s*(?:和|与|、|,|，)\s*/)
      .map((part) => part.replace(/[。．.]$/, "").trim())
      .filter((part) => part.length > 0);
    if (parts.length < 2) return text;
    if (!parts.every((part) => /^[+-]?\d[\d,]*(?:\.\d+)?%?$/.test(part))) return text;
    formatted.push(`(${parts.join(", ")})`);
  }
  return formatted.join(", ");
}

/**
 * 去掉“上市开支为 X”“正确答案是 X”这类叙述主语，只留后面那截值。
 * 只有后半截以数字开头、或本身很短时才动手——避免把“北京是中国的首都”削成半句话。
 */
function stripNarrativeHead(text: string): string {
  const match = /^[^0-9，。；;：:]{1,12}?(?:为|是|达到|达|共有|共计)\s*(.+)$/.exec(text);
  if (match === null) return text;
  const rest = match[1].trim();
  if (rest.length === 0) return text;
  if (/^[0-9]/.test(rest) || rest.length <= 12) return rest;
  return text;
}