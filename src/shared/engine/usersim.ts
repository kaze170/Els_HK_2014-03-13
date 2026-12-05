/**
 * CX2GUUser + CX2GUElsword_SwordMan's state machine, run as the local (my) unit over
 * userstates.ts's parsed script tables (Elsword_SwordMan.lua).
 *
 * The client runs two copies of a user's frame (m_FrameDataFuture, advanced by the input, and
 * m_FrameDataNow, which follows it through the frame buffer); for the local unit they carry the
 * same values, so one copy is simulated here. One `step(dt)` is CX2GUUser::OnFrameMove:
 *  1. SetInputData: the held keys become m_InputData (KTDIDevice's one / pure / oneDouble /
 *     pureDouble, double = release and press again within 0.4 s), masked by m_fCanNotAttackTime
 *     (Z / X / C) and m_fCanNotJumpTime (up);
 *  2. a stop time (> 0, hit stop) freezes the rest of the frame;
 *  3. DoStateEndStartFuture: a pending StateChange runs the old state's End (CommonStateEnd:
 *     the transition flag, ENABLE / DISABLE_ATTACK_BOX revert, FLIP_DIR_END) and the new
 *     state's Start (CommonStateStartFuture + CommonStateStart: anim, SPEED_X / _Y,
 *     PASSIVE_SPEED, LAND_CONNECT, INVINCIBLE, DAMAGE_DATA, ...), then the state's own extras;
 *  4. DoFrameMoveFuture: the state's FrameMoveFuture (Walk / Jump / Dash speeds, ...) ending in
 *     CommonFrameMoveFuture (the input timers, SPEED_TIME, the state time, the skin anim,
 *     PhysicProcess, PASSIVE_SPEED), then the state's EventProcess (key input -> StateChange,
 *     ending in CommonEventProcess: HP <= 0 on the ground -> DIE_FRONT / DIE_BACK);
 *  5. DoFrameMove: CommonFrameMove (ATTACK_TIME windows -> DamageCheck -> bHit / AttackResult,
 *     SUPER_ARMOR(_TIME), INVINCIBLE windows and the forced invincibility, sounds, the die fade).
 *
 * `damageReact` is CX2GUUser::DamageReact + DamageReactStateChange (no guard / revenge).
 *
 * Hyper mode (覺醒): the soul gauge (m_SoulGage, max 100) gains 1 per frame with hits of the
 * unit's attacks / damage effects and 2 when the unit is hit (only while the orbs are under 3);
 * CommonFrameMoveFuture turns every full 100 into an orb (at most 3, Dama.ogg). Left Ctrl
 * (oneLCtr) with an orb and no hyper time left starts ESSI_HYPER_MODE from WAIT / WALK /
 * JUMP_LANDING / DASH / DASH_END / the dash-jump landing and through SKILL_CANCEL_AFTER (combo
 * Z1 / Z3, SWORD_WAVE): HyperModeStart moves the orbs to m_iLastStateHyperModeCount;
 * CommonHyperModeFrameMove dims the world (SetWorldColor 0xff222222), plays HyperModeChange
 * at 0.05 s and at 0.83 s the shock particles, UpDownCrashCamera( 30, 0.4 ) and ApplyHyperModeBuff
 * (buff factor 1: buffs.ts — 30 s per orb, final damage x1.2, the red cartoon / outline render
 * param, the four HyperBoost trails). While the hyper time runs the skills take their _HYPER
 * states (ChangeWorldColorByHyperMode turns the world red instead of dark) and the slash trace
 * turns red.
 *
 * Skills (skills.ts): four slots A S D C with a skill id, level and cool time left.
 * SpecialAttackEventProcess (CommonSpecialAttackEventProcess + CX2GUElsword_SwordMan's) runs from
 * the states that call it in the client (WAIT / WALK / JUMP_READY / JUMP_LANDING / DASH / DASH_END /
 * the landings on the ground, JUMP_UP / JUMP_DOWN / DASH_JUMP as ASUT_AIR, SKILL_CANCEL_AFTER in
 * the combos and skills): the first pressed slot key (oneA > oneS > oneD > oneC), at most once a
 * frame; CheckSkillUseCondition, cool time left > 0 or MP < the level's consumption fail; else MP
 * is spent, the cool time starts and the slot's state begins with the level's power rate
 * (m_NowStateData.m_fPowerRate: the state's DAMAGE_DATA rates and the damage effects of its effect
 * sets are multiplied by it). Cool times tick every frame. The skill states ported are
 * CX2GUElsword_SwordMan's MEGA_SLASH, FLAME_GEYSER, ASSAULT_SLASH, FATAL_FURY, KICK and SWORD_WAVE
 * (their FrameMove particles / effect sets / damage changes, EventProcess endings and skip points).
 * A state's EFFECT_SET_LIST(_EX) sets play through `hooks.playEffectSet` (CommonFrameMove_EffectSet)
 * and are stopped by their delete conditions (state end, damage react, die) and the
 * DELETE_EFFECT_SET_ON_* flags; STOP_OTHER_UNIT stops the other team's units near the user.
 *
 * Not simulated: the hyper equipment models (CX2Eqip::ChangeHyperMode), the cut-ins, the Q W E R slots, the way of the sword gauge,
 * MP / soul gain effects, pushing other units, climbing / wall landing, riding, emotions, the
 * cut-ins, after images and the other skills.
 * GetEnableDash() is true and the speed rates are 1.
 */
import { LineType, type LineData, type LineMap, type Vec3 } from "./linemap.ts";
import { LineQuery } from "./linequery.ts";
import { attackPower, defaultDamageData, finalDamage, HitUnitList, ReactType, type DamageData, type DamageHit, type HitResult } from "./npchit.ts";
import {
  calcVigorMpUpOnAttack, calcVigorMpUpOnDamageReact, calcWayOfSwordPoint, calcWayOfSwordPointOnDamageReact, CTT_SCARLET, CTT_SKYBLUE,
  finalDamageWayOfSword, WAY_OF_SWORD_DEFAULTS, WayOfSwordState, wayOfSwordStateOf, WOS_SKILL_VIGOR, type WayOfSwordConsts,
} from "./wayofsword.ts";
import { GUSI_DIE, GUSI_PLAY, XAnimPlayType } from "./npcstates.ts";
import { lineDirDegree } from "./dungeon.ts";
import { msvcRand, type Rand } from "./particlesim.ts";
import { XSkinAnim } from "./xmeshsim.ts";
import { getRandomFloat, RANDOM_NUMBER_COUNT } from "./randomtable.ts";
import { BFI_HYPER_MODE, BuffManager, type BuffData, type BuffUnit, type HyperModeUnit } from "./buffs.ts";
import { ComboManager } from "./combomanager.ts";
import { CombatStats, NO_SOCKET_OPTIONS, RANDOM_SEED_RESET_TIME, rollCritical, type SocketCombatOptions } from "./combatstat.ts";
import type { AniPlayType } from "../formats/xmeshplayer.ts";
import type { Clip } from "../render/model.ts";
import { UserEffectSetDelete, type UserScript, type UserSoundPlay, type UserState } from "./userstates.ts";
import {
  checkSkillUseCondition, ELSWORD_SKILL_STATES, skillAbility, skillCoolTime, skillMP, skillPowerRate, SkillUseType,
  type SkillData,
} from "./skills.ts";

const R = 30; // LINE_RADIUS
const DOWN_STEP = R * 1.5;
/** KTDIDevice: a second press within this time of the first is a double press */
export const DOUBLE_KEY_TIME = 0.4;
const PLAY_TYPE: Record<XAnimPlayType, AniPlayType> = { [XAnimPlayType.XAP_LOOP]: "XAP_LOOP", [XAnimPlayType.XAP_ONE]: "XAP_ONE", [XAnimPlayType.XAP_ONE_WAIT]: "XAP_ONE_WAIT" };

export type UserKey = "left" | "right" | "up" | "down" | "z" | "x" | "a" | "s" | "d" | "c" | "ctrl";
/** ctrl: left Ctrl (oneLCtr, the hyper mode key) */
export const USER_KEYS: readonly UserKey[] = ["left", "right", "up", "down", "z", "x", "a", "s", "d", "c", "ctrl"];
/** CX2Unit::UT_ELSWORD */
export const UT_ELSWORD = 1;
/** m_SoulGage.fMax and the soul one orb takes (FlushSoul( 100 )) */
export const SOUL_PER_ORB = 100;
export const MAX_HYPER_MODE_COUNT = 3;
/** the skill slot keys, slot 0..3 */
export const SKILL_KEYS: readonly UserKey[] = ["a", "s", "d", "c"];

/** m_InputData for one key */
export interface KeyInput { one: boolean; pure: boolean; oneDouble: boolean; pureDouble: boolean }
export type UserInputData = Record<UserKey, KeyInput>;

const noKey = (): KeyInput => ({ one: false, pure: false, oneDouble: false, pureDouble: false });
const emptyInput = (): UserInputData => Object.fromEntries(USER_KEYS.map((k) => [k, noKey()])) as UserInputData;

/** CKTDIDevice's per-key state: edges, holds and the double-press window. */
class KeyTrack {
  private prev = false;
  /** time since the first press of a possible double press (-1: no window) */
  private window = -1;
  private double = false;
  update(down: boolean, dt: number): KeyInput {
    const one = down && !this.prev;
    let oneDouble = false;
    if (this.window >= 0) { this.window += dt; if (this.window > DOUBLE_KEY_TIME) this.window = -1; }
    if (one) {
      if (this.window >= 0 && !this.double) { this.double = true; oneDouble = true; this.window = -1; } else this.window = 0;
    }
    if (!down) this.double = false;
    this.prev = down;
    return { one, pure: down, oneDouble, pureDouble: down && this.double };
  }
}

/** What the sim asks its host to do; all optional. */
export interface UserSimHooks {
  playSound?(sound: UserSoundPlay): void;
  /** DamageCheck with the unit's attack boxes and its current DamageData (hit list included) */
  damageCheck?(user: UserSim, data: DamageData): HitResult[];
  /** after AttackResult for one hit (impact particles, ...) */
  attackResult?(user: UserSim, hit: HitResult): void;
  /** after DamageReact took HP; critical: the critical roll hit (red number, CriticalHit01) */
  damaged?(user: UserSim, hit: DamageHit, react: ReactType, damage: number, critical: boolean): void;
  /** a missed hit (UnitToUnit: EvasionHit01 at the head + 70) */
  evaded?(user: UserSim, hit: DamageHit): void;
  /**
   * CX2EffectSet::PlayEffectSet( name, this, NULL, hyper, powerRate, lifeTime, ..., custom position )
   * for the user; the returned handle comes back to stopEffectSet.
   */
  playEffectSet?(user: UserSim, name: string, o: UserEffectSetPlay): unknown;
  stopEffectSet?(handle: unknown): void;
  /** Major / MinorParticle CreateSequence( this, name, pos ) (+ PlaySequenceByTriggerCount's emit rate / count) */
  createParticle?(user: UserSim, name: string, pos: Vec3, o: UserParticlePlay): unknown;
  /** SetPosition / SetAxisAngle (+ SetAddRotate) on a particle from createParticle */
  moveParticle?(handle: unknown, pos: Vec3, rotateDegree: Vec3): void;
  /** Major / MinorXMeshPlayer CreateInstance( this, name, pos, rotate, rotate ) */
  createXMesh?(user: UserSim, name: string, pos: Vec3, rotateDegree: Vec3, major: boolean): unknown;
  moveXMesh?(handle: unknown, pos: Vec3, rotateDegree: Vec3): void;
  /** GetWeaponBonePos( 0, name, 0 ): a frame of the weapon (TRACE_START0 / TRACE_END0) in world space */
  weaponBonePos?(user: UserSim, name: string): Vec3 | undefined;
  /** CX2Game::StopOtherUnit( this, stopTime, pos, distance ): units of other teams nearer than `distance` stop */
  stopOtherUnit?(user: UserSim, stopTime: number, distance: number): void;
  /** GetBonePos( name ) (Dummy1_Rhand, Bip01_R_Foot, ...) in world space */
  bonePos?(user: UserSim, name: string): Vec3 | undefined;
  /** CX2World::SetWorldColor( argb ) */
  setWorldColor?(argb: number): void;
  /** CX2World::FadeWorldColor( GetOriginColor(), time ) */
  fadeWorldColorToOrigin?(time: number): void;
  /** CX2GameUnit::UpDownCrashCamera( gap, time ) */
  upDownCrashCamera?(gap: number, time: number): void;
  /** g_pX2Game->GetDamageEffect()->CreateInstance( this, name, powerRate, pos, rotate, rotate, landY ) */
  createDamageEffect?(user: UserSim, name: string, powerRate: number, pos: Vec3, rotateDegree: Vec3, landY: number): unknown;
  /** SetEmitRate / SetTrace / DestroyInstanceHandle on a particle from createParticle */
  setParticleEmitRate?(handle: unknown, min: number, max: number): void;
  setParticleTrace?(handle: unknown, trace: boolean): void;
  destroyParticle?(handle: unknown): void;
}

export interface UserEffectSetPlay {
  hyper: boolean;
  /** GetPowerRate() of the state that plays it */
  powerRate: number;
  lifeTime: number;
  useAnimationTiming: boolean;
  /** the custom-position form (bUseCustomPos, vPos, vRotate, vDir) */
  custom?: { position: Vec3; rotateDegree: Vec3; dirVector: Vec3 };
}

export interface UserParticlePlay {
  major: boolean;
  rotateDegree?: Vec3;
  /** SetAddRotate( rotation ) as well */
  addRotate?: boolean;
  minEmitRate?: number;
  maxEmitRate?: number;
  triggerCount?: number;
  landPosition?: number;
}

/** CX2UserSkillTree::SkillSlotData */
/** the effect sets / particles / mesh players the state functions create by name (for preloading, usereffects.ts userEffectRefs) */
export const USER_EFFECT_NAMES: readonly string[] = [
  "GroundShockWaveBlue", "ImpactTickBlue", "AssualtSlashRingBlue", "AssualtSlashDust",
  "FatalFury01", "FatalFury02", "FireDamageImpactSlashRed", "GroundShockWave",
  "EffectSet_ELSWORD_MEGA_SLASH", "EffectSet_ELSWORD_FLAME_GEYSER",
  // hyper mode: CX2GUUser's common minor particles, the boost trails, the _HYPER skills' particles
  "HyperModeChangeCenter", "HyperModeChangeLine", "WhiteShockWave", "ImpactTick", "HyperBoostRight", "HyperBoostLeft",
  "GroundShockWaveRed", "ImpactTickRed", "AssualtSlashRingRed",
  // the way of the sword: Start / End_SwordmanVigor / Destruction's sets, DoStateDestructionRage's particles and damage effect
  "EffectSet_VigorStart", "EffectSet_VigorEnd", "EffectSet_DestructionStart", "EffectSet_DestructionEnd",
  "MonsterAngryWind", "Counter_Particle01", "ELSWORD_ANGRY_WIND",
];

