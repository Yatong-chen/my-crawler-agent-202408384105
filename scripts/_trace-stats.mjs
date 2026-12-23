import fs from "node:fs";
import path from "node:path";

const dir = process.argv[2];
const files = fs.readdirSync(dir).filter((f) => f.endsWith(".jsonl"));
const rows = [];
for (const f of files) {
  const lines = fs.readFileSync(path.join(dir, f), "utf8").split(/\r?\n/).filter(Boolean);
  const stat = { id: f.split("-r1")[0], search: 0, fetchOk: 0, fetchFail: 0, fetchDup: 0, vision: 0, other: 0 };
  for (const line of lines) {
    let ev;
    try { ev = JSON.parse(line); } catch { continue; }
    if (ev.role !== "tool") continue;
    const res = String(ev.result || "");
    if (ev.name === "web_search") stat.search += 1;
    else if (ev.name === "read_chart") stat.vision += 1;
    else if (ev.name === "web_fetch") {
      if (res.startsWith("这个链接本次已经抓取过") || res.includes("连续失败")) stat.fetchDup += 1;
      else if (res.startsWith("抓取失败")) stat.fetchFail += 1;
      else stat.fetchOk += 1;
    } else stat.other += 1;
  }
  rows.push(stat);
}
const pad = (v, n) => String(v).padEnd(n);
console.log(pad("id", 16) + pad("检索", 6) + pad("抓OK", 6) + pad("抓失败", 7) + pad("被拦", 6) + pad("读图", 6) + "其他");
for (const r of rows.sort((a, b) => a.id.localeCompare(b.id))) {
  console.log(pad(r.id, 16) + pad(r.search, 6) + pad(r.fetchOk, 6) + pad(r.fetchFail, 7) + pad(r.fetchDup, 6) + pad(r.vision, 6) + r.other);
}
const t = rows.reduce((a, r) => ({
  search: a.search + r.search, ok: a.ok + r.fetchOk, fail: a.fail + r.fetchFail, dup: a.dup + r.fetchDup, vision: a.vision + r.vision,
}), { search: 0, ok: 0, fail: 0, dup: 0, vision: 0 });
console.log("TOTAL", JSON.stringify(t));
