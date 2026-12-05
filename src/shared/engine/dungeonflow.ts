/**
 * The dungeon's sub-stage flow as the host plays it (X2DungeonGame.cpp, X2DungeonStage.cpp,
 * X2DungeonSubStage.cpp, X2Curtain.cpp, KTDGLineMap EnableLineSet).
 *
 * One DungeonFlow runs one stage (CX2DungeonStage) of a Dungeon:
 *
 *  - start(): CX2DungeonGame::StageLoading / StageStart — a portal particle
 *    (Peita_Teleport_MagicSquare01, 3 above the line's centre) on every LT_POTAL line,
 *    DisableAllLineData, then the host's SUB_STAGE_OPEN(0).
 *  - subStageOpen(n): CreateSubStage (StartGoEffect with the cleared sub-stage's GO_TYPE; the
 *    old "before" sub-stage's NPCs are deleted; before = now, now = n), then
 *    before.ToggleEndLineMapSet(false), now.ToggleStartLineMapSet(true). Sub-stage 0 goes on at
 *    once (GO_NEXT and CloseBeforeSubStage); later ones wait for my unit to touch a line of the
 *    new sub-stage's start set (main set when it has none): GO_NEXT_REQ, CloseBeforeSubStage
 *    (before's main + start sets off).
 *  - The handshake (GO_NEXT_ACK -> now.CreateCurtain, ALL_NOT -> SubStageLoading ->
 *    LOAD_COMPLETE -> START_NOT) is instant for a single player; SubStageStart then breaks the
 *    before sub-stage's curtains, deletes it (main / start / end sets off, its NPCs removed),
 *    now.Start() (start, main and end sets on), StopGoEffect, wakes the NPCs (AI on,
 *    StateChangeForce(start state)) and counts them for the clear check
 *    (SetMonsterCountForSubStageClearCheck), and forgets the killed key codes.
 *  - frameMove(dt): CX2DungeonStage::OnFrameMove — the now sub-stage's OnFrameMove
 *    (CheckIfSubStageCleared, ProcessTrigger, curtains) and the before sub-stage's curtains; the
 *    go-next check; my unit's kills.
 *
 * CheckIfSubStageCleared: the first enabled clear condition met is marked checked and fires
 * after its DELAY: ChangeLineTypeAfterStageClear, then a rand()%100 roll over the NEXT_STAGE
 * rates (the last entry is the fallback; STAGE_SECRET as the first entry: a solo party takes
 * the normal stage, entry 0). ClearSubStage: SUB_STAGE -> SUB_STAGE_OPEN(next sub), STAGE /
 * STAGE_FORCE -> DungeonStageLoadReq(next stage), GAME -> the red team wins.
 *
 * Triggers (TRIGGER_LIST): every INTERVAL seconds CONDITION_FUNC(g_pKTDXApp, dungeonGame,
 * subStage) and, when it is true, REACT_FUNC (once for ONE_TIME triggers) — through the
 * `trigger` hook (DungeonFlowLua runs them on the dungeon script's functions).
 *
 * Curtains (CX2Curtain): CurtainRing / CurtainRingCounter / CurtainCenter at the line's start or
 * end (+200 y), turned to the line (+90 ± 20 degrees); a user within 10 (xz) and 200 (y) hits it
 * (CurtainHitTick, CurtainHitCircle, a camera shake, CurtainHit.ogg) until it is 15 away again;
 * Break: CurtainBreakSlash, CurtainBreak1-3, CurtainBreakCircle, GlassChash.ogg. They are only
 * visuals: the disabled line sets keep the units in.
 */
import { ClearCondition, ClearType, GoType, lineDirDegree, type ClearCond, type Curtain as CurtainData, type Dungeon, type NextStage, type StageData, type SubStageData, type Trigger } from "./dungeon.ts";
import { LineType, type LineData, type Vec3 } from "./linemap.ts";
import type { LineQuery } from "./linequery.ts";

