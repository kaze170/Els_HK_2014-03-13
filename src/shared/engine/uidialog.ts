/**
 * The KTDGUI dialog subset the in-game gauges use (KTDXLIB/KTDGUIDialog.cpp, KTDGUIControl.cpp,
 * KTDGUIStatic.cpp): a CKTDGUIDialog built by its DLG_*.lua script (`g_pUIDialog:CreateStatic()`,
 * `CreatePicture()`, `pic:SetTex( file, key )`, `pic:SetPoint{ LEFT_TOP = ... }`, ...), its statics'
 * pictures (UITextureData: a .TET atlas piece of a texture, UIPointData: four corners in the
 * 1024 x 768 UI space) and the CPictureData calls CX2GageUI makes (SetSizeX / SetSizeY, SetShow,
 * SetFlicker, the gauge UV crops).
 *
 * `loadDialog` runs the script on a LuaHost with the bindings implemented and returns plain data
 * (`DialogData`, JSON-safe: the server sends it to the viewer); `UIDialog` wraps that data with the
 * control / picture methods (they mutate it in place); `dialogQuads` turns a dialog into the
 * vertices CKTDGUIStatic::OnFrameRender / UpdateVertex draw (render/ui.ts uploads them).
 *
 * Not ported: buttons' over / down states and mouse messages (a button draws its normal picture),
 * edges, twinkle / vibrate / fade, movies, the dialog Move queue, strings' drawing (their data is
 * kept: the viewer can draw it over the canvas).
 */
import { EngineObject, objectVec, type LuaHost } from "./luahost.ts";
import { LuaTable, type LuaValue } from "../lua/index.ts";
import type { TexUV, Vec2 } from "../formats/tet.ts";

export type { Vec2 } from "../formats/tet.ts";
export type RGBA = [number, number, number, number];

/** CKTDGUIControl::VERTEX_POSITION order: VP_LEFT_TOP, VP_RIGHT_TOP, VP_LEFT_BOTTOM, VP_RIGHT_BOTTOM */
export type Corners = [Vec2, Vec2, Vec2, Vec2];

/** CKTDGUIControl::UITextureData */
export interface UITextureData {
  file: string;
  key: string;
  /** the atlas piece in texels (uvOrgTexture); `uv` is it over the texture size (SetTextureUV) */
  uvOrg: Corners;
  uv: Corners;
  texSize: Vec2;
}

/** CKTDGUIControl::UIPointData */
export interface UIPointData {
  leftTop: Vec2; rightTop: Vec2; leftBottom: Vec2; rightBottom: Vec2;
  color: RGBA;
  useTextureSize: boolean;
  addSize: Vec2;
  changeTime: number;
  drawCount: number;
  /** D3DBLEND (default SRCALPHA / INVSRCALPHA) */
  srcBlend: number;
  destBlend: number;
}

/** CKTDGUIControl::CPictureData */
export interface UIPictureData {
  tex?: UITextureData;
  point?: UIPointData;
  pos: Vec2; size: Vec2; originalPos: Vec2; originalSize: Vec2;
  show: boolean;
  /** SetFlicker (NEW_SKILL_TREE): alpha between min and max over `time` up and down */
  flicker?: { time: number; maxAlpha: number; minAlpha: number; remain: number; gain: boolean; loop: boolean };
}

/** CKTDGUIControl::UIStringData (drawn by the client's text overlay) */
export interface UIStringData {
  msg: string; pos: Vec2; fontIndex: number; fontStyle: number; sortFlag: number; color: RGBA; outlineColor: RGBA;
  /** USE_UK_FONT (default true): GetUKFont( fontIndex ), else the font mapped by MapUIFontToUKFont */
  useUkFont?: boolean;
}

/**
 * CKTDGUISlot (NEW_SKILL_TREE_UI): the item texture drawn over the normal point (whose corners
 * are fixed when SetPoint runs: LEFT_TOP + the item texture's size then + ADD_SIZE), the mouse-over
 * texture / point (kept; no mouse here), and the additional pictures by key (AddPicture( key ),
 * drawn in key order after the item).
 */
export interface UISlotData {
  itemTex?: UITextureData;
  point?: UIPointData;
  mouseOverTex?: UITextureData;
  mouseOverPoint?: UIPointData;
  enable: boolean;
  pictures: (UIPictureData | undefined)[];
}

