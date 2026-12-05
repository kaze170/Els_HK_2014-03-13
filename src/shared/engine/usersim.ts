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
 * `damageReact` is CX2GUUser::DamageReact + DamageReactStateChange (no guard / revenge / buffs).
 *
 * Not simulated: skills (A S D C Q W E R, hyper mode), the way of the sword gauge, MP / soul
 * gain effects, pushing other units, climbing / wall landing, riding, emotions, the camera, slash
 * traces and the user's effect sets. GetEnableDash() is true and the speed rates are 1.
 */
import { LineType, type LineData, type LineMap, type Vec3 } from "./linemap.ts";
import { LineQuery } from "./linequery.ts";
import { defaultDamageData, finalDamage, HitUnitList, ReactType, type DamageData, type DamageHit, type HitResult } from "./npchit.ts";
import { GUSI_DIE, GUSI_PLAY, XAnimPlayType } from "./npcstates.ts";
import { lineDirDegree } from "./dungeon.ts";
import { msvcRand, type Rand } from "./particlesim.ts";
import { XSkinAnim } from "./xmeshsim.ts";
import { RANDOM_NUMBER_COUNT } from "./randomtable.ts";
import type { AniPlayType } from "../formats/xmeshplayer.ts";
import type { Clip } from "../render/model.ts";
import type { UserScript, UserSoundPlay, UserState } from "./userstates.ts";

const R = 30; // LINE_RADIUS
const DOWN_STEP = R * 1.5;
/** KTDIDevice: a second press within this time of the first is a double press */
export const DOUBLE_KEY_TIME = 0.4;
const PLAY_TYPE: Record<XAnimPlayType, AniPlayType> = { [XAnimPlayType.XAP_LOOP]: "XAP_LOOP", [XAnimPlayType.XAP_ONE]: "XAP_ONE", [XAnimPlayType.XAP_ONE_WAIT]: "XAP_ONE_WAIT" };

export type UserKey = "left" | "right" | "up" | "down" | "z" | "x" | "c";
export const USER_KEYS: readonly UserKey[] = ["left", "right", "up", "down", "z", "x", "c"];

/** m_InputData for one key */
export interface KeyInput { one: boolean; pure: boolean; oneDouble: boolean; pureDouble: boolean }
export type UserInputData = Record<UserKey, KeyInput>;

const noKey = (): KeyInput => ({ one: false, pure: false, oneDouble: false, pureDouble: false });
const emptyInput = (): UserInputData => ({ left: noKey(), right: noKey(), up: noKey(), down: noKey(), z: noKey(), x: noKey(), c: noKey() });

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
  /** after DamageReact took HP */
  damaged?(user: UserSim, hit: DamageHit, react: ReactType, damage: number): void;
}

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
  /** attack boxes off at the start (CX2GUElsword_SwordMan::Init: Rfoot, Lfoot, Lhand2) */
  disabledAttackBoxes?: string[];
  name?: string;
}

