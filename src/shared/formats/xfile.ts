/**
 * DirectX .x files ("xof 0303"), as read by D3DXLoadMeshHierarchyFromXInMemory /
 * D3DXFile (d3dx9). The client ships 25,203 of them (both .X and .Y extensions):
 *
 *   xof 0303bzip0032   12,202 .X + 13,001 .Y   MSZIP-compressed binary
 *   xof 0303txt 0032   105                     text
 *   xof 0303bin 0032   4                       binary
 *
 * This module provides the container: MSZIP decompression, the binary and text tokenizers,
 * template definitions (the standard rmxftmpl.x set plus any declared in the file), and a
 * template-driven decoder producing a tree of data objects. Mesh/frame/animation semantics are
 * built on top of it in xmesh.ts.
 */
import { ByteSink, inflateInto } from "./inflate.ts";

// ---------------------------------------------------------------------------
// Header and MSZIP

export type XFormat = "txt" | "bin" | "tzip" | "bzip";

export interface XHeader {
  major: number;
  minor: number;
  format: XFormat;
  floatSize: 32 | 64;
}

export function parseXHeader(b: Uint8Array): XHeader {
  const s = String.fromCharCode(...b.subarray(0, 16));
  const m = /^xof (\d\d)(\d\d)(txt |bin |tzip|bzip)(0032|0064)$/.exec(s);
  if (!m) throw new Error(`xfile: bad header ${JSON.stringify(s)}`);
  return { major: +m[1]!, minor: +m[2]!, format: m[3]!.trim() as XFormat, floatSize: m[4] === "0064" ? 64 : 32 };
}

export function isXFile(b: Uint8Array): boolean {
  return b.length >= 16 && b[0] === 0x78 && b[1] === 0x6f && b[2] === 0x66 && b[3] === 0x20;
}

/**
 * MSZIP container used by the "tzip"/"bzip" formats:
 *   DWORD totalSize (uncompressed, including the 16-byte header)
 *   repeat { WORD uncompressedSize; WORD compressedSize; 'C' 'K'; deflate data }
 * Each block's deflate stream may reference the previous block's output (32 KB window).
 * Stored (uncompressed) deflate blocks in this container have no NLEN field (see InflateOptions).
 * Returns the uncompressed body (without the 16-byte header).
 */
export function decompressMszip(b: Uint8Array): Uint8Array {
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const total = dv.getUint32(16, true);
  if (total < 16) throw new Error("mszip: bad total size");
  const want = total - 16;
  const out = new ByteSink(want);
  let p = 20;
  while (out.len < want) {
    if (p + 6 > b.length) throw new Error("mszip: truncated block header");
    const usize = dv.getUint16(p, true);
    const csize = dv.getUint16(p + 2, true);
    if (b[p + 4] !== 0x43 || b[p + 5] !== 0x4b) throw new Error("mszip: missing CK signature");
    const start = out.len;
    // The previous block (at most 32 KB) is the dictionary; nothing older is reachable.
    inflateInto(b, p + 6, p + 4 + csize, out, Math.max(0, start - 32768), { storedWithoutNlen: true });
    if (out.len - start !== usize) throw new Error(`mszip: block size ${out.len - start} != ${usize}`);
    p += 4 + csize;
  }
  if (out.len !== want) throw new Error("mszip: size mismatch");
  return out.bytes();
}

// ---------------------------------------------------------------------------
// Tokens

export const enum Tok {
  NAME = 1, STRING = 2, INTEGER = 3, GUID = 5, INTEGER_LIST = 6, FLOAT_LIST = 7,
  OBRACE = 10, CBRACE = 11, OPAREN = 12, CPAREN = 13, OBRACKET = 14, CBRACKET = 15,
  OANGLE = 16, CANGLE = 17, DOT = 18, COMMA = 19, SEMICOLON = 20, TEMPLATE = 31,
  WORD = 40, DWORD = 41, FLOAT = 42, DOUBLE = 43, CHAR = 44, UCHAR = 45, SWORD = 46,
  SDWORD = 47, VOID = 48, LPSTR = 49, UNICODE = 50, CSTRING = 51, ARRAY = 52,
  EOF = 0,
}

