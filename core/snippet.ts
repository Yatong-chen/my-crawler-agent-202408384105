/**
 * 检索摘要的分级取证（snippet evidence）。
 *
 * 检索结果的标题与摘要，是搜索引擎从页面原文里截出来的片段：
 *   - 标题/摘要里出现「完整日期（年月日）」这种完整字面值时，它已经足够支撑一个字段答案；
 *   - 摘要只给「2017年」「约」「近期」「多所」这种残缺值时，必须打开正文页。
 *
 * 以前系统提示把摘要一律判成「不能当证据」，模型即使在标题里看到
 * 「××× 2017年5月24日青年博士论坛预告」，也不敢用，最后交「无法确认」。
 * 这里把摘要降级成次级证据：抽出字面值、按题干关键词排序，
 * 只在「确实没有更硬的正文」时，由收口把候选值摆给模型。
 *
 * 只做字面抽取与排序，不含任何题目、实体、站点或答案。
 */

import { keywordsOf } from "./excerpt.ts";
import { planSubjects } from "./subjects.ts";

export interface SnippetFact {
  /** 抽出来的日期字面值，统一成「YYYY年M月D日」。 */
  readonly value: string;
  /** 这条字面值所在的原句片段（前后各截一段，给模型看语境）。 */
  readonly context: string;
  readonly title: string;
  readonly snippet: string;
  readonly url: string;
  /** 语境里有「举行/报告/讲座/会议」这类活动词：日期题里更像「实际举行日期」。 */
  readonly eventLike: boolean;
  /** 语境里有「发布/通知/公告/更新」这类发布词：更像「通知发布日期」。 */
  readonly publishLike: boolean;
  /** 与题干关键词的匹配分（排序用，越大越靠前）。 */
  readonly score: number;
}

const CN_DATE = /((?:19|20)\d{2})\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*日?/g;
const SEP_DATE = /((?:19|20)\d{2})\s*[-\/.]\s*(\d{1,2})\s*[-\/.]\s*(\d{1,2})(?!\d)/g;

/** 活动词 / 发布词：日期题最常见的错法就是把「通知发布日」当成「报告举行日」。 */
const EVENT_WORD = /举行|举办|召开|开讲|报告|讲座|论坛|研讨会|会议|活动|交流|沙龙/;
const PUBLISH_WORD = /发布|公告|通知|通告|上传|更新|发表于|发布时间|刊登/;

function normalizeDate(year: string, month: string, day: string): string | null {
  const y = Number(year);
  const m = Number(month);
  const d = Number(day);
  if (!Number.isFinite(y) || !Number.isFinite(m) || !Number.isFinite(d)) return null;
  if (y < 1990 || y > 2100) return null;
  if (m < 1 || m > 12) return null;
  if (d < 1 || d > 31) return null;
  // 统一成中文写法：页面原文多为中文，答案里用中文日期也更像原句
  return `${y}年${m}月${d}日`;
}

/** 把一段文字里的完整日期都抽出来（同一句里可能有多个，逐个判语境）。 */
export function extractSnippetDates(text: string): { value: string; context: string }[] {
  const result: { value: string; context: string }[] = [];
  const seen = new Set<string>();
  for (const pattern of [CN_DATE, SEP_DATE]) {
    pattern.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(text)) !== null) {
      const value = normalizeDate(match[1], match[2], match[3]);
      if (value === null || seen.has(value)) continue;
      seen.add(value);
      const start = Math.max(0, match.index - 40);
      const end = Math.min(text.length, match.index + match[0].length + 40);
      result.push({ value, context: text.slice(start, end).replace(/\s+/g, " ").trim() });
    }
  }
  return result;
}

/**
 * 把一条检索结果转成「摘要里可用的字面值」。
 * 没有完整日期就返回空数组——残缺值不算证据，还是要打开正文页。
 */
export function snippetFactsOf(input: {
  readonly title: string;
  readonly snippet: string;
  readonly url: string;
}): SnippetFact[] {
  const body = `${input.title}。${input.snippet}`;
  return extractSnippetDates(body).map((fact) => ({
    value: fact.value,
    context: fact.context,
    title: input.title,
    snippet: input.snippet.slice(0, 140),
    url: input.url,
    eventLike: EVENT_WORD.test(fact.context),
    publishLike: PUBLISH_WORD.test(fact.context),
    score: 0,
  }));
}

/**
 * 按题干关键词给摘要字面值打分排序。
 * 只保留与题干有实质交集的：标题/摘要里连题目主体都没出现的结果，即使带日期也不能用。
 */
export function rankSnippetFacts(
  question: string,
  facts: readonly SnippetFact[],
  limit = 6,
): SnippetFact[] {
  const keywords = keywordsOf(question).filter((word) => word.length >= 2);
  const scored = facts.map((fact) => {
    const body = `${fact.title} ${fact.snippet} ${fact.context}`;
    let score = 0;
    for (const word of keywords) {
      if (!body.includes(word)) continue;
      // 长词（机构名、人名、题名）命中一次比短词有分量
      score += word.length >= 4 ? 2 : 1;
    }
    if (fact.eventLike) score += 1;
    if (fact.publishLike) score -= 1;
    return { ...fact, score };
  });
  return scored
    .filter((fact) => fact.score >= 2)
    .sort((left, right) => right.score - left.score)
    .slice(0, limit);
}

/**
 * 只靠摘要也答得出的日期：题目按对象逐项问时，每个对象各取一条最相关的日期；
 * 单一对象题取最相关那一条。凑不齐就返回空串，宁可交给模型判断，也不拼半份答案。
 */
export function snippetDateAnswer(question: string, facts: readonly SnippetFact[]): string {
  if (facts.length === 0) return "";
  // 题干本身不问日期/时间时，不要拿日期凑答案
  if (!/\d{4}\s*年|日期|时间|哪天|何日|几月|年份|哪一年/.test(question)) return "";
  const ranked = rankSnippetFacts(question, facts, 10);
  if (ranked.length === 0) return "";
  const plan = planSubjects(question);
  if (plan.multiTarget && plan.subjects.length >= 2) {
    const values: string[] = [];
    for (const subject of plan.subjects) {
      const hit = ranked.find((fact) => `${fact.title} ${fact.snippet}`.includes(subject));
      if (hit === undefined) return "";
      values.push(hit.value);
    }
    return values.join("；");
  }
  return ranked[0]?.value ?? "";
}

/** 收口提示里给模型看的摘要候选清单（值 + 语境标签 + 标题 + 摘要 + 地址）。 */
export function renderSnippetFacts(facts: readonly SnippetFact[], limit = 4): string {
  if (facts.length === 0) return "";
  return facts.slice(0, limit).map((fact, index) => {
    const flags = [fact.eventLike ? "语境像活动时间" : "", fact.publishLike ? "语境像发布/通知日" : ""]
      .filter((item) => item.length > 0)
      .join("、");
    return [
      `  ${index + 1}. ${fact.value}${flags.length > 0 ? `（${flags}）` : ""}`,
      `     标题: ${fact.title.slice(0, 60)}`,
      `     摘要: ${fact.snippet.slice(0, 90)}`,
      `     地址: ${fact.url.slice(0, 110)}`,
    ].join("\n");
  }).join("\n");
}
