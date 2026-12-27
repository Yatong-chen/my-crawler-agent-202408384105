/** 探针：试 Firecrawl v2 scrape 的 formats 组合，只看返回结构（字段名与长度），不打印正文。 */
import "dotenv/config";

const url = process.argv[2] ?? "";
const key = process.env.FIRECRAWL_API_KEY?.trim();
if (key === undefined || key.length === 0) {
  console.log("NO_KEY");
  process.exit(1);
}

for (const format of ["rawHtml", "html", "markdown"]) {
  const started = Date.now();
  const response = await fetch("https://api.firecrawl.dev/v2/scrape", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` },
    body: JSON.stringify({ url, formats: [format], onlyMainContent: false, timeout: 20_000 }),
  });
  const text = await response.text();
  let payload: Record<string, unknown> | null = null;
  try {
    payload = JSON.parse(text) as Record<string, unknown>;
  } catch {
    payload = null;
  }
  const data = (payload?.data ?? null) as Record<string, unknown> | null;
  const fieldInfo = data === null
    ? "data=null"
    : Object.entries(data)
      .map(([name, value]) => `${name}:${typeof value === "string" ? value.length : typeof value}`)
      .join(",");
  const error = typeof payload?.error === "string" ? payload.error.slice(0, 120) : "";
  console.log(`${format} → HTTP ${response.status} ${Date.now() - started}ms success=${String(payload?.success)} ${fieldInfo} err=${error}`);
}
