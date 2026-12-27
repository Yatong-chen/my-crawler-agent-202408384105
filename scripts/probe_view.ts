import { loadPage } from "../tools/page.ts";
import { extractView } from "../tools/extract.ts";

const url = process.argv[2] ?? "";
const ctx = { deadline: Date.now() + 120_000, signal: new AbortController().signal, log: () => {} };
const res = await loadPage(url, ctx as never, { prefer: "html" });
const page = res.page;
console.log("channel", page?.channel ?? "none", "html", page?.html?.length ?? 0, "md", page?.markdown?.length ?? 0);
if (page !== null) {
  const view = extractView(page, "table", []);
  if (view === null || view.kind !== "table") {
    console.log("no table view");
  } else {
    console.log("tables", view.tables.length);
    view.tables.slice(0, 6).forEach((t, i) => {
      console.log(`#${i} rows=${t.rows.length} cols=${t.header.length} score=${t.score} head=${t.header.slice(0, 3).join("/")}`);
    });
  }
  const list = extractView(page, "list", []);
  if (list !== null && list.kind === "list") console.log("list items", list.view.items.length);
}
