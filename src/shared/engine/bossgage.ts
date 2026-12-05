/**
 * The boss HP gauge: CX2BossGageUI (X2GageUI.cpp, SERV_BOSS_GAUGE_HP_LINES) over
 * DLG_BossState_NEW.lua, created by CX2GageManager::CreateAndInsertBossGageUI.
 *
 * - **Who:** CX2DungeonSubStage::CreateGUNPC passes the stage NPC's HAVE_BOSS_GAGE and
 *   BOSS_GAUGE_HP_LINES (SetHasBossGage / SetNumOfGage). CX2GUNPC::InitComponent then reads the
 *   NPC script's INIT_COMPONENT BOSS_GAGE_FACE_TEX / _PIECE and creates the gauge only when both
 *   are set. InitUI loads the dialog, places it at (207, 100) (+44 y with the skill slot UI type B;
 *   type A here) and hides it; SetBossGageTexture puts the face on Boss_State_Face's picture 0.
 * - **Shown:** CX2GUNPC::DamageReact shows the boss's gauge and hides every other boss gauge
 *   (ShowBossGageUIByUIDAndNotShowOtherBossGageUI) on a damaging reaction (IsDamagedReaction, not
 *   m_bNoDamage), unless the state menu's UI is hidden; DyingStart hides it (MODIFY_DUNGEON_STAGING).
 * - **OnFrameMove (shown only):** the HP is split into NumOfGage lines. The current line's colour
 *   (BOSS_HP1 / BOSS_HP2 + _V _PB _B _G _YG _O "", counting down to the last line's plain (yellow) bar) goes
 *   on pictures 5 / 6, cut to MAGIC_HP_BAR_LENGTH (557) x the line's part (the left cap takes the
 *   first 11); the next colour fills pictures 3 / 4 behind it while a line above the last is
 *   damaged. Pictures 7 / 8 / 9 show the line count's digits (PC_n.dds) and 10 the "x".
 */
import { UIDialog, type UIPicture } from "./uidialog.ts";

export const BOSS_GAGE_DLG = "DLG_BossState_NEW.lua";
export const BOSS_STATE_TEXTURE = "DLG_BossState.TGA";
export const KIND_OF_HP_GAGE_BAR_COLOR = 7;
export const MAGIC_LEFT_HP_BAR_LENGTH = 11;
export const MAGIC_HP_BAR_LENGTH = 546 + 11;
export const HP_BAR_POST_FIX = ["_V", "_PB", "_B", "_G", "_YG", "_O", ""] as const;
/** CX2BossGageUI::InitUI's position (SKILL_SLOT_UI_TYPE_B: type B adds 44 to y) */
export const BOSS_GAGE_POS = { x: 207, y: 100 } as const;

/** the textures OnFrameMove / SetBossGageTexture set at run time (for the dialog's atlas: addAtlasPiece) */
export function bossGagePieces(faceTex: string, faceTexPiece: string): [string, string | undefined][] {
  const out: [string, string | undefined][] = [];
  for (const pf of HP_BAR_POST_FIX) out.push([BOSS_STATE_TEXTURE, `BOSS_HP1${pf}`], [BOSS_STATE_TEXTURE, `BOSS_HP2${pf}`]);
  for (let i = 0; i < 10; i++) out.push([`PC_${i}.dds`, undefined]);
  if (faceTex && faceTexPiece) out.push([faceTex, faceTexPiece]);
  return out;
}

/** C++ `%` (truncated): the sign follows the dividend */
const cmod = (a: number, b: number): number => a - b * Math.trunc(a / b);
const clampColor = (c: number): number => (c < 0 ? 0 : c >= KIND_OF_HP_GAGE_BAR_COLOR ? KIND_OF_HP_GAGE_BAR_COLOR - 1 : c);

export interface BossHpBar {
  /** the current line's colour index (into HP_BAR_POST_FIX) */
  color: number;
  /** the bar's length (pictures 5 + 6) */
  length: number;
  /** the colour behind it (pictures 3 / 4), undefined when they are hidden */
  bottomColor?: number;
  /** the line count shown by the digits */
  barNumber: number;
}

