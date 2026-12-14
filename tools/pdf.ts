/**
 * PDF 正文抽取：财报、年报、公告、论文多半是 PDF。
 * 直接按 HTML 解析只会得到一堆二进制乱码，所以单独走一条通道。
 */

let pdfjsPromise: Promise<typeof import("pdfjs-dist/legacy/build/pdf.mjs")> | null = null;

async function loadPdfjs(): Promise<typeof import("pdfjs-dist/legacy/build/pdf.mjs")> {
  pdfjsPromise ??= import("pdfjs-dist/legacy/build/pdf.mjs");
  return pdfjsPromise;
}

export interface PdfExtractResult {
  readonly text: string;
  readonly pages: number;
}

/** 抽取 PDF 文本；页数上限防止几百页的年报把时间预算吃光。 */
export async function extractPdfText(
  data: ArrayBuffer,
  options: { readonly maxPages?: number; readonly maxChars?: number } = {},
): Promise<PdfExtractResult> {
  const maxPages = options.maxPages ?? 12;
  const maxChars = options.maxChars ?? 60_000;

  const pdfjs = await loadPdfjs();
  // 必须传副本：pdfjs 会把底层 ArrayBuffer transfer 给 worker，原缓冲区会被 detach
  const doc = await pdfjs.getDocument({
    data: new Uint8Array(data.slice(0)),
    isEvalSupported: false,
    disableFontFace: true,
    useSystemFonts: true,
  }).promise;

  const pages = Math.min(doc.numPages, maxPages);
  let text = "";
  for (let index = 1; index <= pages; index += 1) {
    const page = await doc.getPage(index);
    const content = await page.getTextContent();
    const chunk = content.items
      .map((item) => ("str" in item ? item.str : ""))
      .join(" ")
      .replace(/\s{2,}/g, " ")
      .trim();
    if (chunk.length > 0) text += `${chunk}\n`;
    if (text.length >= maxChars) break;
  }

  void doc.destroy();
  return { text: text.trim(), pages: doc.numPages };
}