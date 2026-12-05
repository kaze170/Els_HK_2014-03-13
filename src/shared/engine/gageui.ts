/**
 * The in-game gauge of the player's unit (X2Lib/X2GageUI.cpp): CX2MyGageUI over the
 * DLG_PVP_Game_My_State_NEW.lua dialog (HP / MP / soul bars, the 100 / 200 MP guide points, the
 * hyper mode orbs and remaining time, the name / level strings) and CX2ElswordMyGageUI's way of
 * the sword gauge (DLG_Elsword_WayOfSword.lua opened on the same dialog: the EL_BLUE / EL_RED
 * statics, the full-gauge flicker and the elswrod_vitality / demolition UI particles).
 *
 * `MyGageUI.frameMove` is OnFrameMove: it reads a `GageData` (CX2GageData's getters, fed from the
 * unit every frame by UpdateDataFromGameUnit) and edits the dialog's pictures; render/ui.ts draws
 * the dialog. The particles go to a ParticleEngine's game-minor system with overUI set (drawn after
 * the dialogs, CKTDGManager::FrontUIRender).
 *
 * Not ported: buff icons, the party leader icon's party check (it stays hidden), the right-click
 * user menu, CrashMyStateGageUI's dialog shake, the play guide, class portraits other than the
 * DLG's ELSWORD_STATE (SetCharacterImage for UC_ELSWORD_SWORDMAN sets the same piece).
 */
import type { ParticleEngine, SequenceInstance } from "./particlesim.ts";
import { WAY_OF_SWORD_DEFAULTS } from "./wayofsword.ts";
import { UIDialog, type Corners, type UIControl, type UIPicture } from "./uidialog.ts";

/** the dialog scripts: CX2MyGageUI::InitStatusUI and CX2ElswordMyGageUI::InitUI */
export const MY_GAGE_DLG = "DLG_PVP_Game_My_State_NEW.lua";
export const ELSWORD_WOS_DLG = "DLG_Elsword_WayOfSword.lua";

/** the game-minor sequences the gauge creates (orb sparkles, the way of the sword's full-gauge effects) */
export const GAGE_UI_PARTICLES: readonly string[] = [
  "HyperBallTick", "HyperBallRing",
  "elswrod_vitality_UI_01", "elswrod_vitality_UI_02", "elswrod_vitality_UI_03",
  "elswrod_demolition_UI_01", "elswrod_demolition_UI_02", "elswrod_demolition_UI_03",
];

/** PVP_GAME_UI_BAR */
export const PGUB_MY_MP = 0, PGUB_MY_ACTIVE_MP = 1, PGUB_MY_SOUL = 2;
/** PVP_GAME_UI_WAKE_ORB (ADD_EVE_SYSTEM_2014 is off: no PGUWO_ORB_EVE) */
export const PGUWO_ORB_CHUNG = 3, PGUWO_ORB_RAVEN = 4, PGUWO_ORB_ARA = 5;
/** THREE_CHARGE: the detonation gauge's full value (CX2GageData) */
export const THREE_CHARGE = 300;
/** STR_ID_180 in the HK General.ess (the seconds suffix of the hyper mode time) */
export const STR_ID_180 = "秒";

/** what CX2MyGageUI reads of CX2GageData (and CX2ElswordGageData's way of the sword) */
export interface GageData {
  nowHp: number; maxHp: number;
  nowMp: number; maxMp: number;
  nowSoul: number; maxSoul: number;
  hyperModeCount: number;
  hyperModeRemainTime: number;
  chargeMpForDetonation?: number;
  level?: number;
  nickname?: string;
  /** the way of the sword (an Elsword unit): point and state (-2..2) */
  wayOfSwordPoint?: number;
  wayOfSwordState?: number;
}

