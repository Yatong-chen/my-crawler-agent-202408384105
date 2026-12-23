/**
 * 字段缺口（gap）：题目要的是一个“具体字段”，手上却只拿到了相邻字段时，
 * 把已经抓到的线索重新组织成下一步可执行的核对，而不是把“材料里没写”当答案交上去。
 *
 * 典型形态（与具体题目无关）：
 *   问“某论文的第一作者中文姓名”，材料里已经有论文题名、DOI 和英文署名 Jiangang Ding，
 *   但没有任何中文写法。此时正确做法不是答“未在材料中给出”，而是：
 *     ①指出“论文已定位、缺的是中文写法”；
 *     ②用题名/DOI/署名生成可执行的补查式；
 *     ③到机构自己的公开页面（新闻、教师主页、成果列表）核对“以第一作者身份发表”这类句式。
 *
 * 边界（很重要）：
 *   - 本文件不知道任何具体题目、答案、机构、站点或检索词；
 *   - 只做通用句式判断（问的是哪类字段）与通用线索抽取（DOI/题名/署名/来源/站点）；
 *   - 只「报告缺什么、已有什么、还能怎么查」，不改答案、不替模型挑值。
 */

import { splitGiveUpAnswer } from "./answer.ts";

/** 题目要的字段类型。只用于挑“该去哪里核对”，不参与判对错。 */
export type AttributeKind =
  | "person_name"
  | "date"
  | "count"
  | "venue"
  | "organization"
  | "identifier"
  | "title"
  | "url"
  | "other";

/** 题目问“某个人是谁”：姓名/作者/负责人/获奖者这一类。 */
const NAME_ASK = /姓名|名字|人名|叫什么|是谁|哪位|哪一位|负责人|主持人|主讲人|报告人|嘉宾|作者|通讯作者|主编|编者|发明人|设计者|开发者|创建者|提出者|获奖者|得主|获奖人|主角|主演|导演|队长|创始人|署名|联系人|经办人/;
/** 题目显式要求中文写法（中文姓名/中文名/译名）。 */
const CHINESE_ASK = /中文/;
/** 其他字段类型：只用来选核对方向，不参与答案判定。 */
const DATE_ASK = /何时|什么时候|哪天|哪一年|哪年|日期|时间|年月日/;
const COUNT_ASK = /多少|几个|几家|几条|几篇|几项|几次|几人|数量|总数|共计|合计/;
const VENUE_ASK = /期刊|杂志|刊物|发表在|收录在|出版社/;
const ORG_ASK = /机构|单位|公司|大学|学院|研究所|实验室|主办|承办|隶属于/;
const ID_ASK = /DOI|编号|专利号|标准号|ISBN|ISSN|登记号|文号/;
const TITLE_ASK = /标题|题名|篇名|文章名|名称/;
const URL_ASK = /网址|链接|地址|官网/;

export interface GapPlan {
  /** 题目要的是“某个人的姓名/署名”。 */
  readonly asksName: boolean;
  /** 题目要求中文写法（问“中文姓名”时，英文署名不算答对）。 */
  readonly wantsChinese: boolean;
  /** 题目要的主要字段类型。 */
  readonly kind: AttributeKind;
}

/** 判断题目的字段类型。只认句式，不看具体内容。 */
export function planGap(question: string): GapPlan {
  const text = question ?? "";
  if (NAME_ASK.test(text)) {
    return { asksName: true, wantsChinese: CHINESE_ASK.test(text), kind: "person_name" };
  }
  const kind: AttributeKind = DATE_ASK.test(text)
    ? "date"
    : COUNT_ASK.test(text)
      ? "count"
      : VENUE_ASK.test(text)
        ? "venue"
        : ID_ASK.test(text)
          ? "identifier"
          : ORG_ASK.test(text)
            ? "organization"
            : TITLE_ASK.test(text)
              ? "title"
              : URL_ASK.test(text)
                ? "url"
                : "other";
  return { asksName: false, wantsChinese: CHINESE_ASK.test(text), kind };
}

