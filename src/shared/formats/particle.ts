/**
 * Particle scripts (GameMajorParticle*.txt, GameMinorParticle.txt, UI*Particle.txt):
 * CKTDGParticleSystem::Compile (KTDXLIB/KTDGParticleSystem.cpp).
 *
 *   particlesystem "Name" 1.00 {
 *     eventsequence "Seq" {
 *       <sequence property> = <value>          (only before the first event)
 *       [fade so] (initial | final | at T | from T to T) <EVENT> = <value>
 *     }
 *   }
 *
 * The tokenizer (CParticleEmitterTokenizer::Tokenize / DetermineTokenType) is reproduced with its
 * quirks: `//` and `--` comments (a `//` glued to a word drops the word), a quote that follows text
 * without whitespace is appended to that text, upper-casing of everything but quoted strings, and a
 * number is any token starting with a digit or '-' (atof semantics). The HK build defines
 * PARTICLE_NOTAPPLY_UNITSCALE, ADD_ALPHATESTENABLE, PARTICLE_SPHERICAL_EMIT_TEST,
 * PARTICLE_STRETCH_TEST and SKINMESH_PARTICLE_TEST (KTDXLIB/Always.h), so APPLYUNITSCALE,
 * ALPHATEST, SPHERICAL_EMIT*, STRETCH and PT_SKINMESH are recognised.
 *
 * Errors follow Compile: the first error stops the file (the C++ shows a message box) and every
 * sequence registered so far stays, including the one being parsed (ProcessEventSequenceBlock
 * registers the templet before reading its body). A later sequence with the same name replaces an
 * earlier one. Properties the C++ rolls with GetRandomNumInRange() at compile time
 * (TRIGGERCOUNT, TRIGGERTIME, DRAWCOUNT, LANDPOS, BLACKHOLEPOS, LIGHTPOS, ADDROTATEREL,
 * SPHERICAL_EMITROTATION) keep their range here; `rollCompileTime` applies the roll.
 */

export type Range = [number, number];
export type Vec3Range = [[number, number, number], [number, number, number]];
export type Vec2Range = [[number, number], [number, number]];
export type ColorRange = [[number, number, number, number], [number, number, number, number]];

export enum TokenType {
  RealNumber = 1, Equals, Comma, OpenParen, CloseParen, OpenBrace, CloseBrace, Quote,
  KeywordParticleSystem, KeywordEventSequence,
  KeywordRandom, KeywordXYZ, KeywordXY, KeywordColor, KeywordTexture, AlphaBlendMode, CullMode,
  SeqAlphaBlendModeProp, SeqParticleTypeProp, SeqMeshRenderTypeProp, SeqBillboardTypeProp, SeqCullModeProp,
  KeywordFade, KeywordSo, KeywordAt, KeywordFrom, KeywordTo, KeywordInitial, KeywordFinal,
  ParticleNumericProp, ParticleVectorProp, ParticleVector2Prop, ParticleColorProp, ParticleStringProp,
  SeqNumericProp, SeqVectorProp, SeqBoolProp, SeqStringProp,
  UnknownToken,
}

export interface Token { type: TokenType; value: string }

/** CKTDGParticleSystem::PARTICLE_TYPE */
export enum ParticleType { PT_3D_PLANE = 0, PT_2D_PLANE, PT_MESH, PT_SKINMESH }
/** CKTDGMatrix::BILLBOARD_TYPE */
export enum BillboardType { BT_NONE = 0, BT_ALL, BT_X, BT_Y, BT_Z }

