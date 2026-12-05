/**
 * The small HP / MP gauge under every other unit and an NPC's name (X2Lib/X2GageUI.cpp
 * CX2SmallGageUI, X2GameUnit.cpp UpdateVisibilitySmallGageAndName / SetSmallGage, X2GUNPC.cpp
 * CreateGageUI / RenderName / InitFullName / InitNameColor).
 *
 * - CX2GUNPC::CreateGageUI gives a CX2SmallGageUI to NCT_BASIC and NCT_THING_HOUSE NPCs only
 *   (gates, boxes, traps ... have none); bosses get one too (their CX2BossGageUI is separate).
 * - CX2GameUnit::OnFrameMove: UpdateVisibilitySmallGageAndName, then SetShow( that ) and
 *   OnFrameMove — the alpha (0..255) goes 400 / s toward 255 while shown and toward 0 while not;
 *   OnFrameRender draws only while shown (so the fade-out is never seen). SetShowGage (the
 *   dungeon's GAGE_BAR, a state's SHOW_NAME) is overwritten by the next frame's SetShow.
 * - DrawSmallGage: the unit's pos - 7 in y projected (D3DXVec3Project on the full viewport),
 *   x -= 25, y += 28 (resolution-scaled); a black 50 x 7 face, then the HP texture over
 *   48 * hp / maxHp x 5 at (+1, +1); NPCs with DRAW_SMALL_MP_BAR draw the MP bar 5 px lower the
 *   same way, its alpha blinking (-0.03 a frame, wrapping to 1) while the MP is full. Colours are
 *   D3DCOLOR_ARGB( (int)alpha, ... ), whose `& 0xff` makes the frame the alpha first passes 255
 *   nearly transparent (faithful).
 * - The name: GetPos() - 80 in y projected, OutProjectionText (culled outside 0 <= z <= 1) with
 *   XUF_DODUM_15_BOLD, FS_SHELL, DT_CENTER; CX2Game draws it for NPCs nearer than 4800 to the
 *   camera, skipping GUSI_DIE units. The colour is InitNameColor's level difference band.
 *
 * Not ported: champion ([enchant]) names, extra-ability prefixes / suffixes, PvP bots / survival
 * colours, monster cards, the battle field's aggressive / passive textures, the user's
 * CX2MySmallGageUI air gauge.
 */
import type { UIQuad } from "./uidialog.ts";

/** NPC_CLASS_TYPE */
export const NCT_BASIC = 0, NCT_THING_HOUSE = 104;
/** CX2GUNPC::CreateGageUI: whether an NPC of this class type has a small gauge */
export function npcHasSmallGage(classType: number): boolean {
  return classType === NCT_BASIC || classType === NCT_THING_HOUSE;
}

/** the MP bar's texture (CX2GUNPC::InitComponent with DRAW_SMALL_MP_BAR) */
export const SMALL_MP_BAR_TEXTURE = "Small_HP_bar_Blue.TGA";
/** every texture the small gauges can bind */
export const SMALL_GAGE_TEXTURES: readonly string[] = ["Small_HP_bar_Yellow.TGA", "Small_HP_bar_Blue.TGA", "Small_HP_bar_Red.TGA", "Small_HP_bar_Green.tga"];

/** which SMALL_HP_BAR_* a unit reads (CX2GameUnit::SetSmallGage outside PvP survival: TN_BLUE / TN_RED / else) */
export type SmallGageTeam = "blue" | "red" | "monster";
export function smallHpTexture(bars: { yellow: string; blue: string; red: string }, team: SmallGageTeam): string {
  return team === "blue" ? bars.blue : team === "red" ? bars.red : bars.yellow;
}

const D3DBLEND_SRCALPHA = 5, D3DBLEND_INVSRCALPHA = 6;
/** the resolution the UI is laid out at (GetResolutionScaleX / Y divide by it) */
const UI_W = 1024, UI_H = 768;

