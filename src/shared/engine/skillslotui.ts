/**
 * The in-game skill slot bar (REFORM_UI_SKILLSLOT): CX2UISkillTreeNew's DLG_GAME_SKILL_SLOT_NEW.lua
 * dialog (m_pDLGGameSkillSlot, which CX2Game uses as m_pDLGSkillSlot) and the code that edits it:
 *
 *  - CX2UISkillTreeNew::SetSkillUIType( true ) (SKILL_SLOT_UI_TYPE_A, the option's default): the
 *    dialog at (0, 0), the slot-guide hidden, UpdateSkillSlotString's hot-key letters
 *    (CX2KeyPad's defaults A S D C / Q W E R), SwapSkillSlot( false, true ): no offsets;
 *  - UpdateSkillEquipedSlotUI: the B slots' expiration state (here: not expanded — the buy-guide
 *    button and the LOCK pictures show, SkillHotKeyEx at alpha 0.5);
 *  - CX2EquippedSkillSlotData::UpdateUI on each CKTDGUISlot: the skill templet's icon
 *    (m_wstrIconTextureName / PieceName) as the item texture, the "LV.n" picture
 *    (DLG_UI_Common_Texture_NewSkill_01.tga, 25 x 14 at +30) when m_bShowSkillLevel; a B slot while
 *    slot B is not enabled: no item, the HQ_ImpossibleEqip.tga picture at alpha 0.3, disabled;
 *  - CX2Game::UpdateElswordSkillSlotEffect (ELSWORD_WAY_OF_SWORD; the gauge calls it when the way
 *    of the sword state changed): a vigor skill's slot (m_iWOSType 2) glows blue (SKII_B_EFFECT)
 *    in VIGOR, a destruction skill's (1) red (SKII_R_EFFECT) in DESTRUCTION, both flickering
 *    SetFlicker( 0.4, 1, 0.1 );
 *  - CX2Game::UpdateSkillCoolTime (every frame): the slot frames at alpha 0.3, 1 with a skill; a
 *    slot's black fade and its "ceil( cool time left )" while it cools down, the fade alone while
 *    the MP (GetActualMPConsume, x0.7 for a vigor skill in VIGOR) is short or skills are locked;
 *    a fade that goes away (not right after a slot change) creates the UI-major
 *    OutBox_Skill_Recharge01 / 02 at the slot's centre (over the UI) and plays Skill_Refresh.ogg.
 *
 * Not ported: slot B (the expanded slot item, SKILL_SLOT_UI_TYPE_B and the A / B swap), the
 * mouse (drag, right-click, the glow / guide descriptions), other classes' icon swaps
 * (UpdateEveElectraSkillSlotIcon, ...) and their resource checks (cannon balls, force power, ...),
 * the hyper skill's El essence check.
 */
import type { ParticleEngine } from "./particlesim.ts";
import type { RGBA, UIControl, UIDialog } from "./uidialog.ts";

export const SKILL_SLOT_DLG = "DLG_GAME_SKILL_SLOT_NEW.lua";
/** the UI-major sequences a recharged slot creates */
export const SKILL_SLOT_UI_PARTICLES: readonly string[] = ["OutBox_Skill_Recharge01", "OutBox_Skill_Recharge02"];
/** CX2SkillTree::GetSkillLevelTextureName (UPGRADE_SKILL_SYSTEM_2013); the key is "LV.%d" */
export const SKILL_LEVEL_TEXTURE = "DLG_UI_Common_Texture_NewSkill_01.tga";
export const SKILL_SLOT_DISABLE_TEXTURE = "HQ_ImpossibleEqip.tga";
/** CKTDGUISlot's empty item and the level picture's fallback */
export const SKILL_SLOT_EMPTY: readonly [string, string] = ["DLG_Common_New_Texture03.TGA", "invisible"];
export const NO_ALPHA_IMAGE = "NoAlphaImage.dds";
/** MAX_LIMITED_SKILL_LEVEL (X2Define.h) */
export const MAX_LIMITED_SKILL_LEVEL = 30;
/** EQUIPPED_SKILL_SLOT_COUNT */
export const EQUIPPED_SKILL_SLOT_COUNT = 4;
/** CX2KeyPad's default keys: GAMEACTION_SKILL1..4 and GAMEACTION_SKILL_EX1..4 */
export const DEFAULT_SKILL_KEYS: readonly string[] = ["A", "S", "D", "C"];
export const DEFAULT_SKILL_EX_KEYS: readonly string[] = ["Q", "W", "E", "R"];

/** SKILL_EQUIPPED_SLOT_ADD_PICTURE_TYPE */
const SESAPT_DISABLE = 0, SESAPT_LEVEL = 1;
const WSS_VIGOR = 2, WSS_DESTRUCTION = -2;

