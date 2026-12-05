/**
 * CX2GUNPC's state machine, run as the host (local) unit, over npcstates.ts's parsed script
 * (the HK build: X2OPTIMIZE_NPC_ADAPTIVE_FRAME_MOVE + X2OPTIMIZE_NPC_NONHOST_SIMULATION +
 * X2OPTIMIZE_ROBUST_NPC_ROTATION, one simulation frame per OnFrameMove: m_iFrameAccumCounter = 1).
 *
 * One `step(dt)` is CX2GUNPC::DoFrameMove:
 *  1. a pending StateChange: CommonStateEnd(old) (COOL_TIME -> m_fCoolTime, the transition flag,
 *     DELETE_EFFECT_SET_ON_STATE_END, fDownAccel = 0), StateStartHost (one rand(), VIEW_TARGET,
 *     RIGHT), CommonStateStart (anim, speeds, ADD_POS, event intervals, ...);
 *  2. CommonFrameMoveHost: the AI (CX2GUNPCAI::OnFrameMove: Targeting -> TargetUpdate -> Moving
 *     -> FollowTargetPath -> PushAIMessage);
 *  3. CommonFrameMove: TIME_SPEED, the state's effect sets, the Lua timers (m_aTimerList), the
 *     state time, the skin anim (ANIM_WAIT_TIME, ANIM_SPEED_SET timed speeds, sounds),
 *     m_fCoolTime, PhysicProcess, PASSIVE_SPEED, COMMON_FRAME_FUNC + LUA_FRAME_MOVE_FUNC, event
 *     intervals;
 *  4. CommonEventProcess: EVENT_PROCESS in order, the first state change wins (CONDITION_FUNCTION
 *     events and a condition table's CONDITION_FUNCTION call the script's Lua predicate);
 *  5. OnFrameMove_PostProcess: BackupPosition (position + line index).
 * LUA_STATE_START_FUNC runs at the end of CommonStateStart, LUA_STATE_END_FUNC at the end of
 * CommonStateEnd. The Lua functions run through `opt.lua` (engine/npclua.ts binds CX2GUNPC,
 * CX2Game, ... to this sim); without it they are skipped (CONDITION_FUNCTION events are false, a
 * condition table's CONDITION_FUNCTION passes).
 *
 * Hits and damage (engine/npchit.ts): the state's DAMAGE_DATA is loaded at state start; inside
 * an ATTACK_TIME window (after the event intervals) CommonFrameMove runs DamageCheck through
 * `hooks.damageCheck` (the world owns the boxes) and AttackResult on what it hit (bHit, stop
 * time, the hit list). `damageReact` is CX2GUNPC::DamageReact + DamageReactStateChange (back
 * speed, STOP_TIME_DEF, the SMALL / BIG / DOWN / UP / FLY reaction states, INVINCIBLE and
 * SUPER_ARMOR(_TIME) windows, HP), CommonEventProcess starts the DYING_* states at HP <= 0, and
 * a DYING_END state fades the unit out after its motion (alpha -= 1.5 / s) and ends it (GUSI_DIE).
 * A stop time (> 0) freezes DoFrameMove except the pending state change.
 *
 * Not simulated: pushing / passing other units, group AI, AI_FLY, line-map rects, bungee lines,
 * extra damage (frozen / shock / slow), world triggers, DIE_FLY, revenge, guard, defence rate.
 * Speed rates (GetWalkSpeed / GetJumpSpeed / move-speed power) are 1, GetEnableDash() is true.
 *
 * All randomness goes through one MSVC rand() stream (msvcRand), consumed in the client's order
 * for the parts that are simulated.
 */
import { LineType, type LineData, type LineMap, type Vec3 } from "./linemap.ts";
import { LineQuery } from "./linequery.ts";
import { attackPower, defaultDamageData, finalDamage, HitUnitList, ReactType, type DamageData, type DamageHit, type HitResult } from "./npchit.ts";
import { GUSI_DIE, GUSI_PLAY, SCT, XAnimPlayType, type NPCConditionTable, type NPCEffectSetToPlay, type NPCScript, type NPCSoundPlay, type NPCState } from "./npcstates.ts";
import { lineDirDegree } from "./dungeon.ts";
import { msvcRand, RAND_MAX, type Rand } from "./particlesim.ts";
import { XSkinAnim } from "./xmeshsim.ts";
import { RANDOM_NUMBER_COUNT } from "./randomtable.ts";
import { CombatStats, rollCritical } from "./combatstat.ts";
import type { AniPlayType } from "../formats/xmeshplayer.ts";
import type { Clip } from "../render/model.ts";

const R = 30; // LINE_RADIUS
const DOWN_STEP = R * 1.5;

/** CX2GUNPCAI::MOVE_STATE */
export enum MoveState { WAIT = 0, LEFT, RIGHT, JUMP, DOWN, FORCE_LEFT, FORCE_RIGHT, JUMP_LEFT, JUMP_RIGHT, DOWN_LEFT, DOWN_RIGHT }

/** A stand-in for a user unit the AI can target (the sim never moves it). */
export interface NPCTargetUnit {
  name?: string;
  pos: Vec3;
  lineIndex: number;
  dead?: boolean;
}

/** What the sim asks its host to do (effect sets, sounds); all optional. */
export interface NPCSimHooks {
  /** CX2EffectSet::PlayEffectSet for the NPC; the returned handle is passed back to stopEffectSet */
  playEffectSet?(name: string, opt: { hyper: boolean; lifeTime: number; useAnimationTiming: boolean }): unknown;
  stopEffectSet?(handle: unknown): void;
  playSound?(sound: NPCSoundPlay): void;
  /** DamageCheck with the NPC's attack boxes and its current DamageData (hit list included); the hits */
  damageCheck?(npc: NPCSim, data: DamageData): HitResult[];
  /** after AttackResult for one hit (impact particles, ...) */
  attackResult?(npc: NPCSim, hit: HitResult): void;
  /** after DamageReact took HP (damage numbers, ...); critical: the critical roll hit (red number, CriticalHit01) */
  damaged?(npc: NPCSim, hit: DamageHit, react: ReactType, damage: number, critical: boolean): void;
  /** a missed hit (UnitToUnit: EvasionHit01 at the head + 70) */
  evaded?(npc: NPCSim, hit: DamageHit): void;
}

/**
 * The NPC script's Lua functions, run by the host (engine/npclua.ts) on the client's Lua state
 * with (g_pKTDXApp, g_pX2Game, this) — lua_tinker::call: an error is reported and the call
 * yields the default value (false for a condition).
 */
export interface NPCLuaHooks {
  call(func: string, npc: NPCSim): void;
  condition(func: string, npc: NPCSim): boolean;
}

/** CX2GUNPC::TIME_ELAPSED (m_aTimerList, X2OPTIMIZE_NPC_ADAPTIVE_FRAME_MOVE) */
export class NPCTimer {
  time = 0;
  backup = 0;
  resumed = true;
  restart(): void { this.time = this.backup = 0; }
  frameMove(dt: number): void { this.backup = this.time; if (this.resumed) this.time += dt; }
  eventTimer(t: number): boolean { return this.backup < t && t <= this.time; }
}

