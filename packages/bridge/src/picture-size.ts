export type PictureFormat = "png" | "jpeg" | "gif" | "webp";

export interface PictureSize {
  readonly width: number;
  readonly height: number;
}

export const maxPictureEdge = 8192;
export const maxPicturePixels = 32_000_000;

export const withinPixels = (s: PictureSize): boolean => s.width > 0 && s.height > 0 && s.width <= maxPictureEdge && s.height <= maxPictureEdge && s.width * s.height <= maxPicturePixels;

export function pictureSize(b: Buffer, format: PictureFormat): PictureSize | undefined {
  try {
    if (format === "png") return b.toString("latin1", 12, 16) === "IHDR" ? { width: b.readUInt32BE(16), height: b.readUInt32BE(20) } : undefined;
    if (format === "gif") return gifSize(b);
    if (format === "webp") return webpSize(b);
    return jpegSize(b);
  } catch (e) {
    if (e instanceof RangeError) return undefined;
    throw e;
  }
}

function gifSize(b: Buffer): PictureSize | undefined {
  const flags = b.readUInt8(10);
  let at = 13 + (flags & 0x80 ? 3 << ((flags & 7) + 1) : 0);
  while (b.readUInt8(at) === 0x21) {
    at += 2;
    for (let n = b.readUInt8(at); n !== 0; n = b.readUInt8(at)) at += n + 1;
    at += 1;
  }
  if (b.readUInt8(at) !== 0x2c) return undefined;
  return {
    width: Math.max(b.readUInt16LE(6), b.readUInt16LE(at + 1) + b.readUInt16LE(at + 5)),
    height: Math.max(b.readUInt16LE(8), b.readUInt16LE(at + 3) + b.readUInt16LE(at + 7)),
  };
}

function webpSize(b: Buffer): PictureSize | undefined {
  const kind = b.toString("latin1", 12, 16);
  if (kind === "VP8X") return { width: b.readUIntLE(24, 3) + 1, height: b.readUIntLE(27, 3) + 1 };
  if (kind === "VP8L") {
    const bits = b.readUInt32LE(21);
    return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 };
  }
  if (kind === "VP8 ") return { width: b.readUInt16LE(26) & 0x3fff, height: b.readUInt16LE(28) & 0x3fff };
  return undefined;
}

function jpegSize(b: Buffer): PictureSize | undefined {
  let at = 2;
  for (;;) {
    if (b.readUInt8(at) !== 0xff) return undefined;
    while (b.readUInt8(at) === 0xff) at++;
    const marker = b.readUInt8(at);
    at++;
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) continue;
    if (marker === 0xd9 || marker === 0xda) return undefined;
    const frame = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
    if (frame) return { width: b.readUInt16BE(at + 5), height: b.readUInt16BE(at + 3) };
    at += b.readUInt16BE(at);
  }
}