/** an NPC of the game's list as the clear check sees it */
export interface FlowNPC {
  /** the sub-stage (of this stage) that created it */
  readonly subStage: number;
  readonly keyCode: number;
  readonly npcID: number;
  /** IsActiveMonster (the NPC data's ACTIVE) */
  readonly active: boolean;
  /** on the monster team (ally NPCs are not) */
  readonly monster?: boolean;
  readonly dead: boolean;
  /** GetShowBossName / GetShowSubBossName / GetShowBossNameDelayTime / GetBossNameTexture (ShowBossNameAtStart) */
  readonly showBossName?: boolean;
  readonly showSubBossName?: boolean;
  readonly showBossNameDelayTime?: number;
  readonly bossNameTexture?: string;
}

/**
 * CX2DungeonSubStage::ShowBossNameAtStart( fElapsedTimeSubStage ): once per sub-stage, after
 * `after` seconds, every NPC in the game's list is checked (the loop does not stop at the first):
 * a SHOW_BOSS_NAME NPC past its delay plays BOSS_DANGER + BOSS_DANGER_ADD and, with a
 * BOSS_NAME_TEX, ShowBossName; else a SHOW_SUB_BOSS_NAME NPC plays the danger pair alone.
 * `show( texture )` is told each (texture undefined: the danger pair alone). Returns the count.
 */
export function showBossNameAtStart(sub: { time: number; bossNameWasShown: boolean }, npcs: readonly FlowNPC[], show: (npc: FlowNPC, nameTexture: string | undefined) => void, after = 0.01): number {
  if (sub.bossNameWasShown || !(sub.time > after)) return 0;
  let n = 0;
  for (const npc of npcs) {
    if (npc.showBossName && sub.time > (npc.showBossNameDelayTime ?? -1)) {
      show(npc, npc.bossNameTexture || undefined);
      sub.bossNameWasShown = true;
      n++;
    } else if (npc.showSubBossName) {
      show(npc, undefined);
      sub.bossNameWasShown = true;
      n++;
    }
  }
  return n;
}

/** the boss intro's GameMinorParticle sequences (ShowBossNameAtStart, CX2DungeonGame::ShowBossName) */
export const BOSS_INTRO_PARTICLES: { system: "gameMinor"; sequence: string }[] = ["BOSS_DANGER", "BOSS_DANGER_ADD", "BOSS_NAME"].map((sequence) => ({ system: "gameMinor" as const, sequence }));

/** a user unit as the flow sees it (the first one is my unit) */
export interface FlowUser {
  readonly pos: Vec3;
  readonly lastTouchLine: number;
  readonly footOnLine: boolean;
  readonly dead: boolean;
}

export interface FlowParticle {
  name: string;
  pos: Vec3;
  /** the game's major (true) or minor particle system */
  major: boolean;
  minEmitRate: number;
  maxEmitRate: number;
  drawCount: number;
  triggerCount: number;
  /** SetAddRotate (degrees) */
  addRotate?: Vec3;
  /** SetLandPosition */
  landPosition?: number;
  /** a world object particle (CreateObjectParticle) rather than a sequence */
  worldObject?: boolean;
}

export interface DungeonFlowHooks {
  /** the game's NPC list (CX2Game::m_NPCUnitList): NPCs of started sub-stages not deleted yet */
  npcs(): FlowNPC[];
  /** the user units; [0] is my unit */
  users(): FlowUser[];
  createParticle?(p: FlowParticle): unknown;
  destroyParticle?(handle: unknown): void;
  sound?(name: string): void;
  /** UpDownCrashCameraNoReset(gap, time) */
  cameraShake?(gap: number, time: number): void;
  /** StartGoEffect(goType) (on) / StopGoEffect */
  goEffect?(goType: GoType, on: boolean): void;
  /** SubStageStart: the sub-stage's NPCs come into play (SwapToGameNPCUnit, AI on, start states) */
  subStageStart?(sub: number, data: SubStageData): void;
  /** the sub-stage's remaining NPCs are deleted */
  deleteSubStageNPCs?(sub: number): void;
  /** ClearSubStage with STAGE / STAGE_FORCE (load `next.stage`) or GAME (the dungeon is won) */
  stageClear?(next: NextStage): void;
  /** ShowBossNameAtStart: the danger particles (+ ShowBossName( texture ) when given) */
  bossIntro?(npc: FlowNPC, nameTexture: string | undefined): void;
  /** run a trigger function (undefined: not run); `sub` is the now sub-stage */
  trigger?(func: string, sub: SubStageRun): boolean | undefined;
  log?(text: string): void;
}

