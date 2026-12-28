/**
 * 附件处理：把提示词里的图片链接（Markdown 图片语法）下载成 data URL，
 * 作为多模态 content 一起交给模型。视觉不可用时会自动退回纯文本。
 */

import { execFile } from "node:child_process";

export type ContentPart =
  | { readonly type: "text"; readonly text: string }
  | { readonly type: "image_url"; readonly image_url: { readonly url: string } };

const IMAGE_MARKDOWN = /!\[[^\]]*\]\((https?:\/\/[^\s)]+)\)/g;
const IMAGE_LINK = /\[[^\]]*\]\((https?:\/\/[^\s)]+\.(?:png|jpe?g|webp|gif|bmp))(?:\?[^\s)]*)?\)/gi;
const MAX_IMAGES = 3;
const MAX_BYTES = 4 * 1024 * 1024;
/**
 * 真正送进网关的图片体积上限。
 *
 * 实测（final2024 图文题，两次续跑）：把原图 base64 塞进请求体后，网关那一头整段挂住不返回，
 * 本题 token 一直不结算，平台按「Token 用量异常或尚未结算」拒收，整题预算被吃光。
 * 所以大图先等比缩到长边 1600（保住图表/表格里的小字）、转成 JPEG 再送；
 * 1600 仍然超体积就退到 1024；都超就干脆不送图——
 * 少一张图顶多答错一题，把题卡死是整轮都推不动。
 */
const MAX_SEND_BYTES = 700 * 1024;
/** 缩图阶梯：先 1600 保住小字，仍超体积才退 1024。 */
const SHRINK_MAX_EDGES: readonly number[] = [1600, 1024];

export function hasImageAttachments(query: string): boolean {
  return collectImageUrls(query).length > 0;
}

/**
 * 去掉题目里的图片 Markdown / 裸图片链接，得到干净的检索用问句。
 * 不处理的话，`![img](https://…)` 会被整段塞进搜索词，把结果全带偏。
 */
export function stripImageMarkup(query: string): string {
  const cleaned = query
    .replace(IMAGE_MARKDOWN, " ")
    .replace(/https?:\/\/\S+\.(?:png|jpe?g|webp|gif|bmp)(?:\?\S*)?/gi, " ")
    .replace(/[ \t]{2,}/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return cleaned.length > 0 ? cleaned : query.trim();
}

/** 提取提示词中的图片链接（去重，最多 3 张）。 */
export function collectImageUrls(query: string): string[] {
  const urls: string[] = [];
  for (const match of query.matchAll(IMAGE_MARKDOWN)) {
    if (match[1] !== undefined) urls.push(match[1]);
  }
  for (const match of query.matchAll(IMAGE_LINK)) {
    if (match[1] !== undefined) urls.push(match[1]);
  }
  return [...new Set(urls)].slice(0, MAX_IMAGES);
}

/**
 * 构造用户消息内容：有图片就返回多模态数组，否则返回原始字符串。
 * 任何一张图下载失败都不影响其它图片，也不会让整题失败。
 */
export async function buildUserContent(
  query: string,
  options: { readonly enabled?: boolean; readonly timeoutMs?: number } = {},
): Promise<string | ContentPart[]> {
  if (options.enabled === false || process.env.AGENT_VISION === "0") return query;

  const urls = collectImageUrls(query);
  if (urls.length === 0) return query;

  const parts: ContentPart[] = [{ type: "text", text: query }];
  await Promise.all(
    urls.map(async (url) => {
      const dataUrl = await toDataUrl(url, options.timeoutMs ?? 8_000);
      if (dataUrl !== null) parts.push({ type: "image_url", image_url: { url: dataUrl } });
    }),
  );

  return parts.length > 1 ? parts : query;
}

async function toDataUrl(url: string, timeoutMs: number): Promise<string | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, {
      signal: controller.signal,
      headers: {
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
        "Accept": "image/avif,image/webp,image/png,image/jpeg,*/*",
      },
    });
    if (!response.ok) return null;

    const type = (response.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
    if (!type.startsWith("image/")) return null;

    const buffer = Buffer.from(await response.arrayBuffer());
    if (buffer.byteLength === 0 || buffer.byteLength > MAX_BYTES) return null;
    const sent = await shrinkForGateway(buffer, type);
    if (sent === null) return null;
    return `data:${sent.type};base64,${sent.bytes.toString("base64")}`;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 把要送进网关的图片压到可传输体积。
 * 小图原样返回；大图用 Pillow 按 SHRINK_MAX_EDGES 逐级等比缩并转 JPEG，取第一个不超体积的档。
 * 缩不动（没有 Pillow / 解码失败 / 每档都仍然过大）就返回 null，调用方据此放弃这张图。
 */
export async function shrinkForGateway(
  bytes: Buffer,
  type: string,
): Promise<{ readonly bytes: Buffer; readonly type: string } | null> {
  if (bytes.byteLength <= MAX_SEND_BYTES) return { bytes, type };
  for (const edge of SHRINK_MAX_EDGES) {
    const smaller = await runPythonShrink(bytes, edge);
    if (smaller === null || smaller.byteLength === 0) return null;
    if (smaller.byteLength <= MAX_SEND_BYTES) return { bytes: smaller, type: "image/jpeg" };
  }
  return null;
}

/** 用 python3 + Pillow 缩图：stdin 进原图，stdout 出 JPEG。 */
function runPythonShrink(bytes: Buffer, maxEdge: number): Promise<Buffer | null> {
  const script = [
    "import io,sys",
    "from PIL import Image",
    "data=sys.stdin.buffer.read()",
    "im=Image.open(io.BytesIO(data))",
    "im=im.convert('RGB')",
    `im.thumbnail((${maxEdge},${maxEdge}))`,
    "o=io.BytesIO()",
    "im.save(o,'JPEG',quality=82)",
    "sys.stdout.buffer.write(o.getvalue())",
  ].join("\n");
  return new Promise((resolve) => {
    execFile(
      process.env.SHRINK_PYTHON_BIN ?? "python3",
      ["-c", script],
      { encoding: "buffer", maxBuffer: 8 * 1024 * 1024, timeout: 20_000 },
      (error, stdout) => {
        if (error !== null) {
          resolve(null);
          return;
        }
        const out = stdout as unknown as Buffer;
        resolve(Buffer.isBuffer(out) && out.byteLength > 0 ? out : null);
      },
    ).stdin?.end(bytes);
  });
}