export interface UserSkillSlot { id: number; level: number; coolTimeLeft: number }

/** the skill tables a UserSim needs (skills.ts SkillData or its JSON) */
export type UserSkillTables = Pick<SkillData, "templets" | "powerRates">;

export interface UserSimOptions {
  pos: Vec3;
  lineIndex: number;
  right?: boolean;
  rand?: Rand;
  hooks?: UserSimHooks;
  moveBone?: { frame: number; rest: [number, number] };
  /** the first state (default ESSI_START, the dungeon entrance pose) */
  startState?: string;
  hp?: number;
  mp?: number;
  level?: number;
  team?: number;
  stat?: { atkPhysic: number; atkMagic: number; defPhysic: number; defMagic: number };
  /** m_SocketData's hit / critical options (the equipment's socket options summed; default none) */
  socket?: Partial<SocketCombatOptions>;
  /** attack boxes off at the start (CX2GUElsword_SwordMan::Init: Rfoot, Lfoot, Lhand2) */
  disabledAttackBoxes?: string[];
  name?: string;
  /** the skill tables and the A S D C slots (skill ids, or { id, level }; level defaults to 1) */
  skills?: { tables: UserSkillTables; slots: readonly (number | { id: number; level?: number } | undefined)[]; states?: Readonly<Record<number, string>> };
  /** the buff templets / factors (buffs.ts; the hyper mode needs factor 1) */
  buffs?: BuffData;
  /** the hyper orbs at the start (0..3) */
  hyperModeCount?: number;
  /**
   * the way of the sword (wayofsword.ts): WayOfSword.lua's constants (default: OpenWayOfSwordScript's
   * C++ defaults; false: off) and the points at the start (±4800: vigor / destruction)
   */
  wayOfSword?: WayOfSwordConsts | false;
  wayOfSwordPoint?: number;
}

export interface UserSimLogEntry { time: number; kind: "state" | "hit" | "sound" | "skill" | "effect"; text: string }

interface StateFns {
  start?(): void;
  frameMoveFuture?(): void;
  eventProcess?(): void;
  frameMove?(): void;
  end?(): void;
}

const S = {
  START: "ESSI_START", WAIT: "ESSI_WAIT", WALK: "ESSI_WALK", JUMP_READY: "ESSI_JUMP_READY", JUMP_UP: "ESSI_JUMP_UP", JUMP_DOWN: "ESSI_JUMP_DOWN",
  JUMP_LANDING: "ESSI_JUMP_LANDING", DASH: "ESSI_DASH", DASH_END: "ESSI_DASH_END", DASH_JUMP: "ESSI_DASH_JUMP",
  DASH_JUMP_LANDING: "ESSI_DASH_JUMP_LANDING", POWER_LANDING: "ESSI_DASH_JUMP_POWER_LANDING",
  SMALL_F: "ESSI_DAMAGE_SMALL_FRONT", SMALL_B: "ESSI_DAMAGE_SMALL_BACK", BIG_F: "ESSI_DAMAGE_BIG_FRONT", BIG_B: "ESSI_DAMAGE_BIG_BACK",
  DOWN_F: "ESSI_DAMAGE_DOWN_FRONT", DOWN_B: "ESSI_DAMAGE_DOWN_BACK", STANDUP_F: "ESSI_DAMAGE_STANDUP_FRONT", STANDUP_B: "ESSI_DAMAGE_STANDUP_BACK",
  AIR_SMALL: "ESSI_DAMAGE_AIR_SMALL", AIR_DOWN: "ESSI_DAMAGE_AIR_DOWN", AIR_DOWN_INV: "ESSI_DAMAGE_AIR_DOWN_INVINCIBLE",
  AIR_DOWN_LANDING: "ESSI_DAMAGE_AIR_DOWN_LANDING", AIR_FALL: "ESSI_DAMAGE_AIR_FALL", AIR_UP: "ESSI_DAMAGE_AIR_UP",
  AIR_FLY_F: "ESSI_DAMAGE_AIR_FLY_FRONT", AIR_FLY_B: "ESSI_DAMAGE_AIR_FLY_BACK",
  SWORD_WAIT: "ESSI_SWORD_WAIT", DESTRUCTION_RAGE: "ESSI_DESTRUCTION_RAGE",
  ROLL_FF: "ESSI_STANDUP_ROLLING_FRONT_FRONT", ROLL_FB: "ESSI_STANDUP_ROLLING_FRONT_BACK", ROLL_BF: "ESSI_STANDUP_ROLLING_BACK_FRONT", ROLL_BB: "ESSI_STANDUP_ROLLING_BACK_BACK",
  STANDUP_ATK_F: "ESSI_STANDUP_ATTACK_FRONT", STANDUP_ATK_B: "ESSI_STANDUP_ATTACK_BACK", DIE_F: "ESSI_DIE_FRONT", DIE_B: "ESSI_DIE_BACK",
  Z1: "ESSI_COMBO_Z1", Z2: "ESSI_COMBO_Z2", Z3: "ESSI_COMBO_Z3", Z4: "ESSI_COMBO_Z4", Z4a: "ESSI_COMBO_Z4a",
  X1: "ESSI_COMBO_X1", X2: "ESSI_COMBO_X2", X3: "ESSI_COMBO_X3", X3a: "ESSI_COMBO_X3a",
  DASH_Z1: "ESSI_DASH_COMBO_Z1", DASH_Z2: "ESSI_DASH_COMBO_Z2", DASH_X: "ESSI_DASH_ATTACK_X", JUMP_Z: "ESSI_JUMP_ATTACK_Z", JUMP_X: "ESSI_JUMP_ATTACK_X",
  DJ_Z1: "ESSI_DASH_JUMP_COMBO_Z1", DJ_Z2: "ESSI_DASH_JUMP_COMBO_Z2", DJ_Z3: "ESSI_DASH_JUMP_COMBO_Z3", DJ_Z3_LANDING: "ESSI_DASH_JUMP_COMBO_Z3_LANDING",
  DJ_X1: "ESSI_DASH_JUMP_COMBO_X1", DJ_X2: "ESSI_DASH_JUMP_COMBO_X2", DJ_X2_LANDING: "ESSI_DASH_JUMP_COMBO_X2_LANDING",
  MEGA_SLASH: "ESSI_SI1_ES_MEGA_SLASH", FLAME_GEYSER: "ESSI_SI2_ES_FLAME_GEYSER", ASSAULT_SLASH: "ESSI_SI1_ES_ASSAULT_SLASH",
  FATAL_FURY: "ESSI_SI2_ES_FATAL_FURY", KICK: "ESSI_SI_A_ES_KICK", SWORD_WAVE: "ESSI_A_ES_SWORD_WAVE",
  HYPER: "ESSI_HYPER_MODE",
  MEGA_SLASH_H: "ESSI_SI1_ES_MEGA_SLASH_HYPER", FLAME_GEYSER_H: "ESSI_SI2_ES_FLAME_GEYSER_HYPER",
  ASSAULT_SLASH_H: "ESSI_SI1_ES_ASSAULT_SLASH_HYPER", FATAL_FURY_H: "ESSI_SI2_ES_FATAL_FURY_HYPER",
} as const;
export const USER_STATE = S;

const dist3 = (a: Vec3, b: Vec3) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
const flipDeg = (d: number) => (d + 180) % 360;

export class UserSim implements BuffUnit, HyperModeUnit {
  readonly lq: LineQuery;
  readonly anim: XSkinAnim;
  readonly rand: Rand;
  readonly hooks: UserSimHooks;
  readonly name: string;
  /** GAME_UNIT_STATE_ID */
  gameState = GUSI_PLAY;
  time = 0;
  dt = 0;
  frame = 0;

  nowState = "";
  pendingState = "";
  stateTime = 0;
  pos: Vec3;
  right = true;
  dirDegree: Vec3 = [0, 0, 0];
  dirVector: Vec3 = [1, 0, 0];
  lastTouchLine: number;
  landPos: Vec3;
  footOnLine = true;
  private backupPos: Vec3;
  private backupLine: number;

  speed = { x: 0, y: 0 };
  passive = { x: -1, y: -1 };
  gAccel: number;
  downAccel = 0;
  landConnect = true;
  private applyAnimMove = true;

  // m_InputData / m_BeforeInputData and the held keys
  input: UserInputData = emptyInput();
  beforeInput: UserInputData = emptyInput();
  private readonly held = new Set<UserKey>();
  /** keys pressed since the last frame (a tap shorter than a frame still counts once) */
  private readonly tapped = new Set<UserKey>();
  private readonly tracks = Object.fromEntries(USER_KEYS.map((k) => [k, new KeyTrack()])) as Record<UserKey, KeyTrack>;

  /** stateParam.bEventFlagList */
  readonly flags: boolean[] = new Array(10).fill(false);
  canNotAttackTime = 0;
  canNotJumpTime = 0;
  canNotInputTime = 0;
  reAttackZ1Right = false;
  reAttackZ1Time = 0;
  /** m_bDownForce (DASH_JUMP: down pressed in the air) */
  downForce = false;
  reDashJumpXTime = 0;
  randomTableIndex = 0;
  /** m_TimerRandomSeedSync: the local unit re-rolls its random table index every RANDOM_SEED_RESET_TIME */
  randomSeedTimer = 0;

  private bTransitionChange = false;
  private speedTimeIndex = 0;
  readonly log: UserSimLogEntry[] = [];

  // --- combat ---
  team: number;
  level: number;
  /** the hit / critical stats (combatstat.ts): the basic values + opt.socket at the unit's level */
  readonly combat: CombatStats;
  /** CX2GameUnit::m_pComboManager (combomanager.ts): counts every hit; SetMyUnit (the stage) gives it its particles */
  readonly combo = new ComboManager();
  readonly isUser = true;
  maxHP: number;
  nowHP: number;
  maxMP = 300;
  nowMP: number;
  stat: { atkPhysic: number; atkMagic: number; defPhysic: number; defMagic: number };
  damageData: DamageData = defaultDamageData();
  readonly hitList = new HitUnitList();
  /** unitCondition.bHit */
  attackSuccess = false;
  stopTime = 0;
  invincible = false;
  private invincibleTime: [number, number] = [-1, -1];
  forceInvincibleTime = 0;
  superArmor = false;
  flyCount = 0;
  attackerFront = true;
  alpha = 1;
  show = true;
  /** SetEnableAttackBox: attack-box name -> enabled (boxes not listed are enabled) */
  readonly attackBoxEnabled = new Map<string, boolean>();
  hitCount = 0;
  hittedCount = 0;
  lastDamage?: { time: number; react: ReactType; damage: number };

  // --- skills ---
  skillTables?: UserSkillTables;
  skillStates: Readonly<Record<number, string>> = ELSWORD_SKILL_STATES;
  /** the A S D C slots */
  readonly slots: (UserSkillSlot | undefined)[] = [undefined, undefined, undefined, undefined];
  /** m_NowStateData.m_fPowerRate of the skill states (others: 1) */
  private readonly statePowerRate = new Map<string, number>();
  private readonly stateSkill = new Map<string, number>();
  /** m_bSpecialAttackEventProcessedAtThisFrame */
  private specialAttackDone = false;
  /** the skill whose state is running (undefined in other states) */
  get nowSkill(): number | undefined { return this.stateSkill.get(this.nowState); }
  /** CX2GUUser::GetPowerRate */
  get powerRate(): number { return this.statePowerRate.get(this.nowState) ?? 1; }
  usedSkills = 0;
  /** the last refusal (cool time / MP), for the HUD */
  lastSkillFail?: { time: number; slot: number; reason: "cool" | "mp" | "condition" };
  // the state's effect sets (CommonFrameMove_EffectSet) and the skills' own particles / meshes
  private effectProgress = 0;
  private readonly liveEffectSets: { handle: unknown; conds: number[]; state: string }[] = [];
  private readonly stateHandles: { handle: unknown; kind: "particle" | "xmesh"; follow?: "tip" | "pos" }[] = [];

  // --- hyper mode / buffs ---
  readonly unitType = UT_ELSWORD;
  /** m_SoulGage.fNow (0..SOUL_PER_ORB) */
  nowSoul = 0;
  /** syncData.m_HyperModeCount: the orbs */
  hyperModeCount = 0;
  /** m_iLastStateHyperModeCount / m_iHyperModeCountUsed */
  lastStateHyperModeCount = 0;
  hyperModeCountUsed = 0;
  /** GetRemainHyperModeTime (the ChangeHyperMode behaviour sets it) */
  remainHyperModeTime = 0;
  forceHyperModeTime = 0;
  maxHyperModeTime: number;
  fullHyperMode = false;
  /** m_SocketData.m_fHyperModeTime (percent of the hyper time added) and GetHyperChargeSpeed */
  socketHyperModeTime = 0;
  hyperChargeSpeed = 0;
  /** CX2GameUnit's buffs (m_vecBuffTempletPtr, the buff render params) */
  readonly buffs: BuffManager;
  /** m_hHyperBoostRFoot / LFoot / RArm / LArm */
  private boostHandles: unknown[] = [];
  /** m_bUpMPThisFrame (AttackResult raises MP / soul once a frame) */
  private upMPThisFrame = false;
  hyperModeUsedCount = 0;

  // --- the way of the sword (ELSWORD_WAY_OF_SWORD; CX2ElswordGageData's point / state) ---
  /** WayOfSword.lua's constants (undefined: off) */
  readonly wayOfSword?: WayOfSwordConsts;
  /** GetWayOfSwordPoint (clamped to the thresholds) */
  wayOfSwordPoint = 0;
  /** GetWayOfSwordState (WayOfSwordState) */
  wayOfSwordState: WayOfSwordState = WayOfSwordState.CENTER;
  /** m_fDestructionRageTime: the super armor after a destruction rage (6 s) */
  destructionRageTime = 0;
  /** m_CommonState.m_Wait: ESSI_SWORD_WAIT in vigor / destruction */
  commonWait: string = S.WAIT;
  private hEffectVigor: unknown;
  private hEffectDestruction: unknown;

  private readonly fns: Record<string, StateFns>;

