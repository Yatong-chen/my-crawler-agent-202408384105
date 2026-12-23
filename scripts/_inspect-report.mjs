import fs from "node:fs";
const f = process.argv[2];
const r = JSON.parse(fs.readFileSync(f, "utf8"));
console.log("dataset", r.dataset, "total", r.total, "matched", r.matched, "acc", r.accuracy, "budget", r.budget);
for (const x of r.records || []) {
  console.log(String(x.id).padEnd(12), ((x.elapsedMs || 0) / 1000).toFixed(1) + "s", x.matched ? "OK " : "FAIL", (x.reason || "").slice(0, 70));
}
