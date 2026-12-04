/**
 * Raw DEFLATE (RFC 1951) decoder in plain TypeScript, usable in the browser and in Bun.
 *
 * `inflateInto` decodes one deflate stream into an output buffer at a given position and lets
 * back-references reach into whatever precedes that position. This is what MSZIP needs
 * (DirectX compressed .x files): each 32 KB block is an independent deflate stream whose
 * dictionary is the previous block's output, i.e. the bytes just before it.
 */

const LEN_BASE = new Uint16Array([3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258]);
const LEN_EXTRA = new Uint8Array([0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0]);
const DIST_BASE = new Uint16Array([1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577]);
const DIST_EXTRA = new Uint8Array([0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13]);
const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

/** Canonical Huffman decoding table: counts per length and symbols sorted by code. */
interface Huffman { count: Uint16Array; symbol: Uint16Array }

function buildHuffman(lengths: Uint8Array, n: number): Huffman {
  const count = new Uint16Array(16), offs = new Uint16Array(16), symbol = new Uint16Array(n);
  for (let i = 0; i < n; i++) count[lengths[i]!]!++;
  count[0] = 0;
  let left = 1;
  for (let len = 1; len < 16; len++) {
    left = (left << 1) - count[len]!;
    if (left < 0) throw new Error("inflate: over-subscribed code");
  }
  for (let len = 1; len < 15; len++) offs[len + 1] = offs[len]! + count[len]!;
  for (let i = 0; i < n; i++) if (lengths[i]) symbol[offs[lengths[i]!]!++] = i;
  return { count, symbol };
}

let FIXED_LIT: Huffman | undefined, FIXED_DIST: Huffman | undefined;
function fixedTables(): [Huffman, Huffman] {
  if (!FIXED_LIT) {
    const l = new Uint8Array(288);
    l.fill(8, 0, 144); l.fill(9, 144, 256); l.fill(7, 256, 280); l.fill(8, 280, 288);
    FIXED_LIT = buildHuffman(l, 288);
    FIXED_DIST = buildHuffman(new Uint8Array(30).fill(5), 30);
  }
  return [FIXED_LIT, FIXED_DIST!];
}

class BitReader {
  bitBuf = 0;
  bitCnt = 0;
  constructor(readonly src: Uint8Array, public pos: number, readonly end: number) {}
  bits(n: number): number {
    let v = this.bitBuf;
    while (this.bitCnt < n) {
      if (this.pos >= this.end) throw new Error("inflate: input exhausted");
      v |= this.src[this.pos++]! << this.bitCnt;
      this.bitCnt += 8;
    }
    this.bitBuf = v >>> n;
    this.bitCnt -= n;
    return v & ((1 << n) - 1);
  }
  decode(h: Huffman): number {
    let code = 0, first = 0, index = 0;
    for (let len = 1; len < 16; len++) {
      code |= this.bits(1);
      const count = h.count[len]!;
      if (code - count < first) return h.symbol[index + (code - first)]!;
      index += count;
      first = (first + count) << 1;
      code <<= 1;
    }
    throw new Error("inflate: invalid Huffman code");
  }
}

/** Growable output buffer. */
export class ByteSink {
  buf: Uint8Array;
  len = 0;
  constructor(capacity = 1 << 16) {
    this.buf = new Uint8Array(capacity);
  }
  reserve(extra: number): void {
    if (this.len + extra <= this.buf.length) return;
    let cap = this.buf.length * 2;
    while (cap < this.len + extra) cap *= 2;
    const nb = new Uint8Array(cap);
    nb.set(this.buf.subarray(0, this.len));
    this.buf = nb;
  }
  bytes(): Uint8Array {
    return this.buf.subarray(0, this.len);
  }
}

/**
 * Decode a raw deflate stream from src[start, end) appending to `out`. Back-references may reach
 * up to `historyStart` (default 0: everything already in `out`). Returns the input position
 * after the final block (byte aligned).
 */
export interface InflateOptions {
  /**
   * Stored blocks carry only LEN (no one's-complement NLEN). This is the dialect d3dx9's .x
   * MSZIP reader accepts and the client's exporter produced (rare: 50 of 25,203 files).
   */
  storedWithoutNlen?: boolean;
}

