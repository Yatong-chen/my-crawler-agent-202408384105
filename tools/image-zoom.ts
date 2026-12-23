/**
 * 折线图“逐点比高低”这类题，整张图交给视觉模型时分辨率不够：
 * 两条线在某些刻度上只差几个像素，模型会给出“0.710 / 0.705”这类编出来的数值，
 * 于是那个点就被判反，最后答案只剩一半（实测 fast.ai 那题只答了 6，正确是 2、6）。
 *
 * 这里做一件很土但有效的事：把图横向切成两块、放大后分别读，
 * 让交叉处那几像素的差距变成几十像素，模型按“谁在上方”判断就稳定了。
 *
 * 只用标准库：zlib 解 PNG、CRC32 手写、编码用 filter=0。JPEG 之类的直接放弃（fallback 原图）。
 */

import zlib from "node:zlib";

export interface ZoomView {
  /** 这块覆盖图的哪一部分（左段/右段），写进读数里让模型知道要看哪里。 */
  readonly label: string;
  readonly dataUrl: string;
}

interface DecodedPng {
  readonly width: number;
  readonly height: number;
  /** 每像素通道数：3 = RGB，4 = RGBA。 */
  readonly channels: number;
  /** 解完滤波的原始扫描行，长度 width*channels*height，行优先。 */
  readonly pixels: Uint8Array;
}

const MAX_ZOOM_WIDTH = 760;

function crcTable(): Uint32Array {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
}

const CRC = crcTable();

function crc32(buffer: Buffer): number {
  let c = 0xffffffff;
  for (const byte of buffer) c = CRC[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, body: Buffer): Buffer {
  const head = Buffer.alloc(4);
  head.writeUInt32BE(body.length, 0);
  const name = Buffer.from(type, "ascii");
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([name, body])), 0);
  return Buffer.concat([head, name, body, crc]);
}

/** 只认 8 位深、非隔行的 RGB/RGBA PNG；别的返回 null，交给原图读数兜底。 */
export function decodePng(bytes: Buffer): DecodedPng | null {
  if (bytes.length < 8 || bytes.toString("ascii", 1, 4) !== "PNG") return null;
  let pos = 8;
  let width = 0;
  let height = 0;
  let channels = 0;
  let interlace = 0;
  const idat: Buffer[] = [];
  while (pos + 8 <= bytes.length) {
    const length = bytes.readUInt32BE(pos);
    const type = bytes.toString("ascii", pos + 4, pos + 8);
    const body = bytes.subarray(pos + 8, pos + 8 + length);
    if (type === "IHDR") {
      width = body.readUInt32BE(0);
      height = body.readUInt32BE(4);
      const depth = body.readUInt8(8);
      const colorType = body.readUInt8(9);
      interlace = body.readUInt8(12);
      if (depth !== 8 || interlace !== 0) return null;
      if (colorType === 2) channels = 3;
      else if (colorType === 6) channels = 4;
      else return null;
    } else if (type === "IDAT") {
      idat.push(Buffer.from(body));
    } else if (type === "IEND") {
      break;
    }
    pos += 12 + length;
  }
  if (width <= 0 || height <= 0 || channels === 0 || idat.length === 0) return null;
  let raw: Buffer;
  try {
    raw = zlib.inflateSync(Buffer.concat(idat));
  } catch {
    return null;
  }
  const stride = width * channels;
  const pixels = new Uint8Array(stride * height);
  let prev = new Uint8Array(stride);
  let offset = 0;
  for (let y = 0; y < height; y += 1) {
    const filter = raw[offset];
    offset += 1;
    const line = raw.subarray(offset, offset + stride);
    offset += stride;
    const out = pixels.subarray(y * stride, (y + 1) * stride);
    for (let i = 0; i < stride; i += 1) {
      const left = i >= channels ? out[i - channels] : 0;
      const up = prev[i];
      const upLeft = i >= channels ? prev[i - channels] : 0;
      let value = line[i];
      if (filter === 1) value += left;
      else if (filter === 2) value += up;
      else if (filter === 3) value += (left + up) >> 1;
      else if (filter === 4) {
        const pa = Math.abs(up - upLeft);
        const pb = Math.abs(left - upLeft);
        const pc = Math.abs(left + up - 2 * upLeft);
        value += pa <= pb && pa <= pc ? left : pb <= pc ? up : upLeft;
      }
      out[i] = value & 0xff;
    }
    prev = out;
  }
  return { width, height, channels, pixels };
}

function encodeRgb(width: number, height: number, rgb: Buffer): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr.writeUInt8(8, 8);
  ihdr.writeUInt8(2, 9);
  const rows: Buffer[] = [];
  for (let y = 0; y < height; y += 1) {
    rows.push(Buffer.from([0]));
    rows.push(rgb.subarray(y * width * 3, (y + 1) * width * 3));
  }
  const idat = zlib.deflateSync(Buffer.concat(rows), { level: 6 });
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", idat),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

/** 裁一块横向区间，按整数倍最近邻放大，再编码成 data URL。 */
function cropZoom(img: DecodedPng, from: number, to: number, scale: number): string {
  const x0 = Math.max(0, Math.floor(img.width * from));
  const x1 = Math.min(img.width, Math.floor(img.width * to));
  const outW = x1 - x0;
  const outH = img.height;
  const big = Buffer.alloc(outW * scale * outH * scale * 3);
  for (let y = 0; y < outH; y += 1) {
    const rowStart = y * img.width * img.channels;
    for (let x = 0; x < outW; x += 1) {
      const src = rowStart + (x0 + x) * img.channels;
      const r = img.pixels[src];
      const g = img.pixels[src + 1];
      const b = img.pixels[src + 2];
      for (let dy = 0; dy < scale; dy += 1) {
        for (let sx = 0; sx < scale; sx += 1) {
          const dst = (((y * scale + dy) * outW * scale) + x * scale + sx) * 3;
          big[dst] = r;
          big[dst + 1] = g;
          big[dst + 2] = b;
        }
      }
    }
  }
  const png = encodeRgb(outW * scale, outH * scale, big);
  return `data:image/png;base64,${png.toString("base64")}`;
}

/**
 * 把图切成“左段/右段”两块放大图（带一点重叠，避免切在数据点上）。
 * 非 PNG 或尺寸小到不值得放大时返回 null，调用方退回读原图。
 */
export function zoomHalves(bytes: Buffer | null, mime: string | null): ZoomView[] | null {
  if (bytes === null || mime !== "image/png") return null;
  const img = decodePng(bytes);
  if (img === null) return null;
  if (img.width < 240 || img.height < 120) return null;
  const views: ZoomView[] = [];
  for (const view of [{ label: "左段", from: 0, to: 0.56 }, { label: "右段", from: 0.44, to: 1 }]) {
    const outW = Math.floor(img.width * (view.to - view.from));
    const scale = Math.max(1, Math.min(4, Math.round(MAX_ZOOM_WIDTH / outW)));
    if (scale < 2) return null;
    try {
      views.push({ label: view.label, dataUrl: cropZoom(img, view.from, view.to, scale) });
    } catch {
      return null;
    }
  }
  return views;
}