/** D3DBLEND (CParticleEmitterTokenizer::m_BlendingModes) */
const BLEND_MODES: Record<string, number> = {
  D3DBLEND_ZERO: 1, D3DBLEND_ONE: 2, D3DBLEND_SRCCOLOR: 3, D3DBLEND_INVSRCCOLOR: 4, D3DBLEND_SRCALPHA: 5,
  D3DBLEND_INVSRCALPHA: 6, D3DBLEND_DESTALPHA: 7, D3DBLEND_INVDESTALPHA: 8, D3DBLEND_DESTCOLOR: 9,
  D3DBLEND_INVDESTCOLOR: 10, D3DBLEND_SRCALPHASAT: 11, D3DBLEND_BOTHSRCALPHA: 12, D3DBLEND_BOTHINVSRCALPHA: 13,
  D3DBLEND_BLENDFACTOR: 14, D3DBLEND_INVBLENDFACTOR: 15,
};
/** D3DCULL (m_CullModes) */
const CULL_MODES: Record<string, number> = { D3DCULL_NONE: 1, D3DCULL_CW: 2, D3DCULL_CCW: 3, D3DCULL_FORCE_DWORD: 0x7fffffff };
/** CKTDGXRenderer::RENDER_TYPE values accepted by ProcessMeshRenderType */
const MESH_RENDER_TYPES: Record<string, number> = { RT_REAL_COLOR: 0, RT_CARTOON_BLACK_EDGE: 1, RT_CARTOON_COLOR_EDGE: 2, RT_CARTOON: 3 };

const SEQ_BOOL = ["USELAND", "TRACE", "ZWRITEENABLE", "ZENABLE", "RESOLUTIONCONVERT", "APPLYUNITSCALE", "ALPHATEST", "FORCELAYER"];
const SEQ_STRING = ["MESH", "SKINMESH", "CHANGETEXXET", "MULTITEXXET", "ANIXET", "TRACEPARTICLELIST", "FINALPARTICLELIST", "ANINAME"];
const SEQ_NUMERIC = ["LIFETIME", "EMITRATE", "SPHERICAL_EMITRADIUS", "SPHERICAL_EMITAZIMUTH", "SPHERICAL_EMITPOLAR", "NUMPARTICLES",
  "TRIGGERCOUNT", "TRIGGERTIME", "DRAWCOUNT", "LANDPOS", "LAYER", "SCREWVALUE", "SCREWROTATESPEED"];
const SEQ_VECTOR = ["GRAVITY", "EMITRADIUS", "EMITRADIUSMIN", "SPHERICAL_EMITROTATION", "BLACKHOLEPOS", "LIGHTPOS", "ADDROTATEREL"];
const PART_NUMERIC = ["DIRSPEED", "BLACKHOLETIME", "EVENTTIMER", "RESETCRASH", "STRETCH", "SCALE"];
const PART_VECTOR2 = ["TEX0UV", "TEX1UV", "TEX2UV"];
const PART_VECTOR = ["VELOCITY", "POSITION", "ROTATE", "SIZE", "CRASH"];

/** CRT isspace for the "C" locale; bytes >= 0x80 are not spaces. */
export const isSpace = (c: number) => c === 0x20 || (c >= 0x09 && c <= 0x0d);
const isDigit = (c: number) => c >= 0x30 && c <= 0x39;