export interface UserSimLogEntry { time: number; kind: "state" | "hit" | "sound"; text: string }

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
  ROLL_FF: "ESSI_STANDUP_ROLLING_FRONT_FRONT", ROLL_FB: "ESSI_STANDUP_ROLLING_FRONT_BACK", ROLL_BF: "ESSI_STANDUP_ROLLING_BACK_FRONT", ROLL_BB: "ESSI_STANDUP_ROLLING_BACK_BACK",
  STANDUP_ATK_F: "ESSI_STANDUP_ATTACK_FRONT", STANDUP_ATK_B: "ESSI_STANDUP_ATTACK_BACK", DIE_F: "ESSI_DIE_FRONT", DIE_B: "ESSI_DIE_BACK",
  Z1: "ESSI_COMBO_Z1", Z2: "ESSI_COMBO_Z2", Z3: "ESSI_COMBO_Z3", Z4: "ESSI_COMBO_Z4", Z4a: "ESSI_COMBO_Z4a",
  X1: "ESSI_COMBO_X1", X2: "ESSI_COMBO_X2", X3: "ESSI_COMBO_X3", X3a: "ESSI_COMBO_X3a",
  DASH_Z1: "ESSI_DASH_COMBO_Z1", DASH_Z2: "ESSI_DASH_COMBO_Z2", DASH_X: "ESSI_DASH_ATTACK_X", JUMP_Z: "ESSI_JUMP_ATTACK_Z", JUMP_X: "ESSI_JUMP_ATTACK_X",
  DJ_Z1: "ESSI_DASH_JUMP_COMBO_Z1", DJ_Z2: "ESSI_DASH_JUMP_COMBO_Z2", DJ_Z3: "ESSI_DASH_JUMP_COMBO_Z3", DJ_Z3_LANDING: "ESSI_DASH_JUMP_COMBO_Z3_LANDING",
  DJ_X1: "ESSI_DASH_JUMP_COMBO_X1", DJ_X2: "ESSI_DASH_JUMP_COMBO_X2", DJ_X2_LANDING: "ESSI_DASH_JUMP_COMBO_X2_LANDING",
} as const;
export const USER_STATE = S;

const dist3 = (a: Vec3, b: Vec3) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
const flipDeg = (d: number) => (d + 180) % 360;

export class UserSim {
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
  private readonly tracks: Record<UserKey, KeyTrack> = { left: new KeyTrack(), right: new KeyTrack(), up: new KeyTrack(), down: new KeyTrack(), z: new KeyTrack(), x: new KeyTrack(), c: new KeyTrack() };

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

  private bTransitionChange = false;
  private speedTimeIndex = 0;
  readonly log: UserSimLogEntry[] = [];