/** 从材料里抽出来、还能继续用的线索。 */
export interface EvidenceAnchor {
  readonly kind: "doi" | "title" | "person" | "venue" | "site";
  readonly value: string;
}

const DOI_RE = /10\.\d{4,9}\/[-._;()/:A-Za-z0-9]+/g;
/** 材料里“还没查到”的占位写法，不能当线索。 */
const NOT_A_VALUE = /未给出|未提供|未知|不详|暂无|没有|无法|接口未|缺失/;
/** 拉丁字母署名：中文问法要映射的就是这种写法。 */
const LATIN_NAME = /^[A-Z][A-Za-z.'\-]+(?:\s+[A-Z][A-Za-z.'\-]+){0,3}$/;

function cleanAnchor(value: string): string {
  return value
    .replace(/[，,。;；]+$/, "")
    .replace(/^[「『“"'《]+|[」』”"'》]+$/g, "")
    .trim();
}

/**
 * 从已抓到的材料里抽可复用线索。
 *
 * 支持的写法都是“工具自己输出的结构化片段”，不是某个站点专有：
 *   - DOI：`10.xxxx/...`；
 *   - 题名：`[n] 题名` 或 `标题: 题名`；
 *   - 署名：`作者: A、B、C`（取第一顺位）；
 *   - 来源：`期刊/来源: X`；
 *   - 站点：`站点: x.com` 或正文里的 URL。
 * 抽不到就少给线索，不猜。
 */
export function collectAnchors(evidence: readonly string[], limit = 10): EvidenceAnchor[] {
  const anchors: EvidenceAnchor[] = [];
  const seen = new Set<string>();
  const push = (kind: EvidenceAnchor["kind"], raw: string): void => {
    const value = cleanAnchor(raw);
    if (value.length < 3) return;
    if (NOT_A_VALUE.test(value)) return;
    const key = `${kind}:${value.toLowerCase()}`;
    if (seen.has(key)) return;
    seen.add(key);
    anchors.push({ kind, value });
  };

  for (const block of evidence) {
    if (typeof block !== "string" || block.length === 0) continue;

    DOI_RE.lastIndex = 0;
    let doi: RegExpExecArray | null;
    while ((doi = DOI_RE.exec(block)) !== null) {
      push("doi", doi[0].replace(/[.,)]+$/, ""));
    }

    for (const line of block.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (trimmed.length === 0) continue;

      // 结构化条目：[3] 题名
      const item = /^\[[0-9]{1,3}\]\s+(.{10,})$/u.exec(trimmed);
      if (item !== null && /[A-Za-z]/.test(item[1])) push("title", item[1]);

      const titled = /^(?:标题|题名)(?:是)?[:：]\s*(.{6,})$/u.exec(trimmed);
      if (titled !== null && /[A-Za-z]/.test(titled[1])) push("title", titled[1]);

      // 作者顺位：只取第一顺位（题目问“第一作者”时它就是待映射的那一个）
      const authors = /^作者[:：]?\s*(?:按署名顺序[）)]?\s*[:：]?)?\s*(.+)$/u.exec(trimmed);
      if (authors !== null) {
        const first = authors[1].split(/[、,，;；]/)[0]?.trim() ?? "";
        if (first.length > 0 && LATIN_NAME.test(first)) push("person", first);
      }

      const venue = /(?:期刊[/／]?来源|期刊|来源)[:：]\s*([^｜|\n]{2,40})/u.exec(trimmed);
      if (venue !== null && !/^未知/u.test(venue[1].trim())) push("venue", venue[1]);

      const site = /(?:站点|站点来源|来源站点)[:：]\s*([a-z0-9][a-z0-9.-]{2,})/iu.exec(trimmed);
      if (site !== null) push("site", site[1]);
    }
  }
  return anchors.slice(0, limit);
}

export interface GapDiagnostics {
  /** 本次运行抓取失败（超时/403/空壳）次数。 */
  readonly fetchFailed?: number;
  /** 本次运行抓取被“同一链接/同一路径”拦下的次数。 */
  readonly fetchBlocked?: number;
}

