/** Minimal PE32 reader: sections, virtual-address reads, and MSVC RTTI vftable lookup. */
export interface PeSection { name: string; va: number; vsize: number; raw: number; rawSize: number }

/** Split at top-level "::" (not inside template brackets). */
function scopeParts(name: string): string[] {
  const out: string[] = [];
  let depth = 0, start = 0;
  for (let i = 0; i < name.length; i++) {
    const c = name[i];
    if (c === "<") depth++;
    else if (c === ">") depth--;
    else if (c === ":" && name[i + 1] === ":" && depth === 0) {
      out.push(name.slice(start, i));
      start = i + 2;
      i++;
    }
  }
  out.push(name.slice(start));
  return out;
}

/** MSVC-mangled qualified name fragments ("C@B@A@@" for A::B::C); single-arg class templates only. */
function mangledQualified(name: string): string[] {
  const parts = scopeParts(name).reverse();
  const first = parts[0];
  const t = /^([\w]+)<(.+)>$/.exec(first);
  const rest = parts.slice(1).map((p) => p + "@").join("") + "@";
  if (!t) return [parts.map((p) => p + "@").join("") + "@"];
  if (t[2].includes(",")) return [];
  const arg = t[2].trim();
  return mangledQualified(arg).flatMap((a) => ["V", "U"].map((k) => `?$${t[1]}@${k}${a}@${rest}`));
}

/** Candidate RTTI type descriptor names for a C++ class or struct. */
export function rttiNames(name: string): string[] {
  return mangledQualified(name).flatMap((m) => [".?AV" + m, ".?AU" + m]);
}

export class PeImage {
  readonly imageBase: number;
  readonly sections: PeSection[] = [];
  private dv: DataView;
  constructor(readonly bytes: Uint8Array) {
    this.dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const pe = this.dv.getUint32(0x3c, true);
    if (this.dv.getUint32(pe, true) !== 0x4550) throw new Error("not a PE file");
    const nsec = this.dv.getUint16(pe + 6, true);
    const optSize = this.dv.getUint16(pe + 20, true);
    const opt = pe + 24;
    if (this.dv.getUint16(opt, true) !== 0x10b) throw new Error("not PE32");
    this.imageBase = this.dv.getUint32(opt + 28, true);
    for (let i = 0, p = opt + optSize; i < nsec; i++, p += 40) {
      let name = "";
      for (let k = 0; k < 8 && bytes[p + k]; k++) name += String.fromCharCode(bytes[p + k]);
      this.sections.push({
        name,
        vsize: this.dv.getUint32(p + 8, true),
        va: this.dv.getUint32(p + 12, true),
        rawSize: this.dv.getUint32(p + 16, true),
        raw: this.dv.getUint32(p + 20, true),
      });
    }
  }
  /** File offset of an absolute virtual address, or -1. */
  offset(addr: number): number {
    const rva = addr - this.imageBase;
    for (const s of this.sections) {
      if (rva >= s.va && rva < s.va + Math.min(s.vsize, s.rawSize)) return s.raw + rva - s.va;
    }
    return -1;
  }
  /** Absolute virtual address of a file offset, or -1. */
  address(off: number): number {
    for (const s of this.sections) if (off >= s.raw && off < s.raw + s.rawSize) return this.imageBase + s.va + off - s.raw;
    return -1;
  }
  u32(addr: number): number {
    const o = this.offset(addr);
    if (o < 0) throw new Error(`unmapped 0x${addr.toString(16)}`);
    return this.dv.getUint32(o, true);
  }
  cstring(addr: number, max = 512): string | undefined {
    const o = this.offset(addr);
    if (o < 0) return undefined;
    let s = "";
    for (let i = 0; i < max; i++) {
      const c = this.bytes[o + i];
      if (c === 0) return s;
      s += String.fromCharCode(c);
    }
    return undefined;
  }

  private colIndex?: Map<number, number[]>; // type descriptor -> complete object locators (offset 0)
  private vftIndex?: Map<number, number>; // COL -> vftable

  /** Primary vftable of C++ class `name` ("A::B" for nested classes), located through RTTI. */
  vftable(name: string): number | undefined {
    let td = -1;
    for (const mangled of rttiNames(name)) {
      td = this.find(new TextEncoder().encode(mangled + "\0"));
      if (td >= 0) break;
    }
    if (td < 0) return undefined;
    const tdAddr = this.address(td) - 8;
    this.buildRttiIndex();
    for (const col of this.colIndex!.get(tdAddr) ?? []) {
      const v = this.vftIndex!.get(col);
      if (v !== undefined) return v;
    }
    return undefined;
  }

  private find(pat: Uint8Array): number {
    const b = this.bytes;
    outer: for (let i = b.indexOf(pat[0]); i >= 0 && i <= b.length - pat.length; i = b.indexOf(pat[0], i + 1)) {
      for (let k = 1; k < pat.length; k++) if (b[i + k] !== pat[k]) continue outer;
      return i;
    }
    return -1;
  }

  private buildRttiIndex(): void {
    if (this.colIndex) return;
    this.colIndex = new Map();
    this.vftIndex = new Map();
    const rdata = this.sections.find((s) => s.name === ".rdata");
    if (!rdata) return;
    const start = rdata.raw, end = rdata.raw + rdata.rawSize - 20;
    const cols = new Set<number>();
    for (let o = start; o < end; o += 4) {
      // COL: signature 0, offset 0, cdOffset, pTypeDescriptor, pClassHierarchyDescriptor
      if (this.dv.getUint32(o, true) !== 0 || this.dv.getUint32(o + 4, true) !== 0) continue;
      const td = this.dv.getUint32(o + 12, true);
      const chd = this.dv.getUint32(o + 16, true);
      if (this.offset(td) < 0 || this.offset(chd) < 0) continue;
      const tdo = this.offset(td);
      if (this.bytes[tdo + 8] !== 0x2e || this.bytes[tdo + 9] !== 0x3f) continue; // ".?"
      const col = this.address(o);
      cols.add(col);
      const l = this.colIndex.get(td) ?? [];
      l.push(col);
      this.colIndex.set(td, l);
    }
    for (let o = start + 4; o < rdata.raw + rdata.rawSize; o += 4) {
      const p = this.dv.getUint32(o - 4, true);
      if (cols.has(p) && !this.vftIndex.has(p)) this.vftIndex.set(p, this.address(o));
    }
  }
}