/** what the bar reads of a skill templet (skills.ts SkillTemplet) */
export interface SkillSlotTemplet {
  iconTexture?: string;
  iconPiece?: string;
  showSkillLevel?: boolean;
  /** m_iWOSType: 1 destruction, 2 vigor */
  wosType?: number;
}

/** CX2UserSkillTree::SkillSlotData as the bar reads it */
export interface SkillSlotEntry { id: number; level: number; coolTimeLeft: number }

/** what UpdateSkillCoolTime reads of the unit each frame */
export interface SkillSlotUnit {
  /** the A slots (0..3) */
  slots: readonly (SkillSlotEntry | undefined)[];
  nowMP: number;
  /** GetActualMPConsume for slot k (with the way of the sword's x0.7) */
  requiredMP(k: number): number;
  /** GetEntangled() || GetNoSkillTime() > 0 */
  noSkill?: boolean;
}

export interface SkillSlotUIOptions {
  /** the particle engine whose UI-major system gets the recharge sequences */
  particles?: ParticleEngine;
  /** the unit is an Elsword (UpdateElswordSkillSlotEffect) */
  elsword?: boolean;
  /** CX2KeyPad::GetKeyString of GAMEACTION_SKILL1..4 / SKILL_EX1..4 */
  keys?: readonly string[];
  exKeys?: readonly string[];
  /** PlaySound( name ) */
  playSound?: (name: string) => void;
}

/** the textures / pieces the bar sets at run time (put them in the dialog's atlas: uidialog.ts addAtlasPiece) */
export function skillSlotPieces(templets: Readonly<Record<number, SkillSlotTemplet | undefined>>, slots: readonly (SkillSlotEntry | { id: number; level?: number } | number | undefined)[]): [string, string?][] {
  const out: [string, string?][] = [[SKILL_SLOT_DISABLE_TEXTURE], [NO_ALPHA_IMAGE], [SKILL_SLOT_EMPTY[0], SKILL_SLOT_EMPTY[1]]];
  for (const s of slots) {
    const id = typeof s === "number" ? s : s?.id;
    const t = id !== undefined ? templets[id] : undefined;
    if (!t) continue;
    if (t.iconTexture) out.push([t.iconTexture, t.iconPiece ?? ""]);
    const lv = typeof s === "object" && s ? (s.level ?? 1) : 1;
    if (t.showSkillLevel) out.push([SKILL_LEVEL_TEXTURE, `LV.${Math.min(Math.max(1, lv), MAX_LIMITED_SKILL_LEVEL)}`]);
  }
  return out;
}

/** what userSkillSlotUnit reads of a UserSim (usersim.ts) */
export interface SkillSlotSource {
  slots: readonly (SkillSlotEntry | undefined)[];
  nowMP: number;
  actualMPConsume(k: number): number;
}

/** UpdateSkillCoolTime's view of the user sim (no entangle / silence there) */
export function userSkillSlotUnit(u: SkillSlotSource): SkillSlotUnit {
  return { slots: u.slots, nowMP: u.nowMP, requiredMP: (k) => u.actualMPConsume(k) };
}

const WHITE: RGBA = [1, 1, 1, 1];

export class SkillSlotUI {
  readonly dialog: UIDialog;
  /** m_bSkillSlotJustChanged (constructed true) */
  private justChanged = true;
  /** the equipped ids / levels the slots were last updated for (m_bDataUpdated) */
  private equippedKey = "";
  private started = false;
  /** the sequences / sounds the bar created (newest last) for tests and logs */
  readonly created: { name: string; pos: [number, number, number] }[] = [];
  readonly sounds: string[] = [];

  constructor(dialog: UIDialog, readonly templets: Readonly<Record<number, SkillSlotTemplet | undefined>>, readonly opt: SkillSlotUIOptions = {}) {
    this.dialog = dialog;
    this.setSkillUIType();
    this.updateSkillSlotBExpiration();
  }

  /** SetSkillUIType( true ): type A at (0, 0), no slot guide, the hot keys, no swap offsets */
  private setSkillUIType(): void {
    this.dialog.data.pos = { x: 0, y: 0 };
    this.dialog.getControl("g_pStatic_Slot_Guide")?.setShow(false);
    for (const n of ["LOCK", "Button_Buy_Guide_Slot"]) this.dialog.getControl(n)?.setOffsetPos({ x: 0, y: 0 });
    // UpdateSkillSlotString
    const keys = this.opt.keys ?? DEFAULT_SKILL_KEYS, ex = this.opt.exKeys ?? DEFAULT_SKILL_EX_KEYS;
    for (let i = 0; i < 4; i++) {
      this.dialog.getControl("SkillHotKeyEx")?.setString(i, ex[i] ?? "");
      this.dialog.getControl("SkillHotKey")?.setString(i, keys[i] ?? "");
    }
    // SwapSkillSlotTypeA( false, true ): the slots and statics without offsets
    for (const c of this.dialog.controls) if (/^Slot[AB][1-4]$/.test(c.name)) c.setOffsetPos({ x: 0, y: 0 });
  }

