/**
 * Mesh-player scripts (GameMajorXMeshPlayer.txt, GameMinorXMeshPlayer.txt, UIMajorXMeshPlayer.txt,
 * UIMinorXMeshPlayer.txt and the *_INT.txt overrides): CKTDGXMeshPlayer::Compile
 * (KTDXLIB/KTDGXMeshPlayer.cpp).
 *
 *   XMeshPlayer "Name" 1.00 {
 *     Templet "Name" {
 *       <templet property> = <value>                         (only before the first event)
 *       (global | die | anim) [fade so] (initial | final | at T | from T to T) <EVENT> = <value>
 *     }
 *   }
 *
 * CXMeshPlayerTokenizer::Tokenize is the particle tokenizer verbatim (shared `scanTokens`); only
 * DetermineTokenType's keyword table differs. The HK build defines EVENT_SCENE (POSITION event),
 * PARTICLE_NOTAPPLY_UNITSCALE (APPLYUNITSCALE), FIX_TEMP_MESH_BILLBOARD (USEMESHBILLBOARD),
 * ADD_ALPHATESTENABLE (ALPHATEST) and ARA_CHARACTER_BASE (RT_BLACK_EDGE / RT_COLOR_EDGE)
 * (KTDXLIB/Always.h, InHouse4.h).
 *
 * Errors follow Compile: the first error aborts the file and every templet registered so far stays,
 * including the one being parsed (ProcessTempletBlock registers before reading its body). A later
 * templet with the same name replaces the earlier one. `final` times are [0, 0] plus a `final` flag;
 * CXMeshInstance replaces the max with the animation length / lifetime when it starts the event
 * (SetFinalTime).
 */

import { atof, removeQuotes, scanTokens, type ColorRange, type Range, type Vec2Range, type Vec3Range } from "./particle.ts";

export enum XTok {
  RealNumber = 1, Equals, Comma, OpenParen, CloseParen, OpenBrace, CloseBrace, Quote,
  KeywordXMeshPlayer, KeywordTemplet,
  KeywordRandom, KeywordXYZ, KeywordXY, KeywordColor, KeywordTexture, AlphaBlendMode,
  SeqAlphaBlendModeProp, SeqLifeTypeProp, SeqMeshTypeProp, SeqBillboardTypeProp,
  SeqRenderTypeProp, SeqCartoonTexTypeProp, SeqCullModeProp, SeqBillBoardProblem,
  KeywordGlobal, KeywordDie, KeywordAnim,
  KeywordFade, KeywordSo, KeywordAt, KeywordFrom, KeywordTo, KeywordInitial, KeywordFinal,
  MeshNumericProp, MeshVector3Prop, MeshVector2Prop, MeshColorProp, MeshStringProp, MeshBoolProp, MeshRenderTypeProp,
  SeqNumericProp, SeqVector3Prop, SeqBoolProp, SeqStringProp,
  UnknownToken,
}

export interface XToken { type: XTok; value: string }

/** CKTDGXMeshPlayer::LIFE_TYPE */
export enum LifeType { LT_PLAY_COUNT = 0, LT_TIME, LT_MANUAL }
/** CKTDGXMeshPlayer::MESH_TYPE */
export enum MeshType { X_MESH = 0, X_SKIN_MESH }
/** CKTDGXSkinAnim::XAP_* play types accepted by the ANINAME event */
export type AniPlayType = "XAP_LOOP" | "XAP_ONE" | "XAP_ONE_WAIT";

/** CKTDGXRenderer::RENDER_TYPE in enum order (index = value). */
export const XRENDER_TYPES = [
  "REAL_COLOR", "CARTOON_BLACK_EDGE", "CARTOON_COLOR_EDGE", "CARTOON", "ADD_CARTOON_BLACK_EDGE", "ADD_CARTOON_COLOR_EDGE",
  "ADD_CARTOON", "BLACK_EDGE", "COLOR_EDGE",
  "LIGHT_FLOW_WORLD_X", "LIGHT_FLOW_WORLD_Y", "LIGHT_FLOW_WORLD_Z", "LIGHT_FLOW_WORLD_POINT",
  "LIGHT_FLOW_LOCAL_X", "LIGHT_FLOW_LOCAL_Y", "LIGHT_FLOW_LOCAL_Z", "LIGHT_FLOW_LOCAL_POINT",
  "CARTOON_FADE", "CARTOON_FADE_NONTEX",
] as const;
export const RT_LIGHT_FLOW_BEGIN = 9, RT_LIGHT_FLOW_END = 16;

