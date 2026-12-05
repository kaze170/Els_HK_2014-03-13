/**
 * Texture files as loaded by CKTDXDeviceTexture (KTDXDeviceTexture.cpp):
 * D3DXGetImageInfoFromFileInMemory + D3DXCreateTextureFromFileInMemoryEx with MipLevels = 1,
 * so only the top level of each file is ever used, and the file type is sniffed from content
 * (a few .dds are really PNG, a few .tga are really BMP).
 *
 * decodeImage() returns the top level either still block-compressed (BC1/2/3, uploadable as
 * WebGPU bc*-rgba-unorm) or expanded to RGBA8. PNG/JPEG are returned undecoded ("encoded") for
 * the platform image decoder.
 */

export type ImageContainer = "dds" | "tga" | "bmp" | "png" | "jpeg";

export type DecodedImage =
  | { kind: "rgba8"; container: ImageContainer; width: number; height: number; data: Uint8Array; hasAlpha: boolean; d3dFormat: string }
  | { kind: "bc1" | "bc2" | "bc3"; container: "dds"; width: number; height: number; data: Uint8Array; d3dFormat: string }
  | { kind: "encoded"; container: "png" | "jpeg"; mime: string; data: Uint8Array };

export class ImageError extends Error {}

export function sniffImage(b: Uint8Array): ImageContainer | undefined {
  if (b.length >= 4 && b[0] === 0x44 && b[1] === 0x44 && b[2] === 0x53 && b[3] === 0x20) return "dds";
  if (b.length >= 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return "png";
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "jpeg";
  if (b.length >= 26 && b[0] === 0x42 && b[1] === 0x4d && u32(b, 14) >= 12) return "bmp";
  if (b.length >= 18 && [1, 2, 3, 9, 10, 11].includes(b[2]!)) return "tga";
  return undefined;
}

export function decodeImage(b: Uint8Array): DecodedImage {
  switch (sniffImage(b)) {
    case "dds": return decodeDds(b);
    case "tga": return decodeTga(b);
    case "bmp": return decodeBmp(b);
    case "png": return { kind: "encoded", container: "png", mime: "image/png", data: b };
    case "jpeg": return { kind: "encoded", container: "jpeg", mime: "image/jpeg", data: b };
    default: throw new ImageError("image: unrecognised format");
  }
}

function u16(b: Uint8Array, o: number): number { return b[o]! | (b[o + 1]! << 8); }
function u32(b: Uint8Array, o: number): number { return (b[o]! | (b[o + 1]! << 8) | (b[o + 2]! << 16) | (b[o + 3]! << 24)) >>> 0; }

// ---------------------------------------------------------------------------
// DDS

const DDPF_ALPHAPIXELS = 0x1, DDPF_FOURCC = 0x4, DDPF_RGB = 0x40, DDPF_LUMINANCE = 0x20000, DDPF_BUMPDUDV = 0x80000;

function maskShift(m: number): [number, number] {
  if (!m) return [0, 0];
  let s = 0;
  while (!((m >>> s) & 1)) s++;
  let w = 0;
  while ((m >>> (s + w)) & 1) w++;
  return [s, w];
}

export function decodeDds(b: Uint8Array): DecodedImage {
  if (b.length < 128) throw new ImageError("dds: truncated header");
  const height = u32(b, 12), width = u32(b, 16);
  const pfFlags = u32(b, 80), fourcc = u32(b, 84), bits = u32(b, 88);
  const masks = [u32(b, 92), u32(b, 96), u32(b, 100), u32(b, 104)] as const;
  const fcc = String.fromCharCode(fourcc & 0xff, (fourcc >>> 8) & 0xff, (fourcc >>> 16) & 0xff, fourcc >>> 24);
  let off = 128;
  if (pfFlags & DDPF_FOURCC && fcc === "DX10") throw new ImageError("dds: DX10 header not supported by d3dx9");
  const bw = Math.max(1, (width + 3) >> 2), bh = Math.max(1, (height + 3) >> 2);
  if (pfFlags & DDPF_FOURCC && (fcc === "DXT1" || fcc === "DXT2" || fcc === "DXT3" || fcc === "DXT4" || fcc === "DXT5")) {
    const bs = fcc === "DXT1" ? 8 : 16;
    const size = bw * bh * bs;
    if (off + size > b.length) throw new ImageError("dds: truncated data");
    const kind = fcc === "DXT1" ? "bc1" : fcc === "DXT2" || fcc === "DXT3" ? "bc2" : "bc3";
    return { kind, container: "dds", width, height, data: b.slice(off, off + size), d3dFormat: fcc };
  }
  // Uncompressed: D3DFMT numeric codes in fourCC, or RGB/luminance/bump masks.
  const out = new Uint8Array(width * height * 4);
  if (pfFlags & DDPF_FOURCC) {
    if (fourcc === 63 /* D3DFMT_Q8W8V8U8 */) {
      // Signed bytes U, V, W, Q -> stored as-is into RGBA bytes (biased +128 for display/sampling as unorm).
      const n = width * height * 4;
      if (off + n > b.length) throw new ImageError("dds: truncated data");
      for (let i = 0; i < n; i += 4) {
        out[i] = (b[off + i]! + 128) & 0xff;
        out[i + 1] = (b[off + i + 1]! + 128) & 0xff;
        out[i + 2] = (b[off + i + 2]! + 128) & 0xff;
        out[i + 3] = (b[off + i + 3]! + 128) & 0xff;
      }
      return { kind: "rgba8", container: "dds", width, height, data: out, hasAlpha: true, d3dFormat: "Q8W8V8U8" };
    }
    throw new ImageError(`dds: unsupported fourCC ${fourcc > 0xffff ? fcc : fourcc}`);
  }
  if (!(pfFlags & (DDPF_RGB | DDPF_LUMINANCE | DDPF_BUMPDUDV))) throw new ImageError("dds: unsupported pixel format");
  const bpp = bits >> 3;
  const pitch = width * bpp;
  if (off + pitch * height > b.length) throw new ImageError("dds: truncated data");
  const hasAlpha = (pfFlags & DDPF_ALPHAPIXELS) !== 0 && masks[3] !== 0;
  const sh = masks.map(maskShift);
  const chan = (v: number, k: number) => {
    const [s, w] = sh[k]!;
    if (!w) return k === 3 ? 255 : 0;
    const x = (v >>> s) & ((1 << w) - 1);
    return Math.round((x * 255) / ((1 << w) - 1));
  };
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const p = off + y * pitch + x * bpp;
      let v = 0;
      for (let k = bpp - 1; k >= 0; k--) v = v * 256 + b[p + k]!;
      const o = (y * width + x) * 4;
      if (pfFlags & DDPF_LUMINANCE) {
        const l = chan(v, 0);
        out[o] = out[o + 1] = out[o + 2] = l;
      } else {
        out[o] = chan(v, 0); out[o + 1] = chan(v, 1); out[o + 2] = chan(v, 2);
      }
      out[o + 3] = hasAlpha ? chan(v, 3) : 255;
    }
  }
  const d3dFormat = `${hasAlpha ? "A" : "X"}RGB${bits}`;
  return { kind: "rgba8", container: "dds", width, height, data: out, hasAlpha, d3dFormat };
}

