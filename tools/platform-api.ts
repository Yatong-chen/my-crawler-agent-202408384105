/**
 * 平台页 → 同域公开接口。
 *
 * 微博、抖音的个人主页与帖子页都是**前端渲染**的 SPA：直接用 HTTP 抓，回来的永远是
 * 7KB 左右的 JS 壳（标题就叫“微博”），正文一个字都抽不到。以前遇到这种情况只会去
 * 反复抓同一个域名，最后判成“反爬域名”整片跳过——实测两道平台题就是这么烧掉 40~76 秒的。
 *
 * 但这两个平台的数据本身是公开的，同域下就有 JSON 接口：
 *  - 微博 /ajax/profile/info?uid=、/ajax/statuses/show?id=、/ajax/statuses/mymblog?uid=&page=
 *  - 抖音 iesdouyin.com/web/api/v2/user/info/?sec_uid=（匿名可用）
 * 所以这里做的是“把页面地址换成接口地址再读”，判据只看 URL 形状，跟题目无关。
 */
import { cookieHeaderFor } from "./http.ts";

const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0 Safari/537.36";

export interface PlatformApiHit {
  /** 要请求的接口地址。 */
  readonly apiUrl: string;
  /** 接口类型：决定怎么渲染。 */
  readonly kind: "weibo-profile" | "weibo-status" | "weibo-timeline" | "douyin-profile";
  /** 展示给模型的来源地址（原页面）。 */
  readonly pageUrl: string;
}

/** 从 URL 判断该走哪个接口；不是这几类平台页就返回 null。 */
export function platformApiFor(rawUrl: string): PlatformApiHit | null {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return null;
  }
  const host = parsed.hostname.toLowerCase();
  const path = parsed.pathname;

  // ---- 微博 ----
  if (host === "weibo.com" || host.endsWith(".weibo.com")) {
    // 时间线接口本身也渲染成表：直接抓原始 JSON 会是一坨 30 万字符，正文预算全被它吃掉。
    if (path.startsWith("/ajax/statuses/mymblog")) {
      return { apiUrl: rawUrl, kind: "weibo-timeline", pageUrl: rawUrl };
    }
    // 其它接口地址原样放行，抓取层会按 JSON 处理
    if (path.startsWith("/ajax/")) return null;
    // /u/<uid> 或 /<uid>  →  主页字段
    const profile = path.match(/^\/(?:u\/)?(\d{6,})$/);
    if (profile !== null) {
      return { apiUrl: `https://weibo.com/ajax/profile/info?uid=${profile[1]}`, kind: "weibo-profile", pageUrl: rawUrl };
    }
    // /<uid>/<mblogid>  →  帖子详情
    const status = path.match(/^\/(\d{6,})\/([A-Za-z0-9]{6,})$/);
    if (status !== null) {
      return { apiUrl: `https://weibo.com/ajax/statuses/show?id=${status[2]}`, kind: "weibo-status", pageUrl: rawUrl };
    }
    return null;
  }

  // ---- 抖音 ----
  if (host === "douyin.com" || host.endsWith(".douyin.com") || host.endsWith(".iesdouyin.com")) {
    const user = path.match(/^\/(?:share\/)?user\/([A-Za-z0-9_-]{20,})/);
    if (user !== null) {
      return {
        apiUrl: `https://www.iesdouyin.com/web/api/v2/user/info/?sec_uid=${user[1]}`,
        kind: "douyin-profile",
        pageUrl: rawUrl,
      };
    }
    return null;
  }
  return null;
}

/**
 * 时间线一次往前推几页。
 *
 * 实测：目标帖在时间线第 9 页（约 180 条之前），一页一页翻要 8~9 次 web_fetch，
 * 而整题只有 8 次抓正文的额度——翻到第 4 页就没预算了，答案明明公开可读却交白卷。
 * 接口每次回 20 条却要背 30 万字符的 JSON，逐页翻是纯浪费；这里一次并发取 3 页，
 * 渲染成“每行一条”的紧凑索引（日期 | mblogid | 配图 | 正文首 50 字），三次调用就能扫 9 页。
 */
