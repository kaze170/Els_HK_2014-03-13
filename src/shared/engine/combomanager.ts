/**
 * CX2ComboManager (X2ComboManager.cpp) — the user's combo counter, its on-screen "combo damage"
 * number and the Good … Evil interjections — and CX2Game's delayed game score (ScoreTime list).
 *
 * Every CX2GameUnit owns one (`new CX2ComboManager( 1.3f )`); the user's CommonFrameMove calls
 * SetMyUnit( IsMyUnit(), this ) and OnFrameMove every frame. With this client's defines
 * (Always.h: DUNGEON_RANK_NEW and ELSWORD_SHEATH_KNIGHT on; DIALOG_SHOW_TOGGLE's hidden-dialog
 * branch only while the UI is hidden; XS_TRAINING_GAME's damage counters off in dungeons):
 *
 * SetMyUnit( true ): the 13 interjection sequences NewComboGood / Nice / Great / Delux / Superb /
 *   Superior / Awesome / Excellent / Marvelous / Gorgeous / Honorable / Monstrous / Evil and
 *   NewComboDamage are created once on the game-major system at the origin with emit rate 0
 *   (CreateSequenceHandle( NULL, name, 0,0,0, 0,0 ), SetDynamicChain( false )); the combo font is
 *   CX2Data::GetComboPicChar (UI-major ComboPicChar with the HQ_Combo_ digits). All of them are
 *   PT_2D_PLANE templets: their positions are 1024 x 768 screen pixels (render/particles2d.ts).
 *
 * AddCombo() — after each hit of the unit (CX2GUUser::AttackResult per defender, unless the damage
 * has HP_PERCENT_UP / MP_PERCENT_UP or the hit was a revenge; a damage effect's AttackResult for
 * its owner unless NO_DAMAGE / HP / MP_PERCENT_UP):
 *   m_ComboNum++, m_fTime = m_fEffTime = 0;
 *   for my unit: NewComboDamage ClearAllParticle + CreateNewParticle( 0,0,0 ) (the "DAMAGE" label
 *   at 180,353); the combo font Clear(); with fFinalDamage = m_pUnit->GetCurrentDamage() > 0:
 *     m_fComboDamage += ceil( fFinalDamage / ( 400 + ( level + 5 ) x 60 ) )   (PvP: x 6)
 *     SetWidth( 30 ); DrawText( (int)m_fComboDamage, (-100, 327, 0), (1, 0, 0), AT_RIGHT )
 *   (AT_RIGHT puts n digits at x -100 - 30n .. -130; they fly in at 2350 px/s for 0.1 s, the last
 *   one ending at x 105);
 *   then the first interjection whose band [5,10) [10,15) [15,20) [20,30) [30,40) [40,55) [55,70)
 *   [70,85) [85,100) [100,125) [125,150) [150,200) [200,∞) holds m_fComboDamage and whose index
 *   m_fComboCount has not reached: ClearParticleSeqGoodSeries (all 13 cleared) +
 *   CreateNewParticle, m_fComboCount = index + 1 (so each fires once per combo);
 *   m_ComboScore = ceil( m_ComboNum / 5 ) x m_ComboNum (DUNGEON_RANK_NEW).
 *   The current damage is CX2GUUser::SetCurrentDamage: AttackResult sets
 *   pDefender->GetFinalDamage( &m_DamageData ) (no critical) right before AddCombo; for a damage
 *   effect it is what the NPC's DamageReact set (fFinalDamage, criticals included).
 *
 * OnFrameMove: when m_fTime >= 1.3 (no hit for 1.3 s): m_ComboNum > 1 is pushed to
 *   m_vecComboCount (dungeon results), AddGameScore( m_ComboScore, 0.5 ), m_ComboScoreFull +=
 *   m_ComboScore, and the counters reset (num, score, combo damage, combo count); else m_fTime +=
 *   dt. While m_ComboNum == 0, m_fEffTime accumulates; once m_fEffTime + 1.3 > 2 (0.7 s after
 *   the reset) NewComboDamage is cleared. The digits and interjections fade out on their own
 *   (2 s lifetimes).
 *
 * CX2Game::AddGameScore( score, time ) queues a ScoreTime; OnFrameMove counts it down by the
 * frame time and adds it when it drops below 0 (the score font itself is not drawn: AddGameScore
 * returns before drawing in this build).
 */