export interface DungeonFlowOptions {
  /** CRT rand() (0..32767) for the next-stage rate roll */
  rand?: () => number;
  /** this client is the host (host-only triggers run) — always true for a single player */
  host?: boolean;
}

/** A curtain of a sub-stage (CX2Curtain). */
export class CurtainRun {
  readonly pos: Vec3;
  readonly rotateDegree: Vec3;
  readonly handles: unknown[] = [];
  center: unknown;
  broken = false;
  destroyed = false;
  hits = 0;
  /** users inside the react range (m_CollisionCheckedUnitIndex) */
  private readonly checked = new Set<number>();
  static readonly REACT_XZ = 10;
  static readonly REACT_Y = 200;
  static readonly REACT_GAP = 15;

  constructor(readonly data: CurtainData, line: LineData, private readonly hooks: DungeonFlowHooks) {
    const p = data.atStart ? line.startPos : line.endPos;
    this.pos = [p[0], p[1] + 200, p[2]];
    const d = lineDirDegree(line.dirVector);
    this.rotateDegree = [d[0], d[1] + (data.lookLeft ? 90 - 20 : 90 + 20), d[2]];
    const dir = line.dirVector;
    const ring = (name: string, s: number, rot: Vec3) => hooks.createParticle?.({
      name, pos: [this.pos[0] + dir[0] * s, this.pos[1] + dir[1] * s, this.pos[2] + dir[2] * s], major: true,
      minEmitRate: 10000, maxEmitRate: 10000, drawCount: 1, triggerCount: -1, addRotate: rot,
    });
    this.handles.push(ring("CurtainRing", 5, this.rotateDegree), ring("CurtainRingCounter", -5, this.rotateDegree));
    this.center = ring("CurtainCenter", 0, [this.rotateDegree[0], this.rotateDegree[1], this.rotateDegree[2] + 45]);
  }

  /** CollisionCheck */
  frameMove(users: readonly FlowUser[]): void {
    if (this.destroyed) return;
    users.forEach((u, i) => {
      const len = Math.hypot(this.pos[0] - u.pos[0], this.pos[2] - u.pos[2]);
      if (!this.checked.has(i) && len <= CurtainRun.REACT_XZ && this.pos[1] + CurtainRun.REACT_Y >= u.pos[1] && this.pos[1] - CurtainRun.REACT_Y <= u.pos[1]) {
        this.checked.add(i);
        this.hit(u, users[0]);
      } else if (len >= CurtainRun.REACT_GAP) this.checked.delete(i);
    });
  }

  /** CurtainHit */
  private hit(u: FlowUser, focus: FlowUser | undefined): void {
    this.hits++;
    const h = this.hooks;
    h.createParticle?.({ name: "CurtainHitTick", pos: [...u.pos], major: false, minEmitRate: 10000, maxEmitRate: 10000, drawCount: -1, triggerCount: 20, landPosition: this.pos[1] - 200 });
    h.createParticle?.({ name: "CurtainHitCircle", pos: [...u.pos], major: false, minEmitRate: 10000, maxEmitRate: 10000, drawCount: -1, triggerCount: 1, addRotate: [...this.rotateDegree] });
    if (focus && dist(u.pos, focus.pos) < 300) h.cameraShake?.(20, 0.3);
    h.sound?.("CurtainHit.ogg");
  }

  /** CurtainBreak + the destructor */
  break(focus: FlowUser | undefined): void {
    if (this.broken) return;
    this.broken = true;
    const h = this.hooks, p = this.pos;
    h.createParticle?.({ name: "CurtainBreakSlash", pos: [...p], major: false, minEmitRate: 20, maxEmitRate: 20, drawCount: -1, triggerCount: 3 });
    for (const n of ["CurtainBreak1", "CurtainBreak2", "CurtainBreak3"]) {
      h.createParticle?.({ name: n, pos: [...p], major: false, minEmitRate: 10000, maxEmitRate: 10000, drawCount: -1, triggerCount: 4, landPosition: p[1] - 200 });
    }
    h.createParticle?.({ name: "CurtainBreakCircle", pos: [...p], major: false, minEmitRate: 2, maxEmitRate: 3, drawCount: -1, triggerCount: 1, addRotate: [...this.rotateDegree] });
    if (focus && dist(p, focus.pos) < 500) h.cameraShake?.(20, 0.3);
    h.sound?.("GlassChash.ogg");
    this.destroy();
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    for (const x of [...this.handles, this.center]) if (x !== undefined) this.hooks.destroyParticle?.(x);
  }
}