  constructor(readonly script: UserScript, lineMap: LineMap | LineQuery, clips: Clip[], opt: UserSimOptions) {
    this.lq = lineMap instanceof LineQuery ? lineMap : new LineQuery(lineMap);
    this.anim = new XSkinAnim(clips);
    if (opt.moveBone) this.anim.moveBone = opt.moveBone;
    this.rand = opt.rand ?? msvcRand(1);
    this.hooks = opt.hooks ?? {};
    this.name = opt.name ?? "player";
    this.pos = [...opt.pos];
    this.landPos = [...opt.pos];
    this.backupPos = [...opt.pos];
    this.lastTouchLine = this.backupLine = opt.lineIndex;
    this.gAccel = script.physic.gAccel;
    const line = this.lq.line(opt.lineIndex);
    if (line) this.dirVector = [...line.dirVector];
    this.dirDegree = line ? lineDirDegree(line.dirVector) : [0, 0, 0];
    this.dirDegree[2] = 0;
    this.setRight(opt.right ?? true);
    this.team = opt.team ?? 0;
    this.level = opt.level ?? 10;
    this.combat = new CombatStats(this.level, { ...NO_SOCKET_OPTIONS, ...opt.socket });
    this.combo.now = () => this.time;
    this.maxHP = this.nowHP = opt.hp ?? 8000;
    this.nowMP = opt.mp ?? 0;
    this.stat = opt.stat ? { ...opt.stat } : { atkPhysic: 1000, atkMagic: 1000, defPhysic: 300, defMagic: 300 };
    for (const n of opt.disabledAttackBoxes ?? ["Rfoot", "Lfoot", "Lhand2"]) this.attackBoxEnabled.set(n, false);
    if (opt.skills) this.setSkills(opt.skills.tables, opt.skills.slots, opt.skills.states);
    this.maxHyperModeTime = script.maxHyperModeTime ?? 30;
    this.hyperModeCount = Math.max(0, Math.min(MAX_HYPER_MODE_COUNT, opt.hyperModeCount ?? 0));
    this.buffs = new BuffManager(opt.buffs, this);
    if (opt.wayOfSword !== false) this.wayOfSword = opt.wayOfSword ?? WAY_OF_SWORD_DEFAULTS;
    if (this.wayOfSword && opt.wayOfSwordPoint) this.setWayOfSwordPoint(opt.wayOfSwordPoint);
    this.fns = this.defineStates();
    this.pendingState = opt.startState ?? S.START;
  }

  // --- what the NPCs see (NPCTargetUnit) ---
  get lineIndex(): number { return this.lastTouchLine; }
  set lineIndex(i: number) { this.lastTouchLine = this.backupLine = i; }
  get dead(): boolean { return this.nowHP <= 0 || this.gameState === GUSI_DIE; }
  get state(): UserState | undefined { return this.script.states[this.nowState]; }
  get line(): LineData | undefined { return this.lq.line(this.lastTouchLine); }
  get changePending(): boolean { return this.pendingState !== ""; }

  /** move the unit (gpusnap / tests): onto the line nearest to `pos` */
  teleport(pos: Vec3): void {
    const n = this.lq.nearestLine(pos);
    const p = n.pos ?? pos;
    this.pos = [...p]; this.landPos = [...p]; this.backupPos = [...p];
    if (n.line >= 0) this.lineIndex = n.line;
    this.speed = { x: 0, y: 0 };
  }

  // --- BuffUnit / HyperModeUnit (buffs.ts) ---
  get hyper(): HyperModeUnit { return this; }
  /** GetRandomFloat(): the random table at the unit's index */
  randomFloat(): number { return getRandomFloat(this.randomTableIndex); }
  additionalStat(bbt: number) { return this.combat.statByBehavior(bbt); }
  /** CX2GUUser::GetHyperModeTime: (force time, else max time x orbs used) + the socket's percent */
  getHyperModeTime(): number {
    const t = this.forceHyperModeTime > 0 ? this.forceHyperModeTime : this.maxHyperModeTime * this.lastStateHyperModeCount;
    return t + t * this.socketHyperModeTime * 0.01;
  }
  setForceHyperModeTime(t: number): void { this.forceHyperModeTime = t; }
  setRemainHyperModeTime(t: number): void { this.remainHyperModeTime = t; }
  /** EffectSetWithDamage: the buff's effect sets (the hyper potion's marker; NOT_USE for the awakening) */
  playBuffEffectSet(name: string, hyper: boolean, powerRate: number): unknown {
    this.note("effect", name);
    return this.hooks.playEffectSet?.(this, name, { hyper, powerRate, lifeTime: -1, useAnimationTiming: false });
  }
  stopBuffEffectSet(h: unknown): void { this.hooks.stopEffectSet?.(h); }
  setFullHyperMode(b: boolean): void { this.fullHyperMode = b; }
  /** CX2GUElsword_SwordMan::HyperModeBuffEffectStart: the HyperBoost trails (feet, upper arms) */
  hyperModeBuffEffectStart(): void {
    const names = ["HyperBoostRight", "HyperBoostLeft", "HyperBoostRight", "HyperBoostLeft"];
    for (let k = 0; k < 4; k++) {
      if (this.boostHandles[k] !== undefined) continue;
      this.boostHandles[k] = this.hooks.createParticle?.(this, names[k]!, [0, 0, 0], { major: false, minEmitRate: 0, maxEmitRate: 0 });
    }
  }
  /** CX2GameUnit::HyperModeBuffEffectOnFrameMove: emit by the time left, follow the bones (swapped facing left), trace on */
  hyperModeBuffEffectOnFrameMove(): void {
    const h = this.boostHandles;
    if (h.length < 4 || h.some((x) => x === undefined)) return;
    const r = this.remainHyperModeTime, m = this.maxHyperModeTime;
    const emit: [number, number] = r < m / 3 ? [15, 20] : r < m / 2 ? [20, 30] : [30, 40];
    const bones = this.right ? ["Bip01_R_Foot", "Bip01_L_Foot", "Bip01_R_UpperArm", "Bip01_L_UpperArm"] : ["Bip01_L_Foot", "Bip01_R_Foot", "Bip01_L_UpperArm", "Bip01_R_UpperArm"];
    for (let k = 0; k < 4; k++) {
      this.hooks.setParticleEmitRate?.(h[k], emit[0], emit[1]);
      const p = this.bonePos(bones[k]!);
      this.hooks.moveParticle?.(h[k], p, [...this.dirDegree]);
      this.hooks.setParticleTrace?.(h[k], true);
    }
  }
  /** HyperModeBuffEffectEnd: the trails go; m_iHyperModeCountUsed = 0 */
  hyperModeBuffEffectEnd(): void {
    for (const x of this.boostHandles) if (x !== undefined) this.hooks.destroyParticle?.(x);
    this.boostHandles = [];
    this.hyperModeCountUsed = 0;
  }
  /** ShowMinorParticleHyperModeTrace: the trails at their bones, emitting 30-40, trace on */
  private hyperModeTrace(): void {
    const bones = ["Bip01_R_Foot", "Bip01_L_Foot", "Bip01_R_UpperArm", "Bip01_L_UpperArm"];
    this.boostHandles.forEach((x, k) => {
      if (x === undefined) return;
      this.hooks.moveParticle?.(x, this.bonePos(bones[k]!), [...this.dirDegree]);
      this.hooks.setParticleEmitRate?.(x, 30, 40);
      this.hooks.setParticleTrace?.(x, true);
    });
  }
  /** GetBonePos (no pose: the unit's position + 100) */
  bonePos(name: string): Vec3 {
    return this.hooks.bonePos?.(this, name) ?? [this.pos[0], this.pos[1] + 100, this.pos[2]];
  }
  /** UpNowSoul (clamped to [0, max]) */
  upNowSoul(v: number): void { this.nowSoul = Math.max(0, Math.min(SOUL_PER_ORB, this.nowSoul + v)); }
  /** the running state is a skill's _HYPER state */
  get hyperState(): boolean { return this.nowState.endsWith("_HYPER"); }
  /** ChangeWorldColorByHyperMode */
  private changeWorldColorByHyperMode(): void { this.hooks.setWorldColor?.(this.remainHyperModeTime > 0 ? 0xffff0000 : 0xff222222); }

  // --- input ---
  press(k: UserKey): void { this.held.add(k); this.tapped.add(k); }
  release(k: UserKey): void { this.held.delete(k); }
  releaseAll(): void { this.held.clear(); }
  isHeld(k: UserKey): boolean { return this.held.has(k); }

  private setInputData(dt: number): void {
    this.beforeInput = this.input;
    const inp = emptyInput();
    for (const k of USER_KEYS) inp[k] = this.tracks[k].update(this.held.has(k) || this.tapped.has(k), dt);
    this.tapped.clear();
    if (this.canNotInputTime > 0) for (const k of USER_KEYS) inp[k] = noKey();
    if (this.canNotAttackTime > 0) { inp.z = noKey(); inp.x = noKey(); }
    if (this.canNotJumpTime > 0) inp.up = noKey();
    this.input = inp;
  }

  private note(kind: UserSimLogEntry["kind"], text: string): void {
    this.log.push({ time: this.time, kind, text });
    if (this.log.length > 200) this.log.splice(0, this.log.length - 200);
  }

  setRight(b: boolean): void {
    if (b === this.right) return;
    this.right = b;
    this.dirDegree[1] = flipDeg(this.dirDegree[1]);
  }

  /** StateChange: queue a state the script has (the last call in a frame wins). */
  stateChange(name: string): boolean {
    if (!this.script.states[name]) return false;
    this.pendingState = name;
    this.randomTableIndex = this.rand() % RANDOM_NUMBER_COUNT;
    return true;
  }

  // -------------------------------------------------------------------------
  // OnFrameMove

  step(dt: number): void {
    this.dt = dt;
    this.time += dt;
    this.frame++;
    // the input device keeps running while the unit is gone (no stale taps after a revive)
    this.setInputData(dt);
    this.specialAttackDone = false;
    // CX2UserSkillTree's cool times
    for (const sl of this.slots) if (sl && sl.coolTimeLeft > 0) sl.coolTimeLeft = Math.max(0, sl.coolTimeLeft - dt);
    if (this.gameState === GUSI_DIE) return;
    this.upMPThisFrame = false;
    // CX2GameUnit::OnFrameMove: OnFrameMoveBuff (then CheckAndUpdateAdditionalStat: the stats read the factors live)
    this.buffs.frameMove(dt);
    // OnFrameMove (IsLocalUnit): m_usRandomTableIndex = rand() % RANDOM_NUMBER_COUNT every 0.3 s
    this.randomSeedTimer += dt;
    if (this.randomSeedTimer > RANDOM_SEED_RESET_TIME) {
      this.randomSeedTimer = 0;
      this.randomTableIndex = this.rand() % RANDOM_NUMBER_COUNT;
    }
    if (this.stopTime > 0) {
      this.stopTime = Math.max(0, this.stopTime - dt);
      return;
    }
    // CommonFrameMoveFuture (bFrameStop false): m_pComboManager->OnFrameMove
    this.combo.onFrameMove(dt);
    // DoStateEndStartFuture
    if (this.pendingState) {
      const old = this.nowState;
      const next = this.pendingState;
      this.pendingState = "";
      if (old) { const f = this.fns[old]; this.commonStateEnd(); f?.end?.(); }
      this.nowState = next;
      this.note("state", `${old || "-"} -> ${next}`);
      this.commonStateStart();
      this.fns[next]?.start?.();
    }
    // DoFrameMoveFuture
    const f = this.fns[this.nowState];
    f?.frameMoveFuture?.();
    this.commonFrameMoveFuture();
    if (f?.eventProcess) f.eventProcess(); else this.commonEventProcess();
    // DoFrameMove
    f?.frameMove?.();
    this.commonFrameMove();
    this.backupPos = [...this.pos];
    this.backupLine = this.lastTouchLine;
  }

  private commonStateStart(): void {
    const st = this.state!;
    this.stateTime = 0;
    this.flags.fill(false);
    this.landConnect = st.landConnect;
    this.applyAnimMove = st.applyAnimMove;
    // PlayAnimationWaitStart: WAIT plays "Fatal" at 25% HP or less
    let anim = st.animName;
    if (st.name === S.WAIT) anim = this.nowHP <= this.maxHP * 0.25 ? "Fatal" : "Wait";
    // PlayAnimationSwordWaitStart: Fatal under 25 % HP, else Wait_W0 (vigor) / Wait_W1 (destruction) / Wait
    if (st.name === S.SWORD_WAIT) {
      const w = this.wayOfSwordState;
      anim = this.maxHP * 0.25 >= this.nowHP ? "Fatal" : w === WayOfSwordState.VIGOR ? "Wait_W0" : w === WayOfSwordState.DESTRUCTION ? "Wait_W1" : "Wait";
    }
    this.anim.changeAnimByName(anim, this.bTransitionChange && st.transition);
    this.anim.play(PLAY_TYPE[st.playType] ?? "XAP_ONE_WAIT");
    this.anim.setPlaySpeed(st.animSpeed);
    this.anim.resetOneshot();
    if (st.speedX !== undefined) this.speed.x = st.speedX;
    if (st.speedY !== undefined) this.speed.y = st.speedY;
    this.passive = { x: st.passiveSpeedX, y: st.passiveSpeedY };
    this.speedTimeIndex = 0;
    this.invincibleTime = [st.invincible[0], st.invincible[1]];
    this.invincible = st.invincible[0] <= 0 && st.invincible[1] > 0;
    this.superArmor = st.superArmor;
    // SetDamageDataFromLUA( "DAMAGE_DATA" ), bHit
    this.damageData = st.damageData ? structuredClone(st.damageData) : defaultDamageData();
    const pr = this.powerRate;
    this.damageData.damage = { physic: this.damageData.damage.physic * pr, magic: this.damageData.damage.magic * pr };
    this.effectProgress = 0;
    this.hitList.clear();
    for (const n of this.damageData.enableAttackBox) this.attackBoxEnabled.set(n, true);
    for (const n of this.damageData.disableAttackBox) this.attackBoxEnabled.set(n, false);
    for (const n of st.enableAttackBox) this.attackBoxEnabled.set(n, true);
    for (const n of st.disableAttackBox) this.attackBoxEnabled.set(n, false);
    this.attackSuccess = false;
  }

  private commonStateEnd(): void {
    const st = this.state;
    if (!st) return;
    this.bTransitionChange = st.transition;
    for (const n of st.enableAttackBox) this.attackBoxEnabled.set(n, false);
    for (const n of st.disableAttackBox) this.attackBoxEnabled.set(n, true);
    if (st.flipDirEnd) this.setRight(!this.right);
    // FadeWorldColor( GetOriginColor(), 1 )
    this.hooks.fadeWorldColorToOrigin?.(1);
    this.anim.applyMotionOffset = true;
    this.deleteEffectSets((e) => st.deleteEffectSetOnStateEnd && e.state === st.name, UserEffectSetDelete.ESDC_STATE_END);
    this.stateHandles.length = 0;
  }