// ---------------------------------------------------------------------------
// TGA

export function decodeTga(b: Uint8Array): DecodedImage {
  const idLen = b[0]!, cmType = b[1]!, type = b[2]!;
  const cmFirst = u16(b, 3), cmLen = u16(b, 5), cmBits = b[7]!;
  const width = u16(b, 12), height = u16(b, 14), bpp = b[16]!, desc = b[17]!;
  const alphaBits = desc & 0x0f;
  const topDown = (desc & 0x20) !== 0, rightLeft = (desc & 0x10) !== 0;
  let p = 18 + idLen;
  let palette: Uint8Array | undefined;
  if (cmType === 1) {
    const eb = Math.ceil(cmBits / 8);
    palette = new Uint8Array((cmFirst + cmLen) * 4);
    for (let i = 0; i < cmLen; i++) palette.set(px(b, p + i * eb, cmBits, cmBits === 32 || (cmBits === 16 && alphaBits > 0)), (cmFirst + i) * 4);
    p += cmLen * eb;
  }
  const rle = type >= 9;
  const base = type & 7;
  if (base !== 1 && base !== 2 && base !== 3) throw new ImageError(`tga: unsupported type ${type}`);
  const eb = Math.ceil(bpp / 8);
  const n = width * height;
  const raw = new Uint8Array(n * eb);
  if (rle) {
    let i = 0;
    while (i < raw.length) {
      if (p >= b.length) throw new ImageError("tga: truncated RLE data");
      const h = b[p++]!;
      const count = (h & 0x7f) + 1;
      if (h & 0x80) {
        const v = b.subarray(p, p + eb);
        p += eb;
        for (let k = 0; k < count && i < raw.length; k++, i += eb) raw.set(v, i);
      } else {
        const len = Math.min(count * eb, raw.length - i);
        raw.set(b.subarray(p, p + len), i);
        p += count * eb;
        i += len;
      }
    }
  } else {
    if (p + raw.length > b.length) throw new ImageError("tga: truncated data");
    raw.set(b.subarray(p, p + raw.length));
  }
  const out = new Uint8Array(n * 4);
  // 32-bit TGA loads as A8R8G8B8 in d3dx regardless of the descriptor's alpha bit count;
  // 16-bit is A1R5G5B5 only if the descriptor declares alpha.
  const useAlpha = bpp === 32 || (bpp === 16 && alphaBits > 0);
  let hasAlpha = false;
  for (let y = 0; y < height; y++) {
    const sy = topDown ? y : height - 1 - y;
    for (let x = 0; x < width; x++) {
      const sx = rightLeft ? width - 1 - x : x;
      const s = (sy * width + sx) * eb;
      const o = (y * width + x) * 4;
      if (base === 1) {
        const idx = eb === 1 ? raw[s]! : u16(raw, s);
        out.set(palette ? palette.subarray(idx * 4, idx * 4 + 4) : [0, 0, 0, 255], o);
      } else if (base === 3) {
        out[o] = out[o + 1] = out[o + 2] = raw[s]!;
        out[o + 3] = eb > 1 ? raw[s + 1]! : 255;
      } else {
        out.set(px(raw, s, bpp, useAlpha), o);
      }
      if (out[o + 3] !== 255) hasAlpha = true;
    }
  }
  const d3dFormat = base === 1 ? "P8" : base === 3 ? "L8" : bpp === 32 ? "A8R8G8B8" : bpp === 24 ? "R8G8B8" : useAlpha ? "A1R5G5B5" : "X1R5G5B5";
  return { kind: "rgba8", container: "tga", width, height, data: out, hasAlpha, d3dFormat };
}