export interface MyGageUIOptions {
  /** the particle engine (g_pX2Game->GetMinorParticle()) for the orb and WSP effects */
  particles?: ParticleEngine;
  /** the unit has the way of the sword gauge (CX2ElswordMyGageUI) */
  elsword?: boolean;
  /** GT_PVP (hides the party leader icon) */
  pvp?: boolean;
  /** the "Lv" string (HARDCODING_STRING_BR is off) */
  levelLabel?: string;
  /** GET_STRING( STR_ID_180 ) */
  secondsLabel?: string;
  /** CX2DamageManager's GetVigorStateThreshold / GetDestStateThreshold (WayOfSword.lua) */
  vigorThreshold?: number;
  destThreshold?: number;
}

const uvCorners = (t: { leftTop: { x: number; y: number }; rightTop: { x: number; y: number }; leftBottom: { x: number; y: number }; rightBottom: { x: number; y: number } }): Corners =>
  [{ ...t.leftTop }, { ...t.rightTop }, { ...t.leftBottom }, { ...t.rightBottom }];

/** CX2StatusGageUI::UpdateGageForUV: crop picture `pic` to `percent` of its `key` piece (width: from the left; height: from the bottom) */
export function updateGageForUV(st: UIControl | undefined, pic: number, key: string, percent: number, isWidth: boolean): void {
  const p = st?.getPicture(pic);
  if (!p || !p.hasTexture()) return;
  const t = p.texUV(key);
  if (!t) return;
  const c = uvCorners(t);
  if (isWidth) {
    const w = (t.rightTop.x - t.leftTop.x) * percent;
    c[1].x = t.leftTop.x + w;
    c[3].x = t.leftBottom.x + w;
    p.setUVOrg(c);
    p.setSizeX(p.getOriginalSize().x * percent);
  } else {
    const h = (t.leftBottom.y - t.leftTop.y) * percent;
    c[0].y = t.leftBottom.y - h;
    c[1].y = t.rightBottom.y - h;
    p.setUVOrg(c);
    p.setSizeY(p.getOriginalSize().y * percent, true);
  }
}

/** the centre of a picture (GetPos() + GetSize() / 2) */
const centre = (p: UIPicture): [number, number, number] => [p.getPos().x + p.getSize().x * 0.5, p.getPos().y + p.getSize().y * 0.5, 0];

export class MyGageUI {
  readonly dialog: UIDialog;
  /** CX2ElswordGageData's state copy and its changed flag (constructed true) */
  private wss = 0;
  private wsp = 0;
  private wssChanged = true;
  /** m_bUpdateMpPoint (constructed true; set again when the max MP changes) */
  private updateMpPoint = true;
  private lastMaxMp = NaN;
  private readonly vigorFx: (SequenceInstance | undefined)[] = [];
  private readonly destFx: (SequenceInstance | undefined)[] = [];
  /** the sequences the gauge created (newest last) for tests and logs */
  readonly created: { name: string; pos: [number, number, number] }[] = [];
  /**
   * g_pX2Game->UpdateElswordSkillSlotEffect(): called at the end of UpdateUIElswordWSP when the
   * state changed (skillslotui.ts SkillSlotUI.updateElswordSkillSlotEffect)
   */
  onWayOfSwordStateUpdated?: () => void;

  constructor(dialog: UIDialog, readonly opt: MyGageUIOptions = {}) {
    this.dialog = dialog;
    this.initStatusUI();
    this.initWakeOrb();
  }

  get vigor(): UIControl | undefined { return this.dialog.getControl("g_pStatic_EL_BLUE"); }
  get dest(): UIControl | undefined { return this.dialog.getControl("g_pStatic_EL_RED"); }

  /** InitStatusUI's picture part: the MP and detonation bars start empty */
  private initStatusUI(): void {
    const bar = this.dialog.getControl("StaticPVPGameStateBar");
    for (const i of [PGUB_MY_MP, PGUB_MY_ACTIVE_MP]) {
      const p = bar?.getPicture(i);
      if (p) p.setSize({ x: 0, y: p.getSize().y });
    }
  }

  /** InitWakeOrb: drop the other classes' orb / slot pictures (from the back) */
  private initWakeOrb(): void {
    for (const name of ["StaticPVPGameStateWakeOrb", "StaticPVPGameStateWakeSlot"]) {
      const st = this.dialog.getControl(name);
      if (!st) continue;
      st.removePictureByIndex(PGUWO_ORB_ARA);
      st.removePictureByIndex(PGUWO_ORB_RAVEN);
      st.removePictureByIndex(PGUWO_ORB_CHUNG);
    }
  }