  private commonFrameMoveFuture(): void {
    const st = this.state;
    if (!st) return;
    const dt = this.dt;
    // SPEED_TIME (m_vecSpeedFactor): 1 add, 2 set, 3 passive
    const at = this.anim.currTime;
    while (this.speedTimeIndex < st.speedTime.length && st.speedTime[this.speedTimeIndex]!.time <= at) {
      const t = st.speedTime[this.speedTimeIndex++]!;
      if (t.flag === 1) { this.speed.x += t.x; this.speed.y += t.y; }
      else if (t.flag === 2) { this.speed.x = t.x; this.speed.y = t.y; }
      else if (t.flag === 3) { this.passive.x = t.x; this.passive.y = t.y; }
    }
    this.stateTime += dt;
    const dec = (v: number) => (v > 0 ? Math.max(0, v - dt) : v);
    this.canNotAttackTime = dec(this.canNotAttackTime);
    this.canNotJumpTime = dec(this.canNotJumpTime);
    this.canNotInputTime = dec(this.canNotInputTime);
    this.reAttackZ1Time -= dt;
    this.reDashJumpXTime = dec(this.reDashJumpXTime);
    this.anim.frameMove(dt);
    this.physicProcess();
    if (this.passive.x !== -1) this.speed.x = this.passive.x;
    if (this.passive.y !== -1) this.speed.y = this.passive.y;
    // while( FlushSoul( 100 ) ): an orb (at most 3; Dama.ogg for a new one)
    while (this.nowSoul >= SOUL_PER_ORB) {
      this.nowSoul -= SOUL_PER_ORB;
      this.hyperModeCount++;
      if (this.hyperModeCount > MAX_HYPER_MODE_COUNT) this.hyperModeCount = MAX_HYPER_MODE_COUNT;
      else { this.note("sound", "Dama.ogg"); this.hooks.playSound?.({ time: this.anim.currTime, name: "Dama.ogg", rate: 100 }); }
    }
  }

  private commonFrameMove(): void {
    const st = this.state;
    if (!st) return;
    const dt = this.dt;
    const at = this.anim.currTime;
    // CommonFrameMove: bSuperArmor back to the state's (m_bStateSuperArmor), then SUPER_ARMOR_TIME's windows
    this.superArmor = st.superArmor || st.superArmorTimes.some((w) => at >= w.start && at <= w.end);
    for (const s of st.sounds) {
      if (this.anim.eventTimerOneshot(s.time) && (s.rate >= 100 || this.rand() % 100 < s.rate)) {
        this.note("sound", s.name);
        this.hooks.playSound?.(s);
      }
    }
    // CommonFrameMove_EffectSet
    while (this.effectProgress < st.effectSets.length) {
      const es = st.effectSets[this.effectProgress]!;
      if (!(es.start === 0 || at >= es.start)) break;
      this.effectProgress++;
      const h = this.playEffectSet(es.name, undefined, es.start === 0);
      if (h !== undefined) this.liveEffectSets.push({ handle: h, conds: es.deleteConditions, state: st.name });
    }
    // STOP_OTHER_UNIT (dungeon: half the time within 800, the whole time within 700)
    for (const so of st.stopOtherUnit) {
      if (!this.anim.eventTimerOneshot(so.time)) continue;
      this.hooks.stopOtherUnit?.(this, so.stopTime / 2, 800);
      this.hooks.stopOtherUnit?.(this, so.stopTime, 700);
    }
    if (this.damageData.reAttack) this.hitList.decay(dt);
    // ATTACK_TIME windows (CommonFrameMove_AttackTime): DamageCheck -> bHit
    for (const w of st.attackTimes) if (at > w.start && at < w.end) this.attackCheck();
    // CommonFrameMove_Invincible
    if (this.invincibleTime[0] !== -1 && this.invincibleTime[1] !== -1) this.invincible = this.invincibleTime[0] <= at && this.invincibleTime[1] > at;
    else if (this.forceInvincibleTime <= 0) this.invincible = false;
    this.forceInvincibleTime = Math.max(0, this.forceInvincibleTime - dt);
    if (this.forceInvincibleTime > 0) this.invincible = true;
    // CX2GUElsword_SwordMan::CommonFrameMove (after CX2GUUser's)
    if (this.wayOfSword) { this.wayOfSwordStateChange(); this.destructionRageFrameMove(); }
  }

  // -------------------------------------------------------------------------
  // the way of the sword (CX2GUElsword_SwordMan, ELSWORD_WAY_OF_SWORD)

  /** SetWayOfSwordPoint: clamped to [DestStateThreshold, VigorStateThreshold] */
  setWayOfSwordPoint(p: number): void {
    const c = this.wayOfSword;
    if (!c) return;
    this.wayOfSwordPoint = Math.max(c.Const_DestStateThreshold, Math.min(c.Const_VigorStateThreshold, p));
  }

  /** WayOfSwordStateChange: the point's state; entering / leaving vigor or destruction starts / ends it */
  private wayOfSwordStateChange(): void {
    const c = this.wayOfSword!;
    const next = wayOfSwordStateOf(c, this.wayOfSwordPoint);
    const now = this.wayOfSwordState;
    const W = WayOfSwordState;
    if (next === W.VIGOR && now !== W.VIGOR) {
      if (now === W.DESTRUCTION) this.endSwordmanDestruction();
      this.startSwordmanVigor();
      this.wayOfSwordState = W.VIGOR;
    } else if (next === W.DESTRUCTION && now !== W.DESTRUCTION) {
      if (now === W.VIGOR) this.endSwordmanVigor();
      this.startSwordmanDestruction();
      this.wayOfSwordState = W.DESTRUCTION;
    } else if (next === W.TOWARD_VIGOR && now !== W.TOWARD_VIGOR && now !== W.VIGOR) {
      if (now === W.DESTRUCTION) this.endSwordmanDestruction();
      this.wayOfSwordState = W.TOWARD_VIGOR;
    } else if (next === W.TOWARD_DESTRUCTION && now !== W.TOWARD_DESTRUCTION && now !== W.DESTRUCTION) {
      if (now === W.VIGOR) this.endSwordmanVigor();
      this.wayOfSwordState = W.TOWARD_DESTRUCTION;
    } else if (next === W.CENTER && now !== W.CENTER) {
      if (now === W.VIGOR) this.endSwordmanVigor();
      else if (now === W.DESTRUCTION) this.endSwordmanDestruction();
      this.wayOfSwordState = W.CENTER;
    }
  }

  private wosSound(name: string): void {
    this.note("sound", name);
    this.hooks.playSound?.({ time: this.anim.currTime, name, rate: 100 });
  }

  /**
   * Start_SwordmanVigor: EffectSet_VigorStart, the blue world flash (fading back in 4 s), the voice,
   * wait = ESSI_SWORD_WAIT. (The anim / move speed factors it computes go to SetVecMoveSpeedFactor,
   * whose body is commented out in this client.)
   */
  private startSwordmanVigor(): void {
    this.note("effect", "EffectSet_VigorStart");
    this.hEffectVigor = this.hooks.playEffectSet?.(this, "EffectSet_VigorStart", { hyper: false, powerRate: 1, lifeTime: -1, useAnimationTiming: false });
    this.hooks.setWorldColor?.(0xff222255);
    this.hooks.fadeWorldColorToOrigin?.(4);
    this.wosSound("elsword_vitality_use_VOX.ogg");
    this.commonWait = S.SWORD_WAIT;
  }
  /** End_SwordmanVigor: stop the start set, EffectSet_VigorEnd, the end sound, wait = USI_WAIT */
  private endSwordmanVigor(): void {
    if (this.hEffectVigor !== undefined) this.hooks.stopEffectSet?.(this.hEffectVigor);
    this.hEffectVigor = undefined;
    this.note("effect", "EffectSet_VigorEnd");
    this.hooks.playEffectSet?.(this, "EffectSet_VigorEnd", { hyper: false, powerRate: 1, lifeTime: -1, useAnimationTiming: false });
    this.wosSound("elsword_vitality_end.ogg");
    this.commonWait = S.WAIT;
  }
  /** Start_SwordmanDestruction: EffectSet_DestructionStart, the red world flash (4 s), the voice */
  private startSwordmanDestruction(): void {
    this.note("effect", "EffectSet_DestructionStart");
    this.hEffectDestruction = this.hooks.playEffectSet?.(this, "EffectSet_DestructionStart", { hyper: false, powerRate: 1, lifeTime: -1, useAnimationTiming: false });
    this.hooks.setWorldColor?.(0xff552222);
    this.hooks.fadeWorldColorToOrigin?.(4);
    this.wosSound("elsword_demolition_use_VOX.ogg");
    this.commonWait = S.SWORD_WAIT;
  }
  private endSwordmanDestruction(): void {
    if (this.hEffectDestruction !== undefined) this.hooks.stopEffectSet?.(this.hEffectDestruction);
    this.hEffectDestruction = undefined;
    this.note("effect", "EffectSet_DestructionEnd");
    this.hooks.playEffectSet?.(this, "EffectSet_DestructionEnd", { hyper: false, powerRate: 1, lifeTime: -1, useAnimationTiming: false });
    this.wosSound("elsword_demolition_end.ogg");
    this.commonWait = S.WAIT;
  }

  /** DestructionRageFrameMove: without the state's super armor the rage time runs down and keeps the super armor */
  private destructionRageFrameMove(): void {
    if (this.isSuperArmor()) return;
    this.destructionRageTime -= this.dt;
    if (this.destructionRageTime < 0) this.destructionRageTime = 0;
    else this.superArmor = true;
  }

  /**
   * DoStateDestructionRage: +DestRageWSPGain, super armor for 6 s, stopped, ESSI_DESTRUCTION_RAGE,
   * MonsterAngryWind + Counter_Particle01 at the waist, ELSWORD_ANGRY_WIND, the camera shake.
   * (The extra-damage cures and the groggy time are not ported.)
   */
  private doStateDestructionRage(): void {
    const c = this.wayOfSword!;
    this.setWayOfSwordPoint(this.wayOfSwordPoint + c.Const_DestRageWSPGain * c.GameModeConst_NPC_Hit);
    this.superArmor = true;
    this.destructionRageTime = 6;
    this.speed.x = 0;
    this.speed.y = 0;
    this.stateChange(S.DESTRUCTION_RAGE);
    const pos: Vec3 = [this.pos[0], this.pos[1] + 80, this.pos[2]];
    for (const n of ["MonsterAngryWind", "Counter_Particle01"]) this.hooks.createParticle?.(this, n, pos, { major: true });
    this.note("effect", "ELSWORD_ANGRY_WIND");
    this.hooks.createDamageEffect?.(this, "ELSWORD_ANGRY_WIND", this.powerRate, pos, [...this.dirDegree], this.landPos[1]);
    this.hooks.upDownCrashCamera?.(30, 0.4);
  }

  /** GetFinalDamage_WayOfSword (the attacker side of GetFinalDamage) */
  finalDamageWayOfSword(type: number): number { return this.wayOfSword ? finalDamageWayOfSword(type, this.wayOfSwordState) : 1; }

  /** CommonRender_Prepare: RT_CARTOON_BLACK_EDGE with CTT_SKYBLUE (vigor) / CTT_SCARLET (destruction), white outline */
  get wayOfSwordCartoonTexType(): number {
    return this.wayOfSwordState === WayOfSwordState.VIGOR ? CTT_SKYBLUE : this.wayOfSwordState === WayOfSwordState.DESTRUCTION ? CTT_SCARLET : 0;
  }

  /**
   * AttackResult's once-a-frame part (IsMyUnit, !m_bUpMPThisFrame): the WSP for the attack
   * (CalcWayOfSwordPoint with DAMAGE's rates) and the MP rate in vigor (CalcVigorMpUpOnAttack).
   */
  private wayOfSwordOnAttack(d: DamageData): number {
    const c = this.wayOfSword;
    if (!c) return 1;
    const state = this.wayOfSwordState;
    this.setWayOfSwordPoint(this.wayOfSwordPoint + calcWayOfSwordPoint(c, d.wayOfSwordType, d.damage.physic + d.damage.magic, state));
    return calcVigorMpUpOnAttack(d.wayOfSwordType, state);
  }

  /** DamageManager::DamageCheck( &m_DamageData ) and AttackResult for what it hit */
  private attackCheck(): void {
    if (!this.hooks.damageCheck) return;
    const hits = this.hooks.damageCheck(this, this.damageData);
    if (!hits.length) return;
    this.attackSuccess = true;
    for (const h of hits) {
      if (h.react === ReactType.NO_DAMAGE || h.react === ReactType.SENSOR) continue;
      // AttackResult (IsMyUnit, !m_bUpMPThisFrame): the way of the sword's WSP and MP rate,
      // UpNowMpPerHitOthers( HIT_ADD_MP, 0, rate ) (dungeon: x0.8) and UpNowSoul( 1 * (1 + GetHyperChargeSpeed()) )
      // under 3 orbs, not for HP / MP_PERCENT_UP — once a frame
      if (!this.upMPThisFrame) {
        const rate = this.wayOfSwordOnAttack(this.damageData);
        this.upNowMpPerHitOthers(this.damageData.hitAddMP, rate);
        if (this.hyperModeCount < MAX_HYPER_MODE_COUNT && !(this.damageData.hpPercentUp > 0) && !(this.damageData.mpPercentUp > 0)) this.upNowSoul(1 * (1 + this.hyperChargeSpeed));
        this.upMPThisFrame = true;
      }
      this.stopTime = this.damageData.stopTimeAtt;
      if (h.react !== ReactType.DUMMY_DAMAGE) this.hitCount++;
      this.note("hit", `hit ${ReactType[h.react]}`);
      // AttackResult: SetCurrentDamage( pDefender->GetFinalDamage( &m_DamageData ) ) + AddCombo (not for HP / MP_PERCENT_UP)
      if (!(this.damageData.hpPercentUp > 0) && !(this.damageData.mpPercentUp > 0)) this.combo.addCombo(h.baseDamage, this.level);
      this.hooks.attackResult?.(this, h);
    }
  }

  /**
   * CEffect::AttackResult's owner part for one of the user's damage effects: the MP per hit
   * (UpNowMpPerHitOthersWithDamageEffect: HIT_ADD_MP), the hit stop and the hit count.
   */
  effectAttackResult(data: DamageData, h: HitResult): void {
    if (h.react === ReactType.NO_DAMAGE || h.react === ReactType.SENSOR) return;
    // CEffect::AttackResult with the owner's !GetUpMPThisFrame(): the way of the sword's WSP / MP rate,
    // UpNowMpPerHitOthersWithDamageEffect( HIT_ADD_MP ) and UpNowSoul( 1 * (1 + GetHyperChargeSpeed()) ) under 3 orbs;
    // then SetUpMPThisFrame( true )
    if (!this.upMPThisFrame) {
      const rate = this.wayOfSwordOnAttack(data);
      this.upNowMpPerHitOthers(data.hitAddMP, rate);
      if (this.hyperModeCount < MAX_HYPER_MODE_COUNT && !(data.hpPercentUp > 0) && !(data.mpPercentUp > 0)) this.upNowSoul(1 * (1 + this.hyperChargeSpeed));
      this.upMPThisFrame = true;
    }
    this.stopTime = data.stopTimeAtt;
    if (h.react !== ReactType.DUMMY_DAMAGE) this.hitCount++;
    this.note("hit", `effect hit ${ReactType[h.react]}`);
    // CEffect::AttackResult: AddCombo with the current damage the NPC's DamageReact set (not for HP / MP_PERCENT_UP, NO_DAMAGE)
    if (!(data.hpPercentUp > 0) && !(data.mpPercentUp > 0) && !data.noDamage) this.combo.addCombo(h.damage, this.level);
  }

