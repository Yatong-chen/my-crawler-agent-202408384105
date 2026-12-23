import fs from "node:fs";

const rep = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
const want = process.argv[3];
for (const r of rep.records || []) {
  if (String(r.id) !== want) continue;
  console.log("### id", r.id, "matched", r.matched, "reason", r.reason);
  console.log("answer:", r.answer);
  console.log("trace-field:", String(r.trace).slice(0, 200));
  const p = String(r.trace || "");
  if (p && fs.existsSync(p)) {
    const size = fs.statSync(p).size;
    console.log("trace-file:", p, size, "bytes");
    const lines = fs.readFileSync(p, "utf8").split(/\r?\n/).filter(Boolean);
    console.log("trace-lines:", lines.length);
    for (const line of lines) {
      let ev;
      try { ev = JSON.parse(line); } catch { console.log("RAW", line.slice(0, 160)); continue; }
      const t = ev.t || ev.type || "";
      const s = JSON.stringify(ev);
      console.log("--", t, s.slice(0, 900));
    }
  }
}
