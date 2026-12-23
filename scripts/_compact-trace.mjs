import fs from "node:fs";

const rep = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
const want = process.argv.slice(3);
const LIMIT = Number(process.env.LIMIT ?? 260);

for (const r of rep.records || []) {
  if (!want.includes(String(r.id))) continue;
  console.log("\n=====", r.id, r.matched ? "OK" : "FAIL", "|", r.reason);
  console.log("ANSWER:", r.answer);
  const p = String(r.trace || "");
  if (!p || !fs.existsSync(p)) { console.log("(no trace file)", p); continue; }
  const lines = fs.readFileSync(p, "utf8").split(/\r?\n/).filter(Boolean);
  for (const line of lines) {
    let ev;
    try { ev = JSON.parse(line); } catch { continue; }
    const s = JSON.stringify(ev);
    if (ev.role === "system") continue;
    if (ev.role === "assistant") {
      const body = (ev.content || "").replace(/<｜｜DSML｜｜[^>]*>/g, "").replace(/\n/g, " ");
      console.log(`  a${ev.seq}: ${body.slice(0, LIMIT)}`);
    } else if (ev.role === "tool") {
      const args = JSON.stringify(ev.arguments || {});
      console.log(`  > ${ev.name} ${args.slice(0, LIMIT)}`);
      const res = String(ev.result || "").replace(/\n/g, " | ");
      console.log(`    => ${res.slice(0, LIMIT)}`);
    } else if (ev.role === "user") {
      console.log(`  U: ${String(ev.content).slice(0, 80)}`);
    }
  }
}