export interface UIControlData {
  /** CKTDGUIStatic / CKTDGUIButton / another control class (kept by name only) */
  cls: string;
  name: string;
  show: boolean;
  offsetPos: Vec2;
  color: RGBA;
  /** a static's pictures; a button's normal picture */
  pictures: UIPictureData[];
  strings: UIStringData[];
  /** a CKTDGUISlot's own data */
  slot?: UISlotData;
}

/** a texture's size and the atlas pieces the dialog uses (GetTexUV keys, upper case) */
export interface UIAtlasData { width: number; height: number; uvs: Record<string, TexUV> }

export interface DialogData {
  name: string;
  scripts: string[];
  pos: Vec2; size: Vec2;
  layer: number; front: boolean; modal: boolean;
  show: boolean;
  color: RGBA;
  controls: UIControlData[];
  /** by upper-case texture file name */
  atlas: Record<string, UIAtlasData>;
}

/** what the loader needs of a texture: its size and its .TET pieces (OpenTexture + GetTexUV) */
export interface UITextureInfo { width: number; height: number; uv(key: string): TexUV | undefined }
export type UITextureResolver = (file: string) => UITextureInfo | undefined;

const v2 = (x = 0, y = 0): Vec2 => ({ x, y });
/** CKTDGUISlot::SetItemTex's fallback texture */
export const SLOT_NO_IMAGE = "HQ_Shop_Ui_Noimage.dds";
const WHITE = (): RGBA => [1, 1, 1, 1];
const D3DBLEND_SRCALPHA = 5, D3DBLEND_INVSRCALPHA = 6;

function newPicture(): UIPictureData {
  return { pos: v2(), size: v2(), originalPos: v2(), originalSize: v2(), show: true };
}

export function emptyDialog(name = ""): DialogData {
  return { name, scripts: [], pos: v2(), size: v2(), layer: 0, front: false, modal: false, show: true, color: WHITE(), controls: [], atlas: {} };
}

// ---------------------------------------------------------------------------
// UITextureData / UIPointData helpers

/** UITextureData::SetTextureUV */
function setTextureUV(t: UITextureData, atlas: UIAtlasData | undefined): void {
  if (!atlas) return;
  t.uv = t.uvOrg.map((p) => v2(p.x / atlas.width, p.y / atlas.height)) as Corners;
}

/** UIPointData::SetAutoPointByTextureSize (RESIZE_TEXTURE is off) */
function setAutoPointByTextureSize(p: UIPointData, tex: UITextureData | undefined, hasTexture: boolean): boolean {
  if (!p.useTextureSize || !tex || !hasTexture) return false;
  const w = tex.texSize.x, h = tex.texSize.y;
  p.rightTop = v2(p.leftTop.x + w + p.addSize.x, p.leftTop.y);
  p.leftBottom = v2(p.leftTop.x, p.leftTop.y + h + p.addSize.y);
  p.rightBottom = v2(p.leftTop.x + w + p.addSize.x, p.leftTop.y + h + p.addSize.y);
  return true;
}

/**
 * CKTDGUIControl::SetTexureData_ over the dialog's atlas: the piece `key` of `file` (its TET UV
 * when known), undefined when the texture is not in the atlas (OpenTexture failed).
 */
export function atlasTexData(atlas: Record<string, UIAtlasData>, file: string, key: string): UITextureData | undefined {
  const a = atlas[file.toUpperCase()];
  if (!a) return undefined;
  const z = (): Corners => [v2(), v2(), v2(), v2()];
  const t: UITextureData = { file, key, uvOrg: z(), uv: z(), texSize: v2() };
  const uv = a.uvs[key.toUpperCase()];
  if (uv) {
    t.uvOrg = [v2(uv.leftTop.x, uv.leftTop.y), v2(uv.rightTop.x, uv.rightTop.y), v2(uv.leftBottom.x, uv.leftBottom.y), v2(uv.rightBottom.x, uv.rightBottom.y)];
    t.texSize = v2(uv.rectSize.x, uv.rectSize.y);
    setTextureUV(t, a);
  }
  return t;
}

