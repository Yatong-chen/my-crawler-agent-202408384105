import "dotenv/config";
import { fetchPlatformApi, platformApiFor } from "../tools/platform-api.ts";

const url = "https://weibo.com/ajax/statuses/mymblog?uid=5999816956&month=2026-09";
const hit = platformApiFor(url);
console.log("shape:", hit?.kind);
const got = await fetchPlatformApi(hit!, 25_000, undefined, "9月 互动榜 粉丝 昵称");
console.log(got!.text);
console.log("LEN", got!.text.length);
console.log("找到9月榜帖:", /RlILWhY0P/.test(got!.text) ? "PASS" : "FAIL");
