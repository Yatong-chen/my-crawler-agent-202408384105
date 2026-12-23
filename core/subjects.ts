/**
 * 多主体题的拆分与覆盖核对。
 *
 * 只做三件与题目内容无关的事：
 *   1. planSubjects：判断题目是不是“按对象逐项作答”（分别/各自/两篇/两场/两位/多个…），
 *      并把并列主体切成互不相同的单元，供查询拆分和覆盖核对使用；
 *   2. searchSubjectGap：看哪些主体还没被单独检索过；
 *   3. subjectCoverageHint：看最终答案有没有漏掉某个主体。
 *
 * 规则全部是通用句式（标点、并列连词、职称后缀），不含任何题目、人名、站点或检索词；
 * 抽不准时宁可不报——误催一次会白烧预算，漏催一次只是少一层保险。
 */

/** 题目要求按对象逐项作答的句式标记。 */
const MULTI_TARGET = /分别|各自|各是|逐项|每一项|两篇|两场|两位|两名|两个|三篇|三场|三位|多个|两者|三者/;

/** 人名/机构名后面的职称，去掉之后剩下的才是主体本身。 */
const TITLE_SUFFIX = /(副教授|博士|教授|老师|先生|女士|同学|院士|研究员|工程师|主任|院长|部长|经理|教练|医生|讲师|校长|书记|总裁|创始人)/g;
/** 同一批职称的非全局版本：`.test()` 用全局正则会被 lastIndex 串味。 */
const TITLE_WORD = /副教授|博士|教授|老师|先生|女士|同学|院士|研究员|工程师|主任|院长|部长|经理|教练|医生|讲师|校长|书记|总裁|创始人/;

/** 机构后缀：带这些结尾的片段可以确认是“某个具体单位”，而不是术语。 */
const ORG_SUFFIX = /(公司|集团|大学|学院|医院|银行|机构|团队|频道|品牌|部门|政府|委员会|中心|实验室|研究所|出版社|报社|期刊|杂志|组织|协会|学校|企业|门店)/;