  isSuperArmor(): boolean { return this.superArmor; }

  /** CX2GameUnit::UpNowMpPerHitOthers( fHitAddMp, 0, fRel ) in a dungeon: UpNowMp( HIT_ADD_MP x 0.8 x rate ) */
  private upNowMpPerHitOthers(hitAddMP: number, rate: number): void {
    this.nowMP = Math.max(0, Math.min(this.maxMP, this.nowMP + hitAddMP * 0.8 * rate));
  }

  // -------------------------------------------------------------------------
  // DamageReact

  /** CX2GUUser::DamageReact + DamageReactStateChange: what a hit does to this unit. */
  damageReact(hit: DamageHit): ReactType {
    const d = hit.data;
    const react = d.reactType;
    if (this.dead) return ReactType.NO_DAMAGE;
    if (this.invincible && react !== ReactType.THROW) return ReactType.NO_DAMAGE;
    if (react === ReactType.CREATE_DAMAGE_EFFECT || react === ReactType.CREATE_EFFECT_SET) return react;
    if (d.forceFly) this.flyCount = 0;
    else if (react === ReactType.UP || react === ReactType.FLY || react === ReactType.DRAG_UP) this.flyCount++;
    const a = hit.attacker.pos;
    let front = this.dirVector[0] * (a[0] - this.pos[0]) + this.dirVector[2] * (a[2] - this.pos[2]) >= 0;
    if (!this.right) front = !front;
    this.attackerFront = front;
    const sa = this.isSuperArmor();
    if (!sa && react !== ReactType.NO_DAMAGE && react !== ReactType.DUMMY_DAMAGE) {
      this.speed.x = react === ReactType.FLIP_SAME_DIR ? -d.backSpeed.x : front ? -d.backSpeed.x : d.backSpeed.x;
      this.stopTime = d.stopTimeDef;
    }
    // CX2GUElsword_SwordMan::DamageReact: in destruction, a valid hit on the ground without super armor
    // (and the rage time over) is a destruction rage: +100 % damage reduction and DoStateDestructionRage
    // instead of the react (no revenge / reflect here)
    const validReact = react !== ReactType.NO_DAMAGE && react !== ReactType.DUMMY_DAMAGE && react !== ReactType.SENSOR;
    const rage = !!this.wayOfSword && this.wayOfSwordState === WayOfSwordState.DESTRUCTION && !sa && this.destructionRageTime <= 0
      && validReact && !this.invincible && this.nowHP > 0 && this.footOnLine;
    let damage = 0, critical = false;
    if (react !== ReactType.NO_DAMAGE && react !== ReactType.SENSOR && !d.noDamage) {
      damage = finalDamage(d, attackPower(hit), {
        physic: this.stat.defPhysic, magic: this.stat.defMagic, finalDefenceMultiplier: this.combat.finalDefenceMultiplierValue, damageReducePercent: rage ? 100 : 0,
      });
      hit.baseDamage = damage;
      if (hit.attacker.combat) {
        const c = rollCritical(d, hit.attacker.combat, this);
        if (c.critical) { critical = true; damage *= c.multiplier; }
      }
      this.nowHP = Math.max(0, this.nowHP - damage);
      // DamageReact (IsMyUnit, !m_bUpMPThisFrame): UpNowMp( GetChargeMpHitted() ) = 3 x 0.8 (dungeon) x the
      // vigor rate (CalcVigorMpUpOnDamageReact), UpNowSoul( 2 * (1 + GetHyperChargeSpeed()) ) under 3 orbs (not for HP_PERCENT_UP)
      if (!this.upMPThisFrame) {
        const rate = this.wayOfSword ? calcVigorMpUpOnDamageReact(this.wayOfSwordState) : 1;
        this.nowMP = Math.min(this.maxMP, this.nowMP + 3 * 0.8 * rate);
        if (this.hyperModeCount < MAX_HYPER_MODE_COUNT && !(d.hpPercentUp > 0)) this.upNowSoul(2 * (1 + this.hyperChargeSpeed));
        this.upMPThisFrame = true;
      }
      this.hittedCount++;
      this.lastDamage = { time: this.time, react, damage };
      hit.finalDamage = damage;
    }
    if (rage) this.doStateDestructionRage();
    else if (!sa) this.damageReactStateChange(d, react, front);
    // the WSP for being hit (IsMyUnit, valid react, not invincible, alive): CalcWayOfSwordPointOnDamageReact
    if (this.wayOfSword && validReact && !this.invincible && this.nowHP > 0) {
      this.setWayOfSwordPoint(this.wayOfSwordPoint + calcWayOfSwordPointOnDamageReact(this.wayOfSword, this.wayOfSwordState));
    }
    if (!sa && react !== ReactType.NO_DAMAGE && react !== ReactType.DUMMY_DAMAGE && react !== ReactType.SENSOR) {
      const name = this.nowState, flag = !!this.state?.deleteEffectSetOnDamageReact;
      this.deleteEffectSets((e) => flag && e.state === name, UserEffectSetDelete.ESDC_DAMAGE_REACT);
    }
    this.note("hit", `damaged ${ReactType[react]} ${damage.toFixed(0)}${critical ? " CRITICAL" : ""} (HP ${this.nowHP.toFixed(0)})`);
    this.hooks.damaged?.(this, hit, react, damage, critical);
    return react;
  }

  /** UnitToUnit's miss (the hit / dodge roll failed): no DamageReact */
  evaded(hit: DamageHit): void {
    this.note("hit", "miss");
    this.hooks.evaded?.(this, hit);
  }

  private damageReactStateChange(d: DamageData, react: ReactType, front: boolean): void {
    const low = this.pos[1] - this.landPos[1] < R * 7;
    const flyY = () => (this.flyCount > 2 ? d.backSpeed.y / (this.flyCount - 1) : d.backSpeed.y);
    switch (react) {
      case ReactType.SMALL_DAMAGE: case ReactType.FLIP_SAME_DIR:
        if (low && this.footOnLine) this.stateChange(front ? S.SMALL_F : S.SMALL_B);
        else { this.speed.y = d.backSpeed.y; this.stateChange(S.AIR_SMALL); }
        break;
      case ReactType.BIG_DAMAGE:
        if (low && this.footOnLine) this.stateChange(front ? S.BIG_F : S.BIG_B);
        else { this.speed.y = d.backSpeed.y; this.stateChange(S.AIR_SMALL); }
        break;
      case ReactType.DOWN:
        if (this.footOnLine) this.stateChange(front ? S.DOWN_F : S.DOWN_B);
        else { this.speed.y = d.backSpeed.y; this.stateChange(S.AIR_DOWN); }
        break;
      case ReactType.UP:
        this.speed.y = flyY();
        this.stateChange(S.AIR_UP);
        break;
      case ReactType.FLY: case ReactType.DRAG_UP:
        this.speed.y = flyY();
        this.stateChange(front ? S.AIR_FLY_F : S.AIR_FLY_B);
        break;
      default:
        break;
    }
    // HP 0 on the ground: the die state right away
    if (this.nowHP <= 0 && this.footOnLine && react !== ReactType.UP && react !== ReactType.FLY && react !== ReactType.DRAG_UP) this.stateChange(front ? S.DIE_F : S.DIE_B);
  }

  // -------------------------------------------------------------------------
  // PhysicProcess

  private physicProcess(): void {
    const lq = this.lq;
    const dt = this.dt;
    const ph = this.script.physic;
    let lt = this.lastTouchLine;
    let pLine = lq.line(lt);
    if (!pLine || !pLine.enable) {
      const n = lq.nearestLine(this.pos);
      if (pLine && !pLine.enable) this.pos[1] -= DOWN_STEP;
      lt = this.lastTouchLine = n.line;
      pLine = lq.line(lt);
      if (!pLine) return;
    }
    const p: Vec3 = [...this.pos];
    const org: Vec3 = [...this.backupPos];
    let orgLine = pLine;
    if (lt !== this.backupLine) {
      const o = lq.line(this.backupLine);
      if (o) orgLine = o; else this.backupLine = lt;
    }
    let activeX = 0, activeY = 0;
    if (this.speed.x >= 0) {
      this.speed.x -= ph.reloadAccel * dt;
      if (this.speed.x <= 0) this.speed.x = 0; else activeX = this.speed.x * dt;
    } else {
      this.speed.x += ph.reloadAccel * dt;
      if (this.speed.x >= 0) this.speed.x = 0; else activeX = this.speed.x * dt;
    }
    let buoyancy = 1;
    if (pLine.underWater && this.pos[1] <= pLine.waterHeight) buoyancy = pLine.buoyancy;
    if (!this.landConnect) {
      this.speed.y -= this.gAccel * dt * buoyancy;
      if (this.speed.y <= ph.maxGSpeed * buoyancy) this.speed.y = ph.maxGSpeed * buoyancy;
      this.speed.y -= this.downAccel * dt;
      if (this.speed.y <= ph.maxGSpeed * buoyancy) this.speed.y = ph.maxGSpeed * buoyancy;
      activeY = this.speed.y * dt;
    } else { this.speed.y = 0; activeY = 0; }
    this.dirVector = [...pLine.dirVector];
    let slow = 1;
    if (pLine.underWater && this.pos[1] <= pLine.waterHeight) slow *= pLine.resistance;
    const sign = this.right ? 1 : -1;
    const d: Vec3 = this.footOnLine ? [...this.dirVector] : [this.dirVector[0], 0, this.dirVector[2]];
    for (let k = 0; k < 3; k++) p[k]! += sign * d[k]! * activeX * slow;
    if (this.footOnLine) for (let k = 0; k < 3; k++) p[k]! += pLine.dirVector[k]! * pLine.speed * dt;
    if (this.applyAnimMove) {
      p[0] += sign * this.dirVector[0] * this.anim.motionOffset[0];
      p[2] += sign * this.dirVector[2] * this.anim.motionOffset[0];
    }
    if (this.speed.y > 0 && !lq.canPassUp(this.pos)) {
      p[1] = this.pos[1];
      this.speed.y = 0;
    } else p[1] += activeY;
    if (lq.crossedWall(org, p)) {
      p[0] = org[0]; p[2] = org[2];
      lt = this.lastTouchLine = this.backupLine;
    }
    let land: Vec3 = [...this.landPos];
    const hit = lq.isOnLine(p, R, lt);
    if (hit) {
      land = hit.pos; lt = hit.line;
      if (this.speed.y > 0) { p[0] = land[0]; p[2] = land[2]; }
      else { p[0] = land[0]; p[1] = land[1]; p[2] = land[2]; this.speed.y = 0; this.downAccel = 0; }
    } else {
      const con = this.landConnect ? lq.isOnLineConnect(p, lt, R) : undefined;
      if (con) {
        land = con.pos; lt = con.line;
        p[0] = land[0]; p[1] = land[1]; p[2] = land[2];
        this.speed.y = 0; this.downAccel = 0;
      } else {
        let onStart = dist3(land, orgLine.startPos) < R && orgLine.beforeLine === -2 && lt === this.backupLine;
        let onEnd = !onStart && dist3(land, orgLine.endPos) < R && orgLine.nextLine === -2 && lt === this.backupLine;
        if (orgLine.lineType === LineType.MONSTER_ROAD || orgLine.lineType === LineType.WALL) onStart = onEnd = false;
        if (onStart || onEnd) {
          if (p[1] < land[1]) p[1] = land[1];
          const lp = lq.landPosition(p, R, lt);
          land = lp.pos; lt = lp.line;
          p[0] = land[0]; p[2] = land[2];
        } else {
          const cd = lq.canDown(p, R, land, lt, false, false, false);
          land = cd.pos;
          if (cd.ok) {
            lt = cd.line ?? lt;
            p[0] = land[0]; p[2] = land[2];
          } else {
            p[0] = org[0]; p[2] = org[2];
            lt = this.backupLine;
            if (p[1] < land[1]) p[1] = land[1];
          }
        }
      }
    }
    if (lt < 0 || !lq.line(lt)) {
      const n = lq.nearestLine(p);
      lt = n.line;
      if (n.pos) land = n.pos;
    }
    this.lastTouchLine = lt;
    this.landPos = land;
    const nl = lq.line(lt);
    if (nl) {
      const old = this.right;
      this.right = true;
      this.dirDegree = lineDirDegree(nl.dirVector);
      this.dirDegree[2] = 0;
      this.setRight(old);
      this.dirVector = [...orgLine.dirVector];
    }
    this.pos = p;
    this.footOnLine = Math.abs(p[1] - land[1]) < 1 && this.speed.y <= 0;
    if (this.footOnLine && this.speed.y < 0) this.speed.y = 0;
  }

  // -------------------------------------------------------------------------
  // event helpers

  private get t(): number { return this.anim.currTime; }
  private get i(): UserInputData { return this.input; }

  /** CommonEventProcess: HP <= 0 on the ground -> DIE_FRONT / DIE_BACK */
  private commonEventProcess(): void {
    if (this.nowHP <= 0 && this.footOnLine && this.nowState !== S.DIE_F && this.nowState !== S.DIE_B) this.stateChange(this.attackerFront ? S.DIE_F : S.DIE_B);
  }

