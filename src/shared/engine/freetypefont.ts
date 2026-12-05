/**
 * The client's text renderer on the CPU (KTDXLIB/KTDGFreeTypeFont.cpp, USE_FREE_TYPE with the
 * TW / HK USE_FREE_TYPE_SUB_FONT): CKTDGFontManager::CUKFont over a CKTDGFreeTypeFont.
 *
 * - Load: the size is (int)( height x GetResolutionScaleY ) unless bNoRes, set with
 *   FT_Set_Char_Size( size << 6, 72 dpi ) — one em is `size` pixels. The main face is the font's
 *   installed file (CONFIG_HK_SERVICE.LUA: "DFPPOP1W7U-B5" = DFT_P7.TTC, face 0); characters it
 *   lacks come from the sub face "JhengHeiBold" (msjhbd.ttf). The weight is unused.
 * - CharToSystemTexture: the glyph bitmap (FT_RENDER_MODE_NORMAL: the outline's control box
 *   floored / ceiled to pixels) is put in a cache cell at ( outline + max( bearingX, 0 ),
 *   outline + ascender - bearingY ); with an outline the FT_Bitmap_Embolden'ed copy
 *   ( strength outline << 7 ) goes to the outline page at ( max( bearingX, 0 ),
 *   ascender - bearingY ). The cell is max( advance + 2 x outline, outline width ) wide and
 *   outline rows + paddingY + 1 high, both capped at size + 2 + 2 x outline.
 * - OutTextXY: DT_CENTER / DT_RIGHT move the left by GetWidth; the outline pass (colorOutLine,
 *   colour codes skipped) is drawn and flushed, then the text pass ("#CRRGGBB" sets the RGB,
 *   "#CX" restores the colour). Each character draws its whole cell at the pen (1:1 texels, white
 *   with the coverage as alpha, times the colour, alpha-blended); the pen moves by the cell width
 *   - 2 (with an outline) or - 1.
 * - CUKFont::OutTextXY: FS_NONE / FS_SHADOW make the outline colour transparent (no shadow is
 *   drawn); the position (not the projection text's) is scaled by the resolution scale.
 *
 * Hinting is not emulated: outlines are unhinted, the advance is rounded to whole pixels.
 */
import { fillContours, type TrueTypeFont } from "../formats/ttf.ts";
import type { DialogData, RGBA } from "./uidialog.ts";

/** One cached character (SGCFontCache): `width` x `height` with its text and outline coverage. */
export interface GlyphCell {
  width: number;
  height: number;
  fill: Uint8Array;
  outline?: Uint8Array;
}

/** An RGBA8 image the text is blended into. */
export interface RGBAImage { width: number; height: number; data: Uint8Array }

/** DT_* flags */
export const DT_LEFT = 0, DT_CENTER = 1, DT_RIGHT = 2;
/** FONT_STYLE */
export const FS_NONE = 0, FS_SHADOW = 1, FS_SHELL = 2;

/**
 * FT_Bitmap_Embolden on an 8-bit gray bitmap (FreeType 2.4's ftbitmap.c): the buffer grows by
 * xstr columns (right) and ystr rows (top); each pixel adds the xstr pixels left of it
 * (saturating), then is OR'ed into the ystr rows above it.
 */
export function emboldenBitmap(src: Uint8Array, width: number, rows: number, xstr: number, ystr: number): { data: Uint8Array; width: number; rows: number } {
  const pitch = width + xstr, nrows = rows + ystr;
  const b = new Uint8Array(pitch * nrows);
  for (let y = 0; y < rows; y++) b.set(src.subarray(y * width, y * width + width), (y + ystr) * pitch);
  for (let y = 0; y < rows; y++) {
    const p = (y + ystr) * pitch;
    for (let x = pitch - 1; x >= 0; x--) {
      for (let i = 1; i <= xstr; i++) {
        if (x - i < 0) break;
        const s = b[p + x]! + b[p + x - i]!;
        if (s > 255) { b[p + x] = 255; break; }
        b[p + x] = s;
        if (s === 255) break;
      }
    }
    for (let k = 1; k <= ystr; k++) {
      const q = p - pitch * k;
      for (let i = 0; i < pitch; i++) b[q + i]! |= b[p + i]!;
    }
  }
  return { data: b, width: pitch, rows: nrows };
}

export class FreeTypeFont {
  /** m_iFontSize */
  readonly size: number;
  /** m_iFontCacheSize */
  readonly cacheSize: number;
  private readonly cells = new Map<number, GlyphCell>();