  /** OnFrameMove (CX2ElswordMyGageUI's when `elsword`), then the statics' own frame move (flicker) */
  frameMove(g: GageData, dt: number): void {
    if (g.maxMp !== this.lastMaxMp) { this.updateMpPoint = true; this.lastMaxMp = g.maxMp; }
    this.updateHpGage(g);
    this.updateMpAndHyperAndDetonationGage(g);
    this.updateHyperModeOrb(g);
    this.updateHyperModeRemainTime(g);
    this.updatePartyLeaderUI();
    this.updateInfoString(g);
    if (this.opt.elsword && g.wayOfSwordState !== undefined) {
      // CX2ElswordGageData::UpdateDataFromGameUnit
      this.setWayOfSwordState(g.wayOfSwordState);
      this.wsp = g.wayOfSwordPoint ?? 0;
      this.updateUIElswordWSP();
      this.uiFrameMoveElswordWSP();
    }
    this.dialog.frameMove(dt);
  }

  private get thresholds() {
    return {
      vigorThreshold: this.opt.vigorThreshold ?? WAY_OF_SWORD_DEFAULTS.Const_VigorStateThreshold,
      destThreshold: this.opt.destThreshold ?? WAY_OF_SWORD_DEFAULTS.Const_DestStateThreshold,
    };
  }

  private setWayOfSwordState(v: number): void {
    if (this.wss !== v) this.wssChanged = true;
    this.wss = v;
  }

  private updateHpGage(g: GageData): void {
    updateGageForUV(this.dialog.getControl("StaticPVPGameStateBar_HP"), 0, "HP", g.nowHp / g.maxHp, true);
  }

  private updateMpAndHyperAndDetonationGage(g: GageData): void {
    const bar = this.dialog.getControl("StaticPVPGameStateBar");
    if (!bar) return;
    // UpdateMpGageAndString
    updateGageForUV(bar, PGUB_MY_MP, "MP", g.nowMp / g.maxMp, true);
    this.dialog.getControl("g_pStatic_MP")?.setString(0, `${Math.floor(g.nowMp + 0.5) >>> 0}/${Math.floor(g.maxMp + 0.5) >>> 0}`);
    this.updateMpGuidePoint(g);
    // UpdateHyperGage
    updateGageForUV(bar, PGUB_MY_SOUL, "RAGE", g.nowSoul / g.maxSoul, false);
    // UpdateDetonationGage
    updateGageForUV(bar, PGUB_MY_ACTIVE_MP, "MP_ACTIVE", (g.chargeMpForDetonation ?? 0) / THREE_CHARGE, true);
  }

  /** UpdateMpGuidePoint: move the 100 / 200 MP marks when the max MP changed */
  private updateMpGuidePoint(g: GageData): void {
    if (!this.updateMpPoint) return;
    const W = 224;
    const p100 = W / g.maxMp * 100, p200 = W / g.maxMp * 200;
    this.dialog.getControl("100mpAndPoint")?.setOffsetPos({ x: p100 - W / 3, y: 0 });
    this.dialog.getControl("200mp")?.setOffsetPos({ x: p200 - W / 3 * 2, y: 0 });
    this.updateMpPoint = false;
  }

  /** UpdateHyperModeOrb: orb i shows while i < the hyper mode count; a new orb sparkles */
  private updateHyperModeOrb(g: GageData): void {
    const st = this.dialog.getControl("StaticPVPGameStateWakeOrb");
    if (!st) return;
    for (let i = 0; i < st.pictureNum; i++) {
      const p = st.getPicture(i)!;
      if (g.hyperModeCount > i) {
        if (!p.show) {
          p.setShow(true);
          const pos = centre(p);
          this.spawn("HyperBallTick", pos, { minEmitRate: 1000, maxEmitRate: 1000, drawCount: -1, triggerCount: 10 });
          this.spawn("HyperBallRing", pos, { minEmitRate: 1000, maxEmitRate: 1000, drawCount: -1, triggerCount: 1 });
        }
      } else p.setShow(false);
    }
  }