/** One BGR(A) little-endian pixel -> RGBA. */
function px(b: Uint8Array, o: number, bits: number, alpha: boolean): [number, number, number, number] {
  if (bits === 16 || bits === 15) {
    const v = u16(b, o);
    const c = (x: number) => (x << 3) | (x >> 2);
    return [c((v >> 10) & 31), c((v >> 5) & 31), c(v & 31), alpha && bits === 16 ? (v & 0x8000 ? 255 : 0) : 255];
  }
  return [b[o + 2]!, b[o + 1]!, b[o]!, bits === 32 && alpha ? b[o + 3]! : 255];
}

// ---------------------------------------------------------------------------
// BMP

export function decodeBmp(b: Uint8Array): DecodedImage {
  const dataOff = u32(b, 10), hdr = u32(b, 14);
  const width = hdr === 12 ? u16(b, 18) : u32(b, 18) | 0;
  let height = hdr === 12 ? u16(b, 20) : u32(b, 22) | 0;
  const bpp = hdr === 12 ? u16(b, 24) : u16(b, 28);
  const comp = hdr === 12 ? 0 : u32(b, 30);
  if (comp !== 0 && comp !== 3) throw new ImageError(`bmp: unsupported compression ${comp}`);
  const topDown = height < 0;
  height = Math.abs(height);
  const pitch = ((width * bpp + 31) >> 5) * 4;
  const palOff = 14 + hdr;
  const out = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    const row = dataOff + (topDown ? y : height - 1 - y) * pitch;
    for (let x = 0; x < width; x++) {
      const o = (y * width + x) * 4;
      if (bpp === 8 || bpp === 4 || bpp === 1) {
        const bit = x * bpp;
        const idx = (b[row + (bit >> 3)]! >> (8 - bpp - (bit & 7))) & ((1 << bpp) - 1);
        const q = palOff + idx * (hdr === 12 ? 3 : 4);
        out[o] = b[q + 2]!; out[o + 1] = b[q + 1]!; out[o + 2] = b[q]!; out[o + 3] = 255;
      } else if (bpp === 24 || bpp === 32) {
        const q = row + x * (bpp >> 3);
        out[o] = b[q + 2]!; out[o + 1] = b[q + 1]!; out[o + 2] = b[q]!; out[o + 3] = 255;
      } else if (bpp === 16) {
        out.set(px(b, row + x * 2, 15, false), o);
      } else throw new ImageError(`bmp: unsupported bit depth ${bpp}`);
    }
  }
  return { kind: "rgba8", container: "bmp", width, height, data: out, hasAlpha: false, d3dFormat: bpp === 8 ? "P8" : bpp === 32 ? "X8R8G8B8" : bpp === 24 ? "R8G8B8" : `BMP${bpp}` };
}