/** CPictureData::SetTex( file ) / CKTDGUISlot::SetItemTex( file ): the whole texture */
export function atlasTexWhole(atlas: Record<string, UIAtlasData>, file: string): UITextureData | undefined {
  const a = atlas[file.toUpperCase()];
  if (!a) return undefined;
  const t: UITextureData = { file, key: "", uvOrg: [v2(0, 0), v2(a.width, 0), v2(0, a.height), v2(a.width, a.height)], uv: [v2(), v2(), v2(), v2()], texSize: v2(a.width, a.height) };
  setTextureUV(t, a);
  return t;
}

const copyPoint = (p: UIPointData): UIPointData => ({
  ...p, leftTop: v2(p.leftTop.x, p.leftTop.y), rightTop: v2(p.rightTop.x, p.rightTop.y), leftBottom: v2(p.leftBottom.x, p.leftBottom.y),
  rightBottom: v2(p.rightBottom.x, p.rightBottom.y), color: [...p.color] as RGBA, addSize: v2(p.addSize.x, p.addSize.y),
});

/** CPictureData::SetPoint( point ): the point's texture is the picture's; pos / size (and the originals) from its corners */
function pictureSetPoint(pic: UIPictureData, p: UIPointData): void {
  pic.point = p;
  setAutoPointByTextureSize(p, pic.tex, !!pic.tex);
  pic.pos = v2(p.leftTop.x, p.leftTop.y);
  pic.size = v2(p.rightTop.x - p.leftTop.x, p.rightBottom.y - p.leftTop.y);
  pic.originalPos = v2(pic.pos.x, pic.pos.y);
  pic.originalSize = v2(pic.size.x, pic.size.y);
}

// ---------------------------------------------------------------------------
// the runtime wrappers

/** CKTDGUIControl::CPictureData over its data */
export class UIPicture {
  constructor(readonly d: UIPictureData, readonly dialog: UIDialog) {}
  get show(): boolean { return this.d.show; }
  setShow(b: boolean): void { this.d.show = b; }
  /** SetColor: the point's colour */
  setColor(c: RGBA): void { if (this.d.point) this.d.point.color = [...c] as RGBA; }
  /** SetPos: the corners from the new position and the size */
  setPos(p: Vec2): void {
    const d = this.d;
    d.pos = v2(p.x, p.y);
    const q = d.point;
    if (!q) return;
    q.leftTop = v2(d.pos.x, d.pos.y);
    q.rightTop = v2(d.pos.x + d.size.x, d.pos.y);
    q.leftBottom = v2(d.pos.x, d.pos.y + d.size.y);
    q.rightBottom = v2(d.pos.x + d.size.x, d.pos.y + d.size.y);
  }
  /** SetTex( file, key ) (false when the texture does not open) / SetTex( file ) with no key */
  setTex(file: string, key?: string): boolean {
    const t = key === undefined ? atlasTexWhole(this.dialog.data.atlas, file) : atlasTexData(this.dialog.data.atlas, file, key);
    this.d.tex = t;
    return !!t;
  }
  getPos(): Vec2 { return this.d.pos; }
  getSize(): Vec2 { return this.d.size; }
  getOriginalSize(): Vec2 { return this.d.originalSize; }
  /** GetTexUV on the picture's texture (pTexture->pTexture->GetTexUV) */
  texUV(key: string): TexUV | undefined {
    const t = this.d.tex;
    return t ? this.dialog.data.atlas[t.file.toUpperCase()]?.uvs[key.toUpperCase()] : undefined;
  }
  hasTexture(): boolean { return !!this.d.tex && !!this.dialog.data.atlas[this.d.tex.file.toUpperCase()]; }
  /** pTexture->uvOrgTexture = corners; SetTextureUV() */
  setUVOrg(c: Corners): void {
    const t = this.d.tex;
    if (!t) return;
    t.uvOrg = c.map((p) => v2(p.x, p.y)) as Corners;
    setTextureUV(t, this.dialog.data.atlas[t.file.toUpperCase()]);
  }
  /** SetSize: the point's corners from leftTop + size */
  setSize(size: Vec2): void {
    this.d.size = v2(size.x, size.y);
    const p = this.d.point;
    if (!p) return;
    p.rightTop = v2(p.leftTop.x + size.x, p.leftTop.y);
    p.leftBottom = v2(p.leftTop.x, p.leftTop.y + size.y);
    p.rightBottom = v2(p.leftTop.x + size.x, p.leftTop.y + size.y);
  }
  setSizeX(x: number): void { this.setSize(v2(x, this.d.size.y)); }
  /** SetSizeY( y, isInverse ): inverse keeps the bottom edge; the other branch keeps CKTDGUIControl's zero-width rightBottom */
  setSizeY(y: number, inverse = false): void {
    this.d.size = v2(this.d.size.x, y);
    const p = this.d.point;
    if (!p) return;
    const s = this.d.size;
    if (inverse) {
      p.rightBottom = v2(p.leftBottom.x + s.x, p.leftBottom.y);
      p.leftTop = v2(p.leftBottom.x, p.leftBottom.y - s.y);
      p.rightTop = v2(p.leftBottom.x + s.x, p.leftBottom.y - s.y);
    } else {
      p.rightTop = v2(p.leftTop.x + s.x, p.leftTop.y);
      p.leftBottom = v2(p.leftTop.x, p.leftTop.y + s.y);
      p.rightBottom = v2(p.leftBottom.x, p.leftTop.y + s.y);
    }
  }
  /** SetFlicker( fTime, MaxAlpha, MinAlpha, bLoop ) */
  setFlicker(time: number, maxAlpha: number, minAlpha: number, loop = true): void {
    if (!this.d.point || time === 0) return;
    this.d.flicker = { time, maxAlpha, minAlpha, remain: 0, gain: true, loop };
  }
  /** CPictureData::OnFrameMove's flicker part */
  frameMove(dt: number): void {
    const f = this.d.flicker;
    if (!f) return;
    if (f.gain) {
      f.remain += dt;
      if (f.remain > f.time) f.gain = false;
    } else {
      f.remain -= dt;
      if (f.remain < 0) {
        if (f.loop) f.gain = true;
        else this.d.flicker = undefined;
      }
    }
    if (this.d.point) this.d.point.color[3] = (f.maxAlpha - f.minAlpha) * f.remain / f.time + f.minAlpha;
  }
}

