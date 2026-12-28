/**
 * 探针：大图必须先压到可传输体积再送网关，避免整题卡住（final2024 图文题实测两次 409）。
 * 判定口径：缩完 ≤700KB、长边 ≤1600（优先；超体积才退 1024）、类型转 JPEG；小图原样透传；压不动返回 null 而不是硬塞。
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { shrinkForGateway, buildUserContent } from "../core/attachment.ts";

const MAX = 700 * 1024;

function makeImage(width: number, height: number, quality: number): Buffer {
  const dir = mkdtempSync(path.join(tmpdir(), "probe-img-"));
  const file = path.join(dir, "src.jpg");
  const script = [
    "import sys",
    "from PIL import Image",
    `im=Image.new('RGB',(${width},${height}))`,
    "px=im.load()",
    "for y in range(0,im.size[1],7):",
    "    for x in range(0,im.size[0],7):",
    "        px[x,y]=((x*7)%256,(y*11)%256,((x+y)*3)%256)",
    `im.save(sys.argv[1],'JPEG',quality=${quality})`,
  ].join("\n");
  execFileSync("python3", ["-c", script, file], { stdio: "pipe" });
  return readFileSync(file);
}

function dimensionOf(bytes: Buffer): { w: number; h: number } {
  const dir = mkdtempSync(path.join(tmpdir(), "probe-dim-"));
  const file = path.join(dir, "x.jpg");
  writeFileSync(file, bytes);
  const out = execFileSync("python3", [
    "-c",
    "import sys\nfrom PIL import Image\nim=Image.open(sys.argv[1])\nprint(im.size[0],im.size[1])",
    file,
  ], { encoding: "utf8" });
  const [w, h] = out.trim().split(/\s+/).map((item) => Number(item));
  return { w: w ?? 0, h: h ?? 0 };
}

let pass = 0;
let fail = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (ok) {
    pass += 1;
    console.log(`PASS ${name}`);
  } else {
    fail += 1;
    console.log(`FAIL ${name} ${detail}`);
  }
}

const big = makeImage(2800, 2100, 96);
check("夹具是大图（>700KB）", big.byteLength > MAX, `${Math.round(big.byteLength / 1024)}KB`);

const shrunk = await shrinkForGateway(big, "image/jpeg");
check("大图能压出来", shrunk !== null);
if (shrunk !== null) {
  check("压完 ≤700KB", shrunk.bytes.byteLength <= MAX, `${Math.round(shrunk.bytes.byteLength / 1024)}KB`);
  check("压完是 JPEG", shrunk.type === "image/jpeg", shrunk.type);
  const dim = dimensionOf(shrunk.bytes);
  check("长边 ≤1600 且优先保 1600", Math.max(dim.w, dim.h) <= 1600, `${dim.w}x${dim.h}`);
  check("没有压成 0 字节", shrunk.bytes.byteLength > 1024, `${shrunk.bytes.byteLength}`);
}

const small = makeImage(120, 90, 70);
const kept = await shrinkForGateway(small, "image/png");
check("小图原样透传（体积不变）", kept !== null && kept.bytes.byteLength === small.byteLength);
check("小图保原类型", kept !== null && kept.type === "image/png", kept?.type ?? "null");

const notImage = Buffer.from("这不是图片");
const broken = await shrinkForGateway(
  Buffer.concat([notImage, Buffer.alloc(800 * 1024, 7)]),
  "image/jpeg",
);
check("压不动时返回 null（不硬塞）", broken === null);

const textOnly = await buildUserContent("题目 ![附件](https://example.com/a.jpg) 正文");
check("图片下载失败时退回纯文本、不抛错", typeof textOnly === "string");

process.env.AGENT_VISION = "0";
const disabled = await buildUserContent("题目 ![附件](https://example.com/a.jpg) 正文");
check("AGENT_VISION=0 时退回纯文本", typeof disabled === "string");
delete process.env.AGENT_VISION;

console.log(`通过 ${pass} / ${pass + fail}`);
if (fail > 0) process.exitCode = 1;