import type { Vec3 } from "./linemap.ts";
import type { ParticleEngine, SequenceInstance } from "./particlesim.ts";
import { AlignType, type PicChar } from "./picchar.ts";

/** CX2GameUnit: new CX2ComboManager( 1.3f ) */
export const COMBO_INTERVAL_TIME = 1.3;

/** m_hInterjection[13]: the game-major templet and the combo damage that starts its band */
export const COMBO_INTERJECTIONS: readonly { name: string; from: number }[] = [
  { name: "NewComboGood", from: 5 }, { name: "NewComboNice", from: 10 }, { name: "NewComboGreat", from: 15 },
  { name: "NewComboDelux", from: 20 }, { name: "NewComboSuperb", from: 30 }, { name: "NewComboSuperior", from: 40 },
  { name: "NewComboAwesome", from: 55 }, { name: "NewComboExcellent", from: 70 }, { name: "NewComboMarvelous", from: 85 },
  { name: "NewComboGorgeous", from: 100 }, { name: "NewComboHonorable", from: 125 }, { name: "NewComboMonstrous", from: 150 },
  { name: "NewComboEvil", from: 200 },
];

/** m_hComboDamage */
export const COMBO_DAMAGE_PARTICLE = "NewComboDamage";

/** every game-major templet the combo manager creates (resource bundles) */
export const COMBO_PARTICLES: readonly string[] = [...COMBO_INTERJECTIONS.map((i) => i.name), COMBO_DAMAGE_PARTICLE];

/** AddCombo's DrawText position and width for the combo damage number */
export const COMBO_TEXT_POS: Vec3 = [-100, 327, 0];
export const COMBO_TEXT_WIDTH = 30;

/** the combo damage one hit adds: ceil( damage / ( 400 + ( level + 5 ) x rate ) ), rate 60 (PvP 6) */
export function comboDamageStep(finalDamage: number, level: number, pvp = false): number {
  if (!(finalDamage > 0) || !(level > 0)) return 0;
  const rate = pvp ? 6 : 60;
  return Math.ceil(Math.fround(finalDamage / Math.fround(400 + (level + 5) * rate)));
}

/** DUNGEON_RANK_NEW's combo score: ceil( n / 5 ) x n */
export function comboScore(comboNum: number): number {
  return comboNum >= 1 ? Math.ceil(comboNum / 5) * comboNum : 0;
}

/** the interjection index for a combo damage that has not fired yet (m_fComboCount), or -1 */
export function interjectionIndex(comboDamage: number, comboCount: number): number {
  for (let i = 0; i < COMBO_INTERJECTIONS.length; i++) {
    const lo = COMBO_INTERJECTIONS[i]!.from, hi = COMBO_INTERJECTIONS[i + 1]?.from ?? Infinity;
    // the C++ else-if chain: the first band test that passes wins, whether or not its count allows it
    if (comboDamage >= lo && comboDamage < hi) return comboCount < i + 1 ? i : -1;
  }
  return -1;
}

/** CX2Game's ScoreTime list and m_GameScore */
export class GameScore {
  score = 0;
  private readonly pending: { score: number; time: number }[] = [];
  /** AddGameScore( score, fTime ): added after fTime seconds (fTime undefined: now) */
  add(score: number, time?: number): void {
    if (time === undefined) this.score += score;
    else this.pending.push({ score, time });
  }
  /** CX2Game::OnFrameMove: ScoreTimes below 0 are added */
  onFrameMove(dt: number): void {
    for (let i = 0; i < this.pending.length; i++) {
      const p = this.pending[i]!;
      p.time -= dt;
      if (p.time < 0) {
        this.score += p.score;
        this.pending.splice(i, 1);
        i--;
      }
    }
  }
  get queued(): number { return this.pending.length; }
}

export interface ComboEvent { time: number; kind: "combo" | "interjection" | "end"; comboNum: number; comboDamage: number; name?: string }