export class UIControl {
  readonly pictures: UIPicture[];
  constructor(readonly d: UIControlData, readonly dialog: UIDialog) {
    this.pictures = d.pictures.map((p) => new UIPicture(p, dialog));
  }
  /** SetColor (the control colour: pictures and strings multiply by it) */
  setColor(c: RGBA): void { this.d.color = [...c] as RGBA; }
  /** CKTDGUIButton::SetShowEnable( show, enable ) (no input here: the show part) */
  setShowEnable(show: boolean, _enable: boolean): void { this.d.show = show; }

  // CKTDGUISlot
  /** CKTDGUISlot::SetItemTex( file, key ): a texture that does not open becomes HQ_Shop_Ui_Noimage.dds */
  setItemTex(file: string, key?: string): void {
    const s = this.d.slot;
    if (!s) return;
    const atlas = this.dialog.data.atlas;
    s.itemTex = (key === undefined ? atlasTexWhole(atlas, file) : atlasTexData(atlas, file, key))
      ?? (file !== SLOT_NO_IMAGE ? atlasTexWhole(atlas, SLOT_NO_IMAGE) : undefined);
  }
  /** GetNowPoint (the normal point: no mouse-over / drag states here) */
  getNowPoint(): UIPointData | undefined { return this.d.slot?.point; }
  get enable(): boolean { return this.d.slot?.enable ?? true; }
  setEnable(b: boolean): void { if (this.d.slot) this.d.slot.enable = b; }
  /** CKTDGUISlot::GetPicture( key ) */
  getSlotPicture(key: number): UIPicture | undefined {
    const p = this.d.slot?.pictures[key];
    return p ? new UIPicture(p, this.dialog) : undefined;
  }
  /**
   * new CPictureData; SetPoint( new UIPointData( GetNowPoint() ) ); AddPicture( key ): the copied
   * point keeps the slot's corners (the picture has no texture yet, so no auto size).
   */
  addSlotPicture(key: number): UIPicture | undefined {
    const s = this.d.slot, now = s?.point;
    if (!s || !now) return undefined;
    const pic = newPicture();
    pictureSetPoint(pic, copyPoint(now));
    s.pictures[key] = pic;
    return new UIPicture(pic, this.dialog);
  }
  get name(): string { return this.d.name; }
  get show(): boolean { return this.d.show; }
  setShow(b: boolean): void { this.d.show = b; }
  setOffsetPos(p: Vec2): void { this.d.offsetPos = v2(p.x, p.y); }
  getPicture(i: number): UIPicture | undefined { return this.pictures[i]; }
  get pictureNum(): number { return this.pictures.length; }
  /** CKTDGUIStatic::RemovePictureByIndex */
  removePictureByIndex(i: number): void {
    if (i < 0 || i >= this.pictures.length) return;
    this.pictures.splice(i, 1);
    this.d.pictures.splice(i, 1);
  }
  getString(i: number): UIStringData | undefined { return this.d.strings[i]; }
  /** SetString( index, msg ) */
  setString(i: number, msg: string): void { const s = this.d.strings[i]; if (s) s.msg = msg; }
}