/** 题干里的机构名：靠通用后缀识别，不依赖任何具体单位。 */
const ORG_PATTERN = /[\u4e00-\u9fa5A-Za-z·]{1,14}(?:大学|学院|研究院|研究所|研究生院|实验室|公司|集团|医院|协会|学会|出版社|编辑部)/g;

/** 从题干里取出机构名（"某大学某学院"这种连写算一个，最长优先）。 */
export function orgNamesFromQuestion(question: string): string[] {
  const text = question ?? "";
  const found: string[] = [];
  for (const match of text.matchAll(ORG_PATTERN)) {
    const value = cleanAnchor(match[0]);
    if (value.length < 4) continue;
    if (!found.includes(value)) found.push(value);
  }
  return found.slice(0, 3);
}

/** 纯拉丁字母写法（含 "Zhen Wang"、"W. Zhang"）：中文问法要的是它的中文字形。 */
const LATIN_ONLY = /^[A-Za-z][A-Za-z.'\-\s]*$/;
const HAS_CJK = /[\u4e00-\u9fa5]/;

/** 答案里拿拉丁署名顶替中文写法的那几段（括号里的注写先剥掉再判）。 */
function latinNameSegments(answer: string): string[] {
  const out: string[] = [];
  for (const raw of (answer ?? "").split(/[；;]/)) {
    const segment = raw.replace(/[（(][^）)]*[）)]/g, "").trim();
    if (segment.length === 0 || segment.length > 40) continue;
    if (HAS_CJK.test(segment)) continue;
    if (!LATIN_ONLY.test(segment)) continue;
    if (!/[A-Za-z]{2,}/.test(segment)) continue;
    if (NOT_A_VALUE.test(segment)) continue;
    out.push(segment);
  }
  return out;
}

/** 检索式里用题名时截短：整条题名太长，搜索引擎会切成碎片。 */
function shortTitle(title: string): string {
  const words = title.trim().split(/\s+/);
  return words.slice(0, 7).join(" ").replace(/[，,。.:：;；]$/, "");
}

/**
 * “题目要中文写法、答案却只给了拉丁署名”的定向核查。
 *
 * 这是字段缺口的另一种形态：材料里已经有论文题名、DOI 和英文署名，但中文字形没核出来。
 * 判分只认中文字形，交英文署名等于这一问没答，所以这里不是“再找找”，
 * 而是把“同一篇论文的中文报道里，题名和中文姓名会一起出现”这条通用取证路径写清楚。
 *
 * 不注入任何题目内容或站点：机构名取自题干，题名/编号/署名取自材料，检索式是通用模板。
 */