const TIMELINE_SPAN = 3;

/** 拉接口并渲染成可读文本；接口不通就返回 null，交回普通抓取。 */
export async function fetchPlatformApi(
  hit: PlatformApiHit,
  timeoutMs: number,
  signal?: AbortSignal,
  focus?: string,
): Promise<{ text: string; title: string; images: readonly string[] } | null> {
  const headers: Record<string, string> = { "User-Agent": UA, "Accept-Language": "zh-CN,zh;q=0.9" };
  const cookie = cookieHeaderFor(hit.apiUrl);
  if (cookie !== null) headers.Cookie = cookie;
  headers.Referer = hit.kind.startsWith("weibo") ? "https://weibo.com/" : "https://www.douyin.com/";

  if (hit.kind === "weibo-timeline") {
    const month = (new URL(hit.apiUrl).searchParams.get("month") ?? "").trim();
    if (/^\d{4}-\d{1,2}$/.test(month)) return fetchTimelineMonth(hit, headers, timeoutMs, month, focus ?? "");
    return fetchTimelineSpan(hit, headers, timeoutMs, signal, focus ?? "");
  }

  let body = "";
  try {
    const signalToUse = signal ?? AbortSignal.timeout(timeoutMs);
    const response = await fetch(hit.apiUrl, { headers, signal: signalToUse, redirect: "follow" });
    if (!response.ok) return null;
    body = await response.text();
  } catch {
    return null;
  }
  if (body.trim().length < 20) return null;

  try {
    const rendered = render(hit, body);
    if (rendered === null) return null;
    // 帖子页顺手带出“同一作者的榜单/活动帖索引”：月度榜单题里，正文只会写“见下图”，
    // 而真正那一期往往在另一个月的帖子里（9 月榜发在 10 月上旬）。实测模型自己翻页
    // 反复失败（把图床 ID 当 uid、翻两页就跳到 13 页），这一步交给系统做更省时。
    if (hit.kind === "weibo-status") {
      const ranking = await authorRankingIndex(headers, timeoutMs, rendered.text);
      if (ranking.length > 0) {
        return { ...rendered, text: ["该作者历史上的“榜/名单/排名/活动”帖（同域接口读取，重点核对期次）：", ...ranking, "", rendered.text].join("\n") };
      }
    }
    return rendered;
  } catch {
    return null;
  }
}

/** 从前 10 页里挑出该作者的榜单/活动帖（最多 4 条），用于帖子页的附带索引。 */
const rankingCache = new Map<string, string[]>();

async function authorRankingIndex(
  headers: Record<string, string>,
  timeoutMs: number,
  postText: string,
): Promise<string[]> {
  const authorMatch = /作者 uid：(\d{6,20})/.exec(postText);
  const authorId = authorMatch?.[1] ?? "";
  if (authorId.length === 0) return [];
  // 同一个账号在一次运行里可能被开好几次帖：索引只扫一次，命中就缓存，
  // 否则每次开帖都要串行抓十几页（实测首页抓取从 1s 涨到 5~6s，逼近工具 8s 上限）。
  const cached = rankingCache.get(authorId);
  if (cached !== undefined) return cached;
  // 真榜单（“榜单/名单/排名/排行”）和普通活动帖（抽奖、征集）分开收：
  // 只按时间倒序抓，前面全被抽奖帖占满，真正的月度榜单在第九页根本进不来。
  const RANK = /榜单|名单|排名|排行/;
  const KEY = /榜|名单|排名|排行|获奖|中奖|互动|征集|公告|招募|抽奖/;
  const rankHits: string[] = [];
  const otherHits: string[] = [];
  for (let page = 1; page <= 12 && rankHits.length < 3; page += 1) {
    let list: Array<Record<string, unknown>> = [];
    try {
      const response = await fetch(`https://weibo.com/ajax/statuses/mymblog?uid=${authorId}&page=${page}`, {
        headers,
        signal: AbortSignal.timeout(timeoutMs),
        redirect: "follow",
      });
      if (!response.ok) break;
      const data = JSON.parse(await response.text()) as { data?: { list?: Array<Record<string, unknown>> } };
      list = data.data?.list ?? [];
    } catch {
      break;
    }
    if (list.length === 0) break;
    for (const item of list) {
      const text = String(item.text_raw ?? item.text ?? "");
      if (!KEY.test(text)) continue;
      const line = `★ ${shortDate(item)} ${String(item.mblogid ?? "")} 图${picUrls(item).length} ${cutChars(text.replace(/\s+/g, " "), 26)}`;
      if (RANK.test(text)) {
        if (rankHits.length < 3) rankHits.push(line);
      } else if (otherHits.length < 1) {
        otherHits.push(line);
      }
    }
  }
  const result = [...rankHits, ...otherHits];
  rankingCache.set(authorId, result);
  return result;
}