  /** a ground state that lost its footing: JUMP_DOWN, 1.5 line radii lower */
  private fall(to: string = S.JUMP_DOWN): boolean {
    if (this.footOnLine) return false;
    this.stateChange(to);
    this.pos[1] -= DOWN_STEP;
    return true;
  }
  private jumpUp(): void { this.stateChange(S.JUMP_UP); this.speed.y = this.script.physic.jumpSpeed; this.pos[1] += R; }
  private canDownHere(): boolean { return this.lq.canDown(this.pos, R, [...this.landPos], this.lastTouchLine, false, false, true).ok; }
  private downJump(to: string = S.JUMP_DOWN): void { this.stateChange(to); this.pos[1] -= DOWN_STEP; }
  private z1Ok(): boolean { return this.i.z.one && (this.reAttackZ1Right !== this.right || this.reAttackZ1Time <= 0); }
  private arrowsHeld(): boolean { const i = this.i; return i.up.pure || i.down.pure || i.left.pure || i.right.pure; }
  /** ELSE_IF_KEY_PRESSED_AT_SKIP_POINT_C (arrows, A S D C; Q W E R are not simulated) / _ZXC */
  private skipC(): boolean { const i = this.i; return this.arrowsHeld() || i.a.pure || i.s.pure || i.d.pure || i.c.pure; }
  /** SKILL_CANCEL_AFTER( t ) (SKILL_CANCEL_BY_HYPER_MODE: the hyper mode key too) */
  private skillCancel(t: number): boolean {
    if (!(t >= 0 && this.t > t)) return false;
    return this.specialAttack() || this.hyperIfPossible();
  }
  /** ELSE_IF_CAN_HYPER_MODE_THEN_STATE_CHANGE( USI_HYPER_MODE ) (no black holes here; Elsword cannot re-awaken in hyper) */
  canHyperMode(): boolean { return this.i.ctrl.one && this.hyperModeCount > 0 && this.remainHyperModeTime <= 0 && !!this.script.states[S.HYPER]; }
  private inVigorOrDestruction(): boolean { return this.wayOfSwordState === WayOfSwordState.VIGOR || this.wayOfSwordState === WayOfSwordState.DESTRUCTION; }
  private hyperIfPossible(): boolean {
    if (!this.canHyperMode()) return false;
    this.stateChange(S.HYPER);
    return true;
  }
  /** WALK_CANCEL_AFTER( t ) */
  private walkCancel(t: number): boolean {
    if (!(t >= 0 && this.t > t && (this.i.right.pure || this.i.left.pure))) return false;
    this.stateChange(S.WAIT);
    return true;
  }
  /** DASH_CANCEL_AFTER( t ) */
  private dashCancel(t: number): boolean {
    if (!(t >= 0 && this.t > t && (this.i.right.pureDouble || this.i.left.pureDouble))) return false;
    this.dashIfPossible();
    return true;
  }
  private skipZXC(): boolean { return this.skipC() || this.i.z.pure || this.i.x.pure; }
  private facingHeld(): boolean { return (this.i.right.pure && this.right) || (this.i.left.pure && !this.right); }
  private oppositeHeld(): boolean { return (this.i.left.pure && this.right) || (this.i.right.pure && !this.right); }
  private cancelOnDirChange(n: number): void { if (this.oppositeHeld()) for (let k = 0; k < n; k++) this.flags[k] = false; }
  /** ELSE_IF_STATE_CHANGE_ON_ / _ON_EX_ (returns true when the state changed) */
  private on(f: number, inStart: number, inEnd: number, change: number, cond: boolean, next: string): boolean {
    if (this.flags[f] && this.t > change) { this.stateChange(next); this.flags[f] = false; return true; }
    if (cond && this.t < inEnd && this.t >= inStart) this.flags[f] = true;
    return false;
  }
  private onEpt(f: number, ept: number, cond: boolean, next: string, fallback: [number, number, number]): boolean {
    const e = this.state?.eventTimes[ept];
    return e ? this.on(f, e.keyInputStart, e.keyInputEnd, e.stateChange, cond, next) : this.on(f, fallback[0], fallback[1], fallback[2], cond, next);
  }
  private dashIfPossible(): void { this.stateChange(S.DASH); }
  private get animEnd(): boolean { return this.anim.animEnd; }
  private get walk(): number { return this.script.physic.walkSpeed; }
  private get dash(): number { return this.script.physic.runSpeed; }

  /** WaitEventProcess's input branch (also JumpLanding's, Walk's without the dash) */
  private groundInput(o: { dash: boolean; walkStop?: boolean }): boolean {
    const i = this.i;
    if (this.z1Ok()) this.stateChange(S.Z1);
    else if (i.x.one) this.stateChange(S.X1);
    else if (this.specialAttack()) { /* */ }
    else if (o.dash && (i.right.pureDouble || i.left.pureDouble)) this.dashIfPossible();
    else if (o.walkStop && !i.right.pure && !i.left.pure) this.stateChange(S.WAIT);
    else if (!o.walkStop && (i.right.pure || i.left.pure)) this.stateChange(S.WALK);
    else if (i.up.pure) this.jumpUp();
    else if (this.hyperIfPossible()) { /* */ }
    else if (i.down.one && this.canDownHere()) this.downJump();
    else return false;
    return true;
  }

  /** DashEndEventProcess (and the dash-jump landings) */
  private dashEndInput(): void {
    const i = this.i;
    const early = this.t <= this.anim.maxAnimationTime / 8;
    if (this.fall()) return;
    if (this.z1Ok()) this.stateChange(early ? S.DASH_Z1 : S.Z1);
    else if (i.x.one) this.stateChange(early ? S.DASH_X : S.X1);
    else if (this.specialAttack()) { /* */ }
    else if (i.right.pureDouble || i.left.pureDouble) this.dashIfPossible();
    else if ((i.right.one && this.right) || (i.left.one && !this.right)) this.dashIfPossible();
    else if (i.right.pure || i.left.pure) this.stateChange(S.WALK);
    else if (i.down.one && this.canDownHere()) this.downJump();
    else if (i.up.one) this.stateChange(S.JUMP_READY);
    else if (this.hyperIfPossible()) { /* */ }
    else if (this.animEnd) this.stateChange(S.WAIT);
  }

  /** DashJumpComboZ3Landing / PowerLanding: input after max / 6 */
  private powerLandingInput(): void {
    const i = this.i;
    if (this.fall()) return;
    if (i.right.pureDouble || i.left.pureDouble) this.dashIfPossible();
    else if (this.t > this.anim.maxAnimationTime / 6) {
      if (i.z.one) this.stateChange(S.Z1);
      else if (i.x.one) this.stateChange(S.X1);
      else if (this.specialAttack()) { /* */ }
      else if (i.right.pure || i.left.pure) this.stateChange(S.WALK);
      else if (i.up.pure) this.stateChange(S.JUMP_READY);
      else if (i.down.one && this.canDownHere()) this.downJump();
      else if (this.animEnd) this.stateChange(S.WAIT);
    }
  }

  /** WalkFrameMoveFuture / JumpFrameMoveFuture's arrow part */
  private arrowMove(stopWhenNone: boolean): void {
    const i = this.i;
    if (i.right.pure) { this.setRight(true); this.speed.x = this.walk; }
    else if (i.left.pure) { this.setRight(false); this.speed.x = this.walk; }
    else if (stopWhenNone) this.speed.x = 0;
  }

  /** the damage-down states' wake-up input (after 0.66 s) and their end */
  private downEvent(front: boolean): void {
    const i = this.i, f = this.flags;
    if (this.fall(S.AIR_FALL)) return;
    if (this.t > 0.66) {
      if (i.x.one) f[4] = true;
      if (i.z.one) f[1] = true;
      if (this.facingHeld()) f[2] = true;
      if (this.oppositeHeld()) f[3] = true;
    }
    if (this.animEnd) {
      if (f[4] || f[1]) this.stateChange(front ? S.STANDUP_ATK_F : S.STANDUP_ATK_B);
      else if (f[2]) this.stateChange(front ? S.ROLL_FF : S.ROLL_BF);
      else if (f[3]) this.stateChange(front ? S.ROLL_FB : S.ROLL_BB);
      else this.stateChange(front ? S.STANDUP_F : S.STANDUP_B);
    }
    this.commonEventProcess();
  }

  private standUpEvent(): void {
    if (this.fall()) return;
    if (this.animEnd) { if (this.i.right.pure || this.i.left.pure) this.dashIfPossible(); else this.stateChange(S.WAIT); }
    this.commonEventProcess();
  }

  private smallBigEvent(skipAfter?: number): void {
    if (this.pos[1] - this.landPos[1] > 200) this.stateChange(S.AIR_SMALL);
    else if (this.animEnd) this.stateChange(this.footOnLine ? S.WAIT : S.AIR_SMALL);
    else if (skipAfter !== undefined && this.skipZXC() && this.t > skipAfter) this.stateChange(S.WAIT);
    this.commonEventProcess();
  }

  /** a ground attack ending: JUMP_DOWN in the air, else WAIT */
  private endToWaitOrFall(): void { if (this.animEnd) this.stateChange(this.footOnLine ? S.WAIT : S.JUMP_DOWN); }

  // -------------------------------------------------------------------------
  // the states