/** OnFrameMove's line / colour / length arithmetic (float maths as in the source) */
export function bossHpBar(nowHp: number, maxHp: number, numOfGage: number): BossHpBar {
  const f = Math.fround;
  const partial = f(maxHp / numOfGage);
  let line = Math.trunc(f(nowHp / partial));
  let color = KIND_OF_HP_GAGE_BAR_COLOR - 2 - cmod(line - 1, KIND_OF_HP_GAGE_BAR_COLOR - 1);
  let length = 1;
  if (line >= 1) length = f(MAGIC_HP_BAR_LENGTH * f(f(nowHp / partial) - line));
  if (line === 0) {
    color = KIND_OF_HP_GAGE_BAR_COLOR - 1;
    length = f(f(MAGIC_HP_BAR_LENGTH * nowHp) / partial);
  }
  // (short) colour: a negative line count's colour stays as computed until the clamp below
  if (numOfGage === line) {
    --line;
    color = clampColor(KIND_OF_HP_GAGE_BAR_COLOR - 2 - cmod(line - 1, KIND_OF_HP_GAGE_BAR_COLOR - 1));
    length = MAGIC_HP_BAR_LENGTH;
  }
  const bottomColor = line >= 1 && maxHp !== nowHp ? clampColor(color + 1) : undefined;
  let barNumber = (line + 1) & 0xffff;
  if (barNumber > numOfGage) barNumber = numOfGage;
  if (nowHp <= 0) barNumber = 0;
  return { color, length, bottomColor, barNumber };
}

export class BossGageUI {
  readonly dialog: UIDialog;
  /** the last OnFrameMove's result (for logs / tests) */
  last?: BossHpBar;

  constructor(dialog: UIDialog, readonly numOfGage: number, readonly ownerUid = 0) {
    this.dialog = dialog;
    // InitUI: SetPos( 207, 100 ) (UI type A); SetShow( false )
    this.dialog.data.pos = { x: BOSS_GAGE_POS.x, y: BOSS_GAGE_POS.y };
    this.dialog.setShow(false);
  }

  get show(): boolean { return this.dialog.show; }
  setShow(b: boolean): void { this.dialog.setShow(b); }

  /** SetBossGageTexture: Boss_State_Face (the first control of the name)'s picture 0 SetTex_LUA( file, piece ) */
  setBossGageTexture(file: string, piece: string): void {
    this.dialog.getControl("Boss_State_Face")?.getPicture(0)?.setTex(file, piece);
  }

  /** CX2BossGageUI::OnFrameMove */
  frameMove(nowHp: number, maxHp: number): void {
    if (!this.show) return;
    const st = this.dialog.getControl("Boss_State");
    if (!st) return;
    const bar = bossHpBar(nowHp, maxHp, this.numOfGage);
    this.last = bar;
    const left = st.getPicture(5), mid = st.getPicture(6);
    const pf = HP_BAR_POST_FIX[bar.color] ?? "";
    if (left) { left.setTex(BOSS_STATE_TEXTURE, `BOSS_HP1${pf}`); left.setShow(true); }
    if (mid) { mid.setTex(BOSS_STATE_TEXTURE, `BOSS_HP2${pf}`); mid.setShow(true); }
    if (left && mid) {
      if (bar.length < MAGIC_LEFT_HP_BAR_LENGTH) { left.setSizeX(bar.length); mid.setSizeX(0); }
      else { left.setSizeX(MAGIC_LEFT_HP_BAR_LENGTH); mid.setSizeX(bar.length - MAGIC_LEFT_HP_BAR_LENGTH); }
    }
    const left2 = st.getPicture(3), mid2 = st.getPicture(4);
    if (bar.bottomColor !== undefined) {
      const bf = HP_BAR_POST_FIX[bar.bottomColor] ?? "";
      if (left2) { left2.setTex(BOSS_STATE_TEXTURE, `BOSS_HP1${bf}`); left2.setSizeX(MAGIC_LEFT_HP_BAR_LENGTH); left2.setShow(true); }
      if (mid2) { mid2.setTex(BOSS_STATE_TEXTURE, `BOSS_HP2${bf}`); mid2.setSizeX(MAGIC_HP_BAR_LENGTH - MAGIC_LEFT_HP_BAR_LENGTH); mid2.setShow(true); }
    } else {
      left2?.setShow(false);
      mid2?.setShow(false);
    }
    // the line count: hundreds / tens / ones (PC_n.dds) and the "x"
    let n = bar.barNumber;
    const lineX = st.getPicture(10);
    if (!lineX) return;
    const setNumber = (p: UIPicture, v: number) => { if (v >= 0 && v <= 9) p.setTex(`PC_${v}.dds`); };
    const p100 = st.getPicture(9);
    if (p100) {
      if (n >= 100) { setNumber(p100, Math.trunc(n / 100)); n %= 100; p100.setShow(true); }
      // pLineX->pos.x = ...: the picture's pos field only (its point, which is drawn, does not move)
      else { p100.setShow(false); lineX.d.pos = { x: p100.d.pos.x, y: lineX.d.pos.y }; }
    }
    const p10 = st.getPicture(8);
    if (p10) {
      if (n >= 10) { setNumber(p10, Math.trunc(n / 10)); p10.setShow(true); }
      else { p10.setShow(false); lineX.d.pos = { x: p10.d.pos.x, y: lineX.d.pos.y }; }
    }
    const p1 = st.getPicture(7);
    if (p1) { setNumber(p1, n % 10); p1.setShow(true); }
    lineX.setShow(true);
  }
}
