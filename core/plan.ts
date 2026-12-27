/**
 * 阶段计划（Phase Plan）：把“这道题还剩多少时间、现在该干哪一类事”变成显式的数据。
 *
 * 之前的做法是散落一地的常量：`MAX_TOOL_CALLS` 一个数、`FINALIZE_RESERVE_MS` 一个数、
 * 各个 note 自己判断“还剩多少秒”。题型一变，这些数字互相打架，只能靠再加一个特判去压。
 * 这里换成：按契约给出阶段序列与时间占比，循环每轮问一次“现在在哪一阶段”，
 * 由阶段决定**披露哪些能力**和**给模型哪一句指令**（指令层披露）。
 *
 * 阶段是通用的，不含任何题目信息：
 *   locate  找“条目集合/答案所在页”          —— 只放检索与正文，不给表格工具
 *   collect 把材料取成结构（表 / 条目清单）    —— 打开契约需要的能力
 *   fill    补缺口（缺行、缺列、缺单位）      —— 仍开能力，但指令要求只补缺的
 *   write   落笔                              —— 关掉工具，按契约直接写
 */

import type { TaskContract } from "./contract.ts";

export type PhaseId = "locate" | "collect" | "fill" | "write";

export interface Phase {
  readonly id: PhaseId;
  /** 该阶段结束的时间点（绝对毫秒）。 */
  readonly until: number;
  /** 这一阶段给模型的一句话指令：短、只讲现在该干什么。 */
  readonly instruction: string;
}

/**
 * 各阶段的时间占比。清单题取证重，单值题定位重、落笔早。
 * 定位阶段刻意压得短（清单题 10% 左右）：检索第一条往往就是名录页，
 * 给“找页”留太多时间，等于把取证预算提前花光（实测 20% 时，模型还没见到表格工具就到点了）。
 */
const SHARES: Record<TaskContract["shape"], Record<PhaseId, number>> = {
  list: { locate: 0.1, collect: 0.55, fill: 0.15, write: 0.2 },
  value: { locate: 0.3, collect: 0.5, fill: 0.0, write: 0.2 },
};

function instructionOf(id: PhaseId, contract: TaskContract): string {
  switch (id) {
    case "locate":
      return "阶段：定位。先找到“答案所在的页”（名录/一览/统计/词条/公告），不要一条一条去查；这一阶段先不要抓表格。";
    case "collect":
      return contract.shape === "list"
        ? "阶段：取证。用 read_page 把整张表/整份清单一次取出来（被截断就用 offset 续取）；"
          + "若这一页的表缺少题面要求的列（例如合并名录没有“国家”列），改取按分段分开的页（每国/每类一页一表），别硬凑。"
        : "阶段：取证。打开能直接回答这一问的正文页，把原句、数字、日期连同出处一起记住。";
    case "fill":
      return "阶段：补缺。只补“还没有的”行/列/单位，已经拿到的不要重抓；补齐就停，别继续翻页。"
        + "整列都缺（名录表常常只有名称与年份）时，去每个条目的详情页取那一列；行数还差几条时，"
        + "先回头把已抓到的表继续 offset 取完，再换分段页。";
    default:
      return contract.shape === "list"
        ? "阶段：落笔。按契约把每条数据写成一行，不再发起新检索。"
        : "阶段：落笔。只给值本身，不要解释、不要过程。";
  }
}

/**
 * 按契约与总预算排出阶段。
 * `budgetMs` 是“可以用于思考与取证”的时间（不含落笔后写文件的时间），
 * `startedAt` 是本题开始的时间点。
 */
export function planFor(contract: TaskContract, budgetMs: number, startedAt: number): Phase[] {
  const shares = SHARES[contract.shape];
  const phases: Phase[] = [];
  let cursor = startedAt;
  (Object.keys(shares) as PhaseId[]).forEach((id) => {
    const span = Math.round(budgetMs * shares[id]);
    if (span <= 0) return;
    cursor += span;
    phases.push({ id, until: cursor, instruction: instructionOf(id, contract) });
  });
  return phases;
}

/** 现在处于哪一阶段；都过点了就是最后一阶段（落笔）。 */
export function phaseAt(phases: readonly Phase[], now: number): Phase {
  for (const phase of phases) {
    if (now < phase.until) return phase;
  }
  return phases[phases.length - 1] ?? { id: "write", until: now, instruction: "" };
}

/**
 * 阶段 → 允许披露的能力。
 *
 * 只做一件事：落笔阶段关掉全部，逼模型把已有材料写出来而不是再抓一轮。
 * 定位阶段不再藏表格工具——实测藏了会出副作用：模型第一轮看不到 read_page 就改用 web_fetch 读正文，
 * 之后即使工具出现了也继续用旧路子，于是整轮只拿到被压平的正文、行数永远差几条。
 * “按题型给工具”（单值题没有表格工具）仍由契约决定，这一层只按阶段收口。
 */
export function capabilitiesFor(phase: Phase, contract: TaskContract): ReadonlySet<string> {
  if (phase.id === "write") return new Set<string>();
  return new Set<string>(contract.needs);
}