/** CKTDGUIDialog over DialogData */
export class UIDialog {
  readonly controls: UIControl[];
  constructor(readonly data: DialogData) {
    this.controls = data.controls.map((c) => new UIControl(c, this));
  }
  get show(): boolean { return this.data.show; }
  setShow(b: boolean): void { this.data.show = b; }
  /** GetControl( name ): the first control with the name */
  getControl(name: string): UIControl | undefined { return this.controls.find((c) => c.name === name); }
  /** the statics' OnFrameMove (pictures' flicker) */
  frameMove(dt: number): void {
    if (!this.data.show) return;
    for (const c of this.controls) {
      if (!c.show) continue;
      for (const p of c.pictures) p.frameMove(dt);
      for (const p of c.d.slot?.pictures ?? []) if (p?.show) new UIPicture(p, this).frameMove(dt);
    }
  }
}

// ---------------------------------------------------------------------------
// loading: the DLG script on a LuaHost

function vecOf(v: LuaValue | undefined, n: 2 | 4): number[] | undefined {
  if (v === undefined || v === null) return undefined;
  try { return objectVec((v as { data?: unknown }).data ?? v, n); } catch { return undefined; }
}

/** a lua_tinker::table field as a D3DXVECTOR2 (missing: the default) */
function tv2(t: LuaTable | undefined, k: string, def = v2()): Vec2 {
  const a = t ? vecOf(t.getStr(k), 2) : undefined;
  return a ? v2(a[0]!, a[1]!) : v2(def.x, def.y);
}
function tcolor(t: LuaTable | undefined, k: string): RGBA {
  const a = t ? vecOf(t.getStr(k), 4) : undefined;
  return a ? [a[0]!, a[1]!, a[2]!, a[3]!] : WHITE();
}
function tnum(t: LuaTable | undefined, k: string, def: number): number {
  const v = t?.getStr(k);
  return typeof v === "number" ? v : typeof v === "boolean" ? (v ? 1 : 0) : def;
}
function tbool(t: LuaTable | undefined, k: string, def: boolean): boolean {
  const v = t?.getStr(k);
  return typeof v === "boolean" ? v : typeof v === "number" ? v !== 0 : def;
}
function tstr(t: LuaTable | undefined, k: string, def = ""): string {
  const v = t?.getStr(k);
  return typeof v === "string" ? v : def;
}

/** CKTDGUIControl::SetPointData_: the table left on the stack */
function pointFromTable(t: LuaTable | undefined): UIPointData {
  const p: UIPointData = {
    leftTop: tv2(t, "LEFT_TOP"), rightTop: v2(), leftBottom: v2(), rightBottom: v2(),
    color: tcolor(t, "COLOR"),
    useTextureSize: tbool(t, "USE_TEXTURE_SIZE", true),
    addSize: v2(tnum(t, "ADD_SIZE_X", 0), tnum(t, "ADD_SIZE_Y", 0)),
    changeTime: tnum(t, "CHANGE_TIME", 0),
    drawCount: tnum(t, "DRAW_COUNT", 1),
    srcBlend: tnum(t, "SRC_BLEND", D3DBLEND_SRCALPHA),
    destBlend: tnum(t, "DEST_BLEND", D3DBLEND_INVSRCALPHA),
  };
  if (!p.useTextureSize) {
    if (tbool(t, "IS_RECT", true)) {
      p.rightBottom = tv2(t, "RIGHT_BOTTOM");
      p.rightTop = v2(p.rightBottom.x, p.leftTop.y);
      p.leftBottom = v2(p.leftTop.x, p.rightBottom.y);
    } else {
      p.rightTop = tv2(t, "RIGHT_TOP");
      p.leftBottom = tv2(t, "LEFT_BOTTOM");
      p.rightBottom = tv2(t, "RIGHT_BOTTOM");
    }
  }
  return p;
}

