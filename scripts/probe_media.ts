/** 探针：直接对一份本地 HTML 跑媒体抽取，看抽到哪些直链、带了什么图注。 */
import * as fs from "node:fs";
import * as cheerio from "cheerio";
import { collectImages } from "../tools/web-fetch.ts";

const file = process.argv[2] ?? "/tmp/p1.html";
const base = (process.argv[3] ?? "https://example.com/").trim();
const html = fs.readFileSync(file, "utf8");
const $ = cheerio.load(html);
const images = collectImages($, base);
console.log("共", images.length, "条");
for (const image of images) {
  console.log(`${image.kind ?? "?"} | inContent=${image.inContent === true} | ${image.caption ?? ""} | ${image.url}`);
}