/** CParticleEmitterTokenizer::DetermineTokenType (mutates `t.value` to upper case like the C++). */
function determineTokenType(t: Token): void {
  t.type = TokenType.UnknownToken;
  const c = t.value.charCodeAt(0);
  if (isDigit(c) || t.value[0] === "-") { t.type = TokenType.RealNumber; return; }
  switch (t.value[0]) {
    case "=": t.type = TokenType.Equals; return;
    case ",": t.type = TokenType.Comma; return;
    case "(": t.type = TokenType.OpenParen; return;
    case ")": t.type = TokenType.CloseParen; return;
    case "{": t.type = TokenType.OpenBrace; return;
    case "}": t.type = TokenType.CloseBrace; return;
    case "\"": t.type = TokenType.Quote; return;
  }
  // MakeUpperCase: CRT toupper, ASCII only in the "C" locale
  const v = (t.value = t.value.replace(/[a-z]+/g, (s) => s.toUpperCase()));
  const kw: Record<string, TokenType> = {
    PARTICLESYSTEM: TokenType.KeywordParticleSystem, EVENTSEQUENCE: TokenType.KeywordEventSequence, RANDOM: TokenType.KeywordRandom,
    XYZ: TokenType.KeywordXYZ, RGBA: TokenType.KeywordColor, FADE: TokenType.KeywordFade, INITIAL: TokenType.KeywordInitial,
    FINAL: TokenType.KeywordFinal, FROM: TokenType.KeywordFrom, XY: TokenType.KeywordXY, SO: TokenType.KeywordSo,
    AT: TokenType.KeywordAt, TO: TokenType.KeywordTo,
  };
  if (kw[v] !== undefined) { t.type = kw[v]!; return; }
  if (v.startsWith("D3DBLEND_")) { t.type = TokenType.AlphaBlendMode; return; }
  if (v === "SOURCEBLENDMODE" || v === "DESTBLENDMODE") { t.type = TokenType.SeqAlphaBlendModeProp; return; }
  if (v.startsWith("D3DCULL_")) { t.type = TokenType.CullMode; return; }
  if (v === "CULLMODE") { t.type = TokenType.SeqCullModeProp; return; }
  if (v === "PARTICLETYPE") { t.type = TokenType.SeqParticleTypeProp; return; }
  if (v === "MESHRENDERTYPE") { t.type = TokenType.SeqMeshRenderTypeProp; return; }
  if (v === "BILLBOARDTYPE") { t.type = TokenType.SeqBillboardTypeProp; return; }
  if (SEQ_BOOL.includes(v)) { t.type = TokenType.SeqBoolProp; return; }
  if (SEQ_STRING.includes(v)) { t.type = TokenType.SeqStringProp; return; }
  if (SEQ_NUMERIC.includes(v)) { t.type = TokenType.SeqNumericProp; return; }
  if (SEQ_VECTOR.includes(v)) { t.type = TokenType.SeqVectorProp; return; }
  if (PART_NUMERIC.includes(v)) { t.type = TokenType.ParticleNumericProp; return; }
  if (PART_VECTOR2.includes(v)) { t.type = TokenType.ParticleVector2Prop; return; }
  if (PART_VECTOR.includes(v)) { t.type = TokenType.ParticleVectorProp; return; }
  if (v === "COLOR") { t.type = TokenType.ParticleColorProp; return; }
  if (v === "TEXTURE") { t.type = TokenType.ParticleStringProp; return; }
}

/** CParticleEmitterTokenizer::Tokenize over CP949/ASCII bytes (stops at NUL). */
export function tokenize(src: Uint8Array): Token[] {
  return scanTokens(src, determineTokenType, TokenType.UnknownToken);
}

/**
 * The tokenizer loop shared by CParticleEmitterTokenizer and CKTDGXMeshPlayer::CXMeshPlayerTokenizer
 * (identical state machines; only DetermineTokenType differs). `determine` sets `t.type` and may
 * rewrite `t.value` (upper-casing).
 */
export function scanTokens<T extends number>(src: Uint8Array, determine: (t: { type: T; value: string }) => void, unknown: T): { type: T; value: string }[] {
  const out: { type: T; value: string }[] = [];
  // byte -> char without decoding (quoted names are ASCII; comments may hold CP949)
  const ch = (i: number) => String.fromCharCode(src[i]!);
  let token = "";
  const add = (v: string) => {
    if (!v.length) return;
    const t = { type: unknown, value: v };
    determine(t);
    out.push(t);
  };
  const WS = 1, TEXT = 2, QUOTE = 3, COMMENT = 4;
  let cs = WS;
  for (let i = 0; i < src.length && src[i] !== 0; i++) {
    const c = src[i]!;
    switch (cs) {
      case WS:
        if (!isSpace(c)) {
          token = ch(i);
          if ((c === 0x2f && src[i + 1] === 0x2f) || (c === 0x2d && src[i + 1] === 0x2d)) cs = COMMENT;
          else cs = c === 0x22 ? QUOTE : TEXT;
        }
        break;
      case TEXT:
        if (isSpace(c)) { add(token); cs = WS; break; }
        if (c === 0x28 || c === 0x29 || c === 0x2c || c === 0x22 || c === 0x7b || c === 0x7d || c === 0x2f) {
          if (c === 0x2f && src[i + 1] === 0x2f) { cs = COMMENT; break; }
          // DetermineTokenType(token) upper-cases the running token in place, then AddToken
          const t = { type: unknown, value: token };
          determine(t);
          token = t.value;
          add(token);
          if (c === 0x22) cs = QUOTE; // the running token is NOT reset: the quote appends to it
          else { add(ch(i)); token = ""; }
        } else token += ch(i);
        break;
      case COMMENT:
        if (c === 0x0a) { token = ""; cs = WS; }
        break;
      case QUOTE:
        token += ch(i);
        if (c === 0x22) { add(token); cs = WS; }
        break;
    }
  }
  add(token);
  return out;
}