/** names accepted by CXMeshPlayerTokenizer::ProcessRenderType (no RT_ADD_*) */
const RENDER_TYPE_NAMES = new Set(["REAL_COLOR", "CARTOON_BLACK_EDGE", "CARTOON_COLOR_EDGE", "CARTOON",
  "LIGHT_FLOW_WORLD_X", "LIGHT_FLOW_WORLD_Y", "LIGHT_FLOW_WORLD_Z", "LIGHT_FLOW_WORLD_POINT",
  "LIGHT_FLOW_LOCAL_X", "LIGHT_FLOW_LOCAL_Y", "LIGHT_FLOW_LOCAL_Z", "LIGHT_FLOW_LOCAL_POINT",
  "CARTOON_FADE", "CARTOON_FADE_NONTEX", "BLACK_EDGE", "COLOR_EDGE"]);

/** CXMeshPlayerTokenizer::m_BlendingModes (D3DBLEND values) */
const BLEND_MODES: Record<string, number> = {
  D3DBLEND_ZERO: 1, D3DBLEND_ONE: 2, D3DBLEND_SRCCOLOR: 3, D3DBLEND_INVSRCCOLOR: 4, D3DBLEND_SRCALPHA: 5,
  D3DBLEND_INVSRCALPHA: 6, D3DBLEND_DESTALPHA: 7, D3DBLEND_INVDESTALPHA: 8, D3DBLEND_DESTCOLOR: 9,
  D3DBLEND_INVDESTCOLOR: 10, D3DBLEND_SRCALPHASAT: 11, D3DBLEND_BOTHSRCALPHA: 12, D3DBLEND_BOTHINVSRCALPHA: 13,
  D3DBLEND_BLENDFACTOR: 14, D3DBLEND_INVBLENDFACTOR: 15,
};
/** ProcessCullMode (D3DCULL values) */
const CULL_MODES: Record<string, number> = { D3DCULL_NONE: 1, D3DCULL_CW: 2, D3DCULL_CCW: 3 };

const SEQ_BOOL = ["USEDIEEVENT", "ZENABLE", "ZWRITEENABLE", "USELAND", "SET_LAND_HEIGHT_ON_START", "CRASHLAND", "USESLASHTRACE",
  "FORCELAYER", "APPLYUNITSCALE", "USEMESHBILLBOARD", "ALPHATEST"];
const SEQ_NUMERIC = ["PLAYCOUNT", "LIFETIME", "DIEPLAYCOUNT", "DIELIFETIME", "OUTLINEWIDE", "LIGHTFLOWWIDE", "DRAWCOUNT", "LANDPOS",
  "LAYER", "ELASTICCOEFF", "ELASTICCOEFF_X", "SLASH_TRACE_TYPE", "SLASH_TRACE_CURVE_TYPE", "NOT_CHECK_LAND_TIME"];
const SEQ_STRING = ["MESHNAME", "CHANGETEXXET", "MULTITEXXET", "ANIPACKAGE", "SLASH_TRACE_TEXTURE"];
const SEQ_VECTOR3 = ["LIGHTPOS", "GRAVITY", "BLACKHOLEPOS"];
const MESH_STRING = ["ANINAME", "TEXTURECHANGE", "SOUND"];
const MESH_NUMERIC = ["ANISPEED", "DIRSPEED", "BLACKHOLETIME", "RESETCRASH", "LIGHTFLOWIMPACT"];
const MESH_VECTOR3 = ["SIZE", "VELOCITY", "ROTATE", "CRASH", "POSITION", "LIGHTFLOWPOINT"];
const MESH_VECTOR2 = ["TEX0UV", "TEX1UV", "TEX2UV"];

