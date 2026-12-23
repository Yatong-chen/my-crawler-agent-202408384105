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
 * 长问句里的成分边界：在这些词处分段，能切出「上市开支」这种完整词组。
 * 中文里中心词几乎总在“的”后面、在“是多少/有哪些”前面，按成分切比滑窗准得多。
 */
const PHRASE_BREAK = /的|以及|并且|还有|分别|各自|对应|一共|总共|之中|其中|关于|对于|通过|根据|按照|是否|如何|怎样/;

/** 疑问尾：切出来的短语把尾巴去掉，「上市开支是多少」才等于「上市开支」。 */
const QUESTION_TAIL = /(是多少|是什么|有哪些|哪几个|有几个|多少个|多少|哪个|哪一年|何时|怎么样|如何|吗|呢)$/u;

/**
 * 从问句里抽关键词。
 * 返回顺序即优先级：引号专名 → 年份/日期 → 数字 → 连续中文/英文片段。
 */
export function keywordsOf(question: string): string[] {
  const result: string[] = [];
  const seen = new Set<string>();
  const push = (word: string): void => {
    // 切片会带出问句前缀/疑问尾：「请问抖音博主」「个人主页公开标注的」这类词
    // 拿去当抓取 focus 或摘录关键词，只会把匹配稀释掉，先剥干净再判长度。
    const value = word
      .trim()
      .replace(/^(?:请问一下|想请问|请问|麻烦|帮我|帮忙|请|统计|列举|列出|说明|介绍一下)/u, "")
      .replace(QUESTION_TAIL, "")
      .trim();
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
  //
  // 但滑窗必须排在完整词组之后、并且限量：步长 2 的 4 字滑窗会把长句切成
  // 「年中期业 / 期业绩公 / 绩公告中 / 告中披露」这类跨词边界的碎片，
  // 实测这些碎片把 8 个关键词槽位占满，真正有用的「上市开支」反而进不来，
  // 于是正文摘录整段偏离题目。现在先按成分切出完整短语，滑窗只做末尾兜底。
  for (const token of question.match(/[\u4e00-\u9fa5A-Za-z][\u4e00-\u9fa5A-Za-z0-9.+\-]{1,19}/g) ?? []) {
    if (token.length <= 8) push(token);
    for (const segment of token.match(/[\u4e00-\u9fa5]{2,}/g) ?? []) {
      if (segment.length <= 5) {
        push(segment);
        continue;
      }
      for (const phrase of segment.split(PHRASE_BREAK)) {
        const cleaned = phrase.replace(QUESTION_TAIL, "").trim();
        if (cleaned.length >= 2 && cleaned.length <= 8) push(cleaned);
      }
      // 兜底滑窗：步长改成 4（不重叠），最多 3 个，别再生成连片碎片
      for (let start = 0; start + 4 <= segment.length && start < 12; start += 4) {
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

/**
 * 字段名清单：网页里真正带精确值的地方，几乎都以「字段名：值」或「字段名 值」出现。
 * 用通用字段词（日期/作者/来源/编号/播放量…）去认，不针对任何站点结构。
 */
const FIELD_LABEL =
  /(发布日期|发布时间|更新时间|最后更新|更新日期|发表日期|报告时间|讲座时间|活动时间|会议时间|举办时间|举行时间|开幕时间|截止日期|截止时间|生效日期|发布于|更新于|作者|撰文|撰稿|供稿|来源|责任编辑|责编|编辑|发布者|上传者|报告人|主讲人|主持人|机构|单位|编号|文号|DOI|ISBN|版本|播放量|播放次数|观看次数|观看量|浏览量|阅读量|点赞数|获赞|点赞|收藏数|评论数|转发数|粉丝数|订阅数|评分|售价|价格|金额|published|posted|updated|date|author|source|views|likes|followers|subscribers|comments|rating|price)/i;

/** 同一行里按所有字段名依次切分用（g 版本）。 */
const FIELD_SCAN = new RegExp(FIELD_LABEL.source, "gi");

/**
 * 字段线索：从长正文里把「字段名：值」就近抽出来，单独排一段。
 *
 * 这段只做搬运，不改写、不推算、不排序：模型要写精确日期、作者、编号、播放量时，
 * 不必在几千字里翻找，也不必靠搜索摘要里的残缺字段硬凑。
 * 抽不到就返回空串，调用方原样拼接即可。
 */
export function fieldFacts(text: string, limit = 900): string {
  const body = (text ?? "").trim();
  if (body.length === 0) return "";

  const lines = body
    .split(/\n|[。；;]/)
    .map((line) => line.trim())
    .filter((line) => line.length >= 4 && line.length <= 200);

  const hits: string[] = [];
  for (const line of lines) {
    // 一行里常常连着好几个字段（“来源：… 作者：… 责编：…”），逐个切，别只取第一个
    FIELD_SCAN.lastIndex = 0;
    const labels: { label: string; end: number }[] = [];
    let scan: RegExpExecArray | null;
    while ((scan = FIELD_SCAN.exec(line)) !== null) {
      labels.push({ label: scan[1], end: scan.index + scan[0].length });
      if (scan[0].length === 0) FIELD_SCAN.lastIndex += 1;
    }
    if (labels.length === 0) continue;

    for (let index = 0; index < labels.length; index += 1) {
      const current = labels[index];
      const nextEnd = index + 1 < labels.length ? labels[index + 1].end - labels[index + 1].label.length : line.length;
      const value = line
        .slice(current.end, nextEnd)
        .replace(/^[\s:：=＝\-—|·]+/, "")
        .replace(/[\s,，;；]+$/, "")
        .trim()
        .slice(0, 60);
      // 值要“像个值”：含数字、或成词的字母/汉字，避免把导航词条当字段
      if (!/\d|[A-Za-z]{2,}|[\u4e00-\u9fa5]{2,}/.test(value)) continue;
      const entry = `· ${current.label}：${value}`;
      if (hits.includes(entry)) continue;
      hits.push(entry);
      if (hits.length >= 10) break;
    }
    if (hits.length >= 10) break;
  }
  if (hits.length === 0) return "";

  const block = `字段线索（按字段名就近取出的原文片段，供核对精确值，不是全文）:\n${hits.join("\n")}`;
  return block.length > limit ? `${block.slice(0, limit)}…` : block;
}

/** 问句里是否出现了“只给最终答案”的收口指令（平台在时间到时下发的）。 */
export const FINAL_ONLY_PROMPT = /时间到了|只输出最终答案|直接输出最终答案|现在只输出|请直接给出最终答案/;