  /** UpdateSkillEquipedSlotUI's REFORM_UI_SKILLSLOT part: slot B expired (not expanded) */
  private updateSkillSlotBExpiration(): void {
    this.dialog.getControl("Button_Buy_Guide_Slot")?.setShowEnable(true, true);
    this.dialog.getControl("LOCK")?.setShow(true);
    this.dialog.getControl("SkillHotKeyEx")?.setColor([1, 1, 1, 0.5]);
  }

  private slot(i: number, b: boolean): UIControl | undefined { return this.dialog.getControl(`Slot${b ? "B" : "A"}${i + 1}`); }

  /** CX2EquippedSkillSlotData::ShowSlotPicture */
  private showSlotPicture(show: boolean, s: UIControl, type: number, val = -1): void {
    let p = s.getSlotPicture(type);
    if (!p) {
      if (!show) return;
      p = s.addSlotPicture(type);
      if (!p) return;
      if (type === SESAPT_DISABLE) {
        p.setTex(SKILL_SLOT_DISABLE_TEXTURE);
        p.setColor([1, 1, 1, 0.3]);
      } else if (type === SESAPT_LEVEL) {
        if (!p.setTex(SKILL_LEVEL_TEXTURE, `LV.${val}`)) p.setTex(NO_ALPHA_IMAGE);
        p.setColor(WHITE);
        // the level texture's place: 30 lower, 25 x 14
        const pos = p.getPos();
        p.setPos({ x: pos.x, y: pos.y + 30 });
        const pt = p.d.point!, lt = pt.leftTop;
        pt.leftBottom = { x: lt.x, y: lt.y + 14 };
        pt.rightTop = { x: lt.x + 25, y: lt.y };
        pt.rightBottom = { x: lt.x + 25, y: lt.y + 14 };
        p.setColor(WHITE);
      }
      p.setShow(show);
      return;
    }
    if (show && type === SESAPT_LEVEL) {
      if (!p.setTex(SKILL_LEVEL_TEXTURE, `LV.${val}`)) p.setTex(NO_ALPHA_IMAGE);
      p.setColor(WHITE);
    }
    p.setShow(show);
  }

  /** CX2EquippedSkillSlotData::UpdateUI for every slot (slot B is never enabled here) */
  private updateEquippedSlots(slots: readonly (SkillSlotEntry | undefined)[]): void {
    for (let i = 0; i < EQUIPPED_SKILL_SLOT_COUNT * 2; i++) {
      const b = i > 3, k = b ? i - 4 : i;
      const s = this.slot(k, b);
      if (!s) continue;
      if (b) {
        // slot B not enabled: no item, the disable picture, disabled
        s.setItemTex(SKILL_SLOT_EMPTY[0], SKILL_SLOT_EMPTY[1]);
        this.showSlotPicture(false, s, SESAPT_LEVEL);
        if (s.enable) { this.showSlotPicture(true, s, SESAPT_DISABLE); s.setEnable(false); }
        continue;
      }
      this.showSlotPicture(false, s, SESAPT_DISABLE);
      s.setEnable(true);
      const e = slots[k], t = e ? this.templets[e.id] : undefined;
      if (e && t) {
        s.setItemTex(t.iconTexture ?? "", t.iconPiece ?? "");
        if (t.showSkillLevel) this.showSlotPicture(true, s, SESAPT_LEVEL, Math.min(Math.max(1, e.level), MAX_LIMITED_SKILL_LEVEL));
        else this.showSlotPicture(false, s, SESAPT_LEVEL);
      } else {
        s.setItemTex(SKILL_SLOT_EMPTY[0], SKILL_SLOT_EMPTY[1]);
        this.showSlotPicture(false, s, SESAPT_LEVEL);
      }
    }
  }