export function inflateInto(src: Uint8Array, start: number, end: number, out: ByteSink, historyStart = 0, opts: InflateOptions = {}): number {
  const br = new BitReader(src, start, end);
  return inflateLoop(br, src, end, out, historyStart, opts.storedWithoutNlen === true);
}

function inflateLoop(br: BitReader, src: Uint8Array, end: number, out: ByteSink, historyStart: number, noNlen: boolean): number {
  let final = 0;
  do {
    final = br.bits(1);
    const type = br.bits(2);
    if (type === 0) {
      br.bitBuf = 0;
      br.bitCnt = 0;
      const hdr = noNlen ? 2 : 4;
      if (br.pos + hdr > end) throw new Error("inflate: truncated stored block");
      const len = src[br.pos]! | (src[br.pos + 1]! << 8);
      if (!noNlen) {
        const nlen = src[br.pos + 2]! | (src[br.pos + 3]! << 8);
        if ((len ^ 0xffff) !== nlen) throw new Error("inflate: stored length mismatch");
      }
      br.pos += hdr;
      if (br.pos + len > end) throw new Error("inflate: truncated stored block");
      out.reserve(len);
      out.buf.set(src.subarray(br.pos, br.pos + len), out.len);
      out.len += len;
      br.pos += len;
      continue;
    }
    let lit: Huffman, dist: Huffman;
    if (type === 1) [lit, dist] = fixedTables();
    else if (type === 2) [lit, dist] = dynamicTables(br);
    else throw new Error("inflate: invalid block type");
    for (;;) {
      const sym = br.decode(lit);
      if (sym < 256) {
        out.reserve(1);
        out.buf[out.len++] = sym;
      } else if (sym === 256) break;
      else {
        const li = sym - 257;
        if (li >= 29) throw new Error("inflate: invalid length symbol");
        const len = LEN_BASE[li]! + br.bits(LEN_EXTRA[li]!);
        const di = br.decode(dist);
        if (di >= 30) throw new Error("inflate: invalid distance symbol");
        const d = DIST_BASE[di]! + br.bits(DIST_EXTRA[di]!);
        if (d > out.len - historyStart) throw new Error("inflate: distance too far back");
        out.reserve(len);
        const b = out.buf;
        let o = out.len;
        for (let i = 0; i < len; i++, o++) b[o] = b[o - d]!;
        out.len = o;
      }
    }
    // Streams ended by a sync/full flush (no BFINAL block) simply run out of input at a block
    // boundary; MSZIP blocks written by d3dxof's compressor end this way.
  } while (!final && br.pos < end);
  return br.pos;
}

function dynamicTables(br: BitReader): [Huffman, Huffman] {
  const nlen = br.bits(5) + 257, ndist = br.bits(5) + 1, ncode = br.bits(4) + 4;
  if (nlen > 286 || ndist > 30) throw new Error("inflate: bad counts");
  const cl = new Uint8Array(19);
  for (let i = 0; i < ncode; i++) cl[CL_ORDER[i]!] = br.bits(3);
  const clh = buildHuffman(cl, 19);
  const lengths = new Uint8Array(nlen + ndist);
  for (let i = 0; i < nlen + ndist; ) {
    const sym = br.decode(clh);
    if (sym < 16) lengths[i++] = sym;
    else {
      let len = 0, rep: number;
      if (sym === 16) {
        if (i === 0) throw new Error("inflate: repeat with no first length");
        len = lengths[i - 1]!;
        rep = 3 + br.bits(2);
      } else if (sym === 17) rep = 3 + br.bits(3);
      else rep = 11 + br.bits(7);
      if (i + rep > nlen + ndist) throw new Error("inflate: too many lengths");
      while (rep--) lengths[i++] = len;
    }
  }
  if (lengths[256] === 0) throw new Error("inflate: no end-of-block code");
  return [buildHuffman(lengths.subarray(0, nlen), nlen), buildHuffman(lengths.subarray(nlen), ndist)];
}

/** Inflate a complete raw deflate buffer. */
export function inflateRaw(src: Uint8Array): Uint8Array {
  const out = new ByteSink(Math.max(1024, src.length * 4));
  inflateInto(src, 0, src.length, out);
  return out.bytes();
}