/** D3DXVec3Project( v, viewport(0, 0, w, h, 0, 1), proj, view, identity ) with viewProj = view * proj (row vectors) */
export function projectPoint(viewProj: ArrayLike<number>, screen: readonly [number, number], p: readonly [number, number, number]): [number, number, number] {
  const m = viewProj;
  const x = p[0] * m[0]! + p[1] * m[4]! + p[2] * m[8]! + m[12]!;
  const y = p[0] * m[1]! + p[1] * m[5]! + p[2] * m[9]! + m[13]!;
  const z = p[0] * m[2]! + p[1] * m[6]! + p[2] * m[10]! + m[14]!;
  const w = p[0] * m[3]! + p[1] * m[7]! + p[2] * m[11]! + m[15]!;
  return [(1 + x / w) * screen[0] / 2, (1 - y / w) * screen[1] / 2, z / w];
}

/** What a small gauge reads from its unit. */
export interface SmallGageUnit {
  pos: readonly [number, number, number];
  nowHp: number;
  maxHp: number;
  nowMp: number;
  maxMp: number;
  /** GUT_NPC (the MP bar is drawn only for NPCs outside PvP) */
  npc: boolean;
}

/** D3DCOLOR_ARGB( a, r, g, b ) as an RGBA quad colour (the alpha is masked like the macro) */
function argb(a: number, r: number, g: number, b: number): [number, number, number, number] {
  return [r / 255, g / 255, b / 255, (Math.trunc(a) & 0xff) / 255];
}

export class SmallGageUI {
  /** CX2GageUI::m_fAlpha (0..255) */
  alpha = 0;
  /** m_bShow (set every frame from GetShowSmallGageAndName) */
  show = true;
  /** m_fMPGageAlpha */
  mpGageAlpha = 1;
  /** SetHpTexture / SetMpTexture ("" : none) */
  hpTexture = "";
  mpTexture = "";

  /** CX2SmallGageUI::OnFrameMove */
  frameMove(dt: number): void {
    if (this.show) this.alpha = this.alpha >= 255 ? 255 : this.alpha + dt * 400;
    else this.alpha = this.alpha <= 0 ? 0 : this.alpha - dt * 400;
  }

  /**
   * OnFrameRender (DrawSmallGage): the faces in draw order (file "": untextured — the black
   * backs). `screen` is the viewport size; the UI's resolution scale is screen / 1024 x 768.
   */
  render(u: SmallGageUnit, viewProj: ArrayLike<number>, screen: readonly [number, number]): UIQuad[] {
    const out: UIQuad[] = [];
    if (!this.show || (!this.hpTexture && !this.mpTexture)) return out;
    const sx = screen[0] / UI_W, sy = screen[1] / UI_H;
    const v = projectPoint(viewProj, screen, [u.pos[0], u.pos[1] - 7, u.pos[2]]);
    let x = v[0] - 25 * sx, y = v[1] + 28 * sy;
    const face = (file: string, fx: number, fy: number, w: number, h: number, color: [number, number, number, number]) => {
      const x1 = fx - 0.5, y1 = fy - 0.5, x2 = fx + w * sx, y2 = fy + h * sy;
      out.push({
        file,
        pos: [{ x: x1, y: y1 }, { x: x2, y: y1 }, { x: x1, y: y2 }, { x: x2, y: y2 }],
        uv: [{ x: 0, y: 0 }, { x: 1, y: 0 }, { x: 0, y: 1 }, { x: 1, y: 1 }],
        color, srcBlend: D3DBLEND_SRCALPHA, destBlend: D3DBLEND_INVSRCALPHA, drawCount: 1,
      });
    };
    // DrawHpGage: the HP texture stays unbound (white) when the unit has none
    face("", x, y, 50, 7, argb(this.alpha, 0, 0, 0));
    if (u.nowHp > 0) face(this.hpTexture, x + 1, y + 1, (48 * u.nowHp) / u.maxHp, 5, argb(this.alpha, 255, 255, 255));
    // GT_DUNGEON / GT_BATTLE_FIELD / default: NPCs only
    if (this.mpTexture && u.npc) {
      y += 5 * sy;
      face("", x, y, 50, 7, argb(this.alpha, 0, 0, 0));
      if (u.nowMp > 0) {
        if (u.nowMp < u.maxMp) this.mpGageAlpha = 1;
        else {
          this.mpGageAlpha = Math.fround(this.mpGageAlpha - 0.03);
          if (this.mpGageAlpha < 0) this.mpGageAlpha = 1;
        }
        face(this.mpTexture, x + 1, y + 1, (48 * u.nowMp) / u.maxMp, 5, argb(this.alpha * this.mpGageAlpha, 255, 255, 255));
      }
    }
    return out;
  }
}