  private defineStates(): Record<string, StateFns> {
    const ce = () => this.commonEventProcess();
    const standUpEnd = () => { this.forceInvincibleTime = 0.3; };
    const halfX = () => { this.speed.x /= 2; };
    // the skills (CX2GUElsword_SwordMan ESSI_SI*_ES_* and their _HYPER states: the same code with the hyper effect sets / red particles)
    const megaSlash = (): StateFns => ({
      frameMoveFuture: () => { if (this.anim.eventTimerOneshot(0.5)) this.speed.x = this.dash; },
      frameMove: () => {
        this.changeWorldColorByHyperMode();
        if (this.anim.eventTimerOneshot(0.1)) this.playEffectSet("EffectSet_ELSWORD_MEGA_SLASH", undefined, true, this.hyperState);
      },
      eventProcess: () => { this.endToWaitOrFall(); ce(); },
    });
    const flameGeyser = (hyper: boolean): StateFns => ({
      frameMove: () => {
        this.changeWorldColorByHyperMode();
        if (!this.anim.eventTimerOneshot(0.7666)) return;
        // the weapon's TRACE_START0, 50 back along the line
        const tip = this.weaponBonePos("TRACE_START0"), d = this.dirVector, k = this.right ? -50 : 50;
        const pos: Vec3 = [tip[0] + d[0] * k, tip[1] + d[1] * k, tip[2] + d[2] * k];
        this.particle(hyper ? "GroundShockWaveRed" : "GroundShockWaveBlue", pos, { major: false, minEmitRate: 10, maxEmitRate: hyper ? 10 : 20, triggerCount: 2 });
        this.particle(hyper ? "ImpactTickRed" : "ImpactTickBlue", pos, { major: false, minEmitRate: 200, maxEmitRate: 200, triggerCount: 20, landPosition: this.landPos[1] });
        this.playEffectSet("EffectSet_ELSWORD_FLAME_GEYSER", { position: pos, rotateDegree: [...this.dirDegree], dirVector: [...this.dirVector] }, true, hyper);
      },
      eventProcess: () => { this.endToWaitOrFall(); ce(); },
    });
    const assaultSlash = (hyper: boolean): StateFns => ({
      frameMove: () => {
        this.changeWorldColorByHyperMode();
        if (this.anim.eventTimerOneshot(0.37)) {
          this.particle(hyper ? "AssualtSlashRingRed" : "AssualtSlashRingBlue", this.weaponBonePos("TRACE_START0"), { major: false, rotateDegree: [...this.dirDegree], addRotate: true }, "tip");
          this.particle("AssualtSlashDust", [...this.pos], { major: false, rotateDegree: [...this.dirDegree], addRotate: true }, "pos");
        }
        this.moveStateHandles();
        if (this.t > (hyper ? 0.45 : 0.4)) this.damageData.reactType = ReactType.DOWN;
      },
      eventProcess: () => {
        if (this.animEnd) this.stateChange(this.footOnLine ? S.WAIT : S.JUMP_DOWN);
        else if (this.skipZXC()) { if (this.t > 1.1) this.stateChange(S.WAIT); }
        ce();
      },
    });
    const fatalFury = (): StateFns => ({
      frameMove: () => {
        const a = this.anim;
        this.changeWorldColorByHyperMode();
        if (a.eventTimerOneshot(0.35)) this.hitList.clear();
        if (a.eventTimerOneshot(0.7)) this.fatalFuryImpact([...this.pos]);
        if (a.eventTimerOneshot(0.95)) this.hitList.clear();
        if (a.eventTimerOneshot(1.5)) this.fatalFuryImpact(this.bladePoint(70));
        if (a.eventTimerOneshot(1.54)) this.hitList.clear();
        if (a.eventTimerOneshot(2.2)) this.fatalFuryImpact(this.bladePoint(20));
        if (a.eventTimerOneshot(2.3)) {
          this.hitList.clear();
          this.damageData.reactType = ReactType.DOWN;
          this.damageData.backSpeed.x = this.dash * 1.5;
        }
        if (a.eventTimerOneshot(3.0)) {
          const h = this.hooks.createXMesh?.(this, "FatalFury01", [...this.pos], [...this.dirDegree], false);
          if (h !== undefined) this.stateHandles.push({ handle: h, kind: "xmesh", follow: "pos" });
        }
        this.moveStateHandles();
      },
      eventProcess: () => {
        if (this.animEnd) this.stateChange(this.footOnLine ? S.WAIT : S.JUMP_DOWN);
        else if (this.skipZXC()) { if (this.t > 4.0) this.stateChange(S.WAIT); }
        ce();
      },
    });
    const fns: Record<string, StateFns> = {
      [S.START]: { eventProcess: () => { if (this.stateTime >= 4.5) this.stateChange(S.WAIT); ce(); } },
      // WaitEventProcess: ... else in vigor / destruction after 0.1 s ESSI_SWORD_WAIT
      [S.WAIT]: {
        eventProcess: () => {
          if (!this.fall() && !this.groundInput({ dash: true }) && this.inVigorOrDestruction() && this.stateTime >= 0.1) this.stateChange(S.SWORD_WAIT);
          ce();
        },
      },
      // SwordWaitEventProcess: the wait's inputs, else back to USI_WAIT out of vigor / destruction
      [S.SWORD_WAIT]: {
        eventProcess: () => {
          if (!this.fall() && !this.groundInput({ dash: true }) && !this.inVigorOrDestruction()) this.stateChange(S.WAIT);
          ce();
        },
      },
      // DestructionRageStateEventProcess: off the line -> JUMP_DOWN, else USI_WAIT at the motion's end (no skill cancel)
      [S.DESTRUCTION_RAGE]: {
        eventProcess: () => {
          if (!this.fall() && this.animEnd) this.stateChange(S.WAIT);
          ce();
        },
      },
      [S.WALK]: {
        frameMoveFuture: () => this.arrowMove(true),
        eventProcess: () => { if (!this.fall()) this.groundInput({ dash: false, walkStop: true }); ce(); },
      },
      [S.JUMP_READY]: {
        eventProcess: () => {
          const i = this.i;
          if (this.fall()) { /* */ }
          else if (i.z.one) { this.stateChange(S.JUMP_Z); this.speed.y = this.script.physic.jumpSpeed; }
          else if (i.x.one) { this.stateChange(S.JUMP_X); this.speed.y = this.script.physic.jumpSpeed; }
          else if (this.specialAttack()) { /* */ }
          else if (this.animEnd || i.right.pure || i.left.pure) { this.stateChange(S.JUMP_UP); this.speed.y = this.script.physic.jumpSpeed; }
          ce();
        },
      },
      [S.JUMP_UP]: {
        frameMoveFuture: () => this.jumpMove(),
        eventProcess: () => {
          const i = this.i;
          if (i.left.pureDouble || i.right.pureDouble) this.stateChange(S.DASH_JUMP);
          else if (this.specialAttack(SkillUseType.ASUT_AIR)) { /* */ }
          else if (i.z.one) this.stateChange(S.JUMP_Z);
          else if (i.x.one) this.stateChange(S.JUMP_X);
          else if (this.speed.y <= 0) this.stateChange(S.JUMP_DOWN);
          ce();
        },
      },
      [S.JUMP_DOWN]: {
        frameMoveFuture: () => this.jumpMove(),
        eventProcess: () => {
          const i = this.i;
          if (this.footOnLine) this.stateChange(S.JUMP_LANDING);
          else if (i.left.pureDouble || i.right.pureDouble) this.stateChange(S.DASH_JUMP);
          else if (this.specialAttack(SkillUseType.ASUT_AIR)) { /* */ }
          else if (i.z.one) this.stateChange(S.JUMP_Z);
          else if (i.x.one) this.stateChange(S.JUMP_X);
          else if (this.speed.y > 0) this.stateChange(S.JUMP_UP);
          ce();
        },
      },
      [S.JUMP_LANDING]: {
        eventProcess: () => {
          if (this.fall()) { /* */ }
          else if (this.animEnd) this.stateChange(S.WAIT);
          else this.groundInput({ dash: true });
          ce();
        },
      },
      [S.DASH]: {
        start: () => { this.speed.x = 0; },
        frameMoveFuture: () => {
          const i = this.i, b = this.beforeInput;
          if ((i.right.pure && b.right.pure) || (i.left.pure && b.left.pure)) this.speed.x = this.dash;
        },
        eventProcess: () => {
          const i = this.i;
          if (this.fall(S.DASH_JUMP)) { /* */ }
          else if (i.z.one) this.stateChange(S.DASH_Z1);
          else if (i.x.one) this.stateChange(S.DASH_X);
          else if (this.specialAttack()) { /* */ }
          else if (i.up.one) { this.stateChange(S.DASH_JUMP); this.speed.y = this.script.physic.dashJumpSpeed; }
          else if (this.hyperIfPossible()) { /* */ }
          else if (!i.right.pure && !i.left.pure) this.stateChange(S.DASH_END);
          else if (i.right.pure && i.left.pure) this.stateChange(S.DASH_END);
          else if (this.oppositeHeld()) this.stateChange(S.DASH_END);
          else if (i.down.one && this.canDownHere()) this.downJump(S.DASH_JUMP);
          ce();
        },
      },
      [S.DASH_END]: { start: () => { this.speed.x = this.dash; }, eventProcess: () => { this.dashEndInput(); ce(); } },
      [S.DASH_JUMP]: {
        start: () => { this.downAccel = this.gAccel * 1.2; this.downForce = false; },
        frameMoveFuture: () => { if (this.facingHeld()) this.speed.x = this.dash * 1.6; },
        eventProcess: () => {
          const i = this.i, ph = this.script.physic;
          if (this.footOnLine) {
            if (this.flags[0]) { this.stateChange(S.DASH_JUMP); this.speed.y = ph.dashJumpSpeed; this.downForce = false; }
            else if (this.downForce) { this.stateChange(S.POWER_LANDING); this.downForce = false; }
            else if (i.right.pure || i.left.pure) this.dashIfPossible();
            else { this.stateChange(S.DASH_JUMP_LANDING); this.downForce = false; }
          } else if (this.specialAttack(SkillUseType.ASUT_AIR)) { /* */ }
          else if (i.z.one) this.stateChange(S.DJ_Z1);
          else if (i.x.one && this.reDashJumpXTime <= 0) this.stateChange(S.DJ_X1);
          else if (this.oppositeHeld()) {
            if (this.speed.y > ph.jumpSpeed) this.speed.y = ph.jumpSpeed;
            this.stateChange(this.speed.y > 0 ? S.JUMP_UP : S.JUMP_DOWN);
          }
          if (i.up.one && this.speed.y <= 0) this.flags[0] = true;
          if (i.down.one) { this.speed.y = ph.maxGSpeed; this.downForce = true; this.flags[0] = false; }
          ce();
        },
        end: () => { this.downAccel = 0; },
      },
      [S.DASH_JUMP_LANDING]: { start: halfX, eventProcess: () => { this.dashEndInput(); ce(); } },
      [S.POWER_LANDING]: { start: halfX, eventProcess: () => { this.powerLandingInput(); ce(); } },

      // --- the ground combos ---
      [S.Z1]: {
        frameMoveFuture: () => { this.speed.x = 0; this.speed.y = 0; },
        eventProcess: () => {
          const i = this.i;
          if (this.oppositeHeld()) this.flags[0] = false;
          if (this.fall()) { /* */ }
          else if (this.skillCancel(0.01)) { /* */ }
          else if (this.flags[0] && this.t > 0.27) { this.stateChange(S.Z2); this.flags[0] = false; }
          else if (i.z.one && this.t <= 0.27) this.flags[0] = true;
          else if (i.z.one && this.t > 0.27 && this.t <= 0.4) { this.stateChange(S.Z2); this.flags[0] = false; }
          if (this.animEnd) { this.stateChange(S.WAIT); this.canNotAttackTime = 0.1; }
          ce();
        },
      },
      [S.Z2]: {
        eventProcess: () => {
          if (this.oppositeHeld()) this.flags[0] = false;
          if (this.fall()) { /* */ }
          else if (this.flags[0] && this.t > 0.366) { this.stateChange(S.Z3); this.flags[0] = false; }
          else if (this.i.z.one && this.t <= 0.366) this.flags[0] = true;
          else if (this.animEnd) { this.canNotAttackTime = 0.1; this.stateChange(S.WAIT); }
          ce();
        },
      },
      [S.Z3]: {
        eventProcess: () => {
          const i = this.i;
          this.reAttackZ1Right = this.right;
          this.reAttackZ1Time = 0.2;
          this.cancelOnDirChange(3);
          if (this.fall()) { /* */ }
          else if (i.right.pureDouble || i.left.pureDouble) this.dashIfPossible();
          else if (this.skillCancel(0.01)) { /* */ }
          else if (this.onEpt(0, 0, i.z.one, S.Z4, [0.2, 0.5, 0.33])) { /* */ }
          else if (this.onEpt(1, 1, i.x.one, S.Z4a, [0.2, 0.5, 0.33])) { /* */ }
          else if (this.animEnd) this.stateChange(S.WAIT);
          ce();
        },
      },
      [S.Z4]: {
        frameMoveFuture: () => { if (this.anim.eventTimerOneshot(0.17)) this.speed.x = this.walk * 1.3; },
        eventProcess: () => {
          if (this.fall()) { /* */ }
          else if (this.animEnd) this.stateChange(S.WAIT);
          else if (this.skipZXC()) { if (this.t > 0.7) this.stateChange(S.WAIT); }
          ce();
        },
      },
      [S.Z4a]: {
        eventProcess: () => {
          if (this.fall()) { /* */ }
          else if (this.arrowsHeld()) { if (this.t > 0.9) this.stateChange(S.WAIT); }
          if (this.animEnd) this.stateChange(S.WAIT);
          ce();
        },
      },
      [S.X1]: {
        frameMoveFuture: () => { this.speed.y = 0; if (this.anim.eventTimerOneshot(0.2)) this.speed.x = this.dash; },
        eventProcess: () => {
          this.cancelOnDirChange(3);
          if (this.fall()) { /* */ }
          else if (this.animEnd) this.stateChange(S.WAIT);
          else if (this.onEpt(2, 0, this.i.x.one, S.X2, [0, 0.43, 0.43])) { /* */ }
          else if (this.skipC()) { if (this.t > 0.6) { this.canNotAttackTime = 0.2; this.stateChange(S.WAIT); } }
          ce();
        },
      },
      [S.X2]: {
        frameMoveFuture: () => { if (this.anim.eventTimerOneshot(0.31)) this.speed.x = this.walk * 1.5; },
        eventProcess: () => {
          const i = this.i;
          this.cancelOnDirChange(3);
          if (this.fall()) { /* */ }
          else if (this.onEpt(0, 0, i.x.one, S.X3, [0.4, 0.8, 0.5])) { /* */ }
          else if (this.onEpt(1, 1, i.z.one, S.X3a, [0.4, 0.8, 0.5])) { /* */ }
          else if (this.animEnd) this.stateChange(S.WAIT);
          ce();
        },
      },
      [S.X3]: {
        frameMoveFuture: () => { if (this.anim.eventTimerOneshot(0.3)) this.speed.x = this.walk; },
        eventProcess: () => {
          if (this.fall()) { /* */ }
          else if (this.animEnd) this.stateChange(S.WAIT);
          else if (this.skipC()) { if (this.t > 0.7) this.stateChange(S.WAIT); }
          ce();
        },
      },
      [S.X3a]: {
        eventProcess: () => {
          if (this.fall()) { /* */ }
          else if (this.animEnd) this.stateChange(S.WAIT);
          else if (this.skipZXC()) { if (this.t > 0.6) this.stateChange(S.WAIT); }
          ce();
        },
      },

      // --- dash attacks ---
      [S.DASH_Z1]: {
        eventProcess: () => {
          if (this.flags[0] && this.t > 0.36 && this.footOnLine) { this.stateChange(S.DASH_Z2); this.flags[0] = false; }
          else if (this.i.z.one && this.t <= 0.36) this.flags[0] = true;
          else if (this.animEnd) this.endToWaitOrFall();
          else if (this.skipC()) { if (this.t > 0.9) { this.canNotAttackTime = 0.1; this.stateChange(S.WAIT); } }
          ce();
        },
      },
      [S.DASH_Z2]: {
        start: () => { if (this.facingHeld()) this.speed.x = this.dash; },
        eventProcess: () => { this.endToWaitOrFall(); ce(); },
      },
      [S.DASH_X]: {
        start: () => { if (this.facingHeld()) this.speed.x = this.dash; },
        eventProcess: () => {
          if (this.animEnd) this.endToWaitOrFall();
          else if (this.skipZXC()) { if (this.t > 0.6) this.stateChange(S.WAIT); }
          ce();
        },
      },

      // --- jump attacks ---
      [S.JUMP_Z]: { frameMoveFuture: () => this.jumpAttackMove(true), eventProcess: () => this.jumpAttackEvent() },
      [S.JUMP_X]: { frameMoveFuture: () => this.jumpAttackMove(false), eventProcess: () => this.jumpAttackEvent() },
      [S.DJ_Z1]: { eventProcess: () => this.djChain(this.i.z.one, S.DJ_Z2) },
      [S.DJ_Z2]: { eventProcess: () => this.djChain(this.i.z.one, S.DJ_Z3) },
      [S.DJ_Z3]: {
        frameMove: () => { if (this.t > 0.26 && this.t < 0.37) this.attackCheck(); },
        eventProcess: () => {
          if (this.footOnLine) this.stateChange(this.attackSuccess ? S.DJ_Z3_LANDING : S.DASH_JUMP_LANDING);
          else if (this.animEnd) this.stateChange(S.JUMP_DOWN);
          ce();
        },
      },
      [S.DJ_Z3_LANDING]: { start: halfX, eventProcess: () => { this.powerLandingInput(); ce(); } },
      [S.DJ_X1]: { eventProcess: () => this.djChain(this.i.x.one, S.DJ_X2) },
      [S.DJ_X2]: {
        frameMoveFuture: () => { if (this.anim.eventTimerOneshot(0.23)) this.speed.y = this.script.physic.maxGSpeed; },
        frameMove: () => { if (this.t > 0.15) this.attackCheck(); },
        eventProcess: () => {
          if (this.footOnLine) this.stateChange(S.DJ_X2_LANDING);
          else if (this.animEnd) this.stateChange(S.JUMP_DOWN);
          ce();
        },
      },
      [S.DJ_X2_LANDING]: {
        start: halfX,
        eventProcess: () => { if (!this.fall() && this.animEnd) this.stateChange(S.WAIT); ce(); },
      },

      // --- damage ---
      [S.SMALL_F]: { eventProcess: () => this.smallBigEvent() },
      [S.SMALL_B]: { eventProcess: () => this.smallBigEvent() },
      [S.BIG_F]: { eventProcess: () => this.smallBigEvent(0.93) },
      [S.BIG_B]: { eventProcess: () => this.smallBigEvent() },
      [S.DOWN_F]: { eventProcess: () => this.downEvent(true) },
      [S.DOWN_B]: { eventProcess: () => this.downEvent(false) },
      [S.AIR_DOWN_LANDING]: { eventProcess: () => this.downEvent(true) },
      [S.STANDUP_F]: { eventProcess: () => this.standUpEvent(), end: standUpEnd },
      [S.STANDUP_B]: { eventProcess: () => this.standUpEvent(), end: standUpEnd },
      [S.ROLL_FF]: { eventProcess: () => this.standUpEvent(), end: standUpEnd },
      [S.ROLL_FB]: { eventProcess: () => this.standUpEvent(), end: standUpEnd },
      [S.ROLL_BF]: { eventProcess: () => this.standUpEvent(), end: standUpEnd },
      [S.ROLL_BB]: { eventProcess: () => this.standUpEvent(), end: standUpEnd },
      [S.STANDUP_ATK_F]: { eventProcess: () => this.standUpEvent(), end: standUpEnd },
      [S.STANDUP_ATK_B]: { eventProcess: () => this.standUpEvent(), end: standUpEnd },
      [S.AIR_SMALL]: {
        // DamageAirSmallStartFuture
        start: () => { this.speed.y += 700; this.speed.x += (this.attackerFront ? -1 : 1) * this.walk * 0.33; },
        eventProcess: () => { if (this.footOnLine) this.stateChange(S.JUMP_LANDING); ce(); },
      },
      [S.AIR_DOWN]: { eventProcess: () => { if (this.footOnLine) this.stateChange(S.AIR_DOWN_LANDING); ce(); } },
      [S.AIR_DOWN_INV]: { eventProcess: () => { if (this.footOnLine) this.stateChange(S.AIR_DOWN_LANDING); ce(); } },
      [S.AIR_FALL]: {
        eventProcess: () => {
          if (this.footOnLine) this.stateChange(S.AIR_DOWN_LANDING);
          else if (this.speed.y > 0) this.stateChange(S.AIR_UP);
          ce();
        },
      },
      [S.AIR_UP]: {
        eventProcess: () => {
          if (this.footOnLine) this.stateChange(S.AIR_DOWN_LANDING);
          else if (this.speed.y < 0) this.stateChange(S.AIR_FALL);
          ce();
        },
      },
      [S.AIR_FLY_F]: { eventProcess: () => { if (this.footOnLine) this.stateChange(S.DOWN_F); ce(); } },
      [S.AIR_FLY_B]: { eventProcess: () => { if (this.footOnLine) this.stateChange(S.DOWN_F); ce(); } },
      [S.DIE_F]: { start: () => this.dieStart(), eventProcess: () => { /* no CommonEventProcess */ }, frameMove: () => this.dieFrameMove() },
      [S.DIE_B]: { start: () => this.dieStart(), eventProcess: () => { /* */ }, frameMove: () => this.dieFrameMove() },
      // --- the skills (CX2GUElsword_SwordMan ESSI_SI*_ES_* / ESSI_A_ES_*) ---
      [S.MEGA_SLASH]: megaSlash(),
      [S.MEGA_SLASH_H]: megaSlash(),
      [S.FLAME_GEYSER]: flameGeyser(false),
      [S.FLAME_GEYSER_H]: flameGeyser(true),
      [S.ASSAULT_SLASH]: assaultSlash(false),
      [S.ASSAULT_SLASH_H]: assaultSlash(true),
      [S.FATAL_FURY]: fatalFury(),
      [S.FATAL_FURY_H]: fatalFury(),
      // USI_HYPER_MODE (HyperModeStart / CommonHyperModeFrameMove( 0.05, 0.83 ) / HyperModeEventProcess / HyperModeEnd)
      [S.HYPER]: {
        start: () => {
          this.lastStateHyperModeCount = this.hyperModeCount;
          this.hyperModeCountUsed = this.hyperModeCount;
          this.hyperModeUsedCount++;
          // GetRemainHyperModeTime() > 0 only re-awakens when GetCanChangeHyperModeInHyperModeState (never for Elsword)
          this.hyperModeCount = 0;
          this.note("skill", `hyper mode (${this.lastStateHyperModeCount} orb${this.lastStateHyperModeCount === 1 ? "" : "s"})`);
        },
        frameMove: () => {
          const a = this.anim;
          this.hooks.setWorldColor?.(0xff222222);
          if (a.eventTimerOneshot(0.05)) {
            // ShowMinorParticleHyperModeChange at Dummy1_Rhand
            const p = this.bonePos("Dummy1_Rhand");
            this.particle("HyperModeChangeCenter", p, { major: false, minEmitRate: 20, maxEmitRate: 40, triggerCount: 10 });
            this.particle("HyperModeChangeLine", p, { major: false, minEmitRate: 40, maxEmitRate: 80, triggerCount: 10 });
          }
          if (a.eventTimerOneshot(0.83)) {
            // ShowMinorParticleHyperModeShock
            const p = this.bonePos("Dummy1_Rhand"), l = this.landPos;
            this.particle("GroundShockWave", [l[0], l[1] + 5, l[2]], { major: false, minEmitRate: 5, maxEmitRate: 10, triggerCount: 3 });
            this.particle("WhiteShockWave", p, { major: false, minEmitRate: 10, maxEmitRate: 10, triggerCount: 1 });
            this.particle("ImpactTick", p, { major: false, minEmitRate: 200, maxEmitRate: 200, triggerCount: 30 });
            this.hooks.upDownCrashCamera?.(30, 0.4);
            // ApplyHyperModeBuff: SetBuffFactorToGameUnitByBuffFactorID( BFI_HYPER_MODE, 1 ), then the trails (ShowMinorParticleHyperModeTrace)
            if (!this.buffs.setBuffFactorById(BFI_HYPER_MODE, 1)) this.note("skill", "hyper buff missing (no buff data)");
            this.hyperModeTrace();
          }
        },
        eventProcess: () => { if (this.animEnd) this.stateChange(this.footOnLine ? S.WAIT : S.JUMP_DOWN); ce(); },
        end: () => { this.lastStateHyperModeCount = 0; },
      },
      [S.KICK]: {
        start: () => {
          const id = this.nowSkill, t = id !== undefined ? this.skillTables?.templets[id] : undefined;
          const sl = this.slots.find((x) => x?.id === id);
          if (t) this.damageData.forceDown = -skillAbility(t, "SA_FORCE_DOWN_ABS", Math.max(1, sl?.level ?? 1));
        },
        eventProcess: () => {
          if (this.fall()) { /* */ }
          else if (this.animEnd) this.stateChange(S.WAIT);
          else if (this.skipC()) { if (this.t > 0.5) this.stateChange(S.WAIT); }
          ce();
        },
      },
      [S.SWORD_WAVE]: {
        eventProcess: () => {
          const st = this.state!;
          if (this.animEnd) this.stateChange(this.footOnLine ? S.WAIT : S.JUMP_DOWN);
          else if (this.dashCancel(st.dashCancelAfter)) { /* */ }
          else if (this.walkCancel(st.walkCancelAfter)) { /* */ }
          else if (this.skillCancel(st.skillCancelAfter)) { /* */ }
          ce();
        },
      },
    };
    return fns;
  }