const KEYWORDS: Record<string, XTok> = {
  XMESHPLAYER: XTok.KeywordXMeshPlayer, TEMPLET: XTok.KeywordTemplet, RANDOM: XTok.KeywordRandom, XYZ: XTok.KeywordXYZ,
  RGBA: XTok.KeywordColor, FADE: XTok.KeywordFade, GLOBAL: XTok.KeywordGlobal, DIE: XTok.KeywordDie, ANIM: XTok.KeywordAnim,
  INITIAL: XTok.KeywordInitial, FINAL: XTok.KeywordFinal, FROM: XTok.KeywordFrom, XY: XTok.KeywordXY, SO: XTok.KeywordSo,
  AT: XTok.KeywordAt, TO: XTok.KeywordTo,
};

/** CXMeshPlayerTokenizer::DetermineTokenType (upper-cases `t.value` in place like MakeUpperCase). */
function determineTokenType(t: XToken): void {
  t.type = XTok.UnknownToken;
  const c0 = t.value[0]!;
  const c = t.value.charCodeAt(0);
  if ((c >= 0x30 && c <= 0x39) || c0 === "-") { t.type = XTok.RealNumber; return; }
  switch (c0) {
    case "=": t.type = XTok.Equals; return;
    case ",": t.type = XTok.Comma; return;
    case "(": t.type = XTok.OpenParen; return;
    case ")": t.type = XTok.CloseParen; return;
    case "{": t.type = XTok.OpenBrace; return;
    case "}": t.type = XTok.CloseBrace; return;
    case "\"": t.type = XTok.Quote; return;
  }
  const v = (t.value = t.value.replace(/[a-z]+/g, (s) => s.toUpperCase()));
  const kw = KEYWORDS[v];
  if (kw !== undefined) { t.type = kw; return; }
  if (v.startsWith("D3DBLEND_")) { t.type = XTok.AlphaBlendMode; return; }
  if (v === "SOURCEBLENDMODE" || v === "DESTBLENDMODE") { t.type = XTok.SeqAlphaBlendModeProp; return; }
  if (v === "LIFETYPE" || v === "DIETYPE") { t.type = XTok.SeqLifeTypeProp; return; }
  if (SEQ_BOOL.includes(v)) { t.type = XTok.SeqBoolProp; return; }
  if (SEQ_NUMERIC.includes(v)) { t.type = XTok.SeqNumericProp; return; }
  if (v === "MESHTYPE") { t.type = XTok.SeqMeshTypeProp; return; }
  if (SEQ_STRING.includes(v)) { t.type = XTok.SeqStringProp; return; }
  if (v === "RENDERTYPE") { t.type = XTok.SeqRenderTypeProp; return; }
  if (v === "CARTOONTEXTYPE") { t.type = XTok.SeqCartoonTexTypeProp; return; }
  if (SEQ_VECTOR3.includes(v)) { t.type = XTok.SeqVector3Prop; return; }
  if (v === "CULLMODE") { t.type = XTok.SeqCullModeProp; return; }
  if (v === "BILLBOARDTYPE") { t.type = XTok.SeqBillboardTypeProp; return; }
  if (v === "COLOR" || v === "OUTLINECOLOR") { t.type = XTok.MeshColorProp; return; }
  if (MESH_STRING.includes(v)) { t.type = XTok.MeshStringProp; return; }
  if (MESH_NUMERIC.includes(v)) { t.type = XTok.MeshNumericProp; return; }
  if (MESH_VECTOR3.includes(v)) { t.type = XTok.MeshVector3Prop; return; }
  if (MESH_VECTOR2.includes(v)) { t.type = XTok.MeshVector2Prop; return; }
  if (v === "SLASHTRACE") { t.type = XTok.MeshBoolProp; return; }
  if (v === "RENDER_TYPE") { t.type = XTok.MeshRenderTypeProp; return; }
}

/** CXMeshPlayerTokenizer::Tokenize */
export function tokenizeXMesh(src: Uint8Array): XToken[] {
  return scanTokens(src, determineTokenType, XTok.UnknownToken);
}