interface Ctl { ctl: UIControlData }
interface Pic { pic: UIPictureData }

/**
 * Run DLG scripts (CKTDGUIDialog( NULL, file ) then OpenScriptFile for the others) into one dialog.
 * The bindings are implemented on `host` (once per host); textures resolve through `textures`.
 */
export function loadDialog(host: LuaHost, scripts: string[], textures: UITextureResolver, into = emptyDialog()): { dialog: DialogData; errors: string[] } {
  const d = into;
  const errors: string[] = [];
  const atlasOf = (file: string): UIAtlasData | undefined => {
    const k = file.toUpperCase();
    if (k in d.atlas) return d.atlas[k];
    const info = textures(file);
    if (!info) return undefined;
    return (d.atlas[k] = { width: info.width, height: info.height, uvs: {} });
  };
  const texData = (file: string, key: string): UITextureData | undefined => {
    if (!atlasOf(file)) return undefined;
    addAtlasPiece(d, textures, file, key);
    return atlasTexData(d.atlas, file, key);
  };
  const texWhole = (file: string): UITextureData | undefined => (atlasOf(file) ? atlasTexWhole(d.atlas, file) : undefined);
  const pictureSetTex = (pic: UIPictureData, t: UITextureData | undefined) => { pic.tex = t; };
  const newControl = (cls: string): EngineObject => new EngineObject(cls, {
    ctl: { cls, name: "", show: true, offsetPos: v2(), color: WHITE(), pictures: [], strings: [], ...(cls === "CKTDGUISlot" ? { slot: { enable: true, pictures: [] } } : {}) } satisfies UIControlData,
  });
  const ctl = (o: EngineObject) => (o.impl as Ctl).ctl;
  const pic = (o: EngineObject) => (o.impl as Pic).pic;
  const tableArg = (raw: LuaValue[], i = 0) => (raw[i] instanceof LuaTable ? (raw[i] as LuaTable) : undefined);

  host.implement("CKTDGUIDialog", {
    SetName: (_s, [n]) => { d.name = String(n ?? ""); },
    SetPos: (_s, [x, y]) => { d.pos = v2(Number(x), Number(y)); },
    SetSize: (_s, [x, y]) => { d.size = v2(Number(x), Number(y)); },
    SetModal: (_s, [b]) => { d.modal = !!b; },
    SetFront: (_s, [b]) => { d.front = !!b; },
    SetLayer: (_s, [l]) => { d.layer = Number(l); },
    SetColor: (_s, _a, raw) => { const c = vecOf(raw[0], 4); if (c) d.color = [c[0]!, c[1]!, c[2]!, c[3]!]; },
    CreateStatic: () => newControl("CKTDGUIStatic"),
    CreateButton: () => newControl("CKTDGUIButton"),
    CreateSlot: () => newControl("CKTDGUISlot"),
    CreatePicture: () => new EngineObject("CKTDGUIControl::CPictureData", { pic: newPicture() } satisfies Pic),
    AddControl: (_s, [c]) => { if (c instanceof EngineObject && (c.impl as Ctl).ctl) d.controls.push(ctl(c)); },
  });
  host.implement("CKTDGUIControl", {
    SetName: (s, [n]) => { const c = (s.impl as Ctl).ctl; if (c) c.name = String(n ?? ""); },
    SetShow: (s, [b]) => { const c = (s.impl as Ctl).ctl; if (c) c.show = !!b; },
    SetOffsetPos: (s, [x, y]) => { const c = (s.impl as Ctl).ctl; if (c) c.offsetPos = v2(Number(x), Number(y)); },
    SetColor: (s, _a, raw) => { const c = (s.impl as Ctl).ctl, k = vecOf(raw[0], 4); if (c && k) c.color = [k[0]!, k[1]!, k[2]!, k[3]!]; },
  });
  host.implement("CKTDGUIStatic", {
    AddPicture: (s, [p]) => { if (p instanceof EngineObject && (p.impl as Pic).pic) ctl(s).pictures.push(pic(p)); },
    AddString: (s, _a, raw) => {
      const t = tableArg(raw);
      ctl(s).strings.push({
        msg: tstr(t, "MSG"), pos: tv2(t, "POS"), fontIndex: tnum(t, "FONT_INDEX", 0), fontStyle: tnum(t, "FONT_STYLE", 0),
        sortFlag: tnum(t, "SORT_FLAG", 0), color: tcolor(t, "COLOR"), outlineColor: tcolor(t, "OUTLINE_COLOR"),
        useUkFont: tbool(t, "USE_UK_FONT", true),
      });
    },
  });
  host.implement("CKTDGUIControl::CPictureData", {
    SetTex: (s, [f, k]) => pictureSetTex(pic(s), texData(String(f ?? ""), String(k ?? ""))),
    SetTex2: (s, [f]) => pictureSetTex(pic(s), texWhole(String(f ?? ""))),
    SetPoint: (s, _a, raw) => pictureSetPoint(pic(s), pointFromTable(tableArg(raw))),
    SetShow: (s, [b]) => { pic(s).show = !!b; },
    SetPos: (s, _a, raw) => {
      const p = pic(s), a = vecOf(raw[0], 2);
      if (!a) return;
      p.pos = v2(a[0]!, a[1]!);
      const q = p.point;
      if (q) {
        q.leftTop = v2(p.pos.x, p.pos.y);
        q.rightTop = v2(p.pos.x + p.size.x, p.pos.y);
        q.leftBottom = v2(p.pos.x, p.pos.y + p.size.y);
        q.rightBottom = v2(p.pos.x + p.size.x, p.pos.y + p.size.y);
      }
    },
  });
  // a button: its normal texture / point make its one picture
  const buttonPic = (s: EngineObject): UIPictureData => {
    const c = ctl(s);
    if (!c.pictures[0]) c.pictures[0] = newPicture();
    return c.pictures[0];
  };
  const slot = (s: EngineObject): UISlotData => ctl(s).slot!;
  /** SetItemTex: a texture that does not open becomes HQ_Shop_Ui_Noimage.dds */
  const slotItemTex = (s: EngineObject, t: UITextureData | undefined) => { slot(s).itemTex = t ?? texWhole(SLOT_NO_IMAGE); };
  host.implement("CKTDGUISlot", {
    SetItemTex: (s, [f, k]) => slotItemTex(s, texData(String(f ?? ""), String(k ?? ""))),
    SetItemTex2: (s, [f]) => slotItemTex(s, texWhole(String(f ?? ""))),
    SetMouseOverTex: (s, [f, k]) => { slot(s).mouseOverTex = texData(String(f ?? ""), String(k ?? "")); },
    // SetPoint_LUA: the corners from the item texture's size now (SetAutoPointByTextureSize), kept when the item changes
    SetPoint: (s, _a, raw) => { const p = pointFromTable(tableArg(raw)); setAutoPointByTextureSize(p, slot(s).itemTex, !!slot(s).itemTex); slot(s).point = p; },
    SetMouseOverPoint: (s, _a, raw) => { const p = pointFromTable(tableArg(raw)); setAutoPointByTextureSize(p, slot(s).mouseOverTex, !!slot(s).mouseOverTex); slot(s).mouseOverPoint = p; },
  });
  host.implement("CKTDGUIButton", {
    SetNormalTex: (s, [f, k]) => pictureSetTex(buttonPic(s), texData(String(f ?? ""), String(k ?? ""))),
    SetNormalPoint: (s, _a, raw) => pictureSetPoint(buttonPic(s), pointFromTable(tableArg(raw))),
  });

  const G = host.vm.globals;
  const prev = G.getStr("g_pUIDialog");
  G.setStr("g_pUIDialog", host.wrap(new EngineObject("CKTDGUIDialog", {})));
  try {
    for (const s of scripts) {
      const before = host.errors.length;
      if (host.doBuffer(s, host.newEnv())) d.scripts.push(s);
      errors.push(...host.errors.slice(before));
    }
  } finally {
    G.setStr("g_pUIDialog", prev);
  }
  return { dialog: d, errors };
}