export function chineseNameHints(input: {
  readonly question: string;
  readonly answer: string;
  readonly evidence: readonly string[];
}): string[] {
  const plan = planGap(input.question);
  if (!plan.asksName || !plan.wantsChinese) return [];
  const latin = latinNameSegments(input.answer);
  // 只给了拉丁署名，或者某个小问干脆是“未提及/没给出”——两种都是“中文字形还没核出来”
  const gaveUp = splitGiveUpAnswer(input.answer).giveUpParts.length > 0;
  if (latin.length === 0 && !gaveUp) return [];

  const anchors = collectAnchors(input.evidence);
  const orgs = orgNamesFromQuestion(input.question);
  const titles = anchors.filter((anchor) => anchor.kind === "title").map((anchor) => anchor.value);
  const dois = anchors.filter((anchor) => anchor.kind === "doi").map((anchor) => anchor.value);
  const venues = anchors.filter((anchor) => anchor.kind === "venue").map((anchor) => anchor.value);

  const queries: string[] = [];
  for (const name of latin.slice(0, 2)) {
    for (const org of orgs.slice(0, 2)) queries.push(`"${org}" "${name}"`);
  }
  if (titles[0] !== undefined) {
    for (const org of orgs.slice(0, 2)) queries.push(`"${org}" "${shortTitle(titles[0])}"`);
    queries.push(`"${shortTitle(titles[0])}" 第一作者`);
  }
  if (venues[0] !== undefined) {
    for (const org of orgs.slice(0, 2)) queries.push(`"${org}" "${venues[0]}"`);
  }
  for (const doi of dois.slice(0, 1)) queries.push(`"${doi}"`);

  const lines = [
    latin.length > 0
      ? `答案里的「${latin.join("」「")}」是拉丁字母署名，但题目要的是中文写法：判分只认中文字形，只给英文署名等于这一问没答。`
      : "答案里有一项还是“没给出/未提及”，而题目要的是中文姓名：缺的往往就是中文字形。",
    "这个名字的中文字形通常写在“同一篇论文的中文报道”里——机构自己的新闻/成果通报、教师主页、期刊中文页：",
    "①先用「机构名」+「英文署名」查一次；②再用「机构名」+「论文题名原文」或「机构名」+「期刊名」查一次（中文报道里题名与中文姓名会一起出现）；"
    + "③拿到机构域名后用 site: 限定该站，打开新闻/公告/师资页，核对“××以第一作者身份发表”这类句式。",
  ];
  if (queries.length > 0) {
    lines.push(`可以直接用这些检索式（引号原样保留）：${queries.slice(0, 5).map((query) => `「${query}」`).join("、")}`);
  }
  lines.push(
    "不要靠拼音硬猜汉字；三种检索都拿不到中文字形时，才按拼音还原一个中文写法并在括号里保留原文英文署名（只作候选），"
    + "不要只交英文署名。",
  );
  return [lines.join("")];
}

/** 字段的中文说法，写进提示里用。 */
const KIND_LABEL: Readonly<Record<AttributeKind, string>> = {
  person_name: "人员的姓名/署名",
  date: "日期",
  count: "数量",
  venue: "期刊/出处",
  organization: "机构/单位",
  identifier: "编号（DOI/专利号这类）",
  title: "标题",
  url: "网址",
  other: "题目要求的那一项",
};

/** 线索怎么变成检索式：只用通用模板，实体全部来自材料。 */
function queriesFromAnchors(
  plan: GapPlan,
  anchors: readonly EvidenceAnchor[],
  question: string,
): string[] {
  const queries: string[] = [];
  const titles = anchors.filter((anchor) => anchor.kind === "title").map((anchor) => anchor.value);
  const dois = anchors.filter((anchor) => anchor.kind === "doi").map((anchor) => anchor.value);
  const persons = anchors.filter((anchor) => anchor.kind === "person").map((anchor) => anchor.value);
  const venues = anchors.filter((anchor) => anchor.kind === "venue").map((anchor) => anchor.value);
  const orgs = orgNamesFromQuestion(question);

  for (const title of titles.slice(0, 2)) queries.push(`"${title}" 作者`);
  for (const doi of dois.slice(0, 2)) queries.push(`"${doi}"`);
  for (const person of persons.slice(0, 2)) {
    queries.push(plan.wantsChinese ? `"${person}" 中文姓名` : `"${person}"`);
  }
  // 要中文写法时，中文字形只写在“机构自己的报道”里：机构名 + 署名 / 机构名 + 题名 / 机构名 + 期刊
  if (plan.asksName && plan.wantsChinese) {
    for (const org of orgs.slice(0, 2)) {
      for (const person of persons.slice(0, 1)) queries.push(`"${org}" "${person}"`);
      if (titles[0] !== undefined) queries.push(`"${org}" "${shortTitle(titles[0])}"`);
      if (venues[0] !== undefined) queries.push(`"${org}" "${venues[0]}"`);
    }
  }
  return queries;
}

/**
 * 生成“缺口提示”。
 *
 * 只在同时满足两件事时说话：①答案逐段都在说“材料里没有”；②题目要的是某个具体字段。
 * 其他情况一律返回空数组，避免在正常作答时多嘴、白烧预算。
 */