/** One `area [fade so] time EVENT = value` line (CXMeshEvent_*). */
export interface XMeshEvent {
  /** upper-case event name: ANINAME, ANISPEED, SLASHTRACE, COLOR, OUTLINECOLOR, SIZE, POSITION, VELOCITY,
   *  TEX0UV, TEX1UV, TEX2UV, ROTATE, DIRSPEED, BLACKHOLETIME, CRASH, RESETCRASH, LIGHTFLOWIMPACT,
   *  LIGHTFLOWPOINT, SOUND, RENDER_TYPE */
  name: string;
  fade: boolean;
  /** `final`: m_ActualTime.m_Max is replaced by SetFinalTime when the instance starts the event */
  final: boolean;
  /** m_ActualTime in seconds (global / die: instance time; anim: animation time) */
  time: Range;
  /** number range, XYZ / XY / RGBA ranges, bool (SLASHTRACE), string (ANINAME, SOUND) or
   *  render-type value (RENDER_TYPE) */
  value: Range | Vec3Range | Vec2Range | ColorRange | string | boolean | number;
  /** ANINAME only */
  playType?: AniPlayType;
}

/** XMeshTemplet as compiled (defaults from its constructor). */
export interface XMeshTemplet {
  name: string;
  layer: number;
  forceLayer: boolean;
  lifeType: LifeType;
  dieType: LifeType;
  useDieEvent: boolean;
  /** CMinMax<int> */
  playCount: Range;
  lifeTime: Range;
  diePlayCount: Range;
  dieLifeTime: Range;
  meshType: MeshType;
  meshName: string;
  changeTexXET: string;
  multiTexXET: string;
  aniXET: string;
  /** CKTDGXRenderer::RENDER_TYPE value (see XRENDER_TYPES) */
  renderType: number;
  /** CKTDGXRenderer::CARTOON_TEX_TYPE: 0 CTT_NORMAL, 1 CTT_RED */
  cartoonTexType: number;
  lightPos: Vec3Range;
  outLineWide: Range;
  lightFlowWide: Range;
  zEnable: boolean;
  zWriteEnable: boolean;
  /** D3DCULL */
  cullMode: number;
  /** D3DBLEND */
  srcBlend: number;
  destBlend: number;
  /** CMinMax<int> */
  drawCount: Range;
  /** CKTDGMatrix::BILLBOARD_TYPE: 0 BT_NONE, 1 BT_ALL, 2 BT_X, 3 BT_Y, 4 BT_Z */
  billboardType: number;
  gravity: Vec3Range;
  blackHolePosition: Vec3Range;
  landPosition: Range;
  setLandHeightOnStart: boolean;
  useLand: boolean;
  crashLand: boolean;
  elasticCoeff: Range;
  elasticCoeffX: Range;
  useSlashTrace: boolean;
  slashTraceType: number;
  slashTraceTextureName: string;
  /** CKTDGSlashTrace::CURVE_TYPE */
  slashTraceCurveType: number;
  notCheckLandTime: number;
  applyUnitScale: boolean;
  useMeshBillBoard: boolean;
  alphaTest: boolean;
  globalTimeEvents: XMeshEvent[];
  animTimeEvents: XMeshEvent[];
  dieEvents: XMeshEvent[];
}

export interface XMeshPlayerFile {
  name: string;
  /** templets by name (insertion order; a duplicate replaces the earlier one) */
  templets: Map<string, XMeshTemplet>;
  /** m_strLastError when Compile failed */
  error?: string;
}

const zero3 = (): Vec3Range => [[0, 0, 0], [0, 0, 0]];

export function defaultXMeshTemplet(name: string): XMeshTemplet {
  return {
    name, layer: 0, forceLayer: false, lifeType: LifeType.LT_PLAY_COUNT, dieType: LifeType.LT_PLAY_COUNT, useDieEvent: false,
    playCount: [0, 0], lifeTime: [0, 0], diePlayCount: [0, 0], dieLifeTime: [0, 0],
    meshType: MeshType.X_SKIN_MESH, meshName: "", changeTexXET: "", multiTexXET: "", aniXET: "",
    renderType: 0, cartoonTexType: 0, lightPos: zero3(), outLineWide: [0, 0], lightFlowWide: [0, 0],
    zEnable: false, zWriteEnable: false, cullMode: CULL_MODES.D3DCULL_NONE!,
    srcBlend: BLEND_MODES.D3DBLEND_SRCALPHA!, destBlend: BLEND_MODES.D3DBLEND_INVSRCALPHA!,
    drawCount: [1, 1], billboardType: 0, gravity: zero3(), blackHolePosition: zero3(), landPosition: [0, 0],
    setLandHeightOnStart: false, useLand: false, crashLand: false, elasticCoeff: [0.5, 0.5], elasticCoeffX: [0, 0],
    useSlashTrace: false, slashTraceType: 0, slashTraceTextureName: "", slashTraceCurveType: 0, notCheckLandTime: 0,
    applyUnitScale: true, useMeshBillBoard: false, alphaTest: false,
    globalTimeEvents: [], animTimeEvents: [], dieEvents: [],
  };
}