/**
 * Put a texture (and its TET piece `key`) in the dialog's atlas so code can set it at run time
 * (a skill slot's icon, CKTDGUISlot::SetItemTex). False when the texture does not open.
 */
export function addAtlasPiece(d: DialogData, textures: UITextureResolver, file: string, key?: string): boolean {
  const k = file.toUpperCase();
  let a = d.atlas[k];
  if (!a) {
    const info = textures(file);
    if (!info) return false;
    a = d.atlas[k] = { width: info.width, height: info.height, uvs: {} };
  }
  if (key) {
    const K = key.toUpperCase();
    if (!a.uvs[K]) { const uv = textures(file)?.uv(K); if (uv) a.uvs[K] = uv; }
  }
  return true;
}

// ---------------------------------------------------------------------------
// drawing: CKTDGUIStatic::OnFrameRender -> UpdateVertex

export interface UIQuad {
  file: string;
  /** screen pixels (D3D, y down) after the resolution scale and the (int) - 0.5 snap: LT, RT, LB, RB */
  pos: Corners;
  uv: Corners;
  color: RGBA;
  srcBlend: number;
  destBlend: number;
  drawCount: number;
}

/**
 * The quads a shown dialog draws, in control / picture order: shown pictures with a point and a
 * loaded texture. Corners = (point + dialog pos + control offset) x the resolution scale, then
 * (int) - 0.5; colour = point x dialog x control colour.
 */
