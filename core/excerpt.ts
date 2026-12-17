/**
 * 关键词与证据窗口。
 *
 * 只做「按题目里的词去材料里找相关段落」这一件事，不判断答案、不改写材料：
 *   - keywordsOf：把问句拆成可用于定位的词（去掉疑问词/虚词，保留年份、数字、专名）；
 *   - focusExcerpt：在长正文/多段证据里挑出与这些词最相关的片段，供模型和收口使用。
 *
 * 为什么要这一步：抓到的正文动辄一两万字，题目要的那句往往在中间；
 * 把整篇塞给模型既费 token，又容易让它只读开头。
 */

/** 疑问词与虚词：出现在关键词里只会稀释匹配度。 */
const STOP_WORDS: readonly string[] = [
  "请问", "帮我", "帮忙", "一共", "总共", "截止到", "截止", "截至", "是多少", "多少", "什么",
  "哪些", "哪个", "哪一年", "哪年", "哪天", "何时", "为什么", "怎么", "如何", "是否", "有没有",
  "以及", "并且", "还有", "分别", "各自", "对应", "关于", "根据", "一个", "这个", "那个",
  "请问一下", "一下", "统计", "列举", "列出", "说明", "介绍", "请", "的", "了", "是", "在",
  "和", "与", "及", "或", "中", "里", "上", "下", "个", "条", "项", "篇", "位", "名",
];

/** 引号里的专名（书名号、直角引号、双引号）单独拎出来，权重最高。 */
const QUOTED_NAME = /[「『“"《]([^」』”"》]{2,40})[」』”"》]/g;

/**
 * 从问句里抽关键词。
 * 返回顺序即优先级：引号专名 → 年份/日期 → 数字 → 连续中文/英文片段。
 */
export function keywordsOf(question: string): string[] {
  const result: string[] = [];
  const seen = new Set<string>();
  const push = (word: string): void => {
    const value = word.trim();
    if (value.length < 2) return;
    if (STOP_WORDS.includes(value)) return;
    const key = value.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    result.push(value);
  };

  QUOTED_NAME.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = QUOTED_NAME.exec(question)) !== null) push(match[1]);

  // 年份与完整日期（题目里的时间限定往往就是筛选条件）。同时留一份裸年份，
  // 因为原文里既可能写「2017年5月24日」也可能写「2017-05-24」。
  for (const date of question.match(/20\d{2}\s*年(?:\s*\d{1,2}\s*月)?(?:\s*\d{1,2}\s*日)?/g) ?? []) {
    push(date.replace(/\s+/g, ""));
  }
  for (const year of question.match(/\b20\d{2}\b/g) ?? []) push(year);

  // 连续中文/英文片段。整块只留短词：长机构名整串在原文里几乎不会原样出现，
  // 改成 4 字滑窗后「长安大学 / 大学信息 / 信息工程 / 工程学院」这种更可能命中。
  for (const token of question.match(/[\u4e00-\u9fa5A-Za-z][\u4e00-\u9fa5A-Za-z0-9.+\-]{1,19}/g) ?? []) {
    if (token.length <= 8) push(token);
    for (const segment of token.match(/[\u4e00-\u9fa5]{2,}/g) ?? []) {
      if (segment.length <= 5) {
        push(segment);
        continue;
      }
      for (let start = 0; start + 4 <= segment.length && start < 12; start += 2) {
        push(segment.slice(start, start + 4));
      }
      push(segment.slice(-4));
    }
  }

  return result.slice(0, 14);
}

/**
 * 在长文本里挑与关键词最相关的片段。
 * 以句子为单位打分（命中关键词数 / 命中位置靠前的加权），拼成不超过 limit 字的摘录；
 * 一个都没命中时退回开头，保证调用方总能拿到东西。
 */
export function focusExcerpt(question: string, text: string, limit: number): string {
  const body = (text ?? "").trim();
  if (body.length <= limit) return body;

  const keywords = keywordsOf(question).filter((word) => word.length >= 2);
  if (keywords.length === 0) return body.slice(0, limit);

  const sentences = body
    .split(/(?<=[。！？；\n])/)
    .map((sentence) => sentence.trim())
    .filter((sentence) => sentence.length >= 6);

  interface Scored { readonly text: string; readonly score: number; readonly index: number }
  const scored: Scored[] = sentences.map((sentence, index) => {
    let score = 0;
    for (const keyword of keywords) {
      if (sentence.includes(keyword)) score += keyword.length >= 4 ? 3 : 2;
    }
    // 带数字/日期的句子更可能是答案所在，轻微加权
    if (/\d/.test(sentence)) score += 1;
    return { text: sentence, score, index };
  });

  const hits = scored.filter((item) => item.score > 0);
  if (hits.length === 0) return body.slice(0, limit);

  hits.sort((a, b) => b.score - a.score || a.index - b.index);
  const picked = hits.slice(0, 12).sort((a, b) => a.index - b.index);

  const parts: string[] = [];
  let used = 0;
  for (const item of picked) {
    if (used + item.text.length > limit) break;
    parts.push(item.text);
    used += item.text.length;
  }
  if (parts.length === 0) return body.slice(0, limit);
  // 摘录是拼接的，明确标注，避免模型以为是连续原文
  return `（以下是从正文中挑出的相关片段，非连续段落）\n${parts.join("\n")}`;
}

/** 问句里是否出现了“只给最终答案”的收口指令（平台在时间到时下发的）。 */
export const FINAL_ONLY_PROMPT = /时间到了|只输出最终答案|直接输出最终答案|现在只输出|请直接给出最终答案/;