  /** UpdateHyperModeRemainTime: "N초", red under 8 s, empty when out of hyper mode */
  private updateHyperModeRemainTime(g: GageData): void {
    const st = this.dialog.getControl("Static_HyperMode_Time");
    if (!st) return;
    let t = Math.trunc(g.hyperModeRemainTime);
    if (g.hyperModeRemainTime > 0) t++;
    st.setString(0, t > 0 ? `${t < 8 ? "#CFF0000" : ""}${t}${this.opt.secondsLabel ?? STR_ID_180}` : "");
  }

  /** UpdatePartyLeaderUI (no party: hidden) */
  private updatePartyLeaderUI(): void {
    this.dialog.getControl("g_pStaticPartyLeader")?.setShow(false);
  }

  /** UpdateInfoString: "Lv", the level, the nickname */
  private updateInfoString(g: GageData): void {
    const st = this.dialog.getControl("NAME");
    if (!st) return;
    st.setString(0, this.opt.levelLabel ?? "Lv");
    st.setString(1, String(g.level ?? 1));
    st.setString(2, g.nickname ?? "");
  }

  // -------------------------------------------------------------------------
  // CX2ElswordMyGageUI

  private spawn(name: string, pos: [number, number, number], o: Parameters<ParticleEngine["create"]>[3] = {}): SequenceInstance | undefined {
    this.created.push({ name, pos });
    const s = this.opt.particles?.create("gameMinor", name, pos, o);
    if (s) s.overUI = true;
    return s;
  }

  /** StopUIEffectElswordWS */
  stopUIEffectElswordWS(): void {
    for (const a of [this.vigorFx, this.destFx]) {
      for (const s of a) if (s) this.opt.particles?.destroy(s);
      a.length = 0;
    }
  }

  /**
   * The dialog manager's hide toggle (DIALOG_SHOW_TOGGLE's GetHideDialog) as CX2ElswordMyGageUI
   * sees it: the dialog hides and the WSP particles follow (SetShowWspParticle).
   */
  setShow(show: boolean): void {
    this.dialog.setShow(show);
    for (const s of [...this.vigorFx, ...this.destFx]) if (s) s.showObject = show;
  }

  /** PlayUIEffectVigor / PlayUIEffectDestruction: three sequences at the centre of picture 4 */
  private playUIEffect(st: UIControl | undefined, prefix: string, into: (SequenceInstance | undefined)[]): void {
    this.stopUIEffectElswordWS();
    if (!this.dialog.show) return;
    const p = st?.getPicture(4);
    if (!p) return;
    const pos = centre(p);
    for (let i = 1; i <= 3; i++) {
      const s = this.spawn(`${prefix}_UI_0${i}`, pos);
      if (s) s.resolutionConvert = true;
      into.push(s);
    }
  }

  /** UpdateUIElswordWSP: which pictures show for the state (when it changed) */
  private updateUIElswordWSP(): void {
    if (!this.wssChanged) return;
    this.updateUIElswordWSPState();
    this.onWayOfSwordStateUpdated?.();
  }