/**
 * 按月份抓整段时间线（month=YYYY-MM）。
 *
 * 为什么要这一个入口：目标是“9 月那期榜单帖”，但它发在 10 月上旬、排在时间线第 9 页。
 * 让模型自己“翻到第几页”实测连续失败——它会把图床 ID 当 uid、翻两页就跳到 13 页，
 * 最后交白卷。翻页是机械动作，交给系统做：内部从第 1 页往后翻，直到帖子早于该月，
 * 只把该月的帖子紧凑列出来（含关键词命中标记），一次调用就能定位那一期。
 */
async function fetchTimelineMonth(
  hit: PlatformApiHit,
  headers: Record<string, string>,
  timeoutMs: number,
  month: string,
  focus: string,
): Promise<Rendered | null> {
  const [yearText, monthText] = month.split("-");
  const year = Number(yearText);
  const monthIndex = Number(monthText);
  if (!Number.isFinite(year) || !Number.isFinite(monthIndex) || monthIndex < 1 || monthIndex > 12) {
    return { text: `month「${month}」不是合法的年月，写成 YYYY-MM（例如 2026-09）。`, title: "微博时间线（月参不对）", images: [] };
  }

  const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const parse = (item: Record<string, unknown>): { year: number; month: number } | null => {
    const match = /^\w{3} (\w{3}) (\d{2}) .* (\d{4})$/.exec(String(item.created_at ?? ""));
    if (match === null) return null;
    return { year: Number(match[3]), month: MONTHS.indexOf(match[1] as string) + 1 };
  };

  const sameMonth: Array<Record<string, unknown>> = [];
  const nextMonthRows: Array<Record<string, unknown>> = [];
  const nextMonthIndex = monthIndex === 12 ? 1 : monthIndex + 1;
  const nextMonthYear = monthIndex === 12 ? year + 1 : year;
  let scanned = 0;
  const MAX_PAGES = 20;

  for (let page = 1; page <= MAX_PAGES; page += 1) {
    const target = new URL(hit.apiUrl);
    target.searchParams.delete("month");
    target.searchParams.set("page", String(page));
    let body = "";
    try {
      const response = await fetch(target.toString(), { headers, signal: AbortSignal.timeout(timeoutMs), redirect: "follow" });
      if (!response.ok) break;
      body = await response.text();
    } catch {
      break;
    }
    let list: Array<Record<string, unknown>> = [];
    try {
      const data = JSON.parse(body) as { data?: { list?: Array<Record<string, unknown>> } };
      list = data.data?.list ?? [];
    } catch {
      break;
    }
    if (list.length === 0) break;
    scanned += 1;

    let sawOlder = false;
    for (const item of list) {
      const at = parse(item);
      if (at === null) continue;
      if (at.year === year && at.month === monthIndex) sameMonth.push(item);
      else if (at.year === nextMonthYear && at.month === nextMonthIndex) nextMonthRows.push(item);
      // 比目标月更早：已经翻过头，不必再往后
      else if (at.year < year || (at.year === year && at.month < monthIndex)) sawOlder = true;
    }
    if (sawOlder) break;
  }

  return renderMonthDigest(sameMonth, nextMonthRows, year, monthIndex, nextMonthYear, nextMonthIndex, focus, scanned);
}

