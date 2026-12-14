/**
 * 附件处理：把提示词里的图片链接（Markdown 图片语法）下载成 data URL，
 * 作为多模态 content 一起交给模型。视觉不可用时会自动退回纯文本。
 */

export type ContentPart =
  | { readonly type: "text"; readonly text: string }
  | { readonly type: "image_url"; readonly image_url: { readonly url: string } };

const IMAGE_MARKDOWN = /!\[[^\]]*\]\((https?:\/\/[^\s)]+)\)/g;
const IMAGE_LINK = /\[[^\]]*\]\((https?:\/\/[^\s)]+\.(?:png|jpe?g|webp|gif|bmp))(?:\?[^\s)]*)?\)/gi;
const MAX_IMAGES = 3;
const MAX_BYTES = 4 * 1024 * 1024;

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
    return `data:${type};base64,${buffer.toString("base64")}`;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}