export function gapHints(input: {
  readonly question: string;
  readonly answer: string;
  readonly evidence: readonly string[];
  readonly diagnostics?: GapDiagnostics;
}): string[] {
  const split = splitGiveUpAnswer(input.answer);
  if (split.giveUpParts.length === 0) return [];

  const plan = planGap(input.question);
  if (plan.kind === "other" && !plan.asksName) return [];

  // 只答了一半（一段有值、一段是“没给出”）：只补没给出的那些，别整题推倒重来。
  if (!split.allGiveUp && split.solidParts.length > 0) {
    const index = (input.answer ?? "").split(/[；;。\n]+/).filter((part) => part.trim().length > 0)
      .findIndex((part) => split.giveUpParts.some((gone) => gone === part.trim())) + 1;
    return [
      `这条答案里有一部分小问还是“材料里没有”（第 ${index > 0 ? index : 1} 段），`
      + `题目要的是${KIND_LABEL[plan.kind]}，不能只答另一半。请为没给出的那一项单独再查一次：`
      + "换对象名或限定条件、中英文各来一次，优先打开机构官网的新闻/公告/人物页；"
      + "拿到具体值后用「；」按提问顺序补齐，不要把已经答对的那一项重复一遍。",
    ];
  }

  const anchors = collectAnchors(input.evidence);
  const hints: string[] = [];
  const label = KIND_LABEL[plan.kind];

  // 第一条：说清楚“缺的不是对象，而是字段”，并给出下一步方向（不指定站点）。
  if (anchors.length > 0) {
    const known: string[] = [];
    const title = anchors.find((anchor) => anchor.kind === "title");
    const doi = anchors.find((anchor) => anchor.kind === "doi");
    const person = anchors.find((anchor) => anchor.kind === "person");
    if (title !== undefined) known.push(`题名《${title.value}》`);
    if (doi !== undefined) known.push(`DOI ${doi.value}`);
    if (person !== undefined) known.push(`英文署名 ${person.value}`);
    hints.push(
      `目标对象其实已经定位到了（材料里有${known.join("、")}），缺的是${label}本身，`
      + "这不是“查不到”，而是“还没把这一项核出来”。请改用下面两步，不要再用同一个题名反复刷数据库："
      + `①用题名原文加引号、DOI、英文署名分别检索一次（模板见下）；`
      + `②打开给出该对象的机构自己的公开页面（新闻稿、教师/作者主页、成果列表、年报），`
      + `核对“××以第一作者身份发表/由××主持/作者为××”这类句式，那里通常同时写着中英文写法。`,
    );
  } else {
    hints.push(
      `答案里每一段都是“材料里没有”，但题目要的是${label}——这是“没查到”，不是“不存在”。`
      + "请换一条取证路线：把题干里的对象名与限定条件分开检索、中英文各来一次、"
      + "并优先打开机构官网的新闻/公告/人物页与权威数据库条目，拿到具体值再落笔。",
    );
  }

  // 第二条：可复制的检索式 + 抓取状态说明（这两件事最能决定下一轮是否白跑）。
  const queries = queriesFromAnchors(plan, anchors, input.question);
  const tail: string[] = [];
  if (queries.length > 0) {
    tail.push(`可直接用这些检索式（引号原样保留）：${queries.map((query) => `「${query}」`).join("、")}`);
  }
  const failed = input.diagnostics?.fetchFailed ?? 0;
  const blocked = input.diagnostics?.fetchBlocked ?? 0;
  if (failed + blocked > 0) {
    tail.push(
      `另外，本次有 ${failed + blocked} 次抓取失败或被拦下（多为接口限流/重复拦截），`
      + "这只能说明“这一页没读到”，不能推断“原文没有”：换域名、换来源、换页面形式再抓一次。",
    );
  }
  if (split.giveUpParts.length > 1) {
    tail.push(`几个小问要各自对应各自的对象，不要把一个对象的写法套到另一个上；第 ${split.giveUpParts.length} 个小问同样要给具体值。`);
  }
  if (tail.length > 0) hints.push(tail.join(" "));

  return hints.slice(0, 2);
}