const KEYWORDS: Record<string, Tok> = {
  template: Tok.TEMPLATE, WORD: Tok.WORD, DWORD: Tok.DWORD, FLOAT: Tok.FLOAT, DOUBLE: Tok.DOUBLE,
  CHAR: Tok.CHAR, UCHAR: Tok.UCHAR, SWORD: Tok.SWORD, SDWORD: Tok.SDWORD, VOID: Tok.VOID,
  STRING: Tok.LPSTR, LPSTR: Tok.LPSTR, UNICODE: Tok.UNICODE, CSTRING: Tok.CSTRING, array: Tok.ARRAY,
  // Aliases accepted by the d3dx text parser.
  BYTE: Tok.UCHAR, ULONG: Tok.DWORD, binary: Tok.VOID, binary_resource: Tok.VOID,
};

const KEYWORDS_UPPER: Record<string, Tok> = Object.fromEntries(Object.entries(KEYWORDS).map(([k, v]) => [k.toUpperCase(), v]));

export interface Token {
  t: Tok;
  s?: string; // NAME, STRING, GUID
  n?: number; // INTEGER
  list?: ArrayLike<number>; // INTEGER_LIST / FLOAT_LIST
  /** Text numbers carry a flag so floats written as "1.000000" stay floats. */
  float?: boolean;
}

interface Lexer {
  next(): Token;
  peek(): Token;
}

const latin1 = (b: Uint8Array, s: number, e: number) => {
  let r = "";
  for (let i = s; i < e; i++) r += String.fromCharCode(b[i]!);
  return r;
};

function guidString(b: Uint8Array, p: number): string {
  const dv = new DataView(b.buffer, b.byteOffset + p, 16);
  const h = (v: number, n: number) => v.toString(16).padStart(n, "0");
  const d4 = Array.from(b.subarray(p + 8, p + 16), (x) => h(x, 2)).join("");
  return `${h(dv.getUint32(0, true), 8)}-${h(dv.getUint16(4, true), 4)}-${h(dv.getUint16(6, true), 4)}-${d4.slice(0, 4)}-${d4.slice(4)}`;
}

class BinLexer implements Lexer {
  private p: number;
  private dv: DataView;
  private la: Token | undefined;
  constructor(private b: Uint8Array, start: number, private floatSize: 32 | 64) {
    this.p = start;
    this.dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  }
  peek(): Token {
    return (this.la ??= this.read());
  }
  next(): Token {
    const t = this.peek();
    this.la = undefined;
    return t;
  }
  private u32(): number {
    const v = this.dv.getUint32(this.p, true);
    this.p += 4;
    return v;
  }
  private read(): Token {
    if (this.p + 2 > this.b.length) return { t: Tok.EOF };
    const t = this.dv.getUint16(this.p, true) as Tok;
    this.p += 2;
    switch (t) {
      case Tok.NAME: {
        const n = this.u32();
        const s = latin1(this.b, this.p, this.p + n);
        this.p += n;
        return { t, s };
      }
      case Tok.STRING: {
        const n = this.u32();
        const s = latin1(this.b, this.p, this.p + n);
        this.p += n;
        this.p += 2; // terminator token (SEMICOLON or COMMA)
        return { t, s };
      }
      case Tok.INTEGER:
        return { t, n: this.u32() };
      case Tok.GUID: {
        const s = guidString(this.b, this.p);
        this.p += 16;
        return { t, s };
      }
      case Tok.INTEGER_LIST: {
        const n = this.u32();
        const list = new Uint32Array(n);
        for (let i = 0; i < n; i++) list[i] = this.dv.getUint32(this.p + i * 4, true);
        this.p += n * 4;
        return { t, list };
      }
      case Tok.FLOAT_LIST: {
        const n = this.u32();
        const list = new Float64Array(n);
        if (this.floatSize === 32) {
          for (let i = 0; i < n; i++) list[i] = this.dv.getFloat32(this.p + i * 4, true);
          this.p += n * 4;
        } else {
          for (let i = 0; i < n; i++) list[i] = this.dv.getFloat64(this.p + i * 8, true);
          this.p += n * 8;
        }
        return { t, list };
      }
      default:
        if ((t >= 10 && t <= 20) || t === 31 || (t >= 40 && t <= 52)) return { t };
        throw new Error(`xfile: bad binary token ${t} at ${this.p - 2}`);
    }
  }
}