  private updateUIElswordWSPState(): void {
    this.stopUIEffectElswordWS();
    const V = this.vigor, D = this.dest;
    const show = (st: UIControl | undefined, flags: (boolean | undefined)[]) => flags.forEach((b, i) => { if (b !== undefined) st?.getPicture(i)?.setShow(b); });
    switch (this.wss) {
      case -2:
        D?.setShow(true);
        show(D, [true, true, true, false, true]);
        D?.getPicture(2)?.setFlicker(0.4, 1.0, 0.1);
        V?.setShow(false);
        this.wssChanged = false;
        this.playUIEffect(D, "elswrod_demolition", this.destFx);
        break;
      case -1:
        D?.setShow(true);
        show(D, [true, true, false, true, false]);
        V?.setShow(false);
        this.wssChanged = false;
        break;
      case 0: {
        const w = this.wsp, { vigorThreshold: VIGOR_STATE_THRESHOLD, destThreshold: DEST_STATE_THRESHOLD } = this.thresholds;
        if (w >= VIGOR_STATE_THRESHOLD) this.setWayOfSwordState(2);
        else if (w <= DEST_STATE_THRESHOLD) this.setWayOfSwordState(-2);
        else if (w > 0) this.setWayOfSwordState(1);
        else if (w < 0) this.setWayOfSwordState(-1);
        else {
          V?.setShow(true);
          show(V, [true, false, false, false, false, true]);
          D?.setShow(false);
          this.wssChanged = false;
        }
        break;
      }
      case 1:
        V?.setShow(true);
        show(V, [true, true, false, true, false, false]);
        D?.setShow(false);
        this.wssChanged = false;
        break;
      case 2:
        V?.setShow(true);
        show(V, [true, true, true, false, true, false]);
        V?.getPicture(2)?.setFlicker(0.4, 1.0, 0.1);
        D?.setShow(false);
        this.wssChanged = false;
        this.playUIEffect(V, "elswrod_vitality", this.vigorFx);
        break;
    }
  }

  /** UIFrameMoveElswordWSP: crop the bar (and the full-state effect strip) to wsp / threshold */
  private uiFrameMoveElswordWSP(): void {
    let gage: UIPicture | undefined, effect: UIPicture | undefined;
    let max = 1, key = "", effectKey = "";
    const { vigorThreshold: VIGOR_STATE_THRESHOLD, destThreshold: DEST_STATE_THRESHOLD } = this.thresholds;
    const V = this.vigor, D = this.dest;
    switch (this.wss) {
      case -2: if (D?.getPicture(1) && D.getPicture(2)) { gage = D.getPicture(1); effect = D.getPicture(2); max = DEST_STATE_THRESHOLD; key = "EL_RED"; effectKey = "EL_EFFECT"; } break;
      case -1: if (D?.getPicture(1)) { gage = D.getPicture(1); max = DEST_STATE_THRESHOLD; key = "EL_RED"; } break;
      case 1: if (V?.getPicture(1)) { gage = V.getPicture(1); max = VIGOR_STATE_THRESHOLD; key = "EL_BLUE"; } break;
      case 2: if (V?.getPicture(1) && V.getPicture(2)) { gage = V.getPicture(1); effect = V.getPicture(2); max = VIGOR_STATE_THRESHOLD; key = "EL_BLUE"; effectKey = "EL_EFFECT"; } break;
    }
    const ratio = this.wsp / max;
    for (const [p, k] of [[gage, key], [effect, effectKey]] as const) {
      if (!p || !p.hasTexture()) continue;
      const t = p.texUV(k);
      if (t) {
        const c = uvCorners(t);
        const w = (t.rightTop.x - t.leftTop.x) * ratio;
        c[1].x = t.leftTop.x + w;
        c[3].x = t.leftBottom.x + w;
        p.setUVOrg(c);
      }
      p.setSizeX(p.getOriginalSize().x * ratio);
    }
  }
}

/** what userGageData reads of a UserSim (usersim.ts) */
export interface GageUnit {
  nowHP: number; maxHP: number; nowMP: number; maxMP: number; nowSoul: number;
  hyperModeCount: number; remainHyperModeTime: number; level: number;
  wayOfSword?: unknown; wayOfSwordPoint: number; wayOfSwordState: number;
}

/** CX2GageData::UpdateDataFromGameUnit from the user sim (the soul max is SOUL_PER_ORB = 100) */
export function userGageData(u: GageUnit, nickname = ""): GageData {
  return {
    nowHp: u.nowHP, maxHp: u.maxHP, nowMp: u.nowMP, maxMp: u.maxMP, nowSoul: u.nowSoul, maxSoul: 100,
    hyperModeCount: u.hyperModeCount, hyperModeRemainTime: u.remainHyperModeTime, level: u.level, nickname,
    wayOfSwordPoint: u.wayOfSword ? u.wayOfSwordPoint : undefined, wayOfSwordState: u.wayOfSword ? u.wayOfSwordState : undefined,
  };
}
