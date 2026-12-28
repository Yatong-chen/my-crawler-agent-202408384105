import "dotenv/config";
import { resolveLlmConfig, LlmClient } from "../core/llm.ts";
import { fetchPlatformApi, platformApiFor } from "../tools/platform-api.ts";
import { readChartImage } from "../tools/vision.ts";

const pageUrl = "https://weibo.com/5999816956/RlILWhY0P";
const hit = platformApiFor(pageUrl);
if (hit === null) {
  console.log("no hit");
  process.exit(1);
}
const got = await fetchPlatformApi(hit, 20_000);
if (got === null) {
  console.log("接口没返回");
  process.exit(1);
}
console.log(got.text.slice(0, 600));
console.log("图片数:", got.images.length);

const llm = new LlmClient(resolveLlmConfig({ timeoutMs: 60_000 }));
const question =
  "这是微博博主发布的粉丝互动榜单截图。请读出榜单第 1 名的粉丝昵称，原样输出昵称文字；如果图里没有榜单名次，回答“没有”。";

for (const url of got.images.slice(0, 2)) {
  const big = url.replace("/orj960/", "/large/");
  for (const probeUrl of [big, url]) {
    const r = await readChartImage(llm, probeUrl, question, {
      referer: pageUrl,
      timeoutMs: 40_000,
      deadline: Date.now() + 45_000,
      allowZoom: false,
    });
    console.log(`\n[${probeUrl.split("/").slice(-2).join("/")}] ok=${r.ok}${r.error ? ` err=${r.error}` : ""}`);
    console.log(r.text.slice(0, 400));
    if (r.ok && r.text.trim().length > 0) break;
  }
}