/** 引号里的专名：题目已经把主体括起来时，直接用它们。 */
const QUOTED_NAME = /[「『“"《]([^」』”"》]{2,40})[」』”"》]/g;

const SEPARATORS = /和|与|及|、|以及|跟|\//;

/** 泛称：抽到这些词说明切出来的是“公司/大学”这类通名，不是主体本身。 */
const GENERIC = /^(公司|集团|大学|学院|医院|银行|机构|团队|频道|品牌|部门|政府|委员会|中心|实验室|研究所|学校|企业|组织|账号|用户|作者|人员)$/;

/** 时间/虚词混进来的假主体（“的营收”“2024年的”）：宁可不报，也不催错对象。 */
const IMPOSTOR = /[的了是在和与及年月日]/;

/** 带类型后缀的主体（“A 公司”“B 大学”）：前半截是字母编号时，连后缀一起当主体。 */
const TYPED_ENTITY = /([A-Za-z][A-Za-z0-9\-]{0,9})\s*(公司|集团|大学|学院|医院|银行|机构|团队|频道|品牌|报刊|杂志)/;

/**
 * 术语/概念词：题干里的「查询向量」「点积分数」「Softmax」这类词会被“分别/各自”
 * 的句式切出来，看着像并列主体，其实是被问的属性。把它们当主体去补搜，
 * 只会把剩余预算换成一批完全不相关的页面（读图题就栽在这里）。
 */
const CONCEPT = /向量|矩阵|权重|机制|算法|模型|参数|维度|公式|函数|指标|概率|分数|系数|特征|曲线|坐标|梯度|损失|归一化|阈值|编码|网络结构|超参数|softmax|attention|transformer|embedding|token|epoch|batch|layer|score/i;

/** 疑问词/动词：把“分别表示什么”“各是多少”切下来时，别把问句的谓语当成主体。 */
const QUESTION_WORD = /什么|哪些|哪个|哪位|如何|怎么|怎样|多少|几个|几条|是否|吗|呢|表示|对应|等于|属于/;

/** 去掉空白与标点后再比对，避免「方旭明」和「方旭明 」算两个主体。 */
function compact(text: string): string {
  return text.replace(/[\s"'“”‘’「」『』《》（）()，,。、；;：:]/g, "").toLowerCase();
}

function dedupe(values: readonly string[]): string[] {
  const result: string[] = [];
  const seen = new Set<string>();
  for (const value of values) {
    const key = compact(value);
    if (key.length === 0 || seen.has(key)) continue;
    seen.add(key);
    result.push(value);
  }
  return result;
}

/**
 * 从一个片段里取“名字”：
 *   - 先去掉职称后缀、前导虚词与时间前缀；
 *   - 英文名取整段拉丁字母；中文名取结尾 2~4 个字。
 * 取不到就返回空串（调用方据此跳过这个片段）。
 */
function nameOf(segment: string): string {
  const cleaned = segment
    .replace(TITLE_SUFFIX, "")
    .replace(/^(在|于|由|对|向|给|与|和|及|以及|跟|、|其|第)+/g, "")
    .replace(/^[\d年月日\s,，.、:：]+/g, "")
    .trim();
  if (cleaned.length === 0) return "";

  // 纯英文名（含公司名/频道名）：整段保留
  const latin = /([A-Za-z][A-Za-z.'\-]{1,29}(?:\s+[A-Za-z][A-Za-z.'\-]{0,29}){0,3})/.exec(cleaned);
  if (latin !== null && !/[\u4e00-\u9fa5]/.test(latin[1])) return latin[1].trim();

  // 中文名：取结尾连续汉字 2~4 字（“方旭明博士”→“方旭明”）
  const tail = /[\u4e00-\u9fa5]{2,4}$/.exec(cleaned);
  return tail === null ? "" : tail[0];
}

/**
 * 这个片段能不能当主体：带职称（“方旭明博士”）、带机构后缀（“南京邮电大学”），
 * 或者整段本来就只有两三个字（“张三”“《三体》”）才算数。
 * 只靠“结尾两三个汉字”硬猜的话，术语会被大量误认成主体，宁可少报。
 */
function looksLikeEntity(name: string, segment: string): boolean {
  if (name.length < 2 || GENERIC.test(name) || IMPOSTOR.test(name)) return false;
  if (CONCEPT.test(name) || CONCEPT.test(segment)) return false;
  if (QUESTION_WORD.test(name) || QUESTION_WORD.test(segment)) return false;
  if (TITLE_WORD.test(segment) || ORG_SUFFIX.test(name)) return true;
  // 不带职称/后缀的英文词（Softmax、Transformer）基本都是术语，不当主体
  if (/^[A-Za-z]/.test(name)) return false;
  const bare = segment.replace(TITLE_SUFFIX, "").replace(/[^\u4e00-\u9fa5A-Za-z0-9]/g, "");
  return bare.length >= 2 && bare.length <= 5;
}

/**
 * 取片段里的主体：先按人名取；取到的是“公司/大学”这类通名时，
 * 退一步认“字母编号 + 类型后缀”（“A 公司”“B 大学”），两者都不像就返回空串。
 */
function entityOf(segment: string): string {
  const typed = TYPED_ENTITY.exec(segment);
  if (typed !== null) return `${typed[1]}${typed[2]}`;
  const name = nameOf(segment);
  return looksLikeEntity(name, segment) ? name : "";
}

/** 把一段话切成若干个主体候选（按并列连词/顿号切）。 */
function collectFrom(text: string): string[] {
  const parts = text.split(SEPARATORS).map((part) => part.trim()).filter((part) => part.length > 0);
  const names: string[] = [];
  for (const part of parts) {
    const name = entityOf(part);
    if (name.length >= 2 && name.length <= 24) names.push(name);
  }
  return names;
}

export interface SubjectPlan {
  /** 题目是否要求逐项作答（据此决定要不要提醒补搜/补答）。 */
  readonly multiTarget: boolean;
  /** 抽出来的并列主体，抽不准时为空数组。 */
  readonly subjects: string[];
}

/**
 * 解析题目里的并列主体。
 * 只认“紧贴在分别/各自等提示词前后”的那一小段，避免把整句里的地点、正文当主体。
 */
export function planSubjects(question: string): SubjectPlan {
  if (!MULTI_TARGET.test(question)) return { multiTarget: false, subjects: [] };

  // 题目已经把主体括起来（「甲」「乙」）：直接用引号内容，最可靠
  const quoted: string[] = [];
  QUOTED_NAME.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = QUOTED_NAME.exec(question)) !== null) {
    const value = match[1].trim();
    // 引号里也可能是被问的属性（「查询向量」「点积分数」），概念词不算主体
    if (value.length >= 2 && !CONCEPT.test(value) && !IMPOSTOR.test(value) && !QUESTION_WORD.test(value)) quoted.push(value);
  }
  if (quoted.length >= 2) return { multiTarget: true, subjects: dedupe(quoted).slice(0, 4) };

  const cueIndex = question.search(MULTI_TARGET);
  if (cueIndex <= 0) return { multiTarget: true, subjects: [] };
  const cueText = (MULTI_TARGET.exec(question) ?? [""])[0];

  // 主体列表通常在“分别/各自”之前，且与前面的时间、地点之间隔了一个标点
  const head = question.slice(0, cueIndex);
  const lastBreak = Math.max(
    head.lastIndexOf("，"), head.lastIndexOf(","), head.lastIndexOf("。"),
    head.lastIndexOf("；"), head.lastIndexOf(";"), head.lastIndexOf("："),
    head.lastIndexOf(":"), head.lastIndexOf("\n"),
  );
  const headNames = collectFrom(head.slice(lastBreak + 1));
  if (headNames.length >= 2) return { multiTarget: true, subjects: dedupe(headNames).slice(0, 4) };

  // 另一种句式把对象列在提示词之后：“请分别给出 A 公司和 B 公司的营收”
  const after = question.slice(cueIndex + cueText.length);
  const stop = after.search(/[，。；;？?！!\n]/);
  const laterNames = collectFrom(stop > 0 ? after.slice(0, stop) : after);
  return { multiTarget: true, subjects: dedupe([...headNames, ...laterNames]).slice(0, 4) };
}