class ParseError extends Error {}

class Reader {
  i = 0;
  constructor(readonly t: XToken[]) {}
  get cur(): XToken { return this.t[this.i] ?? { type: XTok.UnknownToken, value: "" }; }
  type(): XTok { return this.cur.type; }
  /** CXMeshPlayerTokenizer::NextToken: throws only when already at the end */
  next(): void {
    if (this.i >= this.t.length) throw new ParseError("Unexpected end-of-file.");
    this.i++;
  }
  expect(type: XTok, msg: string): void { if (this.cur.type !== type) throw new ParseError(msg); }
  /** NextToken, `=`, NextToken (templet properties and ProcessPropEqualsValue) */
  equals(msg = "Expected equals sign!"): void { this.next(); this.expect(XTok.Equals, msg); this.next(); }

  /** ProcessNumber */
  number(): Range {
    const t = this.cur;
    if (t.type === XTok.KeywordRandom) {
      this.next(); this.expect(XTok.OpenParen, "Expecting opening paren after Random keyword.");
      this.next(); this.expect(XTok.RealNumber, "Expecting first number within Random(...).");
      const lo = atof(this.cur.value);
      this.next(); this.expect(XTok.Comma, "Expecting comma within Random(...).");
      this.next(); this.expect(XTok.RealNumber, "Expecting second number within Random(...).");
      const hi = atof(this.cur.value);
      this.next(); this.expect(XTok.CloseParen, "Missing close paren on Random(...).");
      this.next();
      return [lo, hi];
    }
    if (t.type === XTok.RealNumber) {
      const v = atof(t.value);
      this.next();
      return [v, v];
    }
    throw new ParseError("Expecting either Random(...) or a number value.");
  }
  private components(n: number, kw: XTok, name: string): Range[] {
    if (this.cur.type !== kw) throw new ParseError(`Expecting ${name}(...)!`);
    this.next();
    this.expect(XTok.OpenParen, `Expecting ( after ${name}!`);
    const out: Range[] = [];
    for (let k = 0; k < n; k++) {
      this.next();
      out.push(this.number());
      if (k < n - 1) this.expect(XTok.Comma, kw === XTok.KeywordColor ? "Color components must be seperated by a comma." : "Vector components must be seperated by a comma.");
    }
    this.expect(XTok.CloseParen, "Expecting ) to close vector.");
    this.next();
    return out;
  }
  vector3(): Vec3Range { const c = this.components(3, XTok.KeywordXYZ, "XYZ"); return [[c[0]![0], c[1]![0], c[2]![0]], [c[0]![1], c[1]![1], c[2]![1]]]; }
  vector2(): Vec2Range { const c = this.components(2, XTok.KeywordXY, "XY"); return [[c[0]![0], c[1]![0]], [c[0]![1], c[1]![1]]]; }
  color(): ColorRange { const c = this.components(4, XTok.KeywordColor, "RGBA"); return [[c[0]![0], c[1]![0], c[2]![0], c[3]![0]], [c[0]![1], c[1]![1], c[2]![1], c[3]![1]]]; }
  /** ProcessBool */
  bool(): boolean {
    const v = this.cur.value;
    if (v !== "TRUE" && v !== "FALSE") throw new ParseError("Invalid bool!");
    this.next();
    return v === "TRUE";
  }
  /** ProcessString: any token, quotes removed */
  string(): string { const s = removeQuotes(this.cur.value); this.next(); return s; }
  /** ProcessRenderType */
  renderType(): number {
    const v = this.cur.value;
    const name = v.startsWith("RT_") ? v.slice(3) : "";
    if (!RENDER_TYPE_NAMES.has(name)) throw new ParseError("Invalid RenderType!");
    this.next();
    return XRENDER_TYPES.indexOf(name as (typeof XRENDER_TYPES)[number]);
  }
  /** look a value up in a name table (Process{LifeType,MeshType,CullMode,...}) */
  pick(table: Record<string, number>, msg: string): number {
    const m = table[this.cur.value];
    if (m === undefined) throw new ParseError(msg);
    this.next();
    return m;
  }
}