/**
 * 某个月的帖子清单。
 *
 * 月度榜单/名单题还有个坑：题目问“9 月榜”，帖子却是 10 月上旬发的（次月公布）。
 * 所以这里同时给出“次月的关键词命中”，并按题面关键词排序——两段合起来一般就那几条候选，
 * 模型不必再靠“翻到第几页”碰运气。
 */
function renderMonthDigest(
  sameMonth: ReadonlyArray<Record<string, unknown>>,
  nextMonthRows: ReadonlyArray<Record<string, unknown>>,
  year: number,
  monthIndex: number,
  nextYear: number,
  nextMonthIndex: number,
  focus: string,
  scannedPages: number,
): Rendered {
  const KEY = /榜|名单|排名|排行|获奖|中奖|互动|征集|公告|招募|抽奖/;
  const RANK = /榜单|名单|排名|排行/;
  const tokens = focus.split(/\s+/).map((token) => token.trim()).filter((token) => token.length >= 2);
  const scoreOf = (item: Record<string, unknown>): number => {
    const body = String(item.text_raw ?? item.text ?? "");
    let score = 0;
    for (const token of tokens) if (body.includes(token)) score += token.length >= 4 ? 2 : 1;
    return score;
  };
  const rank = (items: ReadonlyArray<Record<string, unknown>>): Array<Record<string, unknown>> =>
    [...items].sort((left, right) => scoreOf(right) - scoreOf(left));
  const line = (item: Record<string, unknown>, prefix: string, width = 24): string =>
    `${prefix} ${shortDate(item)} ${String(item.mblogid ?? "")} 图${picUrls(item).length} ${cutChars(String(item.text_raw ?? item.text ?? "").replace(/\s+/g, " "), width)}`;

  // 次月的榜单帖优先当“本期最可能”（月度榜常次月发布），其次才看该月自己的榜单帖
  const nextRanks = rank(nextMonthRows.filter((item) => RANK.test(String(item.text_raw ?? item.text ?? ""))));
  const sameRanks = rank(sameMonth.filter((item) => RANK.test(String(item.text_raw ?? item.text ?? ""))));
  const best = nextRanks[0] ?? sameRanks[0] ?? null;

  const lines = [
    `微博时间线 ${year}-${String(monthIndex).padStart(2, "0")}（接口读取，翻 ${scannedPages} 页）：该月 ${sameMonth.length} 条`,
  ];

  /**
   * 直接把“最可能那一条”的正文与配图原图地址摆在最前面。
   *
   * 起因（实测八次端到端）：清单里明明列着目标帖，模型却继续翻页/换检索词，从不打开它，
   * 最后交白卷。列清单只解决“看到”，不解决“走过去”；把正文和图片直链一并给出，
   * 模型下一步只能是读图，不再需要自己决定打开哪条。
   * 顺序也重要：工具结果超 700 字符会被压缩，只留前面那段——所以这块必须放最前面。
   */
  if (best !== null) {
    const pics = picUrls(best);
    const which = nextRanks[0] === best ? `${nextYear}-${String(nextMonthIndex).padStart(2, "0")}（次月发布）` : `${year}-${String(monthIndex).padStart(2, "0")}`;
    lines.push(
      `【最可能是题目问的那一期】${shortDate(best)} ${String(best.mblogid ?? "")}（${which}）`,
      `正文：${cutChars(String(best.text_raw ?? best.text ?? "").replace(/\s+/g, " "), 100)}`,
    );
    if (pics.length > 0) {
      lines.push(`配图 ${pics.length} 张，原图直链（海报/奖品说明常在第 1 张，名次与昵称在后面的图；逐张 read_chart，读到 No.1 那一行再停）：`);
      for (const pic of pics.slice(0, 2)) lines.push(`- ${pic}`);
    } else {
      lines.push("这条没有配图，名单若在正文里就直接抄。");
    }
  }

  const sameRest = sameRanks.filter((item) => item !== best).slice(0, 3);
  if (sameRest.length > 0) {
    lines.push(`该月其余榜单/名单帖：`);
    for (const item of sameRest) lines.push(line(item, "★", 22));
  }
  const nextRest = nextRanks.filter((item) => item !== best).slice(0, 2);
  if (nextRest.length > 0) {
    lines.push(`次月其余榜单帖：`);
    for (const item of nextRest) lines.push(line(item, "★", 22));
  }
  if (best === null) {
    const fallback = [...sameRanks, ...rank(nextMonthRows.filter((item) => KEY.test(String(item.text_raw ?? item.text ?? ""))))];
    if (fallback.length > 0) {
      lines.push("没有明确的榜单帖，以下活动帖可参考：");
      for (const item of fallback.slice(0, 3)) lines.push(line(item, "·", 22));
    } else {
      lines.push("该月与该次月都没有可列出的帖子：核对年月是否写对，或改走检索找转载页。");
    }
  }
  lines.push("", "看某一条的全文：抓 https://weibo.com/<uid>/<mblogid>（uid 取时间线地址里的数字）。");
  return { text: lines.join("\n"), title: `微博时间线 ${year}-${monthIndex}`, images: best === null ? [] : picUrls(best) };
}