  /**
   * CX2Game::UpdateElswordSkillSlotEffect for the unit's way of the sword state: the B statics
   * are shown then hidden again (slot B not enabled); slot k's blue / red glow per the skill's type.
   */
  updateElswordSkillSlotEffect(slots: readonly (SkillSlotEntry | undefined)[], wayOfSwordState: number): void {
    if (!this.opt.elsword) return;
    const g = (n: string) => this.dialog.getControl(n);
    let vigor = g("Static_EL_SKILL_B_B"), dest = g("Static_EL_SKILL_R_B");
    if (!vigor || !dest) return;
    vigor.setShow(true); dest.setShow(true);
    vigor = g("Static_EL_SKILL_B"); dest = g("Static_EL_SKILL_R");
    if (!vigor || !dest) return;
    vigor.setShow(true); dest.setShow(true);
    for (let i = 0; i < EQUIPPED_SKILL_SLOT_COUNT * 2; i++) {
      const b = i > 3, k = b ? i - 4 : i;
      if (b) { dest = g("Static_EL_SKILL_R_B"); vigor = g("Static_EL_SKILL_B_B"); if (!dest || !vigor) break; }
      vigor.getPicture(k)?.setShow(false);
      dest.getPicture(k)?.setShow(false);
      if (b) { dest.setShow(false); vigor.setShow(false); break; }
      const e = slots[k], t = e ? this.templets[e.id] : undefined;
      if (!t) continue;
      if (t.wosType === 2 && wayOfSwordState === WSS_VIGOR) {
        vigor.getPicture(k)?.setShow(true);
        vigor.getPicture(k)?.setFlicker(0.4, 1.0, 0.1);
        dest.getPicture(k)?.setShow(false);
      } else if (t.wosType === 1 && wayOfSwordState === WSS_DESTRUCTION) {
        dest.getPicture(k)?.setShow(true);
        dest.getPicture(k)?.setFlicker(0.4, 1.0, 0.1);
        vigor.getPicture(k)?.setShow(false);
      }
    }
  }

  /**
   * One game frame: the slots' data update when the equipped skills changed (CKTDGUISlot's
   * m_bDataUpdated), the first frame's UpdateSkillSlotUI, UpdateSkillCoolTime, then the
   * dialog's own frame move (the glow flicker). `wayOfSwordState` is the unit's (an Elsword's).
   */
  frameMove(u: SkillSlotUnit, dt: number, wayOfSwordState?: number): void {
    const key = u.slots.map((s) => (s ? `${s.id}:${s.level}` : "-")).join(",");
    if (key !== this.equippedKey) {
      this.equippedKey = key;
      this.updateEquippedSlots(u.slots);
      this.justChanged = true;
    }
    if (!this.started) {
      // CX2Game's start: UpdateSkillSlotUI -> UpdateElswordSkillSlotEffect
      this.started = true;
      this.updateElswordSkillSlotEffect(u.slots, wayOfSwordState ?? 0);
    }
    this.updateSkillCoolTime(u);
    this.dialog.frameMove(dt);
  }

  /** CX2Game::UpdateSkillCoolTime (slot B is not enabled: the A slots only) */
  private updateSkillCoolTime(u: SkillSlotUnit): void {
    const d = this.dialog;
    const coolTime = d.getControl("Static_Skill_Cool_Time"), fade = d.getControl("Static_Skill_Cool_Time_Fade");
    const slotA = d.getControl("Static_SKILL_SLOT_A"), slotB = d.getControl("Static_SKILL_SLOT_B");
    for (let i = 0; i < EQUIPPED_SKILL_SLOT_COUNT; i++) {
      slotA?.getPicture(i)?.setColor([1, 1, 1, 0.3]);
      slotB?.getPicture(i)?.setColor([1, 1, 1, 0.3]);
    }
    if (coolTime && fade) {
      for (let k = 0; k < EQUIPPED_SKILL_SLOT_COUNT; k++) {
        const e = u.slots[k];
        const fp = fade.getPicture(k);
        if (slotA && slotB && e) slotA.getPicture(k)?.setColor(WHITE);
        if (!e) {
          fp?.setShow(false);
          coolTime.setString(k, "");
          continue;
        }
        const required = u.requiredMP(k);
        if (u.noSkill) {
          fp?.setShow(true);
          coolTime.setString(k, "");
        } else if (e.coolTimeLeft > 0) {
          fp?.setShow(true);
          coolTime.setString(k, String(Math.ceil(e.coolTimeLeft)));
        } else if (required > u.nowMP) {
          fp?.setShow(true);
          coolTime.setString(k, "");
        } else {
          if (fp) {
            if (fp.show && !this.justChanged) {
              if (d.show) {
                const pos: [number, number, number] = [d.data.pos.x + fp.getPos().x + fp.getSize().x / 2, d.data.pos.y + fp.getPos().y + fp.getSize().y / 2, 0];
                this.spawn("OutBox_Skill_Recharge01", pos, 0);
                this.spawn("OutBox_Skill_Recharge02", pos, 0.1);
              }
              this.sounds.push("Skill_Refresh.ogg");
              this.opt.playSound?.("Skill_Refresh.ogg");
            }
            fp.setShow(false);
          }
          coolTime.setString(k, "");
        }
      }
    }
    this.justChanged = false;
  }

  private spawn(name: string, pos: [number, number, number], latency: number): void {
    this.created.push({ name, pos });
    const s = this.opt.particles?.create("uiMajor", name, pos, { latency });
    if (s) s.overUI = true;
  }
}