/** A sub-stage in play (CX2DungeonSubStage). */
export class SubStageRun {
  started = false;
  /** a clear condition was met (m_bCheckedClearSubStage) */
  checkedClear = false;
  /** ClearSubStage ran (m_bDoneClearSubStage) */
  doneClear = false;
  /** seconds since Start() */
  time = 0;
  /** m_bBossNameWasShown */
  bossNameWasShown = false;
  curtains: CurtainRun[] = [];
  /** per clear condition: met */
  readonly condChecked: boolean[];
  /** the met condition's delay timer */
  pending?: { cond: ClearCond; left: number };
  /** live count at the start per key code / NPC ID (SetMonsterCountForSubStageClearCheck) */
  readonly originalKeyCount = new Map<number, number>();
  readonly originalTypeCount = new Map<number, number>();
  readonly triggers: { data: Trigger; nowInterval: number; reacted: boolean }[];
  /** PORTAL_AFTER_KILL_ALL_ACTIVE_NPC: the portal particles were made */
  portalShown = false;
  winWhenTimeOut = false;
  /** the clear that ran */
  cleared?: NextStage;

  constructor(readonly index: number, readonly data: SubStageData) {
    this.condChecked = data.clearConds.map(() => false);
    this.triggers = data.triggers.map((t) => ({ data: t, nowInterval: 0, reacted: false }));
  }

  /** IsBossStage: a clear condition leads to CT_GAME */
  get boss(): boolean { return this.data.clearConds.some((c) => c.next.some((n) => n.clearType === ClearType.GAME)); }
}

export type FlowEvent =
  | { kind: "open"; sub: number }
  | { kind: "goNext"; sub: number }
  | { kind: "start"; sub: number }
  | { kind: "condition"; sub: number; condition: ClearCondition; delay: number }
  | { kind: "clear"; sub: number; next: NextStage }
  | { kind: "trigger"; sub: number; func: string }
  | { kind: "lineType"; line: number; type: LineType };

export class DungeonFlow {
  readonly stage: StageData;
  now?: SubStageRun;
  before?: SubStageRun;
  /** GO_NEXT_REQ was sent for the now sub-stage */
  goNextSent = false;
  /** the sub-stage waits for my unit on its start line set */
  checkGoNext = false;
  goEffect: GoType | undefined;
  /** the stage was left (STAGE / STAGE_FORCE) or the game was won (GAME) */
  result?: NextStage;
  time = 0;
  /** CX2Game::m_mapKilledNPCKeyCode */
  readonly killedKeyCodes = new Map<number, number>();
  readonly events: { time: number; e: FlowEvent }[] = [];
  /** portal (LT_POTAL) particles of the stage */
  readonly portalParticles: unknown[] = [];
  private readonly seenDead = new WeakSet<FlowNPC>();
  private readonly rand: () => number;
  readonly host: boolean;

  constructor(readonly dungeon: Dungeon, readonly stageIndex: number, readonly lq: LineQuery, readonly hooks: DungeonFlowHooks, opt: DungeonFlowOptions = {}) {
    const st = dungeon.stages[stageIndex];
    if (!st) throw new Error(`dungeon ${dungeon.data.dungeonID} has no stage ${stageIndex}`);
    this.stage = st;
    this.rand = opt.rand ?? (() => Math.floor(Math.random() * 32768));
    this.host = opt.host ?? true;
  }

  private emit(e: FlowEvent): void {
    this.events.push({ time: this.time, e });
    this.hooks.log?.(describeEvent(e));
  }

  // --- line sets ------------------------------------------------------------

  /** CKTDGLineMap::EnableLineSet: every line of set `set` (none for a negative set); groups rebuilt on a change */
  enableLineSet(set: number, enable: boolean): void {
    if (set < 0) return;
    let changed = false;
    for (const ld of this.lq.lines) {
      if (ld.lineSet !== set || ld.enable === enable) continue;
      ld.enable = enable;
      changed = true;
    }
    if (changed) this.lq.rebuildGroups();
  }