/** CKTDGXMeshPlayer::Compile. `into` accumulates templets across files (OpenScriptFile on one player). */
export function compileXMeshPlayerScript(src: Uint8Array, into?: Map<string, XMeshTemplet>): XMeshPlayerFile {
  const templets = into ?? new Map<string, XMeshTemplet>();
  const file: XMeshPlayerFile = { name: "", templets };
  const r = new Reader(tokenizeXMesh(src));
  try {
    if (r.t.length < 2) throw new ParseError("This script is too small to be valid.");
    r.expect(XTok.KeywordXMeshPlayer, "First word must be XMeshPlayer");
    r.next(); r.expect(XTok.Quote, "Must name XMeshPlayer");
    file.name = removeQuotes(r.cur.value);
    r.next(); r.expect(XTok.RealNumber, "Must have version number");
    r.next(); r.expect(XTok.OpenBrace, "Missing opening brace for XMeshPlayer block");
    // ProcessXMeshPlayerBlock
    r.next();
    while (r.cur.type !== XTok.CloseBrace) {
      if (r.cur.type !== XTok.KeywordTemplet) throw new ParseError(`Unexpected "${r.cur.value}" in XMeshPlayer Block!`);
      templetBlock(r, templets);
    }
    r.next();
  } catch (e) {
    if (!(e instanceof ParseError)) throw e;
    file.error = e.message;
  }
  return file;
}

const LIFE_TYPES: Record<string, number> = { LT_PLAY_COUNT: 0, LT_TIME: 1, LT_MANUAL: 2 };
const MESH_TYPES: Record<string, number> = { X_MESH: 0, X_SKIN_MESH: 1 };
const CARTOON_TEX_TYPES: Record<string, number> = { CTT_NORMAL: 0, CTT_RED: 1 };
const BILLBOARD_TYPES: Record<string, number> = { BT_ALL: 1, BT_NONE: 0, BT_X: 2, BT_Y: 3, BT_Z: 4 };