export interface NPCSimOptions {
  pos: Vec3;
  lineIndex: number;
  right?: boolean;
  /** initial dirDegree (default: the line's, turned when facing left) */
  dirDegree?: Vec3;
  rand?: Rand;
  targets?: NPCTargetUnit[];
  hooks?: NPCSimHooks;
  /** the move bone (Bip01): frame index + rest local x/z */
  moveBone?: { frame: number; rest: [number, number] };
  /** run the AI (default: when the script has INIT_AI without NO_BRAIN) */
  ai?: boolean;
  /** the script's Lua hooks (LUA_STATE_START_FUNC ..., CONDITION_FUNCTION); none = not run */
  lua?: NPCLuaHooks;
  /** NPC_UNIT_ID, unit UID, key code, hard level, HP / MP */
  npcId?: number;
  uid?: number;
  keyCode?: number;
  hardLevel?: number;
  hp?: number;
  mp?: number;
  /** attack / defence (SetNPCStat); 0 without */
  stat?: { atkPhysic: number; atkMagic: number; defPhysic: number; defMagic: number };
  /** the unit's team (TN_MONSTER = 1 by default) */
  team?: number;
  /** GetUnitLevel (the hit / critical stats' option formulas; default 1) */
  level?: number;
}

export interface NPCSimLogEntry { time: number; kind: "state" | "ai" | "effect" | "sound" | "lua" | "hit"; text: string }

const PLAY_TYPE: Record<XAnimPlayType, AniPlayType> = { [XAnimPlayType.XAP_LOOP]: "XAP_LOOP", [XAnimPlayType.XAP_ONE]: "XAP_ONE", [XAnimPlayType.XAP_ONE_WAIT]: "XAP_ONE_WAIT" };

const dist3 = (a: Vec3, b: Vec3) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
const dist3Sq = (a: Vec3, b: Vec3) => (a[0] - b[0]) ** 2 + (a[1] - b[1]) ** 2 + (a[2] - b[2]) ** 2;
const flipDeg = (y: number) => (y >= 180 ? y - 180 : y + 180);

export class NPCSim {
  readonly lq: LineQuery;
  readonly anim: XSkinAnim;
  readonly rand: Rand;
  readonly hooks: NPCSimHooks;
  readonly targets: NPCTargetUnit[];
  readonly ai?: NPCAI;
  lua?: NPCLuaHooks;
  /** GAME_UNIT_STATE_ID */
  gameState = GUSI_PLAY;
  time = 0;
  dt = 0;
  frame = 0;

  // syncData / unitCondition
  nowState = 0;
  /** the state StateChange queued (applied at the next DoFrameMove); 0 = none */
  pendingState = 0;
  stateTime = 0;
  stateTimeBack = 0;
  pos: Vec3;
  right = true;
  dirDegree: Vec3 = [0, 0, 0];
  dirVector: Vec3 = [1, 0, 0];
  lastTouchLine: number;
  landPos: Vec3;
  footOnLine = true;
  private backupPos: Vec3;
  private backupLine: number;

  // physic param
  speed = { x: 0, y: 0 };
  passive = { x: -1, y: -1 };
  gAccel: number;
  downAccel = 0;
  landConnect = true;

  /** m_fCoolTime (COOL_TIME): blocks the WAIT state's event process while > 0 */
  coolTime = 0;
  /** STATE_COOL_TIME: per-state elapsed time since its last StateChange */
  readonly stateElapsed = new Map<number, number>();
  /** m_EventIntervalList (x = interval, y = accumulated, z = fired this frame) */
  intervals: { x: number; y: number; z: number }[] = [];

  /** m_AIMessage / m_UnUseAIMessage / m_bAIIsRight */
  aiMessage = SCT.NO_CHANGE;
  unUseAIMessage = SCT.NO_CHANGE;
  aiRight = true;

  private bTransitionChange = false;
  private animWait = 0;
  private animSpeed = 1;
  private timedAnimSpeed = 0;
  private effectProgress = 0;
  private speedTimeIndex = 0;
  private stateEffects: unknown[] = [];
  readonly log: NPCSimLogEntry[] = [];

  // --- what the Lua bindings read and write (CX2GUNPC members) ---
  readonly npcId: number;
  readonly uid: number;
  keyCode: number;
  hardLevel: number;
  maxHP: number;
  nowHP: number;
  maxMP = 300;
  nowMP: number;
  /** m_usRandomTableIndex (rand() % RANDOM_NUMBER_COUNT at each state start); GetRandVal reads it */
  randomTableIndex = 0;
  /** m_FlagList / m_IntList / m_VecList / m_NumberList (10 each) */
  readonly flags: boolean[] = new Array(10).fill(false);
  readonly ints: number[] = new Array(10).fill(0);
  readonly vecs: Vec3[] = Array.from({ length: 10 }, () => [0, 0, 0] as Vec3);
  readonly numbers: number[] = new Array(10).fill(0);
  readonly timers: NPCTimer[] = Array.from({ length: 10 }, () => new NPCTimer());
  /** SetEffectSet_LUA / SetDamageEffect_LUA / Set{Major,Minor}Particle_LUA slots */
  readonly luaSlots = new Map<string, unknown>();
  /** m_bDamagedThisFrameMove (set by damageReact, cleared at the next frame) */
  damagedThisFrame = false;
  show = true;
  showGage = true;
  /** m_bShowName (a state's SHOW_NAME sets it at state start) */
  showName = true;
  /** SetAIEnable */
  aiEnabled = true;
  /** SetAddRotateDegree_LUA (m_AddRotateDegree, added to the render rotation) */
  addRotateDegree: Vec3 = [0, 0, 0];

  // --- hits / damage (CX2DamageManager, engine/npchit.ts) ---
  team: number;
  stat: { atkPhysic: number; atkMagic: number; defPhysic: number; defMagic: number };
  /**
   * The hit / critical stats (combatstat.ts): InitAdditionalBasicStatValue's values — the NPC's
   * NPCStat ACCURACY / AVOIDANCE / CRITICAL_PERCENT are overwritten by it at the end of Init —
   * and no socket options.
   */
  readonly combat: CombatStats;
  readonly isUser = false;
  /** m_DamageData: the state's DAMAGE_DATA (set at state start) */
  damageData: DamageData = defaultDamageData();
  /** m_DamageData.hitUnitList */
  readonly hitList = new HitUnitList();
  /** unitCondition.bHit: the state's attack hit something (ATTACK_SUCCESS) */
  attackSuccess = false;
  /** unitCondition.fStopTime (hit stop) */
  stopTime = 0;
  /** stateParam.bInvincible */
  invincible = false;
  private invincibleTime: [number, number] = [-1, -1];
  private forceInvincibleTime = 0;
  /** stateParam.bSuperArmor */
  superArmor = false;
  private globalSuperArmorTime = 0;
  /** m_FlyCount */
  flyCount = 0;
  /** unitCondition.bAttackerFront (the last hit came from the side the NPC faces) */
  attackerFront = true;
  /** m_bDyingStart / m_bDyingInSky */
  dyingStart = false;
  dyingInSky = false;
  /** m_RenderParam.color.a (the DYING_END fade) */
  alpha = 1;
  /** SetEnableAttackBox: attack-box name -> enabled (boxes not listed are enabled) */
  readonly attackBoxEnabled = new Map<string, boolean>();
  hitCount = 0;
  hittedCount = 0;
  /** the last damage taken (HUD) */
  lastDamage?: { time: number; react: ReactType; damage: number };