  /** CKTDGLineMap::DisableAllLineData */
  disableAllLines(): void {
    for (const ld of this.lq.lines) ld.enable = false;
    this.lq.rebuildGroups();
  }

  private lineCenter(i: number): Vec3 | undefined {
    const ld = this.lq.line(i);
    return ld && [(ld.startPos[0] + ld.endPos[0]) / 2, (ld.startPos[1] + ld.endPos[1]) / 2 + 3, (ld.startPos[2] + ld.endPos[2]) / 2];
  }

  private magicSquare(line: number): unknown {
    const p = this.lineCenter(line);
    return p && this.hooks.createParticle?.({ name: "Peita_Teleport_MagicSquare01", pos: p, major: true, minEmitRate: -1, maxEmitRate: -1, drawCount: -1, triggerCount: -1, worldObject: true });
  }

  // --- the stage ------------------------------------------------------------

  /** StageLoading (portal particles) + StageStart (all lines off, SUB_STAGE_OPEN(0)) */
  start(): void {
    this.lq.lines.forEach((ld, i) => { if (ld.lineType === LineType.POTAL) this.portalParticles.push(this.magicSquare(i)); });
    this.disableAllLines();
    if (this.stage.subStages.length) this.subStageOpen(0);
  }

  /** CX2DungeonGame::SubStageOpen(n) */
  subStageOpen(n: number): void {
    const data = this.stage.subStages[n];
    if (!data) { this.hooks.log?.(`sub-stage ${n} does not exist`); return; }
    // CX2DungeonStage::CreateSubStage
    if (this.now) {
      this.startGoEffect(this.now.data.goType);
      if (this.before) this.hooks.deleteSubStageNPCs?.(this.before.index);
    }
    for (const c of this.before?.curtains ?? []) c.destroy();
    this.before = this.now;
    this.now = new SubStageRun(n, data);
    if (this.before) this.enableLineSet(this.before.data.endLineSet, false);
    this.enableLineSet(data.startLineSet, true);
    this.goNextSent = false;
    this.emit({ kind: "open", sub: n });
    if (n === 0) {
      this.goNextSent = true;
      this.closeBeforeSubStage();
      this.goNextAck();
    } else this.checkGoNext = true;
  }

  /** CX2DungeonStage::CloseBeforeSubStage */
  private closeBeforeSubStage(): void {
    const b = this.before;
    if (!b) return;
    this.enableLineSet(b.data.mainLineSet, false);
    this.enableLineSet(b.data.startLineSet, false);
  }

  /** the go-next check (CX2DungeonGame::OnFrameMove): my unit on a line of the start set */
  private goNextCheck(): void {
    const me = this.hooks.users()[0], now = this.now;
    if (!this.checkGoNext || this.goNextSent || !now || !me || me.dead) return;
    const set = now.data.startLineSet >= 0 ? now.data.startLineSet : now.data.mainLineSet;
    const ld = this.lq.line(me.lastTouchLine);
    if (!ld || ld.lineSet !== set) return;
    this.goNextSent = true;
    this.checkGoNext = false;
    this.emit({ kind: "goNext", sub: now.index });
    this.closeBeforeSubStage();
    this.goNextAck();
  }

  /** GO_NEXT_ACK (CreateCurtain) .. START_NOT, instant for one player */
  private goNextAck(): void {
    const now = this.now!;
    now.curtains = now.data.curtains.flatMap((c) => {
      const ld = this.lq.line(c.lineIndex);
      return ld ? [new CurtainRun(c, ld, this.hooks)] : [];
    });
    this.subStageStart();
  }

  /** CX2DungeonGame::SubStageStart */
  private subStageStart(): void {
    const now = this.now!, b = this.before, me = this.hooks.users()[0];
    if (b) {
      for (const c of b.curtains) c.break(me);
      // DeleteBeforeSubStage
      this.enableLineSet(b.data.mainLineSet, false);
      this.enableLineSet(b.data.startLineSet, false);
      this.enableLineSet(b.data.endLineSet, false);
      this.hooks.deleteSubStageNPCs?.(b.index);
    }
    now.started = true;
    now.time = 0;
    this.enableLineSet(now.data.startLineSet, true);
    this.enableLineSet(now.data.mainLineSet, true);
    this.enableLineSet(now.data.endLineSet, true);
    this.stopGoEffect();
    this.hooks.subStageStart?.(now.index, now.data);
    // SetMonsterCountForSubStageClearCheck
    const npcs = this.hooks.npcs().filter((x) => !x.dead);
    for (const c of now.data.clearConds) {
      for (const k of c.npcKeyCodes) now.originalKeyCount.set(k.key, npcs.filter((x) => x.monster !== false && x.keyCode === k.key).length);
      for (const id of c.npcIDs) now.originalTypeCount.set(id, npcs.filter((x) => x.npcID === id).length);
    }
    this.killedKeyCodes.clear();
    this.emit({ kind: "start", sub: now.index });
  }