  private jumpMove(): void {
    this.arrowMove(false);
    if (this.i.down.pure && !this.i.up.pure) this.speed.y -= this.gAccel * this.dt;
  }

  private jumpAttackMove(isZ: boolean): void {
    if (this.facingHeld()) this.speed.x = this.walk;
    if (this.i.down.pure && (!isZ || !this.i.up.pure)) { this.speed.y -= this.gAccel * this.dt; this.flags[0] = true; }
  }

  private jumpAttackEvent(): void {
    if (this.footOnLine) {
      if (this.flags[0]) this.canNotJumpTime = 0.2;
      this.stateChange(S.JUMP_LANDING);
    }
    this.commonEventProcess();
  }

  /** DashJumpComboZ1 / Z2 / X1: the key sets flag 0, the next attack starts at the motion's end */
  private djChain(key: boolean, next: string): void {
    if (key) this.flags[0] = true;
    if (this.footOnLine) this.stateChange(S.DASH_JUMP_LANDING);
    else if (this.animEnd) this.stateChange(this.flags[0] ? next : S.JUMP_DOWN);
    this.commonEventProcess();
  }

  private dieStart(): void {
    // CX2GUElsword_SwordMan::DieFront / DieBackStart: End_SwordmanVigor / Destruction
    if (this.wayOfSword) {
      if (this.wayOfSwordState === WayOfSwordState.VIGOR) this.endSwordmanVigor();
      else if (this.wayOfSwordState === WayOfSwordState.DESTRUCTION) this.endSwordmanDestruction();
    }
    this.anim.setPlaySpeed(0.5);
    this.deleteEffectSets((e) => !!this.script.states[e.state]?.deleteEffectSetOnDie, UserEffectSetDelete.ESDC_DIE);
  }

  /** DieFrameMove: after the motion, alpha -= 1.5 / s, then hidden (GUSI_DIE) */
  private dieFrameMove(): void {
    if (!this.anim.animEnd) return;
    if (this.alpha > 0) this.alpha -= 1.5 * this.dt;
    else if (this.show) { this.show = false; this.gameState = GUSI_DIE; }
  }

  // -------------------------------------------------------------------------
  // skills

  /** equip the slots (CX2UserSkillTree::SetSkillSlot): ids or { id, level }; cool times restart at 0 */
  setSkills(tables: UserSkillTables, slots: readonly (number | { id: number; level?: number } | undefined)[], states: Readonly<Record<number, string>> = ELSWORD_SKILL_STATES): void {
    this.skillTables = tables;
    this.skillStates = states;
    this.statePowerRate.clear();
    this.stateSkill.clear();
    for (let k = 0; k < 4; k++) {
      const v = slots[k];
      const id = typeof v === "number" ? v : v?.id;
      const t = id !== undefined ? tables.templets[id] : undefined;
      if (id === undefined || !t) { this.slots[k] = undefined; continue; }
      const level = Math.max(1, (typeof v === "object" ? v.level : undefined) ?? 1);
      this.slots[k] = { id, level, coolTimeLeft: 0 };
      // SetEquippedSkillFunc: the slot's state data gets the level's power rate
      const st = states[id];
      if (st) for (const n of [st, `${st}_HYPER`]) { this.statePowerRate.set(n, skillPowerRate(tables, t, level)); this.stateSkill.set(n, id); }
    }
  }

  /**
   * SpecialAttackEventProcess( use ): the first pressed slot key starts its skill state when the
   * use condition, cool time and MP allow (see the file header). True when the state changed.
   */
  specialAttack(use: SkillUseType = SkillUseType.ASUT_GROUND): boolean {
    if (this.specialAttackDone || this.canNotInputTime > 0) return false;
    const k = SKILL_KEYS.findIndex((key) => this.input[key].one);
    if (k < 0) return false;
    const slot = this.slots[k];
    const tables = this.skillTables;
    const t = slot && tables ? tables.templets[slot.id] : undefined;
    if (!slot || !t || !tables) return false;
    // CommonSpecialAttackEventProcess: the hyper state while the hyper time runs (KICK / SWORD_WAVE: the same table)
    const normal = this.skillStates[slot.id];
    const hyperName = normal && `${normal}_HYPER`;
    const state = hyperName && this.remainHyperModeTime > 0 && this.script.states[hyperName] && this.fns[hyperName] ? hyperName : normal;
    if (!state || !this.script.states[state] || !this.fns[state]) return false;
    if (!checkSkillUseCondition(use, t)) { this.lastSkillFail = { time: this.time, slot: k, reason: "condition" }; return false; }
    const lvl = Math.max(1, slot.level);
    const mp = this.actualMPConsume(k);
    if (slot.coolTimeLeft > 0) { this.lastSkillFail = { time: this.time, slot: k, reason: "cool" }; return false; }
    if (this.nowMP < mp) { this.lastSkillFail = { time: this.time, slot: k, reason: "mp" }; return false; }
    this.nowMP -= mp;
    slot.coolTimeLeft = Math.max(0, skillCoolTime(t, lvl));
    this.usedSkills++;
    this.stateChange(state);
    this.specialAttackDone = true;
    this.note("skill", `${t.name || slot.id} (slot ${"ASDC"[k]}, Lv ${lvl}, MP -${mp}, power ${skillPowerRate(tables, t, lvl).toFixed(3)})`);
    return true;
  }

  /** slot k's MP: GetActualMPConsume, in vigor a vigor skill's (m_iWOSType 2) x0.7 (0 for an empty slot) */
  actualMPConsume(k: number): number {
    const sl = this.slots[k], t = sl && this.skillTables?.templets[sl.id];
    if (!sl || !t) return 0;
    return skillMP(t, Math.max(1, sl.level)) * (this.wayOfSword && this.wayOfSwordState === WayOfSwordState.VIGOR && t.wosType === WOS_SKILL_VIGOR ? 0.7 : 1);
  }

  /** the slot's cool-time fraction left (0 ready .. 1 just used) */
  coolTimeRate(k: number): number {
    const sl = this.slots[k], t = sl && this.skillTables?.templets[sl.id];
    if (!sl || !t) return 0;
    const c = skillCoolTime(t, sl.level);
    return c > 0 ? sl.coolTimeLeft / c : 0;
  }

  /** PlayEffectSet( name, this, NULL, hyper, GetPowerRate(), lifeTime[, custom position] ) */
  private playEffectSet(name: string, custom?: UserEffectSetPlay["custom"], useAnimationTiming = true, hyper?: boolean): unknown {
    const st = this.state;
    this.note("effect", name);
    return this.hooks.playEffectSet?.(this, name, {
      hyper: hyper ?? !!st?.hyperEffectSet, powerRate: this.powerRate, lifeTime: st?.effectSetLifeTime ?? -1, useAnimationTiming, custom,
    });
  }

  /** stop the playing sets that have `cond` among their delete conditions or match `also` */
  private deleteEffectSets(also: (e: { conds: number[]; state: string }) => boolean, cond: UserEffectSetDelete): void {
    for (let i = this.liveEffectSets.length - 1; i >= 0; i--) {
      const e = this.liveEffectSets[i]!;
      if (!e.conds.includes(cond) && !also(e)) continue;
      this.hooks.stopEffectSet?.(e.handle);
      this.liveEffectSets.splice(i, 1);
    }
  }

  /** GetWeaponBonePos( 0, name, 0 ); without a pose: a point ahead of the unit at sword height */
  weaponBonePos(name: string): Vec3 {
    const p = this.hooks.weaponBonePos?.(this, name);
    if (p) return p;
    const end = name.startsWith("TRACE_END");
    const k = (this.right ? 1 : -1) * (end ? 40 : 110), d = this.dirVector;
    return [this.pos[0] + d[0] * k, this.pos[1] + (end ? 60 : 90), this.pos[2] + d[2] * k];
  }

  private particle(name: string, pos: Vec3, o: UserParticlePlay, follow?: "tip" | "pos"): void {
    const h = this.hooks.createParticle?.(this, name, pos, o);
    if (h !== undefined && follow) this.stateHandles.push({ handle: h, kind: "particle", follow });
  }

  /** the tip of the sword `along` units from TRACE_START0 toward TRACE_END0 */
  private bladePoint(along: number): Vec3 {
    const up = this.weaponBonePos("TRACE_START0"), down = this.weaponBonePos("TRACE_END0");
    const d: Vec3 = [down[0] - up[0], down[1] - up[1], down[2] - up[2]];
    const l = Math.hypot(d[0], d[1], d[2]) || 1;
    return [up[0] + (d[0] / l) * along, up[1] + (d[1] / l) * along, up[2] + (d[2] / l) * along];
  }

  /** ELSWORD FATAL_FURY's hit points: FatalFury02 (minor) + FireDamageImpactSlashRed (major) + the ground wave */
  private fatalFuryImpact(pos: Vec3): void {
    this.particle("FatalFury02", pos, { major: false, rotateDegree: [...this.dirDegree], landPosition: this.landPos[1] });
    this.particle("FireDamageImpactSlashRed", pos, { major: true, triggerCount: 1 });
    this.groundShockWave();
  }
  private groundShockWave(): void {
    const l = this.landPos;
    this.particle("GroundShockWave", [l[0], l[1] + 5, l[2]], { major: false, minEmitRate: 5, maxEmitRate: 10, triggerCount: 1 });
  }

  /** the skill states' FrameMove handles that follow the unit (AssaultSlash's ring / dust, FatalFury01) */
  private moveStateHandles(): void {
    for (const h of this.stateHandles) {
      const p = h.follow === "tip" ? this.weaponBonePos("TRACE_START0") : [...this.pos] as Vec3;
      if (h.kind === "particle") this.hooks.moveParticle?.(h.handle, p, [...this.dirDegree]);
      else this.hooks.moveXMesh?.(h.handle, p, [...this.dirDegree]);
    }
  }

  /** restore HP and start over in WAIT (viewer) */
  revive(): void {
    this.nowHP = this.maxHP;
    this.alpha = 1;
    this.show = true;
    this.gameState = GUSI_PLAY;
    this.flyCount = 0;
    this.stateChange(S.WAIT);
  }
}

export function userSimStatus(u: UserSim) {
  return {
    state: u.nowState, stateTime: u.stateTime, anim: u.anim.clip?.name ?? "", animTime: u.anim.currTime,
    pos: u.pos, line: u.lastTouchLine, right: u.right, foot: u.footOnLine, speed: { ...u.speed },
    hp: u.nowHP, maxHP: u.maxHP, invincible: u.invincible, hit: u.attackSuccess,
    wsp: u.wayOfSword ? u.wayOfSwordPoint : undefined, wss: u.wayOfSword ? u.wayOfSwordState : undefined,
    rage: u.destructionRageTime,
  };
}