export function dialogQuads(d: DialogData, scale: readonly [number, number] = [1, 1]): UIQuad[] {
  const out: UIQuad[] = [];
  if (!d.show) return out;
  for (const c of d.controls) {
    if (!c.show) continue;
    const corner = (q: Vec2): Vec2 => v2(
      Math.trunc((q.x + d.pos.x + c.offsetPos.x) * scale[0]) - 0.5,
      Math.trunc((q.y + d.pos.y + c.offsetPos.y) * scale[1]) - 0.5,
    );
    const quad = (pt: UIPointData, t: UITextureData, color = pt.color, blend = true) => {
      if (!d.atlas[t.file.toUpperCase()]) return;
      out.push({
        file: t.file,
        pos: [corner(pt.leftTop), corner(pt.rightTop), corner(pt.leftBottom), corner(pt.rightBottom)],
        uv: t.uv.map((u) => v2(u.x, u.y)) as Corners,
        color: [0, 1, 2, 3].map((i) => color[i]! * d.color[i]! * c.color[i]!) as RGBA,
        // CKTDGUISlot's item: RenderVertex( m_Vertex, m_NowPoint ) with the default blend
        srcBlend: blend ? pt.srcBlend : D3DBLEND_SRCALPHA, destBlend: blend ? pt.destBlend : D3DBLEND_INVSRCALPHA, drawCount: blend ? pt.drawCount : 1,
      });
    };
    const s = c.slot;
    if (s) {
      // CKTDGUISlot::OnFrameRender: the item over the now point, then the additional pictures by key
      if (s.point && s.itemTex) quad(s.point, s.itemTex, s.point.color, false);
      for (const p of s.pictures) if (p?.show && p.point && p.tex) quad(p.point, p.tex);
      continue;
    }
    for (const p of c.pictures) {
      if (p.show && p.point && p.tex) quad(p.point, p.tex);
    }
  }
  return out;
}

/**
 * CKTDXDeviceTexture's size and .TET for UI textures: `read` is the asset reader (the KOM members);
 * the atlas is the texture name with its last three characters replaced by "TET".
 */
export function uiTextureResolver(read: (name: string) => Uint8Array | undefined, size: (b: Uint8Array) => { width: number; height: number } | undefined, tet: (b: Uint8Array) => { get(key: string): TexUV | undefined } | undefined): UITextureResolver {
  const cache = new Map<string, UITextureInfo | undefined>();
  return (file) => {
    const k = file.toUpperCase();
    if (cache.has(k)) return cache.get(k);
    let info: UITextureInfo | undefined;
    const b = read(file);
    const s = b && size(b);
    if (s) {
      const tb = file.length > 3 ? read(file.slice(0, -3) + "TET") : undefined;
      let t: ReturnType<typeof tet>;
      try { t = tb ? tet(tb) : undefined; } catch { t = undefined; }
      info = { width: s.width, height: s.height, uv: (key) => t?.get(key) };
    }
    cache.set(k, info);
    return info;
  };
}
