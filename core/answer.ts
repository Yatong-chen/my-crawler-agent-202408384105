/**
 * 答案格式归一：只做与题目内容无关的机械处理。
 *
 * 边界（很重要）：
 *   - 这里不判断题目类型，不猜答案，不换算单位，不改数值；
 *   - 只把模型输出整理成「可直接判分的一行」：去 Markdown、去引用编号、压行、去掉叙述主语。
 *   - 任何“这个值不太对，我替模型改成另一个值”的逻辑都不允许出现在这个文件里。
 */

/** 模型明确表示“查不到”的措辞，命中说明这次没给出有效答案。 */
export const GIVE_UP_PATTERN = /未检索到|无法确定|无法判断|没有找到|未找到|不知道|不明确|不详|未知|不确定|暂无/;

export function isGiveUp(text: string): boolean {
  return GIVE_UP_PATTERN.test(text);
}

/** 判分格式上限：超过这个长度基本都会被判成不匹配。 */
export const MAX_ANSWER_CHARS = 40;

/**
 * 把模型输出压成「可直接判分」的一行答案。
 * 判分只看答案本身，长篇解释、引用编号、分点都会导致匹配失败。
 */
export function toTerseAnswer(raw: string): string {
  let text = (raw ?? "").trim();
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
  return firstLine.slice(0, MAX_ANSWER_CHARS).trim();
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