import { describe, expect, test } from "bun:test";
import { decodeBC, decodeImage, sniffImage, toRGBA } from "../../src/shared/formats/image.ts";

function tga(type: number, bpp: number, desc: number, w: number, h: number, body: number[]): Uint8Array {
  const hd = new Uint8Array(18);
  hd[2] = type; hd[12] = w; hd[14] = h; hd[16] = bpp; hd[17] = desc;
  return Uint8Array.from([...hd, ...body]);
}

describe("images", () => {
  test("TGA 24-bit bottom-up and RLE 32-bit", () => {
    // 2x2, bottom row first: blue, green / red, white (BGR)
    const img = toRGBA(decodeImage(tga(2, 24, 0, 2, 2, [255, 0, 0, 0, 255, 0, 0, 0, 255, 255, 255, 255])));
    expect([...img.data]).toEqual([255, 0, 0, 255, 255, 255, 255, 255, 0, 0, 255, 255, 0, 255, 0, 255]);
    // RLE: run of 3 semi-transparent red, one raw black; top-down
    const r = decodeImage(tga(10, 32, 0x28, 2, 2, [0x82, 0, 0, 255, 128, 0x00, 0, 0, 0, 255]));
    expect(r.kind === "rgba8" && r.hasAlpha).toBe(true);
    expect([...toRGBA(r).data]).toEqual([255, 0, 0, 128, 255, 0, 0, 128, 255, 0, 0, 128, 0, 0, 0, 255]);
  });

  test("BC1 punch-through and BC3 alpha", () => {
    // c0 = white <= c1 = white? use c0 < c1 to select 3-colour mode: c0=0x0000 (black), c1=0xffff
    const bc1 = Uint8Array.from([0x00, 0x00, 0xff, 0xff, 0b11100100, 0, 0, 0]);
    const px = decodeBC("bc1", 4, 1, bc1);
    expect([...px.subarray(0, 16)]).toEqual([0, 0, 0, 255, 255, 255, 255, 255, 127, 127, 127, 255, 0, 0, 0, 0]);
    const bc3 = Uint8Array.from([255, 0, 0b00001000, 0, 0, 0, 0, 0, 0xff, 0xff, 0xff, 0xff, 0, 0, 0, 0]);
    const a = decodeBC("bc3", 4, 4, bc3);
    expect([a[3], a[7]]).toEqual([255, 0]);
  });

  test("content sniffing beats extension", () => {
    expect(sniffImage(Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 13, 10, 26, 10]))).toBe("png");
    const bmp = new Uint8Array(58);
    bmp.set([0x42, 0x4d]); new DataView(bmp.buffer).setUint32(10, 54, true); new DataView(bmp.buffer).setUint32(14, 40, true);
    new DataView(bmp.buffer).setInt32(18, 1, true); new DataView(bmp.buffer).setInt32(22, 1, true); new DataView(bmp.buffer).setUint16(28, 24, true);
    bmp.set([10, 20, 30], 54);
    const d = toRGBA(decodeImage(bmp));
    expect([...d.data]).toEqual([30, 20, 10, 255]);
  });
});