const PUNCT: Record<string, Tok> = {
  "{": Tok.OBRACE, "}": Tok.CBRACE, "(": Tok.OPAREN, ")": Tok.CPAREN, "[": Tok.OBRACKET,
  "]": Tok.CBRACKET, ".": Tok.DOT, ",": Tok.COMMA, ";": Tok.SEMICOLON,
};

class TextLexer implements Lexer {
  private p: number;
  private la: Token | undefined;
  constructor(private s: string, start: number) {
    this.p = start;
  }
  peek(): Token {
    return (this.la ??= this.read());
  }
  next(): Token {
    const t = this.peek();
    this.la = undefined;
    return t;
  }
  private read(): Token {
    const s = this.s;
    for (;;) {
      while (this.p < s.length && s.charCodeAt(this.p) <= 32) this.p++;
      if (this.p >= s.length) return { t: Tok.EOF };
      const c = s[this.p]!;
      if (c === "#" || (c === "/" && s[this.p + 1] === "/")) {
        while (this.p < s.length && s[this.p] !== "\n") this.p++;
        continue;
      }
      break;
    }
    const c = s[this.p]!;
    if (c === "<") {
      const e = s.indexOf(">", this.p);
      const g = s.slice(this.p + 1, e).trim().toLowerCase();
      this.p = e + 1;
      return { t: Tok.GUID, s: g };
    }
    if (c === '"') {
      const e = s.indexOf('"', this.p + 1);
      const str = s.slice(this.p + 1, e);
      this.p = e + 1;
      return { t: Tok.STRING, s: str };
    }
    const m = /^[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?(?:#(?:QNAN|IND|INF)\d*)?/.exec(s.slice(this.p, this.p + 64));
    if (m && !/[A-Za-z_]/.test(s[this.p + m[0].length] ?? "")) {
      this.p += m[0].length;
      const txt = m[0];
      const isFloat = /[.eE#]/.test(txt);
      let n = Number(txt);
      if (txt.includes("#")) n = txt.includes("INF") ? (txt.startsWith("-") ? -Infinity : Infinity) : NaN;
      return { t: Tok.INTEGER, n, float: isFloat };
    }
    if (PUNCT[c] !== undefined) {
      this.p++;
      return { t: PUNCT[c]! };
    }
    const id = /^[A-Za-z0-9_\-]+/.exec(s.slice(this.p, this.p + 512));
    if (!id) throw new Error(`xfile: unexpected character ${JSON.stringify(c)} at ${this.p}`);
    this.p += id[0].length;
    // Keywords are matched case-insensitively (d3dx's own XSKINEXP templates say "array float").
    const kw = KEYWORDS[id[0]] ?? KEYWORDS_UPPER[id[0].toUpperCase()];
    return kw !== undefined ? { t: kw } : { t: Tok.NAME, s: id[0] };
  }
}

// ---------------------------------------------------------------------------
// Templates

export type XPrimitive = "WORD" | "DWORD" | "FLOAT" | "DOUBLE" | "CHAR" | "UCHAR" | "SWORD" | "SDWORD" | "STRING";
const PRIM: Partial<Record<Tok, XPrimitive>> = {
  [Tok.WORD]: "WORD", [Tok.DWORD]: "DWORD", [Tok.FLOAT]: "FLOAT", [Tok.DOUBLE]: "DOUBLE",
  [Tok.CHAR]: "CHAR", [Tok.UCHAR]: "UCHAR", [Tok.SWORD]: "SWORD", [Tok.SDWORD]: "SDWORD",
  [Tok.LPSTR]: "STRING", [Tok.UNICODE]: "STRING", [Tok.CSTRING]: "STRING",
};

export interface XMember {
  type: XPrimitive | string; // primitive or template name
  name: string;
  dims: (number | string)[]; // array dimensions: literal or name of an earlier member
}

export interface XTemplate {
  name: string;
  guid: string;
  members: XMember[];
  /** "closed" (no children), "open" ([...]), or a restricted list of template names. */
  children: "closed" | "open" | string[];
}

/** rmxftmpl.x (d3dx9 standard templates) plus the skinning/animation extensions. */
const STANDARD_TEMPLATES = `xof 0303txt 0032
template Header { <3D82AB43-62DA-11cf-AB39-0020AF71E433> WORD major; WORD minor; DWORD flags; }
template Vector { <3D82AB5E-62DA-11cf-AB39-0020AF71E433> FLOAT x; FLOAT y; FLOAT z; }
template Coords2d { <F6F23F44-7686-11cf-8F52-0040333594A3> FLOAT u; FLOAT v; }
template Matrix4x4 { <F6F23F45-7686-11cf-8F52-0040333594A3> array FLOAT matrix[16]; }
template ColorRGBA { <35FF44E0-6C7C-11cf-8F52-0040333594A3> FLOAT red; FLOAT green; FLOAT blue; FLOAT alpha; }
template ColorRGB { <D3E16E81-7835-11cf-8F52-0040333594A3> FLOAT red; FLOAT green; FLOAT blue; }
template IndexedColor { <1630B820-7842-11cf-8F52-0040333594A3> DWORD index; ColorRGBA indexColor; }
template Boolean { <4885AE61-78E8-11cf-8F52-0040333594A3> WORD truefalse; }
template Boolean2d { <4885AE63-78E8-11cf-8F52-0040333594A3> Boolean u; Boolean v; }
template MaterialWrap { <4885AE60-78E8-11cf-8F52-0040333594A3> Boolean u; Boolean v; }
template TextureFilename { <A42790E1-7810-11cf-8F52-0040333594A3> STRING filename; }
template Material { <3D82AB4D-62DA-11cf-AB39-0020AF71E433> ColorRGBA faceColor; FLOAT power; ColorRGB specularColor; ColorRGB emissiveColor; [...] }
template MeshFace { <3D82AB5F-62DA-11cf-AB39-0020AF71E433> DWORD nFaceVertexIndices; array DWORD faceVertexIndices[nFaceVertexIndices]; }
template MeshFaceWraps { <4885AE62-78E8-11cf-8F52-0040333594A3> DWORD nFaceWrapValues; Boolean2d faceWrapValues; }
template MeshTextureCoords { <F6F23F40-7686-11cf-8F52-0040333594A3> DWORD nTextureCoords; array Coords2d textureCoords[nTextureCoords]; }
template MeshMaterialList { <F6F23F42-7686-11cf-8F52-0040333594A3> DWORD nMaterials; DWORD nFaceIndexes; array DWORD faceIndexes[nFaceIndexes]; [Material] }
template MeshNormals { <F6F23F43-7686-11cf-8F52-0040333594A3> DWORD nNormals; array Vector normals[nNormals]; DWORD nFaceNormals; array MeshFace faceNormals[nFaceNormals]; }
template MeshVertexColors { <1630B821-7842-11cf-8F52-0040333594A3> DWORD nVertexColors; array IndexedColor vertexColors[nVertexColors]; }
template Mesh { <3D82AB44-62DA-11cf-AB39-0020AF71E433> DWORD nVertices; array Vector vertices[nVertices]; DWORD nFaces; array MeshFace faces[nFaces]; [...] }
template FrameTransformMatrix { <F6F23F41-7686-11cf-8F52-0040333594A3> Matrix4x4 frameMatrix; }
template Frame { <3D82AB46-62DA-11cf-AB39-0020AF71E433> [...] }
template FloatKeys { <10DD46A9-775B-11cf-8F52-0040333594A3> DWORD nValues; array FLOAT values[nValues]; }
template TimedFloatKeys { <F406B180-7B3B-11cf-8F52-0040333594A3> DWORD time; FloatKeys tfkeys; }
template AnimationKey { <10DD46A8-775B-11cf-8F52-0040333594A3> DWORD keyType; DWORD nKeys; array TimedFloatKeys keys[nKeys]; }
template AnimationOptions { <E2BF56C0-840F-11cf-8F52-0040333594A3> DWORD openclosed; DWORD positionquality; }
template Animation { <3D82AB4F-62DA-11cf-AB39-0020AF71E433> [...] }
template AnimationSet { <3D82AB50-62DA-11cf-AB39-0020AF71E433> [Animation] }
template AnimTicksPerSecond { <9E415A43-7BA6-4a73-8743-B73D47E88476> DWORD AnimTicksPerSecond; }
template XSkinMeshHeader { <3CF169CE-FF7C-44ab-93C0-F78F62D172E2> WORD nMaxSkinWeightsPerVertex; WORD nMaxSkinWeightsPerFace; WORD nBones; }
template VertexDuplicationIndices { <B8D65549-D7C9-4995-89CF-53A9A8B031E3> DWORD nIndices; DWORD nOriginalVertices; array DWORD indices[nIndices]; }
template SkinWeights { <6F0D123B-BAD2-4167-A0D0-80224F25FABB> STRING transformNodeName; DWORD nWeights; array DWORD vertexIndices[nWeights]; array FLOAT weights[nWeights]; Matrix4x4 matrixOffset; }
template FaceAdjacency { <A64C844A-E282-4756-8B80-250CDE04398C> DWORD nIndices; array DWORD indices[nIndices]; }
template VertexElement { <F752461C-1E23-48f6-B9F8-8350850F336F> DWORD Type; DWORD Method; DWORD Usage; DWORD UsageIndex; }
template DeclData { <BF22E553-292C-4781-9FEA-62BD554BDD93> DWORD nElements; array VertexElement Elements[nElements]; DWORD nDWords; array DWORD data[nDWords]; }
template FVFData { <B6E70A0E-8EF9-4e83-94AD-ECC8B0C04897> DWORD dwFVF; DWORD nDWords; array DWORD data[nDWords]; }
template EffectFloats { <F1CFE2B3-0DE3-4e28-AFA1-155A750A282D> DWORD nFloats; array FLOAT Floats[nFloats]; }
template EffectString { <D55B097E-BDB6-4c52-B03D-6051C89D0E42> STRING Value; }
template EffectDWord { <622C0ED0-956E-4da9-908A-2AF94F3CE716> DWORD Value; }
template EffectParamFloats { <3014B9A0-62F5-478c-9B86-E4AC9F4E418B> STRING ParamName; DWORD nFloats; array FLOAT Floats[nFloats]; }
template EffectParamString { <1DBC4C88-94C1-46ee-9076-2C28818C9481> STRING ParamName; STRING Value; }
template EffectParamDWord { <E13963BC-AE51-4c5d-B00F-CFA3A9D97CE5> STRING ParamName; DWORD Value; }
template EffectInstance { <E331F7E4-0559-4cc2-8E99-1CEC1657928F> STRING EffectFilename; [...] }
template CompressedAnimationSet { <7F9B00B3-F125-4890-876E-1C42BF697C4D> DWORD CompressedBlockSize; FLOAT TicksPerSec; DWORD PlaybackType; DWORD BufferLength; array DWORD CompressedData[BufferLength]; }
template PatchMesh { <D02C95CC-EDBA-4305-9B5D-1820D7704BBF> DWORD nVertices; array Vector vertices[nVertices]; DWORD nPatches; array Patch patches[nPatches]; [...] }
template Patch { <A3EB5D44-FC22-429D-9AFB-3221CB9719A6> DWORD nControlIndices; array DWORD controlIndices[nControlIndices]; }
`;

let standard: Map<string, XTemplate> | undefined;
export function standardTemplates(): Map<string, XTemplate> {
  if (!standard) {
    standard = new Map();
    const lx = new TextLexer(STANDARD_TEMPLATES, 16);
    for (let t = lx.peek(); t.t !== Tok.EOF; t = lx.peek()) {
      lx.next();
      const tpl = parseTemplateBody(lx);
      standard.set(tpl.name, tpl);
    }
  }
  return standard;
}

function expect(lx: Lexer, t: Tok): Token {
  const tok = lx.next();
  if (tok.t !== t) throw new Error(`xfile: expected token ${t}, got ${tok.t}${tok.s ? ` (${tok.s})` : ""}`);
  return tok;
}

/** After the TEMPLATE token. */
function parseTemplateBody(lx: Lexer): XTemplate {
  const name = expect(lx, Tok.NAME).s!;
  expect(lx, Tok.OBRACE);
  const guid = expect(lx, Tok.GUID).s!.toLowerCase();
  const members: XMember[] = [];
  let children: XTemplate["children"] = "closed";
  for (;;) {
    const t = lx.next();
    if (t.t === Tok.CBRACE) break;
    if (t.t === Tok.OBRACKET) {
      if (lx.peek().t === Tok.DOT) {
        lx.next(); lx.next(); lx.next(); // ...
        children = "open";
      } else {
        const list: string[] = [];
        for (let x = lx.next(); x.t !== Tok.CBRACKET; x = lx.next()) {
          if (x.t === Tok.NAME) list.push(x.s!);
        }
        children = list;
        continue;
      }
      expect(lx, Tok.CBRACKET);
      continue;
    }
    const isArray = t.t === Tok.ARRAY;
    const tt = isArray ? lx.next() : t;
    const type = PRIM[tt.t] ?? (tt.t === Tok.NAME ? tt.s! : undefined);
    if (!type) throw new Error(`xfile: bad member type token ${tt.t} in template ${name}`);
    const mname = lx.peek().t === Tok.NAME ? lx.next().s! : "";
    const dims: (number | string)[] = [];
    while (lx.peek().t === Tok.OBRACKET) {
      lx.next();
      const d = lx.next();
      dims.push(d.t === Tok.INTEGER ? d.n! : d.s!);
      expect(lx, Tok.CBRACKET);
    }
    if (lx.peek().t === Tok.SEMICOLON) lx.next();
    members.push({ type, name: mname, dims });
  }
  return { name, guid, members, children };
}

// ---------------------------------------------------------------------------
// Data objects

export interface XObject {
  type: string;
  name: string;
  guid?: string;
  /** Members decoded with the template (field name -> number | string | array | record). */
  data: Record<string, unknown>;
  children: XNode[];
}
export interface XRef { ref: string; guid?: string }
export type XNode = XObject | XRef;

export interface XFile {
  header: XHeader;
  templates: Map<string, XTemplate>;
  objects: XObject[];
  /** Names of references that matched no data object (dropped, as d3dx does). */
  unresolvedRefs: string[];
}

/** One value of the flattened member stream. */
type Flat = number | string;

export function parseXFile(bytes: Uint8Array): XFile {
  const header = parseXHeader(bytes);
  let lx: Lexer;
  if (header.format === "bzip" || header.format === "tzip") {
    const body = decompressMszip(bytes);
    lx = header.format === "bzip" ? new BinLexer(body, 0, header.floatSize) : new TextLexer(latin1(body, 0, body.length), 0);
  } else if (header.format === "bin") lx = new BinLexer(bytes, 16, header.floatSize);
  else lx = new TextLexer(latin1(bytes, 0, bytes.length), 16);

  const templates = new Map(standardTemplates());
  const objects: XObject[] = [];
  for (let t = lx.peek(); t.t !== Tok.EOF; t = lx.peek()) {
    if (t.t === Tok.TEMPLATE) {
      lx.next();
      const tpl = parseTemplateBody(lx);
      templates.set(tpl.name, tpl);
      continue;
    }
    if (t.t !== Tok.NAME) throw new Error(`xfile: unexpected top-level token ${t.t}`);
    objects.push(parseObject(lx, templates));
  }
  // ID3DXFileData only exposes references that resolve to a named data object somewhere in the
  // file; unresolved ones are silently absent from GetChildren (verified against d3dx9_43).
  const named = new Set<string>();
  const collect = (o: XObject) => {
    if (o.name) named.add(o.name);
    for (const c of o.children) if ("type" in c) collect(c);
  };
  objects.forEach(collect);
  const unresolved: string[] = [];
  const prune = (o: XObject) => {
    o.children = o.children.filter((c) => {
      if ("type" in c) {
        prune(c);
        return true;
      }
      if (named.has(c.ref)) return true;
      unresolved.push(c.ref);
      return false;
    });
  };
  objects.forEach(prune);
  return { header, templates, objects, unresolvedRefs: unresolved };
}

function parseObject(lx: Lexer, templates: Map<string, XTemplate>): XObject {
  const type = expect(lx, Tok.NAME).s!;
  const name = lx.peek().t === Tok.NAME ? lx.next().s! : "";
  expect(lx, Tok.OBRACE);
  let guid: string | undefined;
  if (lx.peek().t === Tok.GUID) guid = lx.next().s;
  const flat: Flat[] = [];
  const children: XNode[] = [];
  for (;;) {
    const t = lx.peek();
    if (t.t === Tok.CBRACE) {
      lx.next();
      break;
    }
    if (t.t === Tok.EOF) throw new Error(`xfile: unterminated ${type} ${name}`);
    if (t.t === Tok.NAME) {
      children.push(parseObject(lx, templates));
      continue;
    }
    lx.next();
    switch (t.t) {
      case Tok.INTEGER_LIST:
      case Tok.FLOAT_LIST:
        for (let i = 0; i < t.list!.length; i++) flat.push(t.list![i]!);
        break;
      case Tok.INTEGER:
        flat.push(t.n!);
        break;
      case Tok.STRING:
        flat.push(t.s!);
        break;
      case Tok.OBRACE: {
        // Reference: { name [guid] } (or { guid }).
        const r = lx.next();
        let refGuid: string | undefined;
        let ref = "";
        if (r.t === Tok.NAME) ref = r.s!;
        else if (r.t === Tok.GUID) refGuid = r.s;
        if (lx.peek().t === Tok.GUID) refGuid = lx.next().s;
        expect(lx, Tok.CBRACE);
        children.push({ ref, guid: refGuid });
        break;
      }
      case Tok.COMMA:
      case Tok.SEMICOLON:
        break;
      default:
        throw new Error(`xfile: unexpected token ${t.t} in ${type}`);
    }
  }
  const tpl = templates.get(type);
  let data: Record<string, unknown> = {};
  if (tpl) {
    const cur = { i: 0 };
    data = decodeMembers(tpl, flat, cur, templates);
    if (cur.i !== flat.length) throw new Error(`xfile: ${type} ${name}: ${flat.length - cur.i} unused values`);
  } else if (flat.length) {
    data = { values: flat };
  }
  return { type, name, guid, data, children };
}

function decodeMembers(tpl: XTemplate, flat: Flat[], cur: { i: number }, templates: Map<string, XTemplate>): Record<string, unknown> {
  const rec: Record<string, unknown> = {};
  for (const m of tpl.members) {
    if (m.dims.length === 0) {
      rec[m.name] = decodeValue(m.type, flat, cur, templates);
      continue;
    }
    const sizes = m.dims.map((d) => (typeof d === "number" ? d : Number(rec[d])));
    rec[m.name] = decodeArray(m.type, sizes, 0, flat, cur, templates);
  }
  return rec;
}

function decodeArray(type: string, sizes: number[], k: number, flat: Flat[], cur: { i: number }, templates: Map<string, XTemplate>): unknown {
  const n = sizes[k]!;
  if (k === sizes.length - 1 && type !== "STRING" && !templates.has(type)) {
    // Primitive arrays become typed arrays.
    const a =
      type === "FLOAT" ? new Float32Array(n)
      : type === "DOUBLE" ? new Float64Array(n)
      : type === "SWORD" || type === "SDWORD" || type === "CHAR" ? new Int32Array(n)
      : new Uint32Array(n);
    for (let i = 0; i < n; i++) a[i] = num(flat, cur);
    return a;
  }
  const out: unknown[] = new Array(n);
  for (let i = 0; i < n; i++) {
    out[i] = k === sizes.length - 1 ? decodeValue(type, flat, cur, templates) : decodeArray(type, sizes, k + 1, flat, cur, templates);
  }
  return out;
}

function num(flat: Flat[], cur: { i: number }): number {
  if (cur.i >= flat.length) throw new Error("xfile: data underrun");
  const v = flat[cur.i++]!;
  if (typeof v !== "number") throw new Error(`xfile: expected number, got string ${JSON.stringify(v)}`);
  return v;
}

function decodeValue(type: string, flat: Flat[], cur: { i: number }, templates: Map<string, XTemplate>): unknown {
  switch (type) {
    case "STRING": {
      if (cur.i >= flat.length) throw new Error("xfile: data underrun");
      const v = flat[cur.i++]!;
      return typeof v === "string" ? v : String(v);
    }
    case "FLOAT":
      return Math.fround(num(flat, cur));
    case "DOUBLE":
      return num(flat, cur);
    case "WORD": case "DWORD": case "CHAR": case "UCHAR": case "SWORD": case "SDWORD":
      return num(flat, cur);
  }
  const tpl = templates.get(type);
  if (!tpl) throw new Error(`xfile: unknown member template ${type}`);
  return decodeMembers(tpl, flat, cur, templates);
}

/** Children that are data objects (not references). */
export function childObjects(o: XObject, type?: string): XObject[] {
  return o.children.filter((c): c is XObject => "type" in c && (type === undefined || c.type === type));
}

// ---------------------------------------------------------------------------
// ID3DXFileData::Lock() image

const PRIM_SIZE: Record<XPrimitive, number> = {
  WORD: 2, DWORD: 4, FLOAT: 4, DOUBLE: 8, CHAR: 1, UCHAR: 1, SWORD: 2, SDWORD: 4, STRING: 4,
};

/**
 * Pack a data object's members the way ID3DXFileData::Lock exposes them: template members in
 * order, no padding, STRING members inline and NUL-terminated (their offsets are returned).
 * Used to compare against d3dx9_43.dll (tools/d3dx/xoracle.py).
 */
export function lockImage(o: XObject, templates: Map<string, XTemplate>): { bytes: Uint8Array; strings: Map<number, string> } {
  const tpl = templates.get(o.type);
  const out: number[] = [];
  const strings = new Map<number, string>();
  const dv = new DataView(new ArrayBuffer(8));
  const put = (type: XPrimitive, v: unknown) => {
    switch (type) {
      case "STRING": {
        // d3dx9 stores strings inline, NUL-terminated (not as char*).
        const str = String(v);
        strings.set(out.length, str);
        for (let i = 0; i < str.length; i++) out.push(str.charCodeAt(i) & 0xff);
        out.push(0);
        return;
      }
      case "FLOAT": dv.setFloat32(0, Number(v), true); break;
      case "DOUBLE": dv.setFloat64(0, Number(v), true); break;
      case "WORD": case "SWORD": dv.setUint16(0, Number(v) & 0xffff, true); break;
      case "CHAR": case "UCHAR": dv.setUint8(0, Number(v) & 0xff); break;
      default: dv.setUint32(0, Number(v) >>> 0, true);
    }
    for (let i = 0; i < PRIM_SIZE[type]; i++) out.push(dv.getUint8(i));
  };
  const value = (type: string, v: unknown): void => {
    if (type in PRIM_SIZE) return put(type as XPrimitive, v);
    const t = templates.get(type)!;
    for (const m of t.members) member(m, (v as Record<string, unknown>)[m.name]);
  };
  const member = (m: XMember, v: unknown): void => {
    if (m.dims.length === 0) return value(m.type, v);
    const walk = (x: unknown, k: number): void => {
      const arr = x as ArrayLike<unknown>;
      for (let i = 0; i < arr.length; i++) k === m.dims.length - 1 ? value(m.type, arr[i]) : walk(arr[i], k + 1);
    };
    walk(v, 0);
  };
  if (tpl) for (const m of tpl.members) member(m, o.data[m.name]);
  return { bytes: Uint8Array.from(out), strings };
}