  /**
   * `faces`: the main face, then the sub face. `height` / `outline` as CreateNewUIUKFont's;
   * `resolutionScaleY` = the screen height / 768.
   */
  constructor(readonly faces: readonly TrueTypeFont[], readonly height: number, readonly outlineSize: number, resolutionScaleY = 1, noRes = false) {
    this.size = Math.trunc(noRes ? height : height * resolutionScaleY);
    this.cacheSize = this.size + 2 + outlineSize * 2;
  }

  /** GetFontCache / CharToSystemTexture */
  cell(codePoint: number): GlyphCell {
    let c = this.cells.get(codePoint);
    if (!c) { c = this.makeCell(codePoint); this.cells.set(codePoint, c); }
    return c;
  }

  private makeCell(cp: number): GlyphCell {
    const face = this.faces.find((f) => f.glyphIndex(cp) > 0);
    if (!face) return { width: 0, height: 0, fill: new Uint8Array(0) };
    const g = face.glyphIndex(cp);
    const s = this.size / face.unitsPerEm;
    const contours = face.contours(g).map((c) => c.map(([x, y]) => [x * s, y * s] as [number, number]));
    let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
    for (const c of contours) for (const [x, y] of c) { x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y); }
    let bx0 = 0, by1 = 0, w = 0, rows = 0;
    if (contours.length && x1 > x0 && y1 > y0) {
      bx0 = Math.floor(x0); by1 = Math.ceil(y1);
      w = Math.ceil(x1) - bx0; rows = by1 - Math.floor(y0);
    }
    const bmp = w && rows ? fillContours(contours.map((c) => c.map(([x, y]) => [x - bx0, by1 - y] as [number, number])), w, rows).data : new Uint8Array(0);
    const ascender = Math.ceil(face.ascender * s);
    const padX = Math.max(bx0, 0), padY = ascender - by1;
    const advance = Math.round(face.advance(g) * s);
    const o = this.outlineSize;
    let ob = { data: bmp, width: w, rows };
    if (o > 0) ob = emboldenBitmap(bmp, w, rows, o * 2, o * 2);
    const width = Math.min(Math.max(advance + 2 * o, ob.width), this.cacheSize);
    const height = Math.max(0, Math.min(ob.rows + padY + 1, this.cacheSize));
    const fill = new Uint8Array(width * height);
    const outline = o > 0 ? new Uint8Array(width * height) : undefined;
    for (let yc = 0; yc < height; yc++) {
      for (let xc = 0; xc < width; xc++) {
        const gy = yc - o - padY, gx = xc - o - padX;
        if (gy >= 0 && gy < rows && gx >= 0 && gx < w) fill[yc * width + xc] = bmp[gy * w + gx]!;
        if (outline) {
          const oy = yc - padY, ox = xc - padX;
          if (oy >= 0 && oy < ob.rows && ox >= 0 && ox < ob.width) outline[yc * width + xc] = ob.data[oy * ob.width + ox]!;
        }
      }
    }
    return { width, height, fill, outline };
  }

  /** the characters drawn (colour codes, \n and \r removed) */
  private static chars(text: string): number[] {
    const out: number[] = [];
    const a = [...text];
    for (let i = 0; i < a.length; i++) {
      const ch = a[i]!;
      if (ch === "\n" || ch === "\r") continue;
      if (ch === "#" && i < a.length - 1 && (a[i + 1] === "C" || a[i + 1] === "c")) { i += a[i + 2] === "X" || a[i + 2] === "x" ? 2 : 7; continue; }
      out.push(ch.codePointAt(0)!);
    }
    return out;
  }

  /** GetWidth (a single line) */
  width(text: string): number {
    const cs = FreeTypeFont.chars(text);
    const o = this.outlineSize;
    let w = 0;
    for (const cp of cs) { const c = this.cell(cp); w += c.width - o * 2 - 1; }
    return o ? w + cs.length * o * 2 - cs.length : w;
  }

  /** OutTextXY at screen pixels (colours ARGB) */
  outTextXY(img: RGBAImage, left: number, top: number, text: string, color: number, colorOutLine: number, flags = DT_LEFT): void {
    if (!text) return;
    let x0 = left;
    if (flags & DT_CENTER) x0 = left - Math.trunc(this.width(text) * 0.5);
    else if (flags & DT_RIGHT) x0 = left + Math.trunc(-this.width(text) + this.size);
    if (this.outlineSize) this.buffering(img, true, x0, top, text, colorOutLine, true);
    this.buffering(img, false, x0, top, text, color, false);
  }

  /** OutTextMultiline: lines split at \n / \r, each aligned on its own, cacheSize - 1 apart */
  outTextMultiline(img: RGBAImage, left: number, top: number, text: string, color: number, colorOutLine: number, flags = DT_LEFT, lineSpace = 1): void {
    if (!text) return;
    const lines = text.split(/\r|\n/);
    const step = Math.trunc((this.cacheSize - 1) * lineSpace);
    const pass = (outline: boolean) => {
      let y = top;
      for (const l of lines) {
        let x0 = left;
        if (flags & DT_CENTER) x0 = left - Math.trunc(this.width(l) * 0.5);
        else if (flags & DT_RIGHT) x0 = left + Math.trunc(-this.width(l) + this.size);
        this.buffering(img, outline, x0, y, l, outline ? colorOutLine : color, outline);
        y += step;
      }
    };
    if (this.outlineSize) pass(true);
    pass(false);
  }

  private buffering(img: RGBAImage, outlinePass: boolean, left: number, top: number, text: string, color: number, noColor: boolean): void {
    const a = [...text];
    let pen = left, col = color >>> 0;
    for (let i = 0; i < a.length; i++) {
      const ch = a[i]!;
      if (ch === "\n" || ch === "\r") continue;
      if (ch === "#" && i !== a.length - 1 && (a[i + 1] === "C" || a[i + 1] === "c")) {
        if (a[i + 2] === "X" || a[i + 2] === "x") { i += 2; if (!noColor) col = color >>> 0; continue; }
        if (!noColor) {
          const v = parseInt(a.slice(i + 2, i + 8).join(""), 16);
          col = ((col & 0xff000000) | (Number.isNaN(v) ? 0 : v)) >>> 0;
        }
        i += 7;
        continue;
      }
      const c = this.cell(ch.codePointAt(0)!);
      const cov = outlinePass ? c.outline : c.fill;
      if (cov) blendCoverage(img, pen, top, c.width, c.height, cov, col);
      pen += c.width - (this.outlineSize !== 0 ? 2 : 1);
    }
  }
}