/** One `[fade so] time EVENT = value` line (CParticleEvent_*). */
export interface ParticleEvent {
  /** upper-case event name: SIZE, SCALE, EVENTTIMER, COLOR, VELOCITY, POSITION, ROTATE, DIRSPEED,
   *  BLACKHOLETIME, RESETCRASH, CRASH, TEXTURE, TEX0UV, TEX1UV, TEX2UV, STRETCH */
  name: string;
  fade: boolean;
  /** m_ActualTime (seconds of particle life; initial = [0,0], final = [0, lifetime.max]) */
  time: Range;
  value: Range | Vec3Range | Vec2Range | ColorRange | string;
}

/** CParticleEventSequence as compiled (defaults from its constructor). */
export interface ParticleSequence {
  name: string;
  particleType: ParticleType;
  meshRenderType: number;
  billboardType: BillboardType;
  srcBlend: number;
  destBlend: number;
  cullMode: number;
  zEnable: boolean;
  zWriteEnable: boolean;
  resolutionConvert: boolean;
  useLand: boolean;
  trace: boolean;
  forceLayer: boolean;
  applyUnitScale: boolean;
  alphaTest: boolean;
  lifetime: Range;
  emitRate: Range;
  maxParticles: number;
  triggerCount: Range;
  triggerTime: Range;
  drawCount: Range;
  landPosition: Range;
  layer: number;
  screwValue: number;
  screwRotateSpeed: number;
  sphericalEmitRadius?: Range;
  /** radians */
  sphericalEmitAzimuth?: Range;
  sphericalEmitPolar?: Range;
  /** degrees (the C++ converts the rolled value to radians) */
  sphericalEmitRotation?: Vec3Range;
  emitRadius: Vec3Range;
  emitRadiusMin: Vec3Range;
  gravity: Vec3Range;
  blackHolePosition: Vec3Range;
  lightPos: Vec3Range;
  addRotateRel: Vec3Range;
  meshName: string;
  changeTexXET: string;
  multiTexXET: string;
  aniXET: string;
  aniName: string;
  traceSeqNames: string[];
  finalSeqNames: string[];
  events: ParticleEvent[];
}

export interface ParticleSystemFile {
  name: string;
  /** templet sequences by name (insertion order; a duplicate replaces the earlier one) */
  sequences: Map<string, ParticleSequence>;
  /** m_strLastError when Compile failed */
  error?: string;
}

const zero3 = (): Vec3Range => [[0, 0, 0], [0, 0, 0]];

export function defaultSequence(name: string): ParticleSequence {
  return {
    name, particleType: ParticleType.PT_3D_PLANE, meshRenderType: 0, billboardType: BillboardType.BT_ALL,
    srcBlend: BLEND_MODES.D3DBLEND_SRCALPHA!, destBlend: BLEND_MODES.D3DBLEND_DESTALPHA!, cullMode: CULL_MODES.D3DCULL_NONE!,
    zEnable: true, zWriteEnable: true, resolutionConvert: false, useLand: false, trace: false, forceLayer: false,
    applyUnitScale: true, alphaTest: false,
    lifetime: [0, 0], emitRate: [0, 0], maxParticles: 0, triggerCount: [-1, -1], triggerTime: [-1, -1], drawCount: [1, 1],
    landPosition: [0, 0], layer: 0, screwValue: -1, screwRotateSpeed: 10,
    emitRadius: zero3(), emitRadiusMin: zero3(), gravity: zero3(), blackHolePosition: zero3(), lightPos: zero3(), addRotateRel: zero3(),
    meshName: "", changeTexXET: "", multiTexXET: "", aniXET: "", aniName: "", traceSeqNames: [], finalSeqNames: [], events: [],
  };
}