  startGoEffect(goType: GoType): void {
    this.goEffect = goType;
    this.hooks.goEffect?.(goType, true);
    if (goType !== GoType.NONE) this.hooks.sound?.("Go.ogg");
  }

  stopGoEffect(): void {
    if (this.goEffect === undefined) return;
    const g = this.goEffect;
    this.goEffect = undefined;
    this.hooks.goEffect?.(g, false);
  }

  /** CX2DungeonStage::OnFrameMove + the host's go-next check */
  frameMove(dt: number): void {
    this.time += dt;
    this.countKills();
    const users = this.hooks.users();
    const now = this.now;
    if (now?.started && !this.result) {
      now.time += dt;
      this.checkIfSubStageCleared(now, dt);
      showBossNameAtStart(now, this.hooks.npcs(), (npc, tex) => { this.hooks.bossIntro?.(npc, tex); this.hooks.log?.(`ShowBossNameAtStart ${npc.npcID}${tex ? ` ${tex}` : ""}`); });
      this.processTriggers(now, dt);
    }
    for (const c of now?.curtains ?? []) c.frameMove(users);
    for (const c of this.before?.curtains ?? []) c.frameMove(users);
    if (!this.result) this.goNextCheck();
  }

  /** NPC_UNIT_DIE_NOT: killed key codes */
  private countKills(): void {
    for (const n of this.hooks.npcs()) {
      if (!n.dead || this.seenDead.has(n)) continue;
      this.seenDead.add(n);
      this.killedKeyCodes.set(n.keyCode, (this.killedKeyCodes.get(n.keyCode) ?? 0) + 1);
    }
  }

  // --- clear ----------------------------------------------------------------

  liveActiveNPCNum(): number { return this.hooks.npcs().filter((n) => !n.dead && n.active && n.monster !== false).length; }
  liveKeyCodeNPCNum(key: number): number { return this.hooks.npcs().filter((n) => !n.dead && n.monster !== false && n.keyCode === key).length; }
  liveNPCNumType(id: number): number { return this.hooks.npcs().filter((n) => !n.dead && n.npcID === id).length; }
  isKillNPCKeyCode(key: number): boolean { return (this.killedKeyCodes.get(key) ?? 0) > 0; }
  /** IsThereAnyUserUnitOnLine */
  anyUserOnLine(line: number): boolean { return this.hooks.users().some((u) => !u.dead && u.lastTouchLine === line && u.footOnLine); }

  /** is clear condition `c` met now (CheckIfSubStageCleared's switch) */
  conditionMet(sub: SubStageRun, c: ClearCond): boolean {
    switch (c.condition) {
      case ClearCondition.KILL_ALL_ACTIVE_NPC:
        return this.liveActiveNPCNum() === 0;
      case ClearCondition.PORTAL_AFTER_KILL_ALL_ACTIVE_NPC: {
        if (this.liveActiveNPCNum() !== 0) return false;
        if (!sub.portalShown) { sub.portalShown = true; for (const l of c.portalLines) this.magicSquare(l); }
        return c.portalLines.some((l) => this.anyUserOnLine(l));
      }
      case ClearCondition.KILL_KEYCODE_NPC:
        return c.npcKeyCodes.length > 0 && c.npcKeyCodes.every((k) => (sub.originalKeyCount.get(k.key) ?? 0) !== 0 && this.liveKeyCodeNPCNum(k.key) === 0);
      case ClearCondition.KILL_KEYCODE_NPC_ANY:
        return c.npcKeyCodes.some((k) => this.isKillNPCKeyCode(k.key));
      case ClearCondition.KILL_KEYCODE_NPC_COUNT:
        return c.npcKeyCodes.length > 0 && c.npcKeyCodes.every((k) => (this.killedKeyCodes.get(k.key) ?? 0) >= k.count);
      case ClearCondition.KILL_NPC_TYPE:
        return c.npcIDs.length > 0 && c.npcIDs.every((id) => (sub.originalTypeCount.get(id) ?? 0) !== 0 && this.liveNPCNumType(id) === 0);
      case ClearCondition.TIME:
        return c.clearTime > 0 && c.clearTime <= sub.time;
    }
    return false;
  }