  constructor(readonly script: NPCScript, lineMap: LineMap | LineQuery, clips: Clip[], opt: NPCSimOptions) {
    this.lq = lineMap instanceof LineQuery ? lineMap : new LineQuery(lineMap);
    this.anim = new XSkinAnim(clips);
    if (opt.moveBone) this.anim.moveBone = opt.moveBone;
    this.rand = opt.rand ?? msvcRand(1);
    this.hooks = opt.hooks ?? {};
    this.targets = opt.targets ?? [];
    this.pos = [...opt.pos];
    this.landPos = [...opt.pos];
    this.backupPos = [...opt.pos];
    this.lastTouchLine = this.backupLine = opt.lineIndex;
    this.gAccel = script.physic.gAccel;
    const line = this.lq.line(opt.lineIndex);
    if (line) this.dirVector = [...line.dirVector];
    if (opt.dirDegree) {
      this.dirDegree = [...opt.dirDegree];
      this.right = opt.right ?? true;
    } else {
      this.dirDegree = line ? lineDirDegree(line.dirVector) : [0, 0, 0];
      this.dirDegree[2] = 0;
      this.setIsRightNow(opt.right ?? true);
    }
    this.aiRight = this.right;
    this.lua = opt.lua;
    this.npcId = opt.npcId ?? 0;
    this.uid = opt.uid ?? 0;
    this.keyCode = opt.keyCode ?? 0;
    this.hardLevel = opt.hardLevel ?? 0;
    this.maxHP = this.nowHP = opt.hp ?? 1000;
    this.nowMP = opt.mp ?? 0;
    this.team = opt.team ?? 1;
    this.stat = opt.stat ? { ...opt.stat } : { atkPhysic: 0, atkMagic: 0, defPhysic: 0, defMagic: 0 };
    this.combat = new CombatStats(opt.level ?? 1);
    for (const st of Object.values(script.states)) this.stateElapsed.set(st.id, st.initElapsedTime);
    if ((opt.ai ?? true) && script.ai && !script.ai.noBrain) this.ai = new NPCAI(this);
    const start = script.stateTypes.START_STATE || script.stateTypes.WAIT_STATE || 0;
    if (start) this.pendingState = start;
  }

  get state(): NPCState | undefined { return this.script.states[this.nowState]; }
  get stateName(): string { return this.state?.name ?? ""; }
  get line(): LineData | undefined { return this.lq.line(this.lastTouchLine); }

  // --- random helpers (CX2GUNPC::EstimateFrameOneshotPercent / RandomFloat) ---
  oneshot(p: number): boolean {
    if (p <= 0) return false;
    if (p >= 100) return true;
    return this.rand() * (100 / RAND_MAX) < p;
  }
  randomFloat(a: number, b: number): number { return ((this.rand() % 10001) / 10000) * (b - a) + a; }

  private note(kind: NPCSimLogEntry["kind"], text: string): void {
    this.log.push({ time: this.time, kind, text });
    if (this.log.length > 200) this.log.splice(0, this.log.length - 200);
  }

  /** SetIsRightNow (ROBUST_NPC_ROTATION): turn the yaw 180 degrees when the facing changes */
  setIsRightNow(b: boolean): void {
    if (b === this.right) return;
    this.right = b;
    this.dirDegree[1] = flipDeg(this.dirDegree[1]);
  }

  /** StateChange: queue `id` (rejected for unknown states and while its STATE_COOL_TIME runs, unless forced). */
  stateChange(id: number, force = false): boolean {
    const st = this.script.states[id];
    if (!st) return false;
    if (st.coolTime > 0 && !force) {
      if ((this.stateElapsed.get(id) ?? 0) < st.coolTime) return false;
      this.stateElapsed.set(id, 0);
    }
    this.pendingState = id;
    return true;
  }
  get changePending(): boolean { return this.pendingState !== 0; }

  /** PushAIMessage (GetEnableDash() is true, so AI_DASH is kept) */
  pushAIMessage(msg: SCT, right: boolean): void {
    this.aiMessage = msg;
    this.aiRight = right;
    this.note("ai", `${SCT[msg]} ${right ? "R" : "L"}`);
  }

  /** IsTargetFront: the AI's destination lies on the side the NPC faces (true without a target) */
  isTargetFront(): boolean {
    const t = this.ai?.target;
    if (!t) return true;
    const d = this.dirVector;
    const onRight = d[0] * (t.pos[0] - this.pos[0]) + d[1] * (t.pos[1] - this.pos[1]) + d[2] * (t.pos[2] - this.pos[2]) > 0;
    return this.right === onRight;
  }

  // -------------------------------------------------------------------------
  // DoFrameMove

  step(dt: number): void {
    this.dt = dt;
    this.time += dt;
    this.frame++;
    if (this.pendingState) {
      const old = this.state;
      const next = this.pendingState;
      this.pendingState = 0;
      if (old) this.commonStateEnd(old);
      this.nowState = next;
      this.note("state", `${old?.name ?? "-"} -> ${this.stateName}`);
      this.stateStartHost();
      this.commonStateStart();
    }
    if (this.gameState === GUSI_DIE) return;
    // OnFrameMove: a stop time freezes the frame (DoFrameMove( true ))
    if (this.stopTime > 0) {
      this.stopTime = Math.max(0, this.stopTime - dt);
      return;
    }
    this.damagedThisFrame = false;
    for (const st of Object.values(this.script.states)) if (st.coolTime > 0) this.stateElapsed.set(st.id, (this.stateElapsed.get(st.id) ?? 0) + dt);
    // CommonFrameMoveHost
    if (this.aiEnabled) this.ai?.frameMove(dt);
    this.commonFrameMove();
    this.commonEventProcess();
    // OnFrameMove_PostProcess
    this.backupPos = [...this.pos];
    this.backupLine = this.lastTouchLine;
  }

  private commonStateEnd(st: NPCState): void {
    if (st.setCoolTime !== undefined) this.coolTime = st.setCoolTime;
    this.downAccel = 0;
    this.bTransitionChange = st.transition;
    if (st.deleteEffectSetOnStateEnd && this.hooks.stopEffectSet) for (const h of this.stateEffects) this.hooks.stopEffectSet(h);
    this.stateEffects = [];
    if (st.luaStateEnd) this.lua?.call(st.luaStateEnd, this);
  }

  private stateStartHost(): void {
    const st = this.state!;
    this.randomTableIndex = this.rand() % RANDOM_NUMBER_COUNT; // the state's random table index
    if (st.viewTarget && !this.isTargetFront()) this.setIsRightNow(!this.right);
    if (st.right !== undefined) this.setIsRightNow(st.right);
  }

  private commonStateStart(): void {
    const st = this.state!;
    this.stateTime = this.stateTimeBack = 0;
    this.landConnect = st.landConnect;
    this.anim.applyMoveBone = st.applyMoveBone;
    this.anim.changeAnimByName(st.animName, this.bTransitionChange && st.transition);
    this.anim.play(PLAY_TYPE[st.playType] ?? "XAP_LOOP");
    this.animWait = st.animWaitTime;
    this.anim.resetOneshot();
    this.animSpeed = st.animSpeed ?? this.script.defaultAnimSpeed;
    this.timedAnimSpeed = 0;
    this.resetAnimSpeed();
    this.effectProgress = 0;
    this.pos[0] += st.addPos[0];
    this.pos[1] += st.addPos[1];
    this.pos[2] += st.addPos[2];
    this.speedTimeIndex = 0;
    this.gAccel = st.gAccel ?? this.script.physic.gAccel;
    if (st.downAccel !== undefined) this.downAccel = st.downAccel;
    if (st.speedX !== undefined) this.speed.x = st.speedX;
    if (st.speedY !== undefined) this.speed.y = st.speedY;
    this.passive = { x: st.passiveSpeedX, y: st.passiveSpeedY };
    if (st.neverMove) { this.speed.x = this.speed.y = 0; }
    this.intervals = st.eventIntervals.map((iv) => ({ x: iv, y: iv, z: 0 }));
    this.rand(); // ARA_CHARACTER_BASE: the state's sound-set roll (rand() % 100 + 1)
    if (st.showName !== undefined) this.showName = st.showName;
    if (st.dyingEndImmediate) { this.nowHP = 0; this.show = false; this.gameState = GUSI_DIE; }
    // hits: SetDamageDataFromLUA( "DAMAGE_DATA" ) (ENABLE / DISABLE_ATTACKBOX apply now), bHit
    this.damageData = st.damageData ? structuredClone(st.damageData) : defaultDamageData();
    this.hitList.clear();
    for (const n of this.damageData.enableAttackBox) this.attackBoxEnabled.set(n, true);
    for (const n of this.damageData.disableAttackBox) this.attackBoxEnabled.set(n, false);
    this.attackSuccess = false;
    this.superArmor = st.superArmor;
    if (st.globalSuperArmorTime !== undefined) this.globalSuperArmorTime = st.globalSuperArmorTime;
    this.invincibleTime = [st.invincible[0], st.invincible[1]];
    this.invincible = st.invincible[0] <= 0 && st.invincible[1] > 0;
    if (st.invincible[2] > 0) this.forceInvincibleTime = st.invincible[2];
    // the dying states (DyingStart) and DYING_SPEED
    const T = this.script.stateTypes;
    if (this.nowState && (this.nowState === T.DYING_LAND_FRONT || this.nowState === T.DYING_LAND_BACK || this.nowState === T.DYING_SKY || this.nowState === T.DYING_FLY)) this.dyingStart = true;
    if (st.dyingEnd && this.nowHP <= 0 && st.dyingSpeed !== 1) { this.animSpeed = st.dyingSpeed; this.timedAnimSpeed = 0; this.resetAnimSpeed(); }
    if (st.luaStateStart) this.lua?.call(st.luaStateStart, this);
  }