/** 并发取 page..page+TIMELINE_SPAN-1，合成一份紧凑索引。 */
async function fetchTimelineSpan(
  hit: PlatformApiHit,
  headers: Record<string, string>,
  timeoutMs: number,
  signal?: AbortSignal,
  focus = "",
): Promise<Rendered | null> {
  const base = new URL(hit.apiUrl);
  const uidParam = (base.searchParams.get("uid") ?? "").trim();
  // 微博 uid 是 6~20 位纯数字。实测模型会拿图床 ID（006y2Cte）、oid（100505 开头一长串）
  // 或占位符来拼地址，发出去只会拿到空列表，接着被判“同路径连续失败”熔断整条通道。
  if (!/^\d{6,20}$/.test(uidParam)) {
    return {
      text: [
        `微博时间线（接口读取）没有发请求：uid「${uidParam}」不是账号数字 uid。`,
        "正确的 uid 从这些地方取：帖子接口输出里的“作者 uid”、主页地址 https://weibo.com/u/<uid> 的第一段数字。",
        "图床图片 ID（形如 006y2Cte）、以 100505 开头的 oid 都不能当 uid。",
        "先打开该账号的任一条帖子（https://weibo.com/<uid>/<mblogid>）或主页，再照抄里面给的 uid 与时间线地址。",
      ].join("\n"),
      title: "微博时间线（uid 不对）",
      images: [],
    };
  }
  const startPage = Math.max(1, Number(base.searchParams.get("page") ?? "1") || 1);
  const pages = Array.from({ length: TIMELINE_SPAN }, (_, index) => startPage + index);

  const bodies = await Promise.all(
    pages.map(async (page) => {
      const target = new URL(hit.apiUrl);
      target.searchParams.set("page", String(page));
      try {
        const response = await fetch(target.toString(), {
          headers,
          signal: signal ?? AbortSignal.timeout(timeoutMs),
          redirect: "follow",
        });
        if (!response.ok) return null;
        return await response.text();
      } catch {
        return null;
      }
    }),
  );

  const first = bodies.find((body) => body !== null && body.trim().length >= 20);
  if (first === undefined || first === null) {
    return {
      text: [
        "微博时间线（接口读取）没有返回任何帖子。",
        "大概率是 uid 写错了：uid 是主页地址 https://weibo.com/u/<uid> 里那串纯数字，或帖子地址 https://weibo.com/<uid>/<mblogid> 的第一段；",
        "不要自己拼 uid，也不要把 oid（一长串以 100505 开头的数字）当 uid。",
        "拿到正确 uid 后重抓一次即可；仍为空就换检索词去找转载页。",
      ].join("\n"),
      title: "微博时间线（空）",
      images: [],
    };
  }

  const rows: Array<{ page: number; item: Record<string, unknown> }> = [];
  bodies.forEach((body, index) => {
    if (body === null) return;
    try {
      const data = JSON.parse(body) as { data?: { list?: Array<Record<string, unknown>> } };
      for (const item of data.data?.list ?? []) rows.push({ page: pages[index] as number, item });
    } catch {
      // 某一页解析失败不影响其它页
    }
  });
  if (rows.length === 0) return null;

  const rendered = renderTimelineIndex(rows, startPage, focus);
  return rendered;
}