  /** CX2DungeonSubStage::CheckIfSubStageCleared (host) */
  private checkIfSubStageCleared(sub: SubStageRun, dt: number): void {
    if (sub.pending) {
      sub.pending.left -= dt;
      if (sub.pending.left > 0) return;
      const c = sub.pending.cond;
      sub.pending = undefined;
      this.changeLineTypeAfterStageClear();
      const next = this.pickNext(c);
      if (next) this.clearSubStage(next.clearType, next.stage, next.subStage);
      return;
    }
    if (sub.checkedClear && !sub.doneClear) return;
    sub.data.clearConds.forEach((c, i) => {
      if (sub.pending || !c.enable || sub.condChecked[i] || !c.next.length) return;
      if (sub.doneClear && c.next[0]!.clearType !== ClearType.STAGE_FORCE) return;
      if (!this.conditionMet(sub, c)) return;
      sub.condChecked[i] = true;
      sub.checkedClear = true;
      sub.pending = { cond: c, left: c.delay };
      this.emit({ kind: "condition", sub: sub.index, condition: c.condition, delay: c.delay });
    });
    const p = sub.pending as SubStageRun["pending"];
    if (p && p.left <= 0) this.checkIfSubStageCleared(sub, 0);
  }

  /** the rate roll over NEXT_STAGE (STAGE_SECRET: the normal stage, entry 0, for a solo party) */
  pickNext(c: ClearCond): NextStage | undefined {
    const first = c.next[0];
    if (!first) return undefined;
    if (first.clearType === ClearType.STAGE_SECRET) return { ...first, clearType: ClearType.STAGE };
    const roll = this.rand() % 100;
    let acc = 0;
    for (const n of c.next) {
      acc += n.rate;
      if (roll < acc) return n;
    }
    return c.next[c.next.length - 1];
  }

  /** CX2DungeonSubStage::ChangeLineTypeAfterStageClear */
  changeLineTypeAfterStageClear(): void {
    const sub = this.now?.index ?? -1;
    this.lq.lines.forEach((ld, i) => {
      const t = ld.lineTypeAfterClearStage;
      if (t === LineType.INVALID || t === ld.lineType) return;
      if (ld.changeAfterClearStage !== -1 && ld.changeAfterClearStage !== this.stageIndex) return;
      if (ld.changeAfterClearSubStage !== -1 && ld.changeAfterClearSubStage !== sub) return;
      ld.lineType = t;
      this.magicSquare(i);
      this.emit({ kind: "lineType", line: i, type: t });
    });
  }

  /** CX2DungeonSubStage::ClearSubStage */
  clearSubStage(clearType: ClearType, stage: number, subStage: number): void {
    const now = this.now;
    if (!now) return;
    const next: NextStage = { clearType, stage, subStage, rate: 100, endingSpeechIndex: 0 };
    now.doneClear = true;
    now.cleared = next;
    this.emit({ kind: "clear", sub: now.index, next });
    switch (clearType) {
      case ClearType.SUB_STAGE:
        this.subStageOpen(subStage);
        break;
      case ClearType.STAGE: case ClearType.STAGE_FORCE: case ClearType.STAGE_SECRET: case ClearType.GAME:
        this.result = next;
        this.hooks.stageClear?.(next);
        break;
    }
  }

  // --- triggers ---------------------------------------------------------------

  /** CX2DungeonSubStage::ProcessTrigger */
  private processTriggers(sub: SubStageRun, dt: number): void {
    for (const t of sub.triggers) {
      if (t.data.host && !this.host) continue;
      if (t.data.oneTime && t.reacted) continue;
      if (t.nowInterval >= t.data.interval) {
        t.nowInterval = 0;
        if (this.hooks.trigger?.(t.data.conditionFunc, sub) === true) {
          this.emit({ kind: "trigger", sub: sub.index, func: t.data.reactFunc });
          this.hooks.trigger?.(t.data.reactFunc, sub);
          t.reacted = true;
        }
        if (this.result || this.now !== sub) return;
      } else t.nowInterval += dt;
    }
  }

