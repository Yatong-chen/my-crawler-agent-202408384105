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
export const GIVE_UP_PATTERN = /未检索到|无法确定|无法判断|没有找到|未找到|不知道|不明确|不详|未知|不确定|暂无|未标注|未提及|未说明|未公开|未提供|未给出|未包含|未列出|没有提供|没有给出|未获证据|未获取|未取得|未获知|没有证据|缺乏证据|证据不足|查不到|未查到|尚未找到|资料不足|材料里没有|材料中没有|材料未提及|材料未提供|图中没有|待确认|无相关|候选值|候选答案|只能推测|无法给出|没有具体|未具体/;

export function isGiveUp(text: string): boolean {
  return GIVE_UP_PATTERN.test(text);
}

/** 完全放弃的短答（整句就是一句放弃措辞）。 */
const BARE_GIVE_UP = /^(未标注|未提及|未说明|未公开|未知|不详|暂无|待确认|无数据|暂无数据|无|n\/?a|none)[\s。.]*$/i;

/** “1、2、3”这种只排了序号、没有任何实体内容的伪答案。 */
const ENUM_PLACEHOLDER = /^[\d０-９一二三四五六七八九十]{1,2}(?:\s*[、,，;；.．]\s*[\d０-９一二三四五六七八九十]{1,2}){1,}$/;

/**
 * 占位答案：看起来“有输出”，实际没答任何东西。
 * 这类答案在判分里等价于白卷，必须触发“换来源重新取证”，不能直接收口。
 */
export function isPlaceholderAnswer(text: string): boolean {
  const value = (text ?? "").trim();
  if (value.length === 0) return true;
  if (BARE_GIVE_UP.test(value)) return true;
  // 只保留“真放弃”的强措辞：正常答案里偶尔出现“未提及”属于描述，不算占位
  if (isGiveUp(value) && value.length <= 24) return true;
  if (ENUM_PLACEHOLDER.test(value)) return true;
  // 全是单字片段（“张；李”）说明是硬凑的，等于没答
  const segments = value.split(/[；;、,，\s]+/).filter((segment) => segment.length > 0);
  if (segments.length >= 2 && segments.every((segment) => segment.length <= 1)) return true;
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
 * 括号里只有数字、小数点、逗号这类符号时视为答案结构，原样保留。
 */
function stripTailNote(line: string): string {
  const match = /^(.*?)\s*[（(]([^（()）]{0,40})[)）]\s*[。．.]?$/u.exec(line);
  if (match === null) return line;
  const note = match[2];
  if (!/[\u4e00-\u9fa5A-Za-z]/.test(note)) return line;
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
export function normalizeGroupedAnswer(answer: string, question: string): string {
  const text = answer.trim();
  if (text.length === 0) return answer;
  if (!/分别|各自|对应/.test(question)) return answer;
  if (/^[(（]/.test(text)) return text;

  const groups = text.split(/[；;]+/).map((group) => group.trim()).filter((group) => group.length > 0);
  if (groups.length < 2) return answer;

  const formatted: string[] = [];
  for (const group of groups) {
    const parts = group
      .split(/\s*(?:和|与|、|,|，)\s*/)
      .map((part) => part.replace(/[。．.]$/, "").trim())
      .filter((part) => part.length > 0);
    if (parts.length < 2) return answer;
    if (!parts.every((part) => /^[+-]?\d[\d,]*(?:\.\d+)?%?$/.test(part))) return answer;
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