/** 文本里是否出现过这个主体（大小写、空格、标点忽略）。 */
function mentions(text: string, subject: string): boolean {
  const hay = compact(text);
  const needle = compact(subject);
  return needle.length > 0 && hay.includes(needle);
}

/**
 * 还没被任何一条检索式覆盖到的主体。
 * 用来在“模型把两个对象塞进同一个查询、或只查了其中一个”时补一句提醒。
 */
export function searchSubjectGap(subjects: readonly string[], queries: readonly string[]): string[] {
  if (subjects.length < 2) return [];
  return subjects.filter((subject) => !queries.some((query) => mentions(query, subject)));
}

/**
 * 答案漏了某个主体时给一句提示；全部覆盖或抽不出主体就返回 null。
 * 只点名“漏了谁”，不替模型补答案、也不指定来源。
 */
/**
 * 答案漏了某个主体时给一句提示；不该报的时候返回 null。
 *
 * 只在“叙述型长答案”上做这项核对：判分要的是短答案（“刘慈欣；余华”这种），
 * 短答案本来就不写对象名，硬要求点名等于制造误报。
 * 真正要拦的是：写了半天只讲了一个对象，另一个对象从头到尾没出现。
 */
export function subjectCoverageHint(question: string, answer: string): string | null {
  const plan = planSubjects(question);
  if (!plan.multiTarget || plan.subjects.length < 2) return null;
  const value = answer.trim();
  if (value.length < 40) return null;

  const covered = plan.subjects.filter((subject) => mentions(value, subject));
  if (covered.length === 0 || covered.length === plan.subjects.length) return null;
  const missing = plan.subjects.filter((subject) => !covered.includes(subject));

  return `题目要按对象逐项作答（${plan.subjects.join("、")}），但答案里只讲了「${covered.join("、")}」，`
    + `「${missing.join("、")}」完全没有对应内容。请为每个对象各写一项：对象名 + 对应结果，用「；」分隔；`
    + "不要只答其中一个，也不要拿另一个对象的属性顶替。";
}