/** draw a cell: src = (colour RGB, colour alpha x coverage) over the image (straight alpha; SRCALPHA / INVSRCALPHA on an opaque target) */
function blendCoverage(img: RGBAImage, x0: number, y0: number, w: number, h: number, cov: Uint8Array, argb: number): void {
  const ca = (argb >>> 24) / 255, cr = (argb >>> 16) & 0xff, cg = (argb >>> 8) & 0xff, cb = argb & 0xff;
  if (ca <= 0) return;
  for (let y = 0; y < h; y++) {
    const py = y0 + y;
    if (py < 0 || py >= img.height) continue;
    for (let x = 0; x < w; x++) {
      const px = x0 + x;
      if (px < 0 || px >= img.width) continue;
      const a = (cov[y * w + x]! / 255) * ca;
      if (a <= 0) continue;
      const o = (py * img.width + px) * 4, d = img.data;
      const da = d[o + 3]! / 255, oa = a + da * (1 - a);
      const k = da * (1 - a);
      d[o] = Math.round((cr * a + d[o]! * k) / oa);
      d[o + 1] = Math.round((cg * a + d[o + 1]! * k) / oa);
      d[o + 2] = Math.round((cb * a + d[o + 2]! * k) / oa);
      d[o + 3] = Math.round(oa * 255);
    }
  }
}

/** HK CONFIG's UK fonts: CreateNewUIUKFont( id, "DFPPOP1W7U-B5", height, 600, enlarge 1, outline, false ) */
export const HK_UK_FONTS: Readonly<Record<number, { height: number; outline: number }>> = {
  0: { height: 13, outline: 1 }, 1: { height: 15, outline: 1 }, 2: { height: 17, outline: 1 }, 3: { height: 23, outline: 1 },
  4: { height: 33, outline: 1 }, 6: { height: 13, outline: 0 }, 7: { height: 17, outline: 0 },
};
/** MapUIFontToUKFont( 1, 6 ), ( 0, 7 ) */
export const HK_UI_FONT_TO_UK: Readonly<Record<number, number>> = { 0: 7, 1: 6 };
/** the HK fonts' files: InstallFont( "DFPPOP1W7U-B5", "DFT_P7.TTC" ), the sub face "JhengHeiBold" */
export const HK_MAIN_FONT_FILE = "DFT_P7.TTC", HK_SUB_FONT_FILE = "msjhbd.ttf";

/** The UK fonts of a screen size (CKTDGFontManager's, created on demand). */
export class UKFontSet {
  private readonly fonts = new Map<number, FreeTypeFont>();
  constructor(readonly faces: readonly TrueTypeFont[], readonly resolutionScaleY = 1) {}
  font(index: number): FreeTypeFont | undefined {
    let f = this.fonts.get(index);
    if (!f) {
      const d = HK_UK_FONTS[index];
      if (!d) return undefined;
      f = new FreeTypeFont(this.faces, d.height, d.outline, this.resolutionScaleY);
      this.fonts.set(index, f);
    }
    return f;
  }
}