/** What UpdateVisibilitySmallGageAndName reads. */
export interface SmallGageVisibilityInput {
  /** GetShowObject */
  showObject: boolean;
  /** IsMyUnit */
  myUnit: boolean;
  nowHp: number;
  /** GetColor().a */
  colorAlpha: number;
  pos: readonly [number, number, number];
  /** my user exists and is not whited out (EVE_ELECTRA's GetWhiteOut) */
  myUser: boolean;
  /** g_pX2Game->GetFocusUnit()'s pos (undefined: no focus unit) */
  focusPos?: readonly [number, number, number];
  /** the camera's eye / look-at (undefined: the in-front check passes) */
  camera?: { eye: readonly [number, number, number]; lookAt: readonly [number, number, number] };
  /** FIELD_BOSS_RAID's raid NPC */
  bossRaid?: boolean;
}

/** CX2GameUnit::UpdateVisibilitySmallGageAndName */
export function smallGageVisible(i: SmallGageVisibilityInput): boolean {
  if (!i.showObject) return false;
  if (i.myUnit) return true;
  if (!i.myUser || !(i.nowHp > 0) || !(i.colorAlpha > 0.5) || !i.focusPos) return false;
  if (i.bossRaid) return false;
  const f = i.focusPos, p = i.pos;
  const d2 = (f[0] - p[0]) ** 2 + (f[1] - p[1]) ** 2 + (f[2] - p[2]) ** 2;
  if (!(d2 < 1000000)) return false;
  if (!i.camera) return true;
  const { eye, lookAt } = i.camera;
  // GetLookVec is the normalised eye -> look-at; only the sign of the dot is used
  const dot = (lookAt[0] - eye[0]) * (p[0] - eye[0]) + (lookAt[1] - eye[1]) * (p[1] - eye[1]) + (lookAt[2] - eye[2]) * (p[2] - eye[2]);
  return dot >= 0;
}

/** CX2GUNPC::InitNameColor: m_colorName / m_colorOutLine by the NPC's level minus my unit's */
export function npcNameColor(npcLevel: number, myLevel: number): { color: number; outline: number } {
  const d = npcLevel - myLevel;
  if (d > 8) return { color: 0xff000000, outline: 0x00000000 };
  if (d > 2) return { color: 0xffff1100, outline: 0xff995555 };
  if (d > -4) return { color: 0xffff8800, outline: 0xff555555 };
  if (d > -10) return { color: 0xff96ff00, outline: 0xff062507 };
  return { color: 0xffcccccc, outline: 0xff555555 };
}

/** XUF_DODUM_15_BOLD: CX2Game::GetFontForUnitName's UK font (17 px in the HK config) */
export const UNIT_NAME_FONT_INDEX = 2;
/** CX2Game's NPC name range (GetDistanceToCamera) */
export const NPC_NAME_CAMERA_DISTANCE = 4800;

/** One OutProjectionText call (screen pixels; DT_CENTER: x is the centre). */
export interface ProjectedText {
  x: number;
  y: number;
  text: string;
  /** ARGB */
  color: number;
  outline: number;
  fontIndex: number;
  /** FONT_STYLE (FS_SHELL 2) */
  style: number;
  /** DT_CENTER */
  center: boolean;
}

/** What CX2GUNPC::RenderName reads. */
export interface NPCNameInput {
  /** m_wstrLvAndNameAndPostFix (InitFullName: the templet name) */
  name: string;
  pos: readonly [number, number, number];
  color: number;
  outline: number;
  /** GetShowObject && m_bShowName && GetShowSmallGageAndName (and not DIE_FLY's dying fly) */
  shown: boolean;
}

/** CX2GUNPC::RenderName (undefined: nothing drawn) */
export function npcNameText(n: NPCNameInput, viewProj: ArrayLike<number>, screen: readonly [number, number]): ProjectedText | undefined {
  if (!n.shown || !n.name) return undefined;
  const v = projectPoint(viewProj, screen, [n.pos[0], n.pos[1] - 80, n.pos[2]]);
  if (v[2] < 0 || v[2] > 1) return undefined;
  return { x: Math.trunc(v[0]), y: Math.trunc(v[1]), text: n.name, color: n.color, outline: n.outline, fontIndex: UNIT_NAME_FONT_INDEX, style: 2, center: true };
}