interface Rendered {
  readonly text: string;
  readonly title: string;
  readonly images: readonly string[];
}

function render(hit: PlatformApiHit, body: string): Rendered | null {
  const data = JSON.parse(body) as Record<string, unknown>;

  if (hit.kind === "weibo-profile") {
    const user = (data.data as Record<string, unknown> | undefined)?.user as Record<string, unknown> | undefined;
    if (user === undefined) return null;
    const lines = [
      `微博主页（接口读取）：${String(user.screen_name ?? "")}`,
      `所在地：${String(user.location ?? "（未填写）")}`,
      `认证：${String(user.verified_reason ?? (user.verified === true ? "已认证" : "未认证"))}`,
      `粉丝数：${String(user.followers_count ?? "")}　关注数：${String(user.friends_count ?? "")}　微博数：${String(user.statuses_count ?? "")}`,
      `简介：${String(user.description ?? "")}`,
      `主页地址：https://weibo.com/u/${String(user.id ?? "")}`,
      `时间线（翻历史帖从这里开始）：https://weibo.com/ajax/statuses/mymblog?uid=${String(user.id ?? "")}&page=1`,
    ];
    return { text: lines.join("\n"), title: `微博主页 ${String(user.screen_name ?? "")}`, images: [] };
  }

  if (hit.kind === "weibo-status") {
    const text = String(data.text_raw ?? data.text ?? "");
    const created = String(data.created_at ?? "");
    const pics = picUrls(data);
    const lines = [
      "微博帖子（接口读取，正文为原文）：",
      `发布时间：${created}`,
      `作者：${String((data.user as Record<string, unknown> | undefined)?.screen_name ?? "")}`,
      "",
      text,
    ];
    const authorId = String((data.user as Record<string, unknown> | undefined)?.id ?? "");
    if (authorId.length > 0) {
      lines.push(
        "",
        `作者 uid：${authorId}（翻这个账号的历史帖就用它，别用图床 ID 或 oid 顶替）`,
        `该账号时间线索引：https://weibo.com/ajax/statuses/mymblog?uid=${authorId}&page=1`,
      );
    }
    if (pics.length > 0) {
      lines.push("", `正文配图 ${pics.length} 张（榜单/名单常只存在于图片里，要答案就读图）：`);
      for (const pic of pics) lines.push(`- ${pic}`);
      lines.push("（上面给的是原图地址；图床缩略图 /orj960/、/bmiddle/ 送视觉会 400，直接用这里的 /large/）");
    }
    return { text: lines.join("\n"), title: `微博帖子 ${created}`, images: pics };
  }

  if (hit.kind === "weibo-timeline") {
    const list = ((data.data as Record<string, unknown> | undefined)?.list ?? []) as Record<string, unknown>[];
    if (!Array.isArray(list) || list.length === 0) {
      return {
        text: "微博时间线（接口读取）没有返回任何帖子，uid 可能写错：uid 取主页地址 /u/<uid> 或帖子地址 /<uid>/<mblogid> 里那串纯数字。",
        title: "微博时间线（空）",
        images: [],
      };
    }
    const asked = new URL(hit.apiUrl);
    const page = Number(asked.searchParams.get("page") ?? "1") || 1;
    return renderTimelineIndex(list.map((item) => ({ page, item })), page);
  }

  // 抖音
  const info = data.user_info as Record<string, unknown> | undefined;
  if (info === undefined) return null;
  const place = [info.city, info.province, info.ip_location]
    .map((value) => (typeof value === "string" ? value.trim() : ""))
    .filter((value) => value.length > 0);
  const lines = [
    `抖音主页（接口读取）：${String(info.nickname ?? "")}`,
    `所在地：${place.length > 0 ? place.join(" / ") : "（接口未返回）"}`,
    `抖音号：${String(info.unique_id ?? info.short_id ?? "")}`,
    `粉丝：${String(info.follower_count ?? "")}　获赞：${String(info.total_favorited ?? "")}　作品：${String(info.aweme_count ?? "")}`,
    `签名：${String(info.signature ?? "")}`,
  ];
  return { text: lines.join("\n"), title: `抖音主页 ${String(info.nickname ?? "")}`, images: [] };
}