const argbOf = (c: RGBA): number => {
  const b = (v: number) => Math.max(0, Math.min(255, Math.trunc(v * 255 + 0.5)));
  return ((b(c[3]) << 24) | (b(c[0]) << 16) | (b(c[1]) << 8) | b(c[2])) >>> 0;
};

/** One text call at screen pixels: OutTextMultiline (dialog strings) or OutTextXY (projection text). */
export interface TextRun {
  x: number;
  y: number;
  text: string;
  /** ARGB; the outline is 0 unless FS_SHELL */
  color: number;
  outline: number;
  fontIndex: number;
  /** DT_* */
  flags: number;
  multiline: boolean;
}

/**
 * CKTDGUIStatic::OnFrameRender's strings: OutTextMultiline at ( pos + dialog pos + control
 * offset ) (int) x the resolution scale, colours x the dialog's and the control's; a string
 * without USE_UK_FONT uses the UI font's mapped UK font. Dialogs in the given order.
 */
export function dialogTextRuns(dialogs: readonly DialogData[], screen: readonly [number, number]): TextRun[] {
  const sx = screen[0] / 1024, sy = screen[1] / 768;
  const out: TextRun[] = [];
  for (const d of dialogs) {
    if (!d.show) continue;
    for (const c of d.controls) {
      if (!c.show) continue;
      for (const s of c.strings) {
        if (!s.msg) continue;
        const fontIndex = (s.useUkFont ?? true) ? s.fontIndex : HK_UI_FONT_TO_UK[s.fontIndex] ?? -1;
        const mul = (a: RGBA): RGBA => [0, 1, 2, 3].map((i) => a[i]! * d.color[i]! * c.color[i]!) as RGBA;
        const x = Math.trunc(s.pos.x + d.pos.x + c.offsetPos.x), y = Math.trunc(s.pos.y + d.pos.y + c.offsetPos.y);
        out.push({
          x: Math.trunc(x * sx), y: Math.trunc(y * sy), text: s.msg, color: argbOf(mul(s.color)),
          outline: s.fontStyle === FS_SHELL ? argbOf(mul(s.outlineColor)) : 0, fontIndex, flags: s.sortFlag, multiline: true,
        });
      }
    }
  }
  return out;
}

/** OutProjectionText calls already projected to screen pixels (engine/smallgage.ts ProjectedText) */
export function projectedTextRuns(texts: readonly { x: number; y: number; text: string; color: number; outline: number; fontIndex: number; style: number; center: boolean }[]): TextRun[] {
  return texts.map((t) => ({ x: t.x, y: t.y, text: t.text, color: t.color, outline: t.style === FS_SHELL ? t.outline : 0, fontIndex: t.fontIndex, flags: t.center ? DT_CENTER : DT_LEFT, multiline: false }));
}

/** draw runs into `img` in order (the number drawn) */
export function drawTextRuns(img: RGBAImage, runs: readonly TextRun[], fonts: UKFontSet): number {
  let n = 0;
  for (const r of runs) {
    const f = fonts.font(r.fontIndex);
    if (!f) continue;
    if (r.multiline) f.outTextMultiline(img, r.x, r.y, r.text, r.color, r.outline, r.flags);
    else f.outTextXY(img, r.x, r.y, r.text, r.color, r.outline, r.flags);
    n++;
  }
  return n;
}

/**
 * A run as separately drawable lines (the viewer's sprites): each line's left / top and its
 * pixels drawn alone at (0, 0) — `cell width sum + cache size` x `cache size`.
 */
export function textRunLines(r: TextRun, f: FreeTypeFont): { left: number; top: number; text: string }[] {
  const lines = r.multiline ? r.text.split(/\r|\n/) : [r.text];
  const step = f.cacheSize - 1;
  return lines.map((text, i) => {
    let left = r.x;
    if (r.flags & DT_CENTER) left = r.x - Math.trunc(f.width(text) * 0.5);
    else if (r.flags & DT_RIGHT) left = r.x + Math.trunc(-f.width(text) + f.size);
    return { left, top: r.y + (r.multiline ? i * step : 0), text };
  });
}

/** one line's pixels alone (straight-alpha RGBA): the outline pass, then the text */
export function renderTextLine(f: FreeTypeFont, text: string, color: number, outline: number): RGBAImage {
  let w = f.cacheSize;
  for (const ch of text) w += f.cell(ch.codePointAt(0)!).width;
  const img = { width: Math.max(1, w), height: f.cacheSize, data: new Uint8Array(Math.max(1, w) * f.cacheSize * 4) };
  f.outTextXY(img, 0, 0, text, color, outline, DT_LEFT);
  return img;
}