  /** ResetAnimSpeed: the timed ANIM_SPEED_SET speed while one runs, else ANIM_SPEED */
  private resetAnimSpeed(): void {
    const v = Math.abs(this.timedAnimSpeed) < 1e-6 ? this.animSpeed : this.timedAnimSpeed;
    this.anim.setPlaySpeed(v);
  }

  private commonFrameMove(): void {
    const st = this.state;
    if (!st) return;
    const dt = this.dt;
    // TIME_SPEED
    while (this.speedTimeIndex < st.speedTime.length && this.stateTime >= st.speedTime[this.speedTimeIndex]!.time) {
      const t = st.speedTime[this.speedTimeIndex++]!;
      if (t.flag === 1) { this.speed.x += t.x; this.speed.y += t.y; } else { this.speed.x = t.x; this.speed.y = t.y; }
    }
    // effect sets (CommonFrameMove_EffectSet)
    this.effectSetFrame(st.effectSets, st);
    for (const t of this.timers) t.frameMove(dt);
    this.stateTimeBack = this.stateTime;
    this.stateTime += dt;
    // skin anim
    if (this.animWait > dt) { this.animWait -= dt; this.anim.frameMove(0); }
    else { this.animWait = 0; this.anim.frameMove(dt); }
    for (const a of st.animSpeedSet) {
      if (this.anim.eventTimer(a.end)) { this.timedAnimSpeed = 0; this.resetAnimSpeed(); }
      else if (this.anim.eventTimer(a.start)) { this.timedAnimSpeed = a.speed; this.resetAnimSpeed(); }
    }
    for (const s of st.sounds) {
      if (this.anim.eventTimerOneshot(s.time) && this.rand() % 100 < s.rate) {
        this.note("sound", s.name);
        this.hooks.playSound?.(s);
      }
    }
    if (this.coolTime > 0) { this.coolTime -= dt; if (this.coolTime <= 0) this.coolTime = 0; }
    // SUPER_ARMOR_TIME windows and the global super armor timer
    const at = this.anim.currTime;
    if (st.superArmorTimes.length) this.superArmor = st.superArmorTimes.some((w) => at >= w.start && at <= w.end) || st.superArmor;
    if (this.globalSuperArmorTime > 0) { this.superArmor = true; this.globalSuperArmorTime -= dt; }
    this.physicProcess();
    if (this.passive.x !== -1) this.speed.x = this.passive.x;
    if (this.passive.y !== -1) this.speed.y = this.passive.y;
    if (this.damageData.reAttack) this.hitList.decay(dt);
    // NPCFunc->CommonFrameMoveFunc, COMMON_FRAME_FUNC, NPCFunc->FrameMoveFunc, LUA_FRAME_MOVE_FUNC
    if (this.lua) {
      if (this.script.commonFrameFunc) this.lua.call(this.script.commonFrameFunc, this);
      const now = this.state;
      if (now?.luaFrameMove) this.lua.call(now.luaFrameMove, this);
    }
    for (const iv of this.intervals) {
      iv.y += dt;
      if (iv.x < iv.y) { iv.z = 1; iv.y = Math.min(iv.y - iv.x, iv.x); } else iv.z = 0;
    }
    // ATTACK_TIME windows: DamageCheck, then AttackResult for each hit
    const now = this.state;
    if (now && this.hooks.damageCheck) {
      for (const w of now.attackTimes) {
        const t = this.anim.currTime;
        if (!(t > w.start && t < w.end)) continue;
        const hits = this.hooks.damageCheck(this, this.damageData);
        if (!hits.length) continue;
        this.attackSuccess = true;
        for (const h of hits) this.attackResult(h);
      }
    }
    // INVINCIBLE window / forced invincibility
    if (this.invincibleTime[0] !== -1 && this.invincibleTime[1] !== -1) {
      const t = this.anim.currTime;
      this.invincible = this.invincibleTime[0] <= t && this.invincibleTime[1] > t;
    }
    if (this.forceInvincibleTime > 0) { this.forceInvincibleTime = Math.max(0, this.forceInvincibleTime - dt); }
    if (this.forceInvincibleTime > 0) this.invincible = true;
    // DYING_END: fade out after the motion
    if (now?.dyingEnd && this.anim.animEnd) {
      if (this.alpha > 0) this.alpha -= 1.5 * dt;
      else this.show = false;
    }
  }

  /** IsSuperArmor (no buffs) */
  isSuperArmor(): boolean { return this.superArmor; }

  /** CX2GUNPC::AttackResult for one hit (no MP / soul / damage light) */
  private attackResult(h: HitResult): void {
    if (h.react === ReactType.NO_DAMAGE || h.react === ReactType.SENSOR) return;
    this.nowMP = Math.min(this.maxMP, this.nowMP + 2);
    this.stopTime = this.damageData.stopTimeAtt;
    if (h.react !== ReactType.DUMMY_DAMAGE) this.hitCount++;
    this.note("hit", `hit ${ReactType[h.react]}`);
    this.hooks.attackResult?.(this, h);
  }