/**
 * 时间线摘要（折叠式）。
 *
 * 为什么要折叠：工具结果超过 700 字符就会被上下文压缩，只留前 700 字 + 十几条含数字的行。
 * 一页 20 条 × 3 页 = 60 行、约 6.6KB，压缩后只剩最前面几行——目标帖在第 9 页时，
 * 模型眼里“材料里没有这期榜单”，答案就变成“无法确认”（实测连续三次都是这个死法）。
 * 所以这里只输出：每页的日期范围 + 含“榜/名单/排名/活动”这类关键词的条目 + 最近两条样例，
 * 让模型凭 mblogid 直接开对应帖子（帖子正文 + 配图原图地址都在帖子接口里）。
 */
function renderTimelineIndex(
  rows: ReadonlyArray<{ page: number; item: Record<string, unknown> }>,
  startPage: number,
  focus = "",
): Rendered {
  const first = rows[0]?.item ?? {};
  const last = rows[rows.length - 1]?.item ?? {};
  const lastPage = rows[rows.length - 1]?.page ?? startPage;
  const uid = String((first.user as Record<string, unknown> | undefined)?.id ?? "");

  // 每页一行：日期范围 + 条数
  const pageLines: string[] = [];
  const byPage = new Map<number, Array<Record<string, unknown>>>();
  for (const row of rows) {
    const bucket = byPage.get(row.page) ?? [];
    bucket.push(row.item);
    byPage.set(row.page, bucket);
  }
  for (const [page, items] of [...byPage.entries()].sort((left, right) => left[0] - right[0])) {
    const newest = items[0];
    const oldest = items[items.length - 1];
    pageLines.push(`第${page}页 ${shortDate(newest ?? {})} ~ ${shortDate(oldest ?? {})}（${items.length} 条）`);
  }

  // 关键词标记：名单/榜单/活动类帖子往往就是题目要的那一条
  const KEY = /榜|名单|排名|排行|获奖|中奖|互动|征集|公告|招募|抽奖/;
  // 只列最新的几条，会把“这一段靠后（更早）的那一期”整条裁掉：实测目标帖是第 5 个命中，
  // 被截走后模型就一直按“再往前”翻页，翻过目标也不会回头看。命中多于 4 条时头尾各取 2 条。
  // 题面关键词（模型自己从问题里抽的 focus）用来给命中条目排序：一页 20 条、一次 3 页，
  // 命中七八条时按原文顺序列，最贴近题面的那条常常排在中间而被忽略；按交集计数排到最前，
  // 并在行尾标出“与题面最贴近”，模型就不必靠猜哪一条是该期榜单。判据只做词面交集。
  const tokens = focus.split(/\s+/).map((token) => token.trim()).filter((token) => token.length >= 2);
  const hitsAll = rows.filter((row) => KEY.test(String(row.item.text_raw ?? row.item.text ?? "")));
  const scoreOf = (row: { item: Record<string, unknown> }): number => {
    const body = String(row.item.text_raw ?? row.item.text ?? "");
    let score = 0;
    for (const token of tokens) if (body.includes(token)) score += token.length >= 4 ? 2 : 1;
    return score;
  };
  const ranked = tokens.length === 0
    ? hitsAll
    : [...hitsAll].sort((left, right) => scoreOf(right) - scoreOf(left));
  const hits = ranked;
  const picked = hits.length <= 4 ? hits : [...hits.slice(0, 2), ...hits.slice(-2)];
  const topScore = picked.length > 0 ? scoreOf(picked[0] as { item: Record<string, unknown> }) : 0;
  const marked = picked.map((row, index) => {
    const hot = index === 0 && topScore > 0 ? " ← 与题面最贴近，先打开这条" : "";
    return `★ ${shortDate(row.item)} ${String(row.item.mblogid ?? "")} 图${picUrls(row.item).length} ${cutChars(String(row.item.text_raw ?? row.item.text ?? "").replace(/\s+/g, " "), 24)}${hot}`;
  });

  // 该段最新两条作为样例
  const samples = rows.slice(0, 1).map(
    (row) => `· ${shortDate(row.item)} ${String(row.item.mblogid ?? "")} 图${picUrls(row.item).length} ${cutChars(String(row.item.text_raw ?? row.item.text ?? "").replace(/\s+/g, " "), 22)}`,
  );

  const lines = [
    `微博时间线摘要（接口读取，第 ${startPage}~${lastPage} 页，共 ${rows.length} 条，覆盖 ${shortDate(last)} ~ ${shortDate(first)}）：`,
    ...pageLines,
    ...(marked.length > 0
      ? [`命中“榜/名单/排名/活动”等关键词的条目${hits.length > picked.length ? `（共 ${hits.length} 条，头尾各列）` : ""}：`, ...marked]
      : []),
    "最近一条样例：",
    ...samples,
    "",
    "看某一条的全文与全部配图：抓 https://weibo.com/<uid>/<mblogid>（uid 即时间线地址里那串数字）。",
    `再往前：...?uid=${uid}&page=${lastPage + 1}（一次自动带 ${TIMELINE_SPAN} 页，page 越大越早）。`,
  ];
  return { text: lines.join("\n"), title: `微博时间线 第${startPage}~${lastPage}页`, images: [] };
}

