/**
 * A minimal TrueType reader and rasterizer for drawing the client's UI fonts (DFT_P7U.TTF, the HK
 * "DFPPOP1W7U-B5") without a browser — gpusnap's text pass. Reads the table directory, head,
 * hhea / hmtx, maxp, cmap (formats 4 and 12), loca and glyf (simple and composite glyphs), and
 * fills outlines (quadratic curves flattened) with the non-zero rule at 4 x 4 samples per pixel.
 * Hinting, kerning and bitmap strikes are ignored.
 */

interface Table { offset: number; length: number }

/** An outline in font units: closed contours of points (y up). */
export type Contours = [number, number][][];

export class TrueTypeFont {
  readonly unitsPerEm: number;
  readonly ascender: number;
  readonly descender: number;
  readonly numGlyphs: number;
  private readonly dv: DataView;
  private readonly tables = new Map<string, Table>();
  private readonly cmap = new Map<number, number>();
  private readonly locaLong: boolean;
  private readonly numHMetrics: number;
  private readonly cache = new Map<number, Contours>();

  constructor(bytes: Uint8Array) {
    this.dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const dv = this.dv;
    let base = 0;
    if (dv.getUint32(0) === 0x74746366) base = dv.getUint32(12); // 'ttcf': the first font
    const n = dv.getUint16(base + 4);
    for (let i = 0; i < n; i++) {
      const o = base + 12 + i * 16;
      const tag = String.fromCharCode(dv.getUint8(o), dv.getUint8(o + 1), dv.getUint8(o + 2), dv.getUint8(o + 3));
      this.tables.set(tag, { offset: dv.getUint32(o + 8), length: dv.getUint32(o + 12) });
    }
    const head = this.table("head");
    this.unitsPerEm = dv.getUint16(head.offset + 18);
    this.locaLong = dv.getInt16(head.offset + 50) === 1;
    const hhea = this.table("hhea");
    this.ascender = dv.getInt16(hhea.offset + 4);
    this.descender = dv.getInt16(hhea.offset + 6);
    this.numHMetrics = dv.getUint16(hhea.offset + 34);
    this.numGlyphs = dv.getUint16(this.table("maxp").offset + 4);
    this.readCmap();
  }

  private table(tag: string): Table {
    const t = this.tables.get(tag);
    if (!t) throw new Error(`TrueType: no ${tag} table`);
    return t;
  }

  private readCmap(): void {
    const dv = this.dv, c = this.table("cmap").offset;
    const n = dv.getUint16(c + 2);
    let best = -1, bestScore = -1;
    for (let i = 0; i < n; i++) {
      const pid = dv.getUint16(c + 4 + i * 8), eid = dv.getUint16(c + 6 + i * 8), off = dv.getUint32(c + 8 + i * 8);
      const fmt = dv.getUint16(c + off);
      // prefer a full-Unicode format 12, then the BMP format 4
      const score = fmt === 12 && (pid === 3 && eid === 10 || pid === 0) ? 3 : fmt === 4 && (pid === 3 && (eid === 1 || eid === 0) || pid === 0) ? 2 : 0;
      if (score > bestScore) { bestScore = score; best = c + off; }
    }
    if (best < 0 || bestScore === 0) return;
    const fmt = dv.getUint16(best);
    if (fmt === 4) {
      const segX2 = dv.getUint16(best + 6);
      const ends = best + 14, starts = ends + segX2 + 2, deltas = starts + segX2, ranges = deltas + segX2;
      for (let s = 0; s < segX2 / 2; s++) {
        const end = dv.getUint16(ends + s * 2), start = dv.getUint16(starts + s * 2);
        const delta = dv.getInt16(deltas + s * 2), ro = dv.getUint16(ranges + s * 2);
        for (let ch = start; ch <= end && ch !== 0xffff; ch++) {
          let g: number;
          if (ro === 0) g = (ch + delta) & 0xffff;
          else {
            g = dv.getUint16(ranges + s * 2 + ro + (ch - start) * 2);
            if (g !== 0) g = (g + delta) & 0xffff;
          }
          if (g) this.cmap.set(ch, g);
        }
      }
    } else if (fmt === 12) {
      const groups = dv.getUint32(best + 12);
      for (let i = 0; i < groups; i++) {
        const o = best + 16 + i * 12;
        const start = dv.getUint32(o), end = dv.getUint32(o + 4), g0 = dv.getUint32(o + 8);
        for (let ch = start; ch <= end; ch++) this.cmap.set(ch, g0 + ch - start);
      }
    }
  }