  /**
   * CX2GUNPC::DamageReact (+ DamageReactStateChange): what a hit does to this NPC. Returns the
   * react result (NO_DAMAGE when dead / invincible: no hit-list entry, no AttackResult).
   */
  damageReact(hit: DamageHit): ReactType {
    const d = hit.data;
    const react = d.reactType;
    this.randomTableIndex = (this.randomTableIndex + 1234) % RANDOM_NUMBER_COUNT;
    this.attackerFront = true;
    if (d.forceFly) this.flyCount = 0;
    else if (react === ReactType.UP || react === ReactType.FLY || react === ReactType.DRAG_UP) this.flyCount++;
    if (this.nowHP <= 0 || this.gameState === GUSI_DIE) return ReactType.NO_DAMAGE;
    if (this.invincible && react !== ReactType.THROW) return ReactType.NO_DAMAGE;
    if (react === ReactType.CREATE_DAMAGE_EFFECT || react === ReactType.CREATE_EFFECT_SET) return react;
    this.damagedThisFrame = true;
    // which side the attacker is on
    const a = hit.attacker.pos;
    const dx = a[0] - this.pos[0], dz = a[2] - this.pos[2];
    let front = this.dirVector[0] * dx + this.dirVector[2] * dz >= 0;
    if (!this.right) front = !front;
    let viewDamageDir = false;
    if (d.arrangedFly) { viewDamageDir = hit.attacker.right === this.right; front = !viewDamageDir; }
    this.attackerFront = front;
    // back speed
    const superArmor = this.isSuperArmor();
    if (!superArmor) {
      switch (react) {
        case ReactType.FLIP_SAME_DIR: this.speed.x = -d.backSpeed.x; break;
        case ReactType.NO_DAMAGE: case ReactType.DUMMY_DAMAGE: break;
        default:
          if (d.arrangedFly) this.speed.x = viewDamageDir ? d.backSpeed.x : -d.backSpeed.x;
          else this.speed.x = front ? -d.backSpeed.x : d.backSpeed.x;
      }
    }
    if (!superArmor && react !== ReactType.DUMMY_DAMAGE && react !== ReactType.NO_DAMAGE) {
      this.stopTime = d.stopTimeDef;
      this.coolTime = 0;
    }
    this.damageReactStateChange(d, react, front);
    let damage = 0, critical = false;
    if (react !== ReactType.NO_DAMAGE && react !== ReactType.SENSOR && !d.noDamage) {
      damage = finalDamage(d, attackPower(hit), { physic: this.stat.defPhysic, magic: this.stat.defMagic, finalDefenceMultiplier: this.combat.finalDefenceMultiplierValue });
      hit.baseDamage = damage;
      // the critical roll (after the random index moved on)
      if (hit.attacker.combat) {
        const c = rollCritical(d, hit.attacker.combat, this);
        if (c.critical) { critical = true; damage *= c.multiplier; }
      }
      this.hittedCount++;
      this.nowHP = Math.max(0, this.nowHP - damage);
      this.nowMP = Math.min(this.maxMP, this.nowMP + 3);
      this.lastDamage = { time: this.time, react, damage };
      hit.finalDamage = damage;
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

  /** CX2GUNPC::DamageReactStateChange (no ride / guard / defence-rate / revenge branches) */
  private damageReactStateChange(d: DamageData, react: ReactType, front: boolean): void {
    const T = this.script.stateTypes;
    const go = (id: number | undefined) => { if (id) this.stateChange(id, true); };
    const low = this.pos[1] - this.landPos[1] < R * 7;
    const sa = this.isSuperArmor();
    switch (react) {
      case ReactType.SMALL_DAMAGE: case ReactType.FLIP_SAME_DIR:
        if (sa) break;
        if (low) {
          if (this.speed.y > 0) this.speed.y = 0;
          go(front ? T.SMALL_DAMAGE_LAND_FRONT : T.SMALL_DAMAGE_LAND_BACK);
        } else {
          this.speed.y = d.backSpeed.y + 700;
          this.speed.x += front ? -this.script.physic.walkSpeed / 3 : this.script.physic.walkSpeed / 3;
          go(T.SMALL_DAMAGE_AIR || (front ? T.SMALL_DAMAGE_AIR_FRONT : T.SMALL_DAMAGE_AIR_BACK));
        }
        break;
      case ReactType.BIG_DAMAGE:
        if (sa) break;
        if (low) {
          if (this.speed.y > 0) this.speed.y = 0;
          go(front ? T.BIG_DAMAGE_LAND_FRONT : T.BIG_DAMAGE_LAND_BACK);
        } else {
          this.speed.y = d.backSpeed.y;
          go(T.BIG_DAMAGE_AIR || (front ? T.BIG_DAMAGE_AIR_FRONT : T.BIG_DAMAGE_AIR_BACK));
        }
        break;
      case ReactType.DOWN:
        if (sa) break;
        if (this.footOnLine) {
          if (this.speed.y > 0) this.speed.y = 0;
          go(front ? T.DOWN_DAMAGE_LAND_FRONT : T.DOWN_DAMAGE_LAND_BACK);
        } else {
          this.speed.y = d.backSpeed.y;
          go(T.DOWN_DAMAGE_AIR);
        }
        break;
      case ReactType.UP:
        if (sa) break;
        this.speed.y = this.flyCount > 2 ? d.backSpeed.y / (this.flyCount - 1) : d.backSpeed.y;
        go(T.UP_DAMAGE);
        break;
      case ReactType.FLY:
        if (sa) break;
        this.speed.y = this.flyCount > 2 ? d.backSpeed.y / (this.flyCount - 1) : d.backSpeed.y;
        go(front ? T.FLY_DAMAGE_FRONT : T.FLY_DAMAGE_BACK);
        break;
      case ReactType.DRAG_UP:
        if (sa) break;
        this.speed.y = d.backSpeed.y;
        go(front ? T.FLY_DAMAGE_FRONT : T.FLY_DAMAGE_BACK);
        break;
      default:
        break;
    }
    // FLIP_DIR (basic NPCs; boss names are not tracked here)
    if ((react === ReactType.SMALL_DAMAGE || react === ReactType.BIG_DAMAGE) && d.flipDirOnHit && !this.state?.neverMove && !sa) this.setIsRightNow(!this.right);
  }

  private effectSetFrame(list: NPCEffectSetToPlay[], st: NPCState): void {
    const t = this.anim.currTime;
    while (this.effectProgress < list.length) {
      const es = list[this.effectProgress]!;
      if (!(es.start === 0 || t >= es.start)) break;
      this.effectProgress++;
      this.note("effect", es.name);
      const h = this.hooks.playEffectSet?.(es.name, { hyper: st.hyperEffectSet, lifeTime: st.effectSetLifeTime, useAnimationTiming: es.start === 0 });
      if (h !== undefined) this.stateEffects.push(h);
    }
  }

  // -------------------------------------------------------------------------
  // PhysicProcess

  private physicProcess(): void {
    const st = this.state!;
    const lq = this.lq;
    const dt = this.dt;
    const ph = this.script.physic;
    let lt = this.lastTouchLine;
    let pLine = lq.line(lt);
    if (!pLine) {
      const n = lq.nearestLine(this.pos, true);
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
    // x speed decays toward 0 by fReloadAccel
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
    if (!ph.ignoreLineSpeed && this.footOnLine) for (let k = 0; k < 3; k++) p[k]! += pLine.dirVector[k]! * pLine.speed * dt;
    if (st.applyAnimMove) {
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
    // landing
    let land: Vec3 = [...this.landPos];
    const nulc = st.notUseLandConnect;
    const hit = lq.isOnLine(p, R, lt, true);
    if (hit) {
      land = hit.pos; lt = hit.line;
      if (this.speed.y > 0) { p[0] = land[0]; p[2] = land[2]; }
      else {
        if (!nulc) { p[0] = land[0]; p[1] = land[1]; p[2] = land[2]; }
        this.speed.y = 0; this.downAccel = 0;
      }
    } else {
      const con = this.landConnect ? lq.isOnLineConnect(p, lt, R, true) : undefined;
      if (con) {
        land = con.pos; lt = con.line;
        if (!nulc) { p[0] = land[0]; p[1] = land[1]; p[2] = land[2]; }
        this.speed.y = 0; this.downAccel = 0;
      } else {
        let onStart = dist3(land, orgLine.startPos) < R && orgLine.beforeLine === -2 && lt === this.backupLine;
        let onEnd = !onStart && dist3(land, orgLine.endPos) < R && orgLine.nextLine === -2 && lt === this.backupLine;
        if (orgLine.lineType === LineType.UNIT_ROAD || orgLine.lineType === LineType.JUMP_UP_ABS || orgLine.lineType === LineType.JUMP_UP_REL) onStart = onEnd = false;
        if (onStart || onEnd) {
          if (!nulc && p[1] < land[1]) p[1] = land[1];
          const lp = lq.landPosition(p, R, lt);
          land = lp.pos; lt = lp.line;
          p[0] = land[0]; p[2] = land[2];
        } else {
          const cd = lq.canDown(p, R, land, lt, true, true, false);
          land = cd.pos;
          if (cd.ok) {
            lt = cd.line ?? lt;
            p[0] = land[0]; p[2] = land[2];
          } else {
            p[0] = org[0]; p[2] = org[2];
            lt = this.backupLine;
            if (!nulc && p[1] < land[1]) p[1] = land[1];
          }
        }
      }
    }
    if (lt < 0 || !(lq.line(this.lastTouchLine)?.enable ?? false)) {
      const n = lq.nearestLine(p, true);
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
      this.setIsRightNow(old);
      this.dirVector = [...orgLine.dirVector];
    } else this.dirDegree = [0, 0, 0];
    this.pos = p;
    this.footOnLine = p[1] === land[1];
  }

  // -------------------------------------------------------------------------
  // CommonEventProcess

  private aiIs(m: SCT): boolean { return this.aiMessage === m || this.unUseAIMessage === m; }
  private clearAI(): void { this.aiMessage = this.unUseAIMessage = SCT.NO_CHANGE; }

  private commonEventProcess(): void {
    const st = this.state;
    if (!st) return;
    // dying: HP <= 0 outside DYING_END / NEVER_DIE_THIS_STATE states
    if (this.nowHP <= 0 && !st.dyingEnd && !st.neverDie) {
      const T = this.script.stateTypes;
      if (this.footOnLine) {
        if (!this.dyingInSky) this.stateChange((this.attackerFront ? T.DYING_LAND_FRONT : T.DYING_LAND_BACK) ?? 0);
        else this.stateChange(T.DYING_SKY ?? 0);
      } else {
        if (this.script.skyDie) this.stateChange(T.DYING_SKY ?? 0);
        this.dyingInSky = true;
        this.landConnect = false;
        this.passive = { x: -1, y: -1 };
        this.gAccel = this.script.physic.gAccel;
      }
      return;
    }
    if (st.dyingEnd) {
      this.aiEnabled = false;
      if (!this.show && this.anim.animEnd) this.gameState = GUSI_DIE;
      return;
    }
    if (this.aiMessage === SCT.AI_DIR_CHANGE && st.allowDirChange) this.setIsRightNow(this.aiRight);
    if (this.changePending) return;
    if (this.nowState === this.script.stateTypes.WAIT_STATE && this.coolTime > 0) return;
    for (const ev of st.events) {
      switch (ev.type) {
        case SCT.MOTION_END:
          if (this.anim.animEnd) { this.stateChange(ev.next); if (this.ai) this.ai.prevMessage = SCT.NO_CHANGE; }
          break;
        case SCT.FOOT_ON_LINE_FALSE_DOWN:
          if (!this.footOnLine) { this.pos[1] -= DOWN_STEP; this.stateChange(ev.next); }
          break;
        case SCT.FOOT_ON_LINE_TRUE:
          if (this.footOnLine) this.stateChange(ev.next);
          break;
        case SCT.POSITIVE_Y_SPEED:
          if (this.speed.y > 0) this.stateChange(ev.next);
          break;
        case SCT.NEGATIVE_Y_SPEED:
          if (this.speed.y <= 0) this.stateChange(ev.next);
          break;
        case SCT.AI_WAIT: case SCT.AI_JUMP: case SCT.AI_SELF_COMMAND_TRANSIT:
          if (this.aiIs(ev.type)) { this.stateChange(ev.next); this.clearAI(); }
          break;
        case SCT.AI_WALK:
          if (this.aiIs(ev.type)) {
            if (this.script.states[ev.next] && (ev.next !== this.nowState || this.right !== this.aiRight)) {
              this.setIsRightNow(this.aiRight);
              this.stateChange(ev.next);
            }
            this.clearAI();
          }
          break;
        case SCT.AI_DASH: case SCT.AI_JUMP_DIR:
          if (this.aiIs(ev.type)) { this.setIsRightNow(this.aiRight); this.stateChange(ev.next); this.clearAI(); }
          break;
        case SCT.AI_DOWN_DIR:
          if (this.aiIs(ev.type)) { this.setIsRightNow(this.aiRight); this.pos[1] -= DOWN_STEP; this.stateChange(ev.next); this.clearAI(); }
          break;
        case SCT.AI_DOWN:
          if (this.aiIs(ev.type)) {
            const cd = this.lq.canDown(this.pos, R, [...this.landPos], this.lastTouchLine, true, true);
            if (cd.ok) { this.pos[1] -= DOWN_STEP; this.stateChange(ev.next); this.clearAI(); }
          }
          break;
        case SCT.AI_FLY_FRONT: case SCT.AI_FLY_FRONT_UP: case SCT.AI_FLY_FRONT_DOWN: case SCT.AI_FLY_BACK:
        case SCT.AI_FLY_BACK_UP: case SCT.AI_FLY_BACK_DOWN: case SCT.AI_FLY_UP: case SCT.AI_FLY_DOWN:
          break; // AI_FLY is not simulated (the messages are never sent)
        case SCT.CONDITION_FUNCTION:
          if (ev.func && this.lua?.condition(ev.func, this)) this.stateChange(ev.next);
          break;
        case SCT.CONDITION_TABLE:
          if (ev.cond && this.conditionTable(ev.cond)) this.stateChange(ev.next);
          break;
        default:
          if (this.aiMessage > SCT.AI_MESSAGE_BEGIN && this.aiMessage < SCT.AI_MESSAGE_END) this.unUseAIMessage = this.aiMessage;
          break;
      }
      if (this.changePending) break;
    }
  }

  /** the condition-table checks (fields this sim can evaluate; the others pass) */
  private conditionTable(c: NPCConditionTable): boolean {
    if (c.intervalId !== -1 && c.intervalId < this.intervals.length && this.intervals[c.intervalId]!.z === 0) return false;
    const t = this.ai?.target;
    if (c.distanceToTarget !== -1) { if (!t || dist3Sq(t.pos, this.pos) > c.distanceToTarget ** 2) return false; }
    if (c.distanceOverTarget !== -1) { if (!t || dist3Sq(t.pos, this.pos) < c.distanceOverTarget ** 2) return false; }
    if (c.targetAboveMe) { if (!t || t.pos[1] <= this.pos[1]) return false; }
    if (c.targetBelowMe) { if (!t || t.pos[1] >= this.pos[1]) return false; }
    if (c.animPlayCount !== -1 && this.anim.nowPlayCount < c.animPlayCount) return false;
    if (c.smallThenYSpeed !== -1 && this.speed.y >= c.smallThenYSpeed) return false;
    if (c.stateTimeOver !== -1 && this.stateTime <= c.stateTimeOver) return false;
    if (c.animTimer !== -1 && !this.anim.eventTimer(c.animTimer)) return false;
    if (c.haveTarget !== -1 && (c.haveTarget !== 0) !== !!t) return false;
    if (c.higherThanPosY !== -1 && this.pos[1] <= c.higherThanPosY) return false;
    if (c.viewTargetDirection && this.isTargetFront()) return false;
    if (c.footOnLine && !this.footOnLine) return false;
    if (c.myHPLessThanPercent !== -1 && 100 * this.nowHP / this.maxHP > c.myHPLessThanPercent) return false;
    if (c.myHPMoreThanPercent !== -1 && 100 * this.nowHP / this.maxHP < c.myHPMoreThanPercent) return false;
    if (c.attackSuccess && !this.attackSuccess) return false;
    if (c.sameLineWithTarget && (!t || t.lineIndex !== this.lastTouchLine)) return false;
    // CONDITION_FUNCTION (true when no Lua host runs the script)
    if (c.conditionFunction && this.lua && !this.lua.condition(c.conditionFunction, this)) return false;
    if (c.rate !== -1) {
      if (c.rate <= 0) return false;
      if (c.rate < 100 && !this.oneshot(c.rate)) return false;
    }
    return true;
  }
}

// ---------------------------------------------------------------------------
// CX2GUNPCAI (normal AI: targeting, chasing, patrol)

const JUMP_STATES = new Set([MoveState.JUMP, MoveState.DOWN, MoveState.JUMP_LEFT, MoveState.JUMP_RIGHT, MoveState.DOWN_LEFT, MoveState.DOWN_RIGHT]);
const WWD = new Set([SCT.AI_WAIT, SCT.AI_WALK, SCT.AI_DASH]);

export class NPCAI {
  target?: NPCTargetUnit;
  lost = true;
  patrol = false;
  patrolRight = true;
  pivot: Vec3;
  dest: Vec3;
  destLine: number;
  moveState = MoveState.WAIT;
  prevMessage = SCT.NO_CHANGE;
  elapsedAfterTargeting = 0;
  private patrolCool = 0;
  private dirTimer = 0;
  private walkTimer = 0;
  private jumpTimer = 0;
  // SetMasterUnitData
  maxJumpUp = 0;
  maxJumpRight = 0;

  constructor(readonly npc: NPCSim) {
    this.pivot = [...npc.pos];
    this.dest = [...npc.pos];
    this.destLine = npc.lastTouchLine;
  }

  get data() { return this.npc.script.ai!; }

  frameMove(dt: number): void {
    this.setMasterUnitData();
    this.targeting(dt);
    this.moving(dt);
  }

  private setMasterUnitData(): void {
    const ph = this.npc.script.physic;
    const halfT = ph.gAccel > 0 ? ph.jumpSpeed / ph.gAccel : 0;
    this.maxJumpUp = 0.5 * ph.jumpSpeed * halfT;
    this.maxJumpRight = Math.max(30, 2 * ph.runSpeed * halfT - ph.reloadAccel * halfT * halfT);
  }

  private resetTarget(): void { this.target = undefined; }

  private targeting(dt: number): void {
    const td = this.data.target, npc = this.npc;
    this.elapsedAfterTargeting += dt;
    if (this.elapsedAfterTargeting < td.interval) return this.targetUpdate();
    this.elapsedAfterTargeting = 0;
    if (!npc.oneshot(td.successRate)) return this.targetUpdate();
    if (!this.lost && this.target) {
      if (npc.oneshot(td.preserveLastTargetRate)) {
        // the client keeps the last target only when it is *dead* (GUSI_DIE ==)
        if (dist3Sq(this.target.pos, npc.pos) < td.lostRange ** 2 && this.target.dead) return this.targetUpdate();
        this.resetTarget();
      }
    }
    let picked: NPCTargetUnit | undefined, pickedD = 0, near = false;
    const pool: NPCTargetUnit[] = [];
    let fRate = 0;
    for (const u of npc.targets) {
      if (u.dead) continue;
      const d = dist3Sq(u.pos, npc.pos);
      if (d > td.range ** 2) continue;
      if (d < td.nearRange ** 2 && (!picked || d < pickedD)) { picked = u; pickedD = d; near = true; }
      if (!near) { pool.push(u); fRate = fRate * 0.5 + 0.5; } // TP_RANDOM (other priorities are not modelled)
    }
    if (!picked && pool.length && npc.oneshot(fRate * 100)) picked = pool.length === 1 ? pool[0] : pool[npc.rand() % pool.length];
    this.target = picked;
    this.targetUpdate();
  }

  private targetUpdate(): void {
    const npc = this.npc, t = this.target;
    if (t && dist3Sq(t.pos, npc.pos) <= this.data.target.lostRange ** 2) {
      this.lost = false;
      this.dest = [...t.pos];
      this.destLine = t.lineIndex;
      return;
    }
    if (t) this.resetTarget();
    if (!this.lost) {
      this.lost = true;
      this.pivot = [...npc.pos];
      this.patrol = npc.oneshot(this.data.patrol.beginRate);
      this.patrolRight = npc.right;
    }
  }

  private group(i: number): number { return this.npc.lq.groupOf(i); }

  private moving(dt: number): void {
    const npc = this.npc, lq = npc.lq, cd = this.data.chase, pd = this.data.patrol;
    const myLine = npc.lastTouchLine;
    if (!this.lost && cd.onlyThisLineGroup && this.group(this.destLine) !== this.group(myLine)) {
      this.resetTarget();
      this.lost = true;
      this.pivot = [...npc.pos];
      this.patrol = npc.oneshot(pd.beginRate);
      this.patrolRight = npc.right;
      this.send(SCT.AI_WAIT, npc.right);
      return;
    }
    let stayOnGroup = false;
    if (this.lost && !this.patrol) { this.dest = [...npc.pos]; this.destLine = myLine; }
    else if (this.lost && this.patrol) {
      stayOnGroup = pd.onlyThisLineGroup;
      const ld = lq.line(myLine);
      const dir = ld?.dirVector ?? [1, 0, 0];
      const s = this.patrolRight ? 1 : -1;
      this.dest = [this.pivot[0] + s * dir[0] * 10000, this.pivot[1], this.pivot[2] + s * dir[2] * 10000];
      this.destLine = myLine;
      const far = Math.hypot(npc.pos[0] - this.pivot[0], npc.pos[2] - this.pivot[2]) > pd.range
        && (s * (dir[0] * (npc.pos[0] - this.pivot[0]) + dir[2] * (npc.pos[2] - this.pivot[2])) > 0);
      let edge = false;
      if (ld && stayOnGroup) {
        const end = this.patrolRight ? ld.endPos : ld.startPos;
        const link = this.patrolRight ? ld.nextLine : ld.beforeLine;
        edge = (link === -1 || link === -2) && Math.hypot(npc.pos[0] - end[0], npc.pos[2] - end[2]) < R;
      }
      if (far || edge) {
        this.patrolCool += dt;
        if (this.patrolCool > pd.coolTime) { this.patrolRight = !this.patrolRight; this.patrolCool = 0; this.pivot = [...npc.pos]; }
        else { this.dest = [...npc.pos]; }
      } else this.patrolCool = 0;
    } else stayOnGroup = cd.onlyThisLineGroup;

    let ms: MoveState | undefined;
    if (!stayOnGroup && !this.lost) {
      this.jumpTimer += dt;
      if (this.jumpTimer > cd.jumpInterval) {
        this.jumpTimer = 0;
        const c = npc.randomFloat(0, 100);
        const above = this.dest[1] > npc.pos[1];
        if (above ? c < cd.upJumpRate : c < cd.downJumpRate) ms = MoveState.JUMP;
        else if (100 - c < (above ? cd.upDownRate : cd.downDownRate)) ms = MoveState.DOWN;
      }
    }
    if (ms === undefined) ms = this.followTargetPath(cd.destGap, cd.moveGap, stayOnGroup);
    this.moveState = ms;

    let msg: SCT = SCT.AI_WAIT;
    let aiRight = npc.aiRight;
    switch (ms) {
      case MoveState.WAIT: msg = SCT.AI_WAIT; this.dirTimer = 0; break;
      case MoveState.LEFT: case MoveState.RIGHT: case MoveState.FORCE_LEFT: case MoveState.FORCE_RIGHT: {
        aiRight = ms === MoveState.RIGHT || ms === MoveState.FORCE_RIGHT;
        if (aiRight !== npc.right && WWD.has(this.prevMessage)) {
          this.dirTimer += dt;
          if (this.dirTimer > cd.dirChangeInterval) { this.dirTimer = 0; msg = SCT.AI_DIR_CHANGE; }
          else msg = this.prevMessage;
        } else { this.dirTimer = 0; msg = SCT.AI_WALK; }
        break;
      }
      case MoveState.JUMP: msg = SCT.AI_JUMP; break;
      case MoveState.DOWN: msg = SCT.AI_DOWN; break;
      case MoveState.JUMP_LEFT: case MoveState.JUMP_RIGHT: aiRight = ms === MoveState.JUMP_RIGHT; msg = SCT.AI_JUMP_DIR; break;
      case MoveState.DOWN_LEFT: case MoveState.DOWN_RIGHT: aiRight = ms === MoveState.DOWN_RIGHT; msg = SCT.AI_JUMP_DIR; break;
    }
    if (WWD.has(this.prevMessage) && (msg === SCT.AI_WALK || msg === SCT.AI_DASH)) {
      this.walkTimer += dt;
      if (this.walkTimer > cd.walkInterval) {
        this.walkTimer = 0;
        const d = Math.hypot(this.dest[0] - npc.pos[0], this.dest[2] - npc.pos[2]);
        const walk = d < cd.moveSplitRange ? npc.oneshot(cd.nearWalkRate) : npc.oneshot(cd.farWalkRate);
        msg = walk ? SCT.AI_WALK : SCT.AI_DASH;
      } else msg = this.prevMessage;
    }
    this.send(msg, aiRight);
  }

  private send(msg: SCT, right: boolean): void {
    this.npc.aiRight = right;
    if (msg === this.prevMessage) return;
    this.prevMessage = msg;
    this.npc.pushAIMessage(msg, right);
  }

  /** FollowTargetPath(arrive, leave): the move toward `dest` along the line map */
  private followTargetPath(arrive: number, leave: number, stayOnGroup: boolean): MoveState {
    const npc = this.npc, lq = npc.lq, cd = this.data.chase;
    const myIdx = npc.lastTouchLine, my = lq.line(myIdx);
    if (!my) return MoveState.WAIT;
    const dl = lq.line(this.destLine);
    if (dl && (dl.lineType === LineType.UNIT_ROAD || dl.lineType === LineType.JUMP_UP_ABS || dl.lineType === LineType.JUMP_UP_REL))
      return npc.rand() % 2 ? MoveState.FORCE_LEFT : MoveState.FORCE_RIGHT;
    if (JUMP_STATES.has(this.moveState)) { if (!npc.footOnLine) return this.moveState; }
    const dir = my.dirVector, pos = npc.pos, dest = this.dest;
    const onRight = dir[0] * (dest[0] - pos[0]) + dir[1] * (dest[1] - pos[1]) + dir[2] * (dest[2] - pos[2]) > 0;
    const d = Math.hypot(dest[0] - pos[0], dest[2] - pos[2]);
    const myGroup = this.group(myIdx);
    let ms: MoveState;
    if (this.group(this.destLine) === myGroup || this.destLine < 0) {
      if (d < arrive) return MoveState.WAIT;
      if (this.moveState === MoveState.WAIT && d < leave) return MoveState.WAIT;
      ms = onRight ? MoveState.RIGHT : MoveState.LEFT;
    } else {
      ms = onRight ? MoveState.RIGHT : MoveState.LEFT;
      if (!stayOnGroup) {
        if (dest[1] > pos[1] + R) {
          const up = lq.landPosition([pos[0], pos[1] + this.maxJumpUp, pos[2]], R);
          const ul = lq.line(up.line);
          const nearEnd = (my.beforeLine < 0 && dist3(pos, my.startPos) < cd.lineEndRange) || (my.nextLine < 0 && dist3(pos, my.endPos) < cd.lineEndRange);
          if (ul && !nearEnd && up.line !== myIdx && ul.monsterAllowed !== false && this.group(up.line) !== myGroup && up.pos[1] > pos[1]) return MoveState.JUMP;
        } else if (dest[1] < pos[1] - R) {
          const cdn = lq.canDown(pos, R, [...npc.landPos], myIdx, true, true);
          if (cdn.ok && cdn.line !== undefined && this.group(cdn.line) !== myGroup) return MoveState.DOWN;
        }
      }
    }
    // the end of the line in the walking direction
    const right = ms === MoveState.RIGHT;
    const link = right ? my.nextLine : my.beforeLine;
    const end = right ? my.endPos : my.startPos;
    const blocked = link < 0 || !(lq.line(link)?.enable ?? false);
    if (blocked && dist3(pos, end) < cd.lineEndRange) {
      const s = right ? 1 : -1;
      if (!stayOnGroup && dest[1] < pos[1] - R) {
        const probe: Vec3 = [end[0] + s * dir[0] * R, end[1], end[2] + s * dir[2] * R];
        if (lq.canDown(probe, R, [...probe], undefined, true, true).ok) return right ? MoveState.FORCE_RIGHT : MoveState.FORCE_LEFT;
      }
      if (!stayOnGroup) {
        for (let i = 0; i < 3; i++) {
          const k = (this.maxJumpRight * (i + 1)) / 3;
          const probe: Vec3 = [end[0] + s * dir[0] * k, end[1] + this.maxJumpUp, end[2] + s * dir[2] * k];
          const lp = lq.landPosition(probe, R);
          if (lp.line >= 0 && lp.pos[1] >= 0 && lp.line !== myIdx && this.group(lp.line) !== myGroup && dist3(lp.pos, probe) <= this.maxJumpUp * 2)
            return right ? MoveState.JUMP_RIGHT : MoveState.JUMP_LEFT;
        }
      }
      return right ? MoveState.FORCE_LEFT : MoveState.FORCE_RIGHT;
    }
    return ms;
  }
}

/** CKTDXDeviceXSkinMesh's move bone ("Bip01"): frame index + rest local x/z (row 4 of the frame matrix) */
export function findMoveBone(frames: readonly { name: string; matrix: ArrayLike<number> }[], name = "Bip01"): { frame: number; rest: [number, number] } | undefined {
  const i = frames.findIndex((f) => f.name === name);
  if (i < 0) return undefined;
  const m = frames[i]!.matrix;
  return { frame: i, rest: [m[12]!, m[14]!] };
}

/** a JSON-friendly snapshot for HUDs / tests */
export function npcSimStatus(s: NPCSim) {
  return {
    time: +s.time.toFixed(3),
    state: s.stateName,
    stateTime: +s.stateTime.toFixed(3),
    anim: s.anim.clip?.name ?? "",
    animTime: +s.anim.currTime.toFixed(3),
    pos: s.pos.map((v) => +v.toFixed(1)),
    right: s.right,
    line: s.lastTouchLine,
    foot: s.footOnLine,
    speed: [+s.speed.x.toFixed(1), +s.speed.y.toFixed(1)],
    aiMessage: SCT[s.aiMessage],
    moveState: s.ai ? MoveState[s.ai.moveState] : "",
    target: s.ai?.target?.name ?? (s.ai?.target ? "target" : ""),
    lost: s.ai?.lost ?? true,
    patrol: s.ai?.patrol ?? false,
    /** the last Lua cue (effect set / particle / sound / error) when the hooks run, else "" */
    lua: s.lua ? ([...s.log].reverse().find((l) => l.kind === "lua")?.text ?? "on") : "",
  };
}