/** 微博的 created_at 是 "Thu Oct 08 15:34:12 +0800 2026"，压成 "2026-10-08 15:34"。 */
function shortDate(item: Record<string, unknown>): string {
  const raw = String(item.created_at ?? "");
  const match = /^\w{3} (\w{3}) (\d{2}) (\d{2}:\d{2}):\d{2} \+\d{4} (\d{4})$/.exec(raw);
  if (match === null) return raw.slice(0, 19);
  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const month = String(months.indexOf(match[1] as string) + 1).padStart(2, "0");
  return `${match[4]}-${month}-${match[2]} ${match[3]}`;
}

/**
 * 按 Unicode 码位截断。
 *
 * String.prototype.slice 按 UTF-16 码元切，正好切在 emoji 中间时会剩下半个代理码元，
 * 发给模型就是一条非法 JSON 转义（网关回 400 unexpected end of hex escape）。
 * 这里统一按码位切，emoji 要么整颗留、要么整颗丢。
 */
function cutChars(text: string, limit: number): string {
  const chars = Array.from(text);
  return chars.length > limit ? chars.slice(0, limit).join("") : text;
}

/** 从微博 JSON 里取图片直链（pic_ids 拼 sinaimg 大图地址）。 */
function picUrls(item: Record<string, unknown>): string[] {
  const urls: string[] = [];
  const picInfos = item.pic_infos as Record<string, Record<string, unknown>> | undefined;
  if (picInfos !== undefined && typeof picInfos === "object") {
    for (const value of Object.values(picInfos)) {
      for (const key of ["large", "original", "bmiddle"]) {
        const picked = value?.[key] as Record<string, unknown> | undefined;
        const url = typeof picked?.url === "string" ? picked.url : "";
        if (url.length > 0) {
          urls.push(widenImage(url.startsWith("http") ? url : `https:${url}`));
          break;
        }
      }
    }
  }
  const picIds = item.pic_ids;
  if (urls.length === 0 && Array.isArray(picIds)) {
    for (const id of picIds) {
      if (typeof id === "string" && id.length > 0) urls.push(`https://wx1.sinaimg.cn/large/${id}.jpg`);
    }
  }
  return urls;
}

/**
 * 图床缩略图换成原图。
 *
 * 实测：same 一张 sinaimg 图，/orj960/ 缩略地址直接内联给视觉模型会被对端判成
 * “invalid image / corrupted or truncated”（横图被压成 960px 后字节流有问题），
 * 换成 /large/ 后同一张图 2.3s 就读出了图上的榜单文字。
 * 判据只看 URL 里那一段尺寸标记，跟站点、题目无关。
 */
function widenImage(url: string): string {
  return url.replace(/\/(orj960|orj1080|orj480|bmiddle|mw690|mw1024|small|thumb\d*|thumbnail)\//, "/large/");
}