  /** the glyph of a code point (0: .notdef) */
  glyphIndex(codePoint: number): number { return this.cmap.get(codePoint) ?? 0; }
  has(codePoint: number): boolean { return this.cmap.has(codePoint); }

  /** the advance width in font units */
  advance(glyph: number): number {
    const h = this.table("hmtx").offset;
    return this.dv.getUint16(h + Math.min(glyph, this.numHMetrics - 1) * 4);
  }

  /** the glyph's outline (quadratic curves flattened) */
  contours(glyph: number, depth = 0): Contours {
    const hit = this.cache.get(glyph);
    if (hit) return hit;
    const out = this.readGlyph(glyph, depth);
    this.cache.set(glyph, out);
    return out;
  }

  private glyphRange(glyph: number): [number, number] {
    const dv = this.dv, loca = this.table("loca").offset;
    if (glyph >= this.numGlyphs) return [0, 0];
    return this.locaLong ? [dv.getUint32(loca + glyph * 4), dv.getUint32(loca + glyph * 4 + 4)] : [dv.getUint16(loca + glyph * 2) * 2, dv.getUint16(loca + glyph * 2 + 2) * 2];
  }

  private readGlyph(glyph: number, depth: number): Contours {
    const [a, b] = this.glyphRange(glyph);
    if (b <= a) return [];
    const dv = this.dv, o = this.table("glyf").offset + a;
    const nc = dv.getInt16(o);
    if (nc < 0) return depth > 8 ? [] : this.readComposite(o + 10, depth);
    const ends: number[] = [];
    for (let i = 0; i < nc; i++) ends.push(dv.getUint16(o + 10 + i * 2));
    const np = nc ? ends[nc - 1]! + 1 : 0;
    let p = o + 10 + nc * 2;
    p += 2 + dv.getUint16(p); // instructions
    const flags: number[] = [];
    while (flags.length < np) {
      const f = dv.getUint8(p++);
      flags.push(f);
      if (f & 8) { let r = dv.getUint8(p++); while (r-- > 0) flags.push(f); }
    }
    const xs: number[] = [], ys: number[] = [];
    let v = 0;
    for (const f of flags) {
      if (f & 2) { const d = dv.getUint8(p++); v += f & 16 ? d : -d; } else if (!(f & 16)) { v += dv.getInt16(p); p += 2; }
      xs.push(v);
    }
    v = 0;
    for (const f of flags) {
      if (f & 4) { const d = dv.getUint8(p++); v += f & 32 ? d : -d; } else if (!(f & 32)) { v += dv.getInt16(p); p += 2; }
      ys.push(v);
    }
    const out: Contours = [];
    let s = 0;
    for (const e of ends) {
      const pts: { x: number; y: number; on: boolean }[] = [];
      for (let i = s; i <= e; i++) pts.push({ x: xs[i]!, y: ys[i]!, on: !!(flags[i]! & 1) });
      s = e + 1;
      if (pts.length) out.push(flatten(pts));
    }
    return out;
  }

  private readComposite(p: number, depth: number): Contours {
    const dv = this.dv, out: Contours = [];
    for (;;) {
      const flags = dv.getUint16(p), g = dv.getUint16(p + 2);
      p += 4;
      let dx: number, dy: number;
      if (flags & 1) { dx = dv.getInt16(p); dy = dv.getInt16(p + 2); p += 4; } else { dx = dv.getInt8(p); dy = dv.getInt8(p + 1); p += 2; }
      let m = [1, 0, 0, 1];
      const f2 = (q: number) => dv.getInt16(q) / 16384;
      if (flags & 8) { const s = f2(p); m = [s, 0, 0, s]; p += 2; } else if (flags & 0x40) { m = [f2(p), 0, 0, f2(p + 2)]; p += 4; } else if (flags & 0x80) { m = [f2(p), f2(p + 2), f2(p + 4), f2(p + 6)]; p += 8; }
      // ARGS_ARE_XY_VALUES assumed (point matching is not supported)
      if (!(flags & 2)) { dx = 0; dy = 0; }
      for (const c of this.contours(g, depth + 1)) out.push(c.map(([x, y]) => [m[0]! * x + m[2]! * y + dx, m[1]! * x + m[3]! * y + dy]));
      if (!(flags & 0x20)) break;
    }
    return out;
  }
}