/** CKTDGXMeshPlayer::ProcessTempletBlock */
function templetBlock(r: Reader, templets: Map<string, XMeshTemplet>): void {
  r.next();
  r.expect(XTok.Quote, "Must name Templet block!");
  const t = defaultXMeshTemplet(removeQuotes(r.cur.value));
  templets.delete(t.name); // m_TempletMap[name] = &templet replaces (re-inserted last here)
  templets.set(t.name, t);
  r.next();
  r.expect(XTok.OpenBrace, "Expected opening brace for Templet block!");
  r.next();
  let events = false;
  const noLate = () => { if (events) throw new ParseError("Cannot specify any sequence properties after specifying events."); };
  while (r.cur.type !== XTok.CloseBrace) {
    const saved = r.cur;
    const k = saved.value;
    switch (saved.type) {
      case XTok.SeqLifeTypeProp: {
        noLate(); r.equals();
        const v = r.pick(LIFE_TYPES, "Invalid LifeType!");
        if (k === "LIFETYPE") t.lifeType = v; else t.dieType = v;
        break;
      }
      case XTok.SeqMeshTypeProp: noLate(); r.equals(); t.meshType = r.pick(MESH_TYPES, "Invalid MeshType!"); break;
      case XTok.SeqRenderTypeProp: noLate(); r.equals(); t.renderType = r.renderType(); break;
      case XTok.SeqCartoonTexTypeProp: noLate(); r.equals(); t.cartoonTexType = r.pick(CARTOON_TEX_TYPES, "Invalid cartoonTexType!"); break;
      case XTok.SeqCullModeProp: noLate(); r.equals(); t.cullMode = r.pick(CULL_MODES, "Invalid cullMode!"); break;
      case XTok.SeqNumericProp: {
        noLate(); r.equals();
        const n = r.number();
        const int: Range = [Math.trunc(n[0]), Math.trunc(n[1])];
        switch (k) {
          case "PLAYCOUNT": t.playCount = int; break;
          case "LIFETIME": t.lifeTime = n; break;
          case "DIEPLAYCOUNT": t.diePlayCount = int; break;
          case "DIELIFETIME": t.dieLifeTime = n; break;
          case "OUTLINEWIDE": t.outLineWide = n; break;
          case "LIGHTFLOWWIDE": t.lightFlowWide = n; break;
          case "DRAWCOUNT": t.drawCount = int; break;
          case "LANDPOS": t.landPosition = n; break;
          case "LAYER": t.layer = int[1]; break;
          case "ELASTICCOEFF": t.elasticCoeff = n; break;
          case "ELASTICCOEFF_X": t.elasticCoeffX = n; break;
          case "SLASH_TRACE_TYPE": t.slashTraceType = int[1]; break;
          case "SLASH_TRACE_CURVE_TYPE": t.slashTraceCurveType = int[1]; break;
          case "NOT_CHECK_LAND_TIME": t.notCheckLandTime = n[1]; break;
        }
        break;
      }
      case XTok.SeqVector3Prop: {
        noLate(); r.equals();
        const v = r.vector3();
        if (k === "LIGHTPOS") t.lightPos = v;
        else if (k === "GRAVITY") t.gravity = v;
        else t.blackHolePosition = v;
        break;
      }
      case XTok.SeqAlphaBlendModeProp: {
        noLate(); r.equals();
        r.expect(XTok.AlphaBlendMode, "Expecting alpha blend mode (D3DBLEND_ZERO, D3DBLEND_ONE, etc.).");
        const m = r.pick(BLEND_MODES, "Invalid alpha blending mode!");
        if (k === "SOURCEBLENDMODE") t.srcBlend = m; else t.destBlend = m;
        break;
      }
      case XTok.SeqBillboardTypeProp: noLate(); r.equals(); t.billboardType = r.pick(BILLBOARD_TYPES, "Invalid billboard type!"); break;
      case XTok.SeqBoolProp: {
        noLate(); r.equals();
        const b = r.bool();
        switch (k) {
          case "USEDIEEVENT": t.useDieEvent = b; break;
          case "ZENABLE": t.zEnable = b; break;
          case "ZWRITEENABLE": t.zWriteEnable = b; break;
          case "USELAND": t.useLand = b; break;
          case "SET_LAND_HEIGHT_ON_START": t.setLandHeightOnStart = b; break;
          case "FORCELAYER": t.forceLayer = b; break;
          case "USESLASHTRACE": t.useSlashTrace = b; break;
          case "CRASHLAND": t.crashLand = b; break;
          case "APPLYUNITSCALE": t.applyUnitScale = b; break;
          case "USEMESHBILLBOARD": t.useMeshBillBoard = b; break;
          case "ALPHATEST": t.alphaTest = b; break;
        }
        break;
      }
      case XTok.SeqStringProp: {
        noLate(); r.equals();
        const s = r.string();
        switch (k) {
          case "MESHNAME": t.meshName = s; break;
          case "CHANGETEXXET": t.changeTexXET = s; break;
          case "MULTITEXXET": t.multiTexXET = s; break;
          case "ANIPACKAGE": t.aniXET = s; break;
          case "SLASH_TRACE_TEXTURE": t.slashTraceTextureName = s; break;
        }
        break;
      }
      case XTok.KeywordGlobal: case XTok.KeywordDie: case XTok.KeywordAnim: {
        events = true;
        const area = saved.type;
        r.next();
        const { fade, final, time } = processTime(r);
        const p = r.cur;
        if (![XTok.MeshNumericProp, XTok.MeshVector3Prop, XTok.MeshVector2Prop, XTok.MeshColorProp, XTok.MeshBoolProp,
          XTok.MeshStringProp, XTok.MeshRenderTypeProp].includes(p.type)) {
          throw new ParseError("Expecting meshPlayer property after time specifier!");
        }
        const ev = parseEvent(r, p.value, fade, final, time);
        (area === XTok.KeywordGlobal ? t.globalTimeEvents : area === XTok.KeywordDie ? t.dieEvents : t.animTimeEvents).push(ev);
        break;
      }
      default:
        throw new ParseError(`Unexpected "${k}" in Sequence Block!`);
    }
  }
  r.next();
}