// ---------------------------------------------------------------------------
// BC1/2/3 software decoding (fallback when the GPU lacks texture-compression-bc, and tooling).

function rgb565(c: number, out: number[], o: number) {
  const r = (c >> 11) & 31, g = (c >> 5) & 63, bl = c & 31;
  out[o] = (r << 3) | (r >> 2); out[o + 1] = (g << 2) | (g >> 4); out[o + 2] = (bl << 3) | (bl >> 2);
}

function colorBlock(src: Uint8Array, s: number, out: Uint8Array, w: number, h: number, bx: number, by: number, dxt1: boolean) {
  const c0 = u16(src, s), c1 = u16(src, s + 2);
  const pal = new Array<number>(16).fill(255);
  rgb565(c0, pal, 0);
  rgb565(c1, pal, 4);
  if (!dxt1 || c0 > c1) {
    for (let k = 0; k < 3; k++) {
      pal[8 + k] = Math.floor((2 * pal[k]! + pal[4 + k]!) / 3);
      pal[12 + k] = Math.floor((pal[k]! + 2 * pal[4 + k]!) / 3);
    }
  } else {
    for (let k = 0; k < 3; k++) pal[8 + k] = (pal[k]! + pal[4 + k]!) >> 1;
    pal[12] = pal[13] = pal[14] = 0;
    pal[15] = 0;
  }
  const bits = u32(src, s + 4);
  for (let py = 0; py < 4; py++) for (let pxi = 0; pxi < 4; pxi++) {
    const x = bx * 4 + pxi, y = by * 4 + py;
    if (x >= w || y >= h) continue;
    const i = (bits >>> (2 * (py * 4 + pxi))) & 3;
    const o = (y * w + x) * 4;
    out[o] = pal[i * 4]!; out[o + 1] = pal[i * 4 + 1]!; out[o + 2] = pal[i * 4 + 2]!; out[o + 3] = pal[i * 4 + 3]!;
  }
}