  /** HUD summary */
  status(): string {
    const n = this.now;
    if (!n) return "地城流程：未開始";
    const conds = n.data.clearConds.map((c) => `${ClearCondition[c.condition]}→${c.next.map((x) => `${ClearType[x.clearType]}${x.clearType === ClearType.SUB_STAGE ? ` ${x.subStage}` : x.clearType === ClearType.GAME ? "" : ` ${x.stage}`}`).join("/")}`).join("、");
    const st = this.result ? (this.result.clearType === ClearType.GAME ? "通關！" : `前往關卡 ${this.result.stage}`)
      : !n.started ? `等待進入子關卡 ${n.index}（踩上線組 ${n.data.startLineSet >= 0 ? n.data.startLineSet : n.data.mainLineSet}）`
        : n.pending ? `清除條件達成，${Math.max(0, n.pending.left).toFixed(1)}s 後${n.pending.cond.next.length ? "前進" : ""}` : `剩餘怪物 ${this.liveActiveNPCNum()}`;
    return `地城 ${this.dungeon.data.dungeonID} 關卡 ${this.stageIndex} 子關卡 ${n.index}/${this.stage.subStages.length} · ${n.time.toFixed(1)}s · ${conds} · ${st}`
      + `${this.goEffect !== undefined && this.goEffect !== GoType.NONE ? ` · GO ${GO_ARROW[this.goEffect]}` : ""}`;
  }
}

export const GO_ARROW: Record<GoType, string> = { [GoType.NONE]: "", [GoType.RIGHT]: "→", [GoType.LEFT]: "←", [GoType.UP]: "↑", [GoType.DOWN]: "↓" };

/**
 * CX2DungeonStage::StartGoEffect's GameMajorParticle screen sequences and positions (1024 × 768
 * pixels; emit rate 1, lifetime 0.7: the arrow blinks once a second until StopGoEffect)
 */
export const GO_PARTICLES: Partial<Record<GoType, { sequence: string; pos: Vec3 }>> = {
  [GoType.RIGHT]: { sequence: "SubStageGoRight", pos: [850, 300, 0] },
  [GoType.LEFT]: { sequence: "SubStageGoLeft", pos: [180, 300, 0] },
  [GoType.UP]: { sequence: "SubStageGoUp", pos: [500, 200, 0] },
  [GoType.DOWN]: { sequence: "SubStageGoDown", pos: [500, 600, 0] },
};

/** every particle the flow creates (preload list): system, sequence */
export const FLOW_PARTICLES: { system: "gameMajor" | "gameMinor"; sequence: string }[] = [
  ...Object.values(GO_PARTICLES).map((g) => ({ system: "gameMajor" as const, sequence: g!.sequence })),
  ...["CurtainRing", "CurtainRingCounter", "CurtainCenter", "Peita_Teleport_MagicSquare01"].map((sequence) => ({ system: "gameMajor" as const, sequence })),
  ...["CurtainHitTick", "CurtainHitCircle", "CurtainBreakSlash", "CurtainBreak1", "CurtainBreak2", "CurtainBreak3", "CurtainBreakCircle"].map((sequence) => ({ system: "gameMinor" as const, sequence })),
];

export function describeEvent(e: FlowEvent): string {
  switch (e.kind) {
    case "open": return `SUB_STAGE_OPEN ${e.sub}`;
    case "goNext": return `GO_NEXT ${e.sub}`;
    case "start": return `SUB_STAGE_START ${e.sub}`;
    case "condition": return `sub-stage ${e.sub}: ${ClearCondition[e.condition]} met (delay ${e.delay})`;
    case "clear": return `sub-stage ${e.sub} clear: ${ClearType[e.next.clearType]} ${e.next.stage}.${e.next.subStage}`;
    case "trigger": return `sub-stage ${e.sub}: trigger ${e.func}`;
    case "lineType": return `line ${e.line} -> ${LineType[e.type]}`;
  }
}

function dist(a: Vec3, b: Vec3): number { return Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]); }