/** events whose FadeAllowed() returns true */
export const XMESH_FADE_ALLOWED = ["COLOR", "OUTLINECOLOR", "POSITION", "SIZE", "VELOCITY", "TEX0UV", "TEX1UV", "TEX2UV",
  "ROTATE", "DIRSPEED", "CRASH", "LIGHTFLOWIMPACT", "LIGHTFLOWPOINT"];
const EVENT_NAMES = new Set(["ANINAME", "ANISPEED", "SLASHTRACE", "COLOR", "OUTLINECOLOR", "SIZE", "POSITION", "VELOCITY",
  "TEX0UV", "TEX1UV", "TEX2UV", "ROTATE", "DIRSPEED", "BLACKHOLETIME", "CRASH", "RESETCRASH", "LIGHTFLOWIMPACT",
  "LIGHTFLOWPOINT", "SOUND", "RENDER_TYPE"]);

/** EventFactory + CXMeshEvent_*::ProcessTokenStream */
function parseEvent(r: Reader, name: string, fade: boolean, final: boolean, time: Range): XMeshEvent {
  if (!EVENT_NAMES.has(name)) throw new ParseError("Unknown event type, or there was an error creating this event.");
  if (fade && !XMESH_FADE_ALLOWED.includes(name)) throw new ParseError("Fading is not supported on this event.");
  const ev: XMeshEvent = { name, fade, final, time, value: 0 };
  const numberEq = "Expecting = after property.";
  switch (name) {
    case "ANINAME": {
      r.equals();
      ev.value = r.string();
      if (r.type() !== XTok.Comma) throw new ParseError("Expected comma sign!");
      r.next();
      const pt = r.cur.value;
      if (pt !== "XAP_LOOP" && pt !== "XAP_ONE" && pt !== "XAP_ONE_WAIT") throw new ParseError("Invalid AniName!");
      ev.playType = pt;
      r.next();
      break;
    }
    case "SOUND": r.equals(); ev.value = r.string(); break;
    case "SLASHTRACE": r.equals(); ev.value = r.bool(); break;
    case "RENDER_TYPE": r.equals(); ev.value = r.renderType(); break;
    case "COLOR": case "OUTLINECOLOR": r.equals(numberEq); ev.value = r.color(); break;
    case "TEX0UV": case "TEX1UV": case "TEX2UV": r.equals(numberEq); ev.value = r.vector2(); break;
    case "SIZE": case "POSITION": case "VELOCITY": case "ROTATE": case "CRASH": case "LIGHTFLOWPOINT":
      r.equals(numberEq); ev.value = r.vector3(); break;
    default: r.equals(numberEq); ev.value = r.number(); break; // ANISPEED DIRSPEED BLACKHOLETIME RESETCRASH LIGHTFLOWIMPACT
  }
  return ev;
}

/** CXMeshPlayerTokenizer::ProcessTime with InitialTime = 0 */
function processTime(r: Reader): { fade: boolean; final: boolean; time: Range } {
  let fade = false;
  if (r.cur.type === XTok.KeywordFade) {
    r.next();
    if (r.type() !== XTok.KeywordSo) throw new ParseError("Expecting \"so\" after \"fade\".");
    fade = true;
    r.next();
  }
  switch (r.cur.type) {
    case XTok.KeywordFrom: {
      r.next();
      const a = r.number();
      if (r.type() !== XTok.KeywordTo) throw new ParseError("Expecting \"To\" after \"From\".");
      r.next();
      const b = r.number();
      return { fade, final: false, time: [a[0], b[1]] };
    }
    case XTok.KeywordAt:
      r.next();
      return { fade, final: false, time: r.number() };
    case XTok.KeywordInitial:
      if (fade) throw new ParseError("Cannot use \"fade so\" modifier on \"initial\" times.");
      r.next();
      return { fade, final: false, time: [0, 0] };
    case XTok.KeywordFinal:
      r.next();
      return { fade, final: true, time: [0, 0] };
    default:
      throw new ParseError("Expected time specifier: \"[fade so] at\", \"initial\", or \"[fade so] final\"");
  }
}