export function decodeBC(kind: "bc1" | "bc2" | "bc3", width: number, height: number, src: Uint8Array): Uint8Array {
  const out = new Uint8Array(width * height * 4);
  const bw = Math.max(1, (width + 3) >> 2), bh = Math.max(1, (height + 3) >> 2);
  const bs = kind === "bc1" ? 8 : 16;
  for (let by = 0; by < bh; by++) for (let bx = 0; bx < bw; bx++) {
    const s = (by * bw + bx) * bs;
    colorBlock(src, kind === "bc1" ? s : s + 8, out, width, height, bx, by, kind === "bc1");
    if (kind === "bc1") continue;
    const alpha = new Uint8Array(16);
    if (kind === "bc2") {
      for (let i = 0; i < 16; i++) {
        const a = (src[s + (i >> 1)]! >> ((i & 1) * 4)) & 15;
        alpha[i] = a * 17;
      }
    } else {
      const a0 = src[s]!, a1 = src[s + 1]!;
      const pal = [a0, a1];
      if (a0 > a1) for (let k = 1; k < 7; k++) pal.push(Math.floor(((7 - k) * a0 + k * a1) / 7));
      else { for (let k = 1; k < 5; k++) pal.push(Math.floor(((5 - k) * a0 + k * a1) / 5)); pal.push(0, 255); }
      let bits = 0n;
      for (let k = 0; k < 6; k++) bits |= BigInt(src[s + 2 + k]!) << BigInt(8 * k);
      for (let i = 0; i < 16; i++) alpha[i] = pal[Number((bits >> BigInt(3 * i)) & 7n)]!;
    }
    for (let i = 0; i < 16; i++) {
      const x = bx * 4 + (i & 3), y = by * 4 + (i >> 2);
      if (x < width && y < height) out[(y * width + x) * 4 + 3] = alpha[i]!;
    }
  }
  return out;
}

/** Top level as RGBA8 regardless of storage (PNG/JPEG excluded). */
export function toRGBA(img: DecodedImage): { width: number; height: number; data: Uint8Array } {
  if (img.kind === "encoded") throw new ImageError("image: encoded PNG/JPEG must be decoded by the platform");
  if (img.kind === "rgba8") return img;
  return { width: img.width, height: img.height, data: decodeBC(img.kind, img.width, img.height, img.data) };
}

/** D3DXGetImageInfoFromFileInMemory's Width / Height from the header only (undefined: unknown format) */
export function imageSize(b: Uint8Array): { width: number; height: number } | undefined {
  switch (sniffImage(b)) {
    case "dds": return b.length >= 20 ? { width: u32(b, 16), height: u32(b, 12) } : undefined;
    case "tga": return { width: u16(b, 12), height: u16(b, 14) };
    case "bmp": {
      const hdr = u32(b, 14);
      return hdr === 12 ? { width: u16(b, 18), height: u16(b, 20) } : { width: u32(b, 18) | 0, height: Math.abs(u32(b, 22) | 0) };
    }
    case "png": return b.length >= 24 ? { width: ((b[16]! << 24) | (b[17]! << 16) | (b[18]! << 8) | b[19]!) >>> 0, height: ((b[20]! << 24) | (b[21]! << 16) | (b[22]! << 8) | b[23]!) >>> 0 } : undefined;
    case "jpeg": {
      for (let o = 2; o + 9 < b.length;) {
        if (b[o] !== 0xff) return undefined;
        const m = b[o + 1]!, len = (b[o + 2]! << 8) | b[o + 3]!;
        if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) return { width: (b[o + 7]! << 8) | b[o + 8]!, height: (b[o + 5]! << 8) | b[o + 6]! };
        o += 2 + len;
      }
      return undefined;
    }
    default: return undefined;
  }
}