/** CX2ComboManager */
export class ComboManager {
  comboNum = 0;
  comboScore = 0;
  comboScoreFull = 0;
  /** m_fComboDamage: the number on screen */
  comboDamage = 0;
  /** m_fComboCount: the interjections fired this combo */
  comboCount = 0;
  /** m_vecComboCount: finished combos of 2+ hits (dungeon results) */
  readonly comboCounts: number[] = [];
  /** the largest combo number reached (HUD) */
  maxCombo = 0;
  private timer = 0;
  private effTime = 0;
  private myUnit = false;
  private interjections: (SequenceInstance | undefined)[] = [];
  private damageSeq?: SequenceInstance;
  private picChar?: PicChar;
  private clock = 0;
  /** the event clock (the owner's game time; default: the time OnFrameMove has seen) */
  now: () => number = () => this.clock;
  /** what happened (newest last; capped) for HUDs, logs and tests */
  readonly events: ComboEvent[] = [];

  constructor(readonly gameScore: GameScore = new GameScore(), readonly intervalTime = COMBO_INTERVAL_TIME, readonly pvp = false) {}

  /**
   * SetMyUnit( true, unit ): create the interjection / NewComboDamage sequences on `engine`'s
   * game-major system (once) and take the combo font. Without it AddCombo only counts.
   */
  setMyUnit(engine: ParticleEngine | undefined, picChar: PicChar | undefined): void {
    this.myUnit = true;
    if (engine && !this.interjections.length) {
      this.interjections = COMBO_INTERJECTIONS.map((i) => engine.create("gameMajor", i.name, [0, 0, 0], { minEmitRate: 0, maxEmitRate: 0 }));
      this.damageSeq = engine.create("gameMajor", COMBO_DAMAGE_PARTICLE, [0, 0, 0], { minEmitRate: 0, maxEmitRate: 0 });
    }
    if (picChar && !this.picChar) {
      this.picChar = picChar;
      picChar.clear();
    }
  }

  get isMyUnit(): boolean { return this.myUnit; }

  /** AddCombo with the unit's current damage (GetCurrentDamage) and level; returns m_ComboNum */
  addCombo(currentDamage: number, level: number): number {
    this.comboNum++;
    this.timer = 0;
    this.effTime = 0;
    this.maxCombo = Math.max(this.maxCombo, this.comboNum);
    if (this.myUnit) {
      const d = this.damageSeq;
      if (d && !d.deleted) { d.clearAllParticle(); d.createNewParticle([0, 0, 0]); }
      if (this.picChar) {
        this.picChar.clear();
        const step = comboDamageStep(currentDamage, level, this.pvp);
        if (currentDamage > 0 && level > 0) {
          this.comboDamage = Math.fround(this.comboDamage + step);
          this.picChar.width = COMBO_TEXT_WIDTH;
          this.picChar.drawText(Math.trunc(this.comboDamage), COMBO_TEXT_POS, [1, 0, 0], AlignType.AT_RIGHT);
        }
      }
      const i = interjectionIndex(this.comboDamage, this.comboCount);
      if (i >= 0 && this.interjections[i] !== undefined) {
        for (const s of this.interjections) s?.clearAllParticle();
        const s = this.interjections[i]!;
        if (!s.deleted) s.createNewParticle([0, 0, 0]);
        this.comboCount = i + 1;
        this.log({ kind: "interjection", name: COMBO_INTERJECTIONS[i]!.name });
      }
      this.comboScore = comboScore(this.comboNum);
    }
    this.log({ kind: "combo" });
    return this.comboNum;
  }

  /** OnFrameMove */
  onFrameMove(dt: number): void {
    this.clock += dt;
    if (this.timer >= this.intervalTime) {
      if (this.comboNum > 1) this.comboCounts.push(this.comboNum);
      this.timer = 0;
      this.gameScore.add(this.comboScore, 0.5);
      this.comboScoreFull += this.comboScore;
      if (this.comboNum > 0) this.log({ kind: "end" });
      this.comboNum = 0;
      this.comboScore = 0;
      this.comboDamage = 0;
      this.comboCount = 0;
    } else {
      this.timer += dt;
    }
    if (this.comboNum === 0) {
      this.effTime += dt;
      if (this.effTime + this.intervalTime > 2) {
        this.damageSeq?.clearAllParticle();
        this.effTime = 0;
      }
    } else {
      this.effTime = 0;
    }
  }

  private log(e: Omit<ComboEvent, "time" | "comboNum" | "comboDamage">): void {
    this.events.push({ time: this.now(), comboNum: this.comboNum, comboDamage: this.comboDamage, ...e });
    if (this.events.length > 200) this.events.shift();
  }
}