/** a TrueType contour (on / off-curve points) as a polyline: each quadratic segment in 6 steps */
function flatten(pts: { x: number; y: number; on: boolean }[]): [number, number][] {
  // implied on-curve midpoints between consecutive off-curve points
  const q: { x: number; y: number; on: boolean }[] = [];
  for (let i = 0; i < pts.length; i++) {
    const a = pts[i]!, b = pts[(i + 1) % pts.length]!;
    q.push(a);
    if (!a.on && !b.on) q.push({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2, on: true });
  }
  const start = q.findIndex((p) => p.on);
  if (start < 0) return [];
  const n = q.length;
  const first = q[start]!;
  const out: [number, number][] = [[first.x, first.y]];
  let cur = first;
  for (let i = 1; i <= n; i++) {
    const p = q[(start + i) % n]!;
    if (p.on) { out.push([p.x, p.y]); cur = p; continue; }
    const e = q[(start + i + 1) % n]!;
    for (let k = 1; k <= 6; k++) {
      const t = k / 6, u = 1 - t;
      out.push([u * u * cur.x + 2 * u * t * p.x + t * t * e.x, u * u * cur.y + 2 * u * t * p.y + t * t * e.y]);
    }
    cur = e;
    i++;
  }
  return out;
}

/** An 8-bit coverage bitmap. */
export interface Coverage { width: number; height: number; data: Uint8Array }

const SS = 4;

/**
 * Fill `contours` (already in pixel space, y down) into a coverage bitmap of `width` x `height`
 * with the non-zero winding rule, 4 x 4 samples per pixel.
 */
export function fillContours(contours: [number, number][][], width: number, height: number): Coverage {
  const data = new Uint8Array(width * height);
  const acc = new Uint16Array(width);
  const edges: { x0: number; y0: number; x1: number; y1: number; dir: number }[] = [];
  for (const c of contours) {
    for (let i = 0; i < c.length; i++) {
      const a = c[i]!, b = c[(i + 1) % c.length]!;
      if (a[1] === b[1]) continue;
      edges.push(a[1] < b[1] ? { x0: a[0], y0: a[1], x1: b[0], y1: b[1], dir: 1 } : { x0: b[0], y0: b[1], x1: a[0], y1: a[1], dir: -1 });
    }
  }
  const xs: { x: number; d: number }[] = [];
  for (let py = 0; py < height; py++) {
    acc.fill(0);
    for (let sy = 0; sy < SS; sy++) {
      const y = py + (sy + 0.5) / SS;
      xs.length = 0;
      for (const e of edges) if (y >= e.y0 && y < e.y1) xs.push({ x: e.x0 + ((y - e.y0) / (e.y1 - e.y0)) * (e.x1 - e.x0), d: e.dir });
      if (!xs.length) continue;
      xs.sort((p, q) => p.x - q.x);
      let wind = 0;
      for (let k = 0; k < xs.length - 1; k++) {
        wind += xs[k]!.d;
        if (wind === 0) continue;
        // samples at x + (sx + 0.5) / SS inside [xs[k], xs[k + 1])
        const xa = xs[k]!.x * SS - 0.5, xb = xs[k + 1]!.x * SS - 0.5;
        const s0 = Math.max(0, Math.ceil(xa)), s1 = Math.min(width * SS - 1, Math.ceil(xb) - 1);
        for (let s = s0; s <= s1; s++) acc[(s / SS) | 0]!++;
      }
    }
    for (let x = 0; x < width; x++) data[py * width + x] = Math.min(255, Math.round((acc[x]! * 255) / (SS * SS)));
  }
  return { width, height, data };
}

/** A text run laid out at `px` pixels per em: its coverage, the baseline at `ascent` from the top. */
export function rasterizeText(font: TrueTypeFont, text: string, px: number, fallback?: TrueTypeFont): Coverage & { ascent: number } {
  const scale = px / font.unitsPerEm;
  const ascent = Math.ceil(font.ascender * scale), descent = Math.ceil(-font.descender * scale);
  const contours: [number, number][][] = [];
  let pen = 0;
  for (const ch of text) {
    const cp = ch.codePointAt(0)!;
    const f = !font.has(cp) && fallback?.has(cp) ? fallback : font;
    const s = px / f.unitsPerEm;
    const g = f.glyphIndex(cp);
    for (const c of f.contours(g)) contours.push(c.map(([x, y]) => [pen + x * s, ascent - y * s]));
    pen += f.advance(g) * s;
  }
  const width = Math.max(1, Math.ceil(pen)), height = Math.max(1, ascent + descent);
  return { ...fillContours(contours, width, height), ascent };
}