  // --- combat ---
  team: number;
  level: number;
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
    this.maxHP = this.nowHP = opt.hp ?? 8000;
    this.nowMP = opt.mp ?? 0;
    this.stat = opt.stat ? { ...opt.stat } : { atkPhysic: 1000, atkMagic: 1000, defPhysic: 300, defMagic: 300 };
    for (const n of opt.disabledAttackBoxes ?? ["Rfoot", "Lfoot", "Lhand2"]) this.attackBoxEnabled.set(n, false);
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
    if (this.canNotAttackTime > 0) { inp.z = noKey(); inp.x = noKey(); inp.c = noKey(); }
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
    if (this.gameState === GUSI_DIE) return;
    if (this.stopTime > 0) {
      this.stopTime = Math.max(0, this.stopTime - dt);
      return;
    }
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
    this.anim.applyMotionOffset = true;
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
  }

  private commonFrameMove(): void {
    const st = this.state;
    if (!st) return;
    const dt = this.dt;
    const at = this.anim.currTime;
    if (st.superArmorTimes.length) this.superArmor = st.superArmor || st.superArmorTimes.some((w) => at >= w.start && at <= w.end);
    for (const s of st.sounds) {
      if (this.anim.eventTimerOneshot(s.time) && (s.rate >= 100 || this.rand() % 100 < s.rate)) {
        this.note("sound", s.name);
        this.hooks.playSound?.(s);
      }
    }
    if (this.damageData.reAttack) this.hitList.decay(dt);
    // ATTACK_TIME windows (CommonFrameMove_AttackTime): DamageCheck -> bHit
    for (const w of st.attackTimes) if (at > w.start && at < w.end) this.attackCheck();
    // CommonFrameMove_Invincible
    if (this.invincibleTime[0] !== -1 && this.invincibleTime[1] !== -1) this.invincible = this.invincibleTime[0] <= at && this.invincibleTime[1] > at;
    else if (this.forceInvincibleTime <= 0) this.invincible = false;
    this.forceInvincibleTime = Math.max(0, this.forceInvincibleTime - dt);
    if (this.forceInvincibleTime > 0) this.invincible = true;
  }

  /** DamageManager::DamageCheck( &m_DamageData ) and AttackResult for what it hit */
  private attackCheck(): void {
    if (!this.hooks.damageCheck) return;
    const hits = this.hooks.damageCheck(this, this.damageData);
    if (!hits.length) return;
    this.attackSuccess = true;
    for (const h of hits) {
      if (h.react === ReactType.NO_DAMAGE || h.react === ReactType.SENSOR) continue;
      this.nowMP = Math.min(this.maxMP, this.nowMP + this.damageData.hitAddMP);
      this.stopTime = this.damageData.stopTimeAtt;
      if (h.react !== ReactType.DUMMY_DAMAGE) this.hitCount++;
      this.note("hit", `hit ${ReactType[h.react]}`);
      this.hooks.attackResult?.(this, h);
    }
  }

  isSuperArmor(): boolean { return this.superArmor; }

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
    let damage = 0;
    if (react !== ReactType.NO_DAMAGE && react !== ReactType.SENSOR && !d.noDamage) {
      damage = finalDamage(d, { physic: hit.attacker.atkPhysic, magic: hit.attacker.atkMagic, level: hit.attacker.level }, { physic: this.stat.defPhysic, magic: this.stat.defMagic });
      this.nowHP = Math.max(0, this.nowHP - damage);
      this.nowMP = Math.min(this.maxMP, this.nowMP + 1);
      this.hittedCount++;
      this.lastDamage = { time: this.time, react, damage };
    }
    if (!sa) this.damageReactStateChange(d, react, front);
    this.note("hit", `damaged ${ReactType[react]} ${damage.toFixed(0)} (HP ${this.nowHP.toFixed(0)})`);
    this.hooks.damaged?.(this, hit, react, damage);
    return react;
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
  /** ELSE_IF_KEY_PRESSED_AT_SKIP_POINT_C (arrows; the skill keys are not simulated) / _ZXC */
  private skipC(): boolean { return this.arrowsHeld() || this.i.c.pure; }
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
    else if (o.dash && (i.right.pureDouble || i.left.pureDouble)) this.dashIfPossible();
    else if (o.walkStop && !i.right.pure && !i.left.pure) this.stateChange(S.WAIT);
    else if (!o.walkStop && (i.right.pure || i.left.pure)) this.stateChange(S.WALK);
    else if (i.up.pure) this.jumpUp();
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
    else if (i.right.pureDouble || i.left.pureDouble) this.dashIfPossible();
    else if ((i.right.one && this.right) || (i.left.one && !this.right)) this.dashIfPossible();
    else if (i.right.pure || i.left.pure) this.stateChange(S.WALK);
    else if (i.down.one && this.canDownHere()) this.downJump();
    else if (i.up.one) this.stateChange(S.JUMP_READY);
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
    const fns: Record<string, StateFns> = {
      [S.START]: { eventProcess: () => { if (this.stateTime >= 4.5) this.stateChange(S.WAIT); ce(); } },
      [S.WAIT]: { eventProcess: () => { if (!this.fall()) this.groundInput({ dash: true }); ce(); } },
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
          else if (this.animEnd || i.right.pure || i.left.pure) { this.stateChange(S.JUMP_UP); this.speed.y = this.script.physic.jumpSpeed; }
          ce();
        },
      },
      [S.JUMP_UP]: {
        frameMoveFuture: () => this.jumpMove(),
        eventProcess: () => {
          const i = this.i;
          if (i.left.pureDouble || i.right.pureDouble) this.stateChange(S.DASH_JUMP);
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
          else if (i.up.one) { this.stateChange(S.DASH_JUMP); this.speed.y = this.script.physic.dashJumpSpeed; }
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
          } else if (i.z.one) this.stateChange(S.DJ_Z1);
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

  private dieStart(): void { this.anim.setPlaySpeed(0.5); }

  /** DieFrameMove: after the motion, alpha -= 1.5 / s, then hidden (GUSI_DIE) */
  private dieFrameMove(): void {
    if (!this.anim.animEnd) return;
    if (this.alpha > 0) this.alpha -= 1.5 * this.dt;
    else if (this.show) { this.show = false; this.gameState = GUSI_DIE; }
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
  };
}