class ParseError extends Error {}

/** (float)atof(s) */
export function atof(s: string): number {
  const m = /^[ \t\n\v\f\r]*[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?/.exec(s);
  return m ? Math.fround(parseFloat(m[0])) : 0;
}

export const removeQuotes = (s: string) => s.replace(/"/g, "");

class Reader {
  i = 0;
  constructor(readonly t: Token[]) {}
  get cur(): Token { return this.t[this.i] ?? { type: TokenType.UnknownToken, value: "" }; }
  /** current token type (a method, so TS does not keep a narrowing across next()) */
  type(): TokenType { return this.cur.type; }
  /** CParticleEmitterTokenizer::NextToken: throws only when already at the end */
  next(): void {
    if (this.i >= this.t.length) throw new ParseError("Unexpected end-of-file.");
    this.i++;
  }
  expect(type: TokenType, msg: string): void { if (this.cur.type !== type) throw new ParseError(msg); }

  number(): Range {
    const t = this.cur;
    if (t.type === TokenType.KeywordRandom) {
      this.next(); this.expect(TokenType.OpenParen, "Expecting opening paren after Random keyword.");
      this.next(); this.expect(TokenType.RealNumber, "Expecting first number within Random(...).");
      const lo = atof(this.cur.value);
      this.next(); this.expect(TokenType.Comma, "Expecting comma within Random(...).");
      this.next(); this.expect(TokenType.RealNumber, "Expecting second number within Random(...).");
      const hi = atof(this.cur.value);
      this.next(); this.expect(TokenType.CloseParen, "Missing close paren on Random(...).");
      this.next();
      return [lo, hi];
    }
    if (t.type === TokenType.RealNumber) {
      const v = atof(t.value);
      this.next();
      return [v, v];
    }
    throw new ParseError("Expecting either Random(...) or a number value.");
  }
  components(n: number, kw: TokenType, name: string): Range[] {
    if (this.cur.type !== kw) throw new ParseError(`Expecting ${name}(...)!`);
    this.next();
    this.expect(TokenType.OpenParen, `Expecting ( after ${name}!`);
    const out: Range[] = [];
    for (let k = 0; k < n; k++) {
      this.next();
      out.push(this.number());
      if (k < n - 1) this.expect(TokenType.Comma, kw === TokenType.KeywordColor ? "Color components must be seperated by a comma." : "Vector components must be seperated by a comma.");
    }
    this.expect(TokenType.CloseParen, "Expecting ) to close vector.");
    this.next();
    return out;
  }
  vector(): Vec3Range { const c = this.components(3, TokenType.KeywordXYZ, "XYZ"); return [[c[0]![0], c[1]![0], c[2]![0]], [c[0]![1], c[1]![1], c[2]![1]]]; }
  vector2(): Vec2Range { const c = this.components(2, TokenType.KeywordXY, "XY"); return [[c[0]![0], c[1]![0]], [c[0]![1], c[1]![1]]]; }
  color(): ColorRange { const c = this.components(4, TokenType.KeywordColor, "RGBA"); return [[c[0]![0], c[1]![0], c[2]![0], c[3]![0]], [c[0]![1], c[1]![1], c[2]![1], c[3]![1]]]; }
  equals(): void { this.next(); this.expect(TokenType.Equals, "Expected equals sign!"); this.next(); }
}

/** CKTDGParticleSystem::Compile. `into` accumulates templets across files (OpenScriptFile on one system). */
export function compileParticleScript(src: Uint8Array, into?: Map<string, ParticleSequence>): ParticleSystemFile {
  const sequences = into ?? new Map<string, ParticleSequence>();
  const file: ParticleSystemFile = { name: "", sequences };
  const r = new Reader(tokenize(src));
  try {
    if (r.t.length < 2) throw new ParseError("This script is too small to be valid.");
    r.expect(TokenType.KeywordParticleSystem, "First word must be ParticleSystem");
    r.next(); r.expect(TokenType.Quote, "Must name particle system");
    file.name = removeQuotes(r.cur.value);
    r.next(); r.expect(TokenType.RealNumber, "Must have version number");
    r.next(); r.expect(TokenType.OpenBrace, "Missing opening brace for ParticleSystem block");
    // ProcessParticleSystemBlock
    r.next();
    while (r.cur.type !== TokenType.CloseBrace) {
      if (r.cur.type !== TokenType.KeywordEventSequence) throw new ParseError(`Unexpected "${r.cur.value}" in Particle System Block!`);
      eventSequenceBlock(r, sequences);
    }
    r.next();
  } catch (e) {
    if (!(e instanceof ParseError)) throw e;
    file.error = e.message;
  }
  return file;
}

/** CKTDGParticleSystem::ProcessEventSequenceBlock */
function eventSequenceBlock(r: Reader, sequences: Map<string, ParticleSequence>): void {
  r.next();
  r.expect(TokenType.Quote, "Must name particle sequence block!");
  const seq = defaultSequence(removeQuotes(r.cur.value));
  sequences.delete(seq.name); // a duplicate replaces the earlier templet (re-inserted last)
  sequences.set(seq.name, seq);
  r.next();
  r.expect(TokenType.OpenBrace, "Expected opening brace for particle sequence block!");
  r.next();
  let events = false;
  const noLate = () => { if (events) throw new ParseError("Cannot specify any sequence properties after specifying events."); };
  while (r.cur.type !== TokenType.CloseBrace) {
    const saved = r.cur;
    const k = saved.value;
    switch (saved.type) {
      case TokenType.SeqNumericProp: {
        noLate();
        r.equals();
        const n = r.number();
        switch (k) {
          case "EMITRATE": seq.emitRate = n; break;
          case "LIFETIME": seq.lifetime = n; break;
          case "NUMPARTICLES": seq.maxParticles = Math.trunc(n[1]); break;
          case "TRIGGERCOUNT": seq.triggerCount = n; break;
          case "TRIGGERTIME": seq.triggerTime = n; break;
          case "DRAWCOUNT": seq.drawCount = n; break;
          case "LANDPOS": seq.landPosition = n; break;
          case "LAYER": seq.layer = Math.trunc(n[1]); break;
          case "SCREWVALUE": seq.screwValue = Math.trunc(n[1]); break;
          case "SCREWROTATESPEED": seq.screwRotateSpeed = Math.trunc(n[1]); break;
          case "SPHERICAL_EMITRADIUS": seq.sphericalEmitRadius = n; break;
          case "SPHERICAL_EMITAZIMUTH": seq.sphericalEmitAzimuth = [Math.fround(n[0] * Math.fround(Math.PI / 180)), Math.fround(n[1] * Math.fround(Math.PI / 180))]; break;
          case "SPHERICAL_EMITPOLAR": seq.sphericalEmitPolar = [Math.fround(n[0] * Math.fround(Math.PI / 180)), Math.fround(n[1] * Math.fround(Math.PI / 180))]; break;
          default: throw new ParseError("Unknown sequence numeric property!");
        }
        break;
      }
      case TokenType.SeqVectorProp: {
        noLate();
        r.equals();
        const v = r.vector();
        switch (k) {
          case "EMITRADIUS": seq.emitRadius = v; break;
          case "EMITRADIUSMIN": seq.emitRadiusMin = v; break;
          case "GRAVITY": seq.gravity = v; break;
          case "BLACKHOLEPOS": seq.blackHolePosition = v; break;
          case "LIGHTPOS": seq.lightPos = v; break;
          case "ADDROTATEREL": seq.addRotateRel = v; break;
          case "SPHERICAL_EMITROTATION": seq.sphericalEmitRotation = v; break;
          default: throw new ParseError("Unknown sequence vector property!");
        }
        break;
      }
      case TokenType.SeqAlphaBlendModeProp: {
        noLate();
        r.equals();
        r.expect(TokenType.AlphaBlendMode, "Expecting alpha blend mode (D3DBLEND_ZERO, D3DBLEND_ONE, etc.).");
        const m = BLEND_MODES[r.cur.value];
        if (m === undefined) throw new ParseError("Invalid alpha blending mode!");
        r.next();
        if (k === "SOURCEBLENDMODE") seq.srcBlend = m; else seq.destBlend = m;
        break;
      }
      case TokenType.SeqCullModeProp: {
        noLate();
        r.equals();
        r.expect(TokenType.CullMode, "Expecting cull mode (D3DCULL_NONE, D3DCULL_CCW, etc.).");
        const m = CULL_MODES[r.cur.value];
        if (m === undefined) throw new ParseError("Invalid cull mode!");
        r.next();
        seq.cullMode = m;
        break;
      }
      case TokenType.SeqParticleTypeProp: {
        noLate();
        r.equals();
        const m = ({ PT_3D_PLANE: 0, PT_2D_PLANE: 1, PT_MESH: 2, PT_SKINMESH: 3 } as Record<string, number>)[r.cur.value];
        if (m === undefined) throw new ParseError("Invalid particle type!");
        r.next();
        seq.particleType = m;
        break;
      }
      case TokenType.SeqMeshRenderTypeProp: {
        noLate();
        r.equals();
        const m = MESH_RENDER_TYPES[r.cur.value];
        if (m === undefined) throw new ParseError("Invalid mesh render type!");
        r.next();
        seq.meshRenderType = m;
        break;
      }
      case TokenType.SeqBillboardTypeProp: {
        noLate();
        r.equals();
        const m = ({ BT_NONE: 0, BT_ALL: 1, BT_X: 2, BT_Y: 3, BT_Z: 4 } as Record<string, number>)[r.cur.value];
        if (m === undefined) throw new ParseError("Invalid billboard type!");
        r.next();
        seq.billboardType = m;
        break;
      }
      case TokenType.SeqBoolProp: {
        noLate();
        r.equals();
        let b: boolean;
        if (r.cur.value === "TRUE") b = true;
        else if (r.cur.value === "FALSE") b = false;
        else throw new ParseError("Invalid bool!");
        r.next();
        switch (k) {
          case "USELAND": seq.useLand = b; break;
          case "TRACE": seq.trace = b; break;
          case "ZENABLE": seq.zEnable = b; break;
          case "ZWRITEENABLE": seq.zWriteEnable = b; break;
          case "RESOLUTIONCONVERT": seq.resolutionConvert = b; break;
          case "FORCELAYER": seq.forceLayer = b; break;
          case "APPLYUNITSCALE": seq.applyUnitScale = b; break;
          case "ALPHATEST": seq.alphaTest = b; break;
        }
        break;
      }
      case TokenType.SeqStringProp: {
        noLate();
        r.equals();
        // RemoveQuotes then ProcessString: any token is accepted as the value
        const s = removeQuotes(r.cur.value);
        r.next();
        switch (k) {
          case "MESH": case "SKINMESH": seq.meshName = s; break;
          case "CHANGETEXXET": seq.changeTexXET = s; break;
          case "MULTITEXXET": seq.multiTexXET = s; break;
          case "ANIXET": seq.aniXET = s; break;
          case "ANINAME": seq.aniName = s; break;
          case "TRACEPARTICLELIST": seq.traceSeqNames.push(s); break;
          case "FINALPARTICLELIST": seq.finalSeqNames.push(s); break;
        }
        break;
      }
      case TokenType.KeywordFade: case TokenType.KeywordAt: case TokenType.KeywordFrom:
      case TokenType.KeywordTo: case TokenType.KeywordInitial: case TokenType.KeywordFinal: {
        events = true;
        const { fade, time } = processTime(r, 0, seq.lifetime[1]);
        const p = r.cur;
        if (![TokenType.ParticleNumericProp, TokenType.ParticleVectorProp, TokenType.ParticleVector2Prop, TokenType.ParticleColorProp, TokenType.ParticleStringProp].includes(p.type)) {
          throw new ParseError(`${seq.name}, Expecting particle property after time specifier!`);
        }
        if (!EVENT_NAMES.includes(p.value)) throw new ParseError("Unknown event type, or there was an error creating this event.");
        if (fade && FADE_NOT_ALLOWED.includes(p.value)) throw new ParseError("Fading is not supported on this event.");
        let value: ParticleEvent["value"];
        r.equals();
        switch (p.type) {
          case TokenType.ParticleNumericProp: value = r.number(); break;
          case TokenType.ParticleVectorProp: value = r.vector(); break;
          case TokenType.ParticleVector2Prop: value = r.vector2(); break;
          case TokenType.ParticleColorProp: value = r.color(); break;
          default:
            r.expect(TokenType.Quote, "Expected filename after texture sequence property.");
            value = removeQuotes(r.cur.value);
            r.next();
        }
        seq.events.push({ name: p.value, fade, time, value });
        break;
      }
      default:
        throw new ParseError(`${seq.name}, Unexpected "${k}" in Sequence Block!`);
    }
  }
  r.next();
}

const EVENT_NAMES = ["SIZE", "SCALE", "EVENTTIMER", "COLOR", "VELOCITY", "POSITION", "ROTATE", "DIRSPEED", "BLACKHOLETIME",
  "RESETCRASH", "CRASH", "TEXTURE", "TEX0UV", "TEX1UV", "TEX2UV", "STRETCH"];
/** events whose FadeAllowed() returns false (CParticleEvent_BlackHole / _Texture / _EventTimer) */
export const FADE_NOT_ALLOWED: string[] = ["BLACKHOLETIME", "TEXTURE", "EVENTTIMER"];

/** CParticleEmitterTokenizer::ProcessTime */
function processTime(r: Reader, initial: number, final: number): { fade: boolean; time: Range } {
  let fade = false;
  if (r.cur.type === TokenType.KeywordFade) {
    r.next();
    if (r.type() !== TokenType.KeywordSo) throw new ParseError("Expecting \"so\" after \"fade\".");
    fade = true;
    r.next();
  }
  switch (r.cur.type) {
    case TokenType.KeywordFrom: {
      r.next();
      const a = r.number();
      if (r.type() !== TokenType.KeywordTo) throw new ParseError("Expecting \"To\" after \"From\".");
      r.next();
      const b = r.number();
      return { fade, time: [a[0], b[1]] };
    }
    case TokenType.KeywordAt: {
      r.next();
      return { fade, time: r.number() };
    }
    case TokenType.KeywordInitial:
      if (fade) throw new ParseError("Cannot use \"fade so\" modifier on \"initial\" times.");
      r.next();
      return { fade, time: [initial, initial] };
    case TokenType.KeywordFinal:
      r.next();
      return { fade, time: [initial, final] };
    default:
      throw new ParseError("Expected time specifier: \"[fade so] at\", \"initial\", or \"[fade so] final\"");
  }
}

/**
 * CMinMax<float>::GetRandomNumInRange = RandomNumber(min, max) (KTDXLIB/MinMax.cpp):
 * min when equal, else rand()/RAND_MAX * fabs(max - min) + min, so a reversed range rolls
 * upward from min. `rand01` returns rand()/RAND_MAX.
 */
export function rollRange(r: Range, rand01: () => number): number {
  if (r[0] === r[1]) return r[0];
  return Math.fround(Math.fround(Math.fround(rand01()) * Math.fround(Math.abs(r[1] - r[0]))) + r[0]);
}
