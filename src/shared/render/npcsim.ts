/**
 * Live NPCs in the dungeon stage view: every placed stage unit whose script parses runs a
 * CX2GUNPC state machine (engine/npcsim.ts) on the world's line map at a fixed 60 Hz, and its
 * scene unit (render/world.ts addSceneUnit) is driven by the sim — the skin anim's clip / time
 * (with the move bone's x/z zeroed, m_bApplyMotionOffset) and the CX2GUNPC matrix
 * Scale(UNIT_SCALE) · RotateDegree(dirDegree + ADD_ROTATE) · Move(pos).
 *
 * The AI's target is the user unit (`target`): before `setUser` a fixed point on the line map at
 * the first red-team start position (or the first start position); after it, Elsword's
 * CX2GUUser state machine (engine/usersim.ts) driven by the keyboard (`user.sim.press` /
 * `release`), drawn as a scene unit with its equipment.
 *
 * With `lua` set (a factory giving each script's NPCLuaHooks, see engine/npclua.ts and
 * luaWorld) the scripts' Lua hooks run against these units. With `effects` set (before `add`)
 * their effect sets / particles / mesh players / damage effects run on it (engine/npceffects.ts),
 * one effect frame after each sim frame; bone positions come from a CPU pose of the unit (NPCPose).
 *
 * Hits (engine/npchit.ts, `hits`): every unit gets its model's COLLISION_* / ATTACK_* boxes,
 * posed from its UnitPose each check. An NPC inside an ATTACK_TIME window runs DamageCheck against
 * the user and the other teams' units; the user's ATTACK_TIME windows check its weapon's
 * ATTACK_LINE ("Sword", on Dummy1_Rhand) and the motion's ATTACK_SPHERE boxes against the NPCs.
 * Units react, die and fade out. Impact particles are the client's: FireDamageImpact* (NPC
 * attacker) / DamageImpact* (user attacker). Damage effects (both the NPCs' and the user's) hit
 * the same targets through the effect engine (engine/damageeffectsim.ts DamageCheck).
 *
 * Skills (engine/skills.ts, usersim.ts SpecialAttack): with effects set, the user's effect sets /
 * particles / mesh players run on the same NPCEffects (engine/usereffects.ts); GetWeaponBonePos
 * reads the attached weapon's frames (TRACE_START0 ...). STOP_OTHER_UNIT freezes the NPCs.
 *
 * Sub-stage flow (engine/dungeonflow.ts, `setFlow`): the units of every sub-stage are placed, but
 * only the started sub-stages' units are in the game — the others are dormant (hidden, not
 * stepped, not hit, not seen by the Lua bindings) until their SubStageStart, and a cleared
 * sub-stage's units are removed at the next start. The line sets follow the flow (the user is
 * kept in by the disabled lines); curtains, portal magic squares and the GO arrow are drawn
 * with the game's particles; the dungeon script's triggers run through DungeonFlowLua.
 */
import { userGageData, type MyGageUI } from "../engine/gageui.ts";
import { userSkillSlotUnit, type SkillSlotUI } from "../engine/skillslotui.ts";
import { BossGageUI } from "../engine/bossgage.ts";
import type { UIDialog } from "../engine/uidialog.ts";
import { NPC_NAME_CAMERA_DISTANCE, npcHasSmallGage, npcNameColor, npcNameText, SMALL_MP_BAR_TEXTURE, SmallGageUI, smallGageVisible, smallHpTexture, type ProjectedText } from "../engine/smallgage.ts";
import type { UIQuad } from "../engine/uidialog.ts";
import { WAY_OF_SWORD_STATE_NAMES } from "../engine/wayofsword.ts";
import { SLASH_TRACE_BOTTOM_BONE, SLASH_TRACE_TOP_BONE, WeaponSlashTrace, type SlashTrace, type SlashTraceColors } from "../engine/slashtrace.ts";
import { ClearType, type Dungeon, type NextStage, type StageUnit } from "../engine/dungeon.ts";
import { DungeonFlow, GO_ARROW, GO_PARTICLES, showBossNameAtStart, type FlowNPC, type FlowUser } from "../engine/dungeonflow.ts";
import type { DungeonFlowLua } from "../engine/dungeonlua.ts";
import type { LineMap, Vec3 } from "../engine/linemap.ts";
import { LineQuery } from "../engine/linequery.ts";
import { findMoveBone, NPCSim, npcSimStatus, type NPCLuaHooks, type NPCTargetUnit } from "../engine/npcsim.ts";
import type { NPCLuaWorld } from "../engine/npclua.ts";
import type { NPCScript } from "../engine/npcstates.ts";
import { msvcRand } from "../engine/particlesim.ts";
import { AlignType, damageNumber } from "../engine/picchar.ts";
import { CollisionSet, damageCheck, modelCollisionTemplates, npcImpactParticles, ReactType, userImpactParticles, type CollisionData, type CollisionTemplate, type HitAttacker, type HitTarget, type ImpactParticle } from "../engine/npchit.ts";
import { GUSI_DIE } from "../engine/npcstates.ts";
import { CameraShake, type ShakeOffset } from "../engine/camerashake.ts";
import { LIMIT_DISTANCE_SQ } from "../engine/effectsets.ts";
import { UserSim, userSimStatus, type UserSimOptions } from "../engine/usersim.ts";
import { skillMP } from "../engine/skills.ts";
import type { UserScript } from "../engine/userstates.ts";
import type { XSkinAnim } from "../engine/xmeshsim.ts";
import type { LineBatch } from "./debuglines.ts";
import type { NPCBones, NPCEffects } from "../engine/npceffects.ts";
import { UserEffectUnit, userEffectHooks, type UserBones } from "../engine/usereffects.ts";
import type { Mat4 } from "./math.ts";
import { combine, sampleLocal, type Model } from "./model.ts";
import { itemWorld, objectMatrix, type SceneUnit } from "./world.ts";
import { argbColor, WorldColorFade, type Color4, type World } from "../engine/world.ts";

const DEG = Math.PI / 180;
export const NPC_SIM_STEP = 1 / 60;
/** CreateSequence( obj, name, pos )'s defaults (emit rates / trigger count / time -1: the templet's) */
const CREATE_SEQUENCE_DEFAULTS = { minEmitRate: -1, maxEmitRate: -1, triggerCount: -1, triggerTime: -1 };

/** a stage unit as addStageUnits placed it */
export interface PlacedStageUnit { unit: StageUnit; model: Model; scene: SceneUnit }

export interface StageSimUnit {
  placed: PlacedStageUnit;
  sim: NPCSim;
  addRotate: Vec3;
  error?: string;
  pose: UnitPose;
  /** the model's collision / attack boxes */
  boxes: CollisionSet;
  hitTarget: HitTarget;
  attacker: HitAttacker;
  /** not in the game yet: its sub-stage has not started (setFlow) */
  dormant?: boolean;
  /** deleted with its sub-stage (setFlow) */
  removed?: boolean;
  /** the unit as the flow's clear check sees it */
  flowNPC: FlowNPC;
  /** CX2SmallGageUI (NCT_BASIC / NCT_THING_HOUSE NPCs, engine/smallgage.ts) */
  smallGage?: SmallGageUI;
  /** m_bShowSmallGageAndName (UpdateVisibilitySmallGageAndName, every frame) */
  showSmallGageAndName?: boolean;
  /** CX2BossGageUI (HAVE_BOSS_GAGE NPCs with a BOSS_GAGE_FACE_TEX, engine/bossgage.ts; made by attachBossGages) */
  bossGage?: BossGageUI;
  bossDyingSeen?: boolean;
  /** InitNameColor's colours (set when the user is put in; white / none before) */
  nameColor: { color: number; outline: number };
}

/** CX2GameUnit::IsDamagedReaction's false cases (NEW_SKILL_2010_11's REFLECT; no SERV_ADD_CHUNG_SHELLING_GUARDIAN) */
const BOSS_NOT_DAMAGED_REACTS: ReadonlySet<number> = new Set([ReactType.NO_DAMAGE, ReactType.SENSOR, ReactType.REVENGE, ReactType.REFLECT, ReactType.THROW]);

/** The user unit in the stage: its sim, scene unit (motion + equipment) and boxes. */
export interface StageUser {
  sim: UserSim;
  scene: SceneUnit;
  pose: UnitPose;
  /** the motion's COLLISION_* / ATTACK_SPHERE* boxes and the attached items' ATTACK_LINE boxes */
  boxes: CollisionSet;
  itemBoxes: { item: NonNullable<SceneUnit["items"]>[number]; boxes: CollisionSet; world: Float32Array }[];
  hitTarget: HitTarget;
  attacker: HitAttacker;
  /** CX2GameUnit::Weapon's sword trail (engine/slashtrace.ts) when the weapon model has TRACE_START0 / TRACE_END0 */
  slash?: WeaponSlashTrace;
  /** the frame positions it reads (world space) */
  slashFrames?: () => { up?: Vec3; down?: Vec3 };
  error?: string;
}

/**
 * The motion's boxes, or (when `alt` has more: the same skeleton with the box meshes) `alt`'s
 * templates moved onto the motion's frames by name.
 */
export function remapTemplates(own: CollisionTemplate[], model: Model, alt?: CollisionTemplate[], altModel?: Model): CollisionTemplate[] {
  if (!alt || !altModel || alt.length <= own.length) return own;
  const index = new Map<string, number>();
  model.frames.forEach((f, i) => { if (!index.has(f.name)) index.set(f.name, i); });
  const at = (i: number | undefined) => (i === undefined ? undefined : index.get(altModel.frames[i]!.name));
  const out: CollisionTemplate[] = [];
  for (const t of alt) {
    const frame = at(t.frame), endFrame = at(t.endFrame);
    if (frame === undefined || (t.endFrame !== undefined && endFrame === undefined)) continue;
    out.push({ ...t, frame, endFrame });
  }
  return out;
}

/** What a pose follows: a sim's clock and skin anim (NPCSim, UserSim). */
export interface PoseSource { readonly time: number; readonly anim: XSkinAnim }

/** The skin anim's frame matrices for the sim's current clip / time (computed on demand, cached per frame). */
export class UnitPose implements NPCBones {
  private readonly world: Float32Array;
  private readonly index = new Map<string, number>();
  private stamp = -1;
  constructor(readonly model: Model, readonly sim: PoseSource, readonly matrix: () => Mat4, readonly moveBone?: number) {
    this.world = new Float32Array(model.frames.length * 16);
    model.frames.forEach((f, i) => { if (!this.index.has(f.name)) this.index.set(f.name, i); });
  }
  /** the unit matrix changed */
  invalidate(): void { this.stamp = -1; }
  /** every frame's combined matrix (16 floats per frame) */
  frames(): Float32Array { this.update(); return this.world; }
  private update(): void {
    const s = this.sim;
    const stamp = s.time;
    if (stamp === this.stamp) return;
    this.stamp = stamp;
    const clip = s.anim.clip;
    const local = sampleLocal(this.model, clip, clip ? Math.min(s.anim.currTime * clip.ticksPerSecond, clip.period) : 0);
    if (this.moveBone !== undefined && s.anim.applyMoveBone && s.anim.applyMotionOffset) { local[this.moveBone * 16 + 12] = 0; local[this.moveBone * 16 + 14] = 0; }
    combine(this.model, local, this.matrix(), this.world);
  }
  boneMatrix(name: string): Mat4 | undefined {
    const i = this.index.get(name);
    if (i === undefined) return undefined;
    this.update();
    return this.world.slice(i * 16, i * 16 + 16);
  }
  bonePos(name: string): Vec3 | undefined {
    const i = this.index.get(name);
    if (i === undefined) return undefined;
    this.update();
    return [this.world[i * 16 + 12]!, this.world[i * 16 + 13]!, this.world[i * 16 + 14]!];
  }
}
/** @deprecated the old name of UnitPose */
export const NPCPose = UnitPose;
export type NPCPose = UnitPose;

export class StageNPCSim {
  readonly lq: LineQuery;
  readonly units: StageSimUnit[] = [];
  /** the NPCs' target: the user unit once `setUser` ran, else a fixed point (`spawn`) */
  readonly target: NPCTargetUnit;
  /** where the user starts (and the target before there is a user) */
  readonly spawn: { pos: Vec3; lineIndex: number };
  user?: StageUser;
  time = 0;
  private acc = 0;
  /** the first exception from the effects' step (they stop being reported after it) */
  effectError?: string;
  /** the Lua hooks for a script (undefined: the script's Lua functions are not run) */
  lua?: (script: NPCScript) => NPCLuaHooks | undefined;
  /** the world the Lua bindings see: these units, the user, the line map */
  readonly luaWorld: NPCLuaWorld;
  /** the game's effect managers for these units (set before `add`) */
  get effects(): NPCEffects | undefined { return this.luaWorld.effects as NPCEffects | undefined; }
  set effects(fx: NPCEffects | undefined) {
    this.luaWorld.effects = fx;
    if (fx) fx.damage.hitTargets = () => (this.hits ? this.hitTargets() : []);
  }
  /** run DamageCheck for the units' attacks */
  hits = true;
  /** the user's in-game gauge (engine/gageui.ts), stepped after the units */
  gage?: MyGageUI;
  gageNickname = "";
  /** the user's skill slot bar (engine/skillslotui.ts), stepped after the gauge */
  get skillSlot(): SkillSlotUI | undefined { return this._skillSlot; }
  set skillSlot(v: SkillSlotUI | undefined) {
    this._skillSlot = v;
    this.linkSkillSlot();
  }
  private _skillSlot?: SkillSlotUI;
  /** the gauge's way of the sword change calls the bar's UpdateElswordSkillSlotEffect */
  linkSkillSlot(): void {
    const g = this.gage, b = this._skillSlot;
    if (!g) return;
    g.onWayOfSwordStateUpdated = b ? () => { const u = this.user?.sim; if (u) b.updateElswordSkillSlotEffect(u.slots, u.wayOfSword ? u.wayOfSwordState : 0); } : undefined;
  }
  /** CX2StateMenu::GetShowUI: false keeps the boss gauges hidden (ShowBossGageUIByUID…'s check) */
  showUI = true;
  /** the boss gauges (CX2GageManager's m_vecBossGageUIList), in creation order */
  get bossGages(): BossGageUI[] { return this.units.flatMap((u) => (u.bossGage ? [u.bossGage] : [])); }
  /**
   * CX2GageManager::CreateAndInsertBossGageUI for the units with HAVE_BOSS_GAGE and the script's
   * BOSS_GAGE_FACE_TEX / _PIECE: `dialog` makes each gauge's own DLG_BossState_NEW.lua dialog (with
   * bossGagePieces in its atlas). Returns the number made.
   */
  attachBossGages(dialog: (faceTex: string, faceTexPiece: string) => UIDialog | undefined): number {
    let n = 0;
    for (const u of this.units) {
      const f = u.sim.script.bossGage;
      if (u.bossGage || !u.placed.unit.hasBossGage || !f.faceTex || !f.faceTexPiece) continue;
      const d = dialog(f.faceTex, f.faceTexPiece);
      if (!d) continue;
      u.bossGage = new BossGageUI(d, u.placed.unit.bossGaugeHPLines, u.sim.uid);
      u.bossGage.setBossGageTexture(f.faceTex, f.faceTexPiece);
      n++;
    }
    return n;
  }
  /** ShowBossGageUIByUIDAndNotShowOtherBossGageUI( uid, show ) */
  showBossGage(su: StageSimUnit | undefined, show = true): void {
    if (show && !this.showUI) return;
    for (const u of this.units) if (u.bossGage) u.bossGage.setShow(u === su ? show : false);
  }
  /** the user attacks on its own: faces the nearest live NPC in reach and presses Z (gpusnap, demos) */
  autoAttack = false;
  /** the user comes back with full HP 2 s after it died */
  autoRevive = true;
  private readonly templates = new WeakMap<Model, CollisionTemplate[]>();
  private deadTime = -1;

  constructor(readonly lineMap: LineMap, seed = 1) {
    this.lq = new LineQuery(lineMap);
    const s = lineMap.redTeamStart[0] ?? [...lineMap.startPos.entries()].sort((a, b) => a[0] - b[0])[0]?.[1];
    this.spawn = { pos: s ? [...s.pos] : [0, 0, 0], lineIndex: s?.lineIndex ?? 0 };
    this.seed = seed;
    const self = this;
    this.target = {
      name: "player",
      get pos() { return self.user?.sim.pos ?? self.spawn.pos; },
      set pos(p: Vec3) {
        if (self.user) self.user.sim.teleport(p);
        else { self.spawn.pos = [...p]; const n = self.lq.nearestLine(p); if (n.line >= 0) self.spawn.lineIndex = n.line; }
      },
      get lineIndex() { return self.user?.sim.lineIndex ?? self.spawn.lineIndex; },
      set lineIndex(i: number) { if (self.user) self.user.sim.lineIndex = i; else self.spawn.lineIndex = i; },
      get dead() { return !!self.user?.sim.dead; },
    };
    this.luaWorld = {
      lineMap, lq: this.lq,
      npcs: () => this.units.filter((u) => this.inGame(u)).map((u) => u.sim),
      users: () => [this.target],
      time: () => this.time,
      bonePos: (npc, bone) => this.units.find((u) => u.sim === npc)?.pose.bonePos(bone),
    };
  }
  private seed: number;

  private templatesOf(m: Model): CollisionTemplate[] {
    let tpl = this.templates.get(m);
    if (!tpl) { tpl = modelCollisionTemplates(m); this.templates.set(m, tpl); }
    return tpl;
  }

  /** attach a sim to a placed unit (its scene unit becomes driven) */
  add(placed: PlacedStageUnit, script: NPCScript): StageSimUnit {
    const u = placed.unit;
    const mb = findMoveBone(placed.model.frames);
    // one rand() stream per NPC (each unit has its own random seed in the game)
    const fx = this.effects;
    let self: NPCSim | undefined;
    let su: StageSimUnit | undefined;
    const sim = new NPCSim(script, this.lq, placed.model.clips, {
      pos: u.pos, lineIndex: u.lineIndex, right: u.right, dirDegree: u.dirDegree,
      rand: msvcRand(this.seed + this.units.length), targets: [this.target], moveBone: mb,
      lua: this.lua?.(script), npcId: u.npcID, uid: this.units.length + 1, keyCode: u.keyCode,
      hp: u.stat?.maxHP, stat: u.stat, level: u.level,
      hooks: {
        ...fx?.simHooks(() => self),
        damageCheck: (_npc, data) => (this.hits && su ? damageCheck(su.attacker, data, sim.hitList, this.hitTargets()) : []),
        attackResult: (npc, h) => this.impact(npcImpactParticles(h.react), h.impact, npc),
        // CX2GUNPC::DamageReact's number: Bip01_Head (or pos + 150) + 75
        damaged: (npc, h, r, damage, critical) => {
          // CX2GUNPC::DamageReact: IsDamagedReaction && !m_bNoDamage shows this boss's gauge
          if (su?.bossGage && !h.data.noDamage && !BOSS_NOT_DAMAGED_REACTS.has(r)) this.showBossGage(su);
          const hb = su?.pose.bonePos("Bip01_Head");
          const p: Vec3 = hb && (hb[0] !== 0 || hb[1] !== 0 || hb[2] !== 0) ? [hb[0], hb[1] + 75, hb[2]] : [npc.pos[0], npc.pos[1] + 150 + 75, npc.pos[2]];
          if (critical) this.criticalHit(p, npc.pos, npc);
          this.showDamage(damage, critical, p, npc.dirVector);
        },
        // UnitToUnit's miss: EvasionHit01 at the defender's head + 70
        evaded: (npc) => this.evasion(su?.pose.bonePos("Bip01_Head") ?? [npc.pos[0], npc.pos[1] + 150, npc.pos[2]], npc),
      },
    });
    self = sim;
    const pose = new UnitPose(placed.model, sim, () => placed.scene.matrix, mb?.frame);
    fx?.addUnit(sim, pose, u.scale, u.level);
    const boxes = new CollisionSet(this.templatesOf(placed.model));
    const posed = () => { boxes.update(pose.frames()); return boxes; };
    const self2 = this;
    const flowNPC: FlowNPC = {
      subStage: u.subStage, keyCode: u.keyCode, npcID: u.npcID, active: u.active,
      get monster() { return sim.team !== (self2.user?.sim.team ?? 0); },
      get dead() { return sim.nowHP <= 0 || sim.gameState === GUSI_DIE; },
      showBossName: u.showBossName, showSubBossName: u.showSubBossName, showBossNameDelayTime: u.showBossNameDelayTime,
      // BOSS_NAME_TEX is read only for a HAVE_BOSS_GAGE NPC (CX2GUNPC::InitComponent)
      bossNameTexture: u.hasBossGage ? script.bossGage.nameTex : "",
    };
    // CX2GameUnit::InitComponent: CreateGageUI, SetSmallGage (team: TN_RED with the user, else the monsters' yellow), DRAW_SMALL_MP_BAR
    let smallGage: SmallGageUI | undefined;
    if (npcHasSmallGage(u.classType)) {
      smallGage = new SmallGageUI();
      smallGage.hpTexture = smallHpTexture(script.smallHpBar, sim.team === 0 ? "red" : "monster");
      if (script.drawSmallMpBar) smallGage.mpTexture = SMALL_MP_BAR_TEXTURE;
    }
    su = {
      flowNPC, smallGage,
      nameColor: this.user ? npcNameColor(u.level, this.user.sim.level) : { color: 0xffffffff, outline: 0 },
      placed, sim, pose, boxes, addRotate: [u.rotateDegree[0] - u.dirDegree[0], u.rotateDegree[1] - u.dirDegree[1], u.rotateDegree[2] - u.dirDegree[2]],
      hitTarget: {
        get team() { return sim.team; },
        get dead() { return sim.nowHP <= 0 || sim.gameState === GUSI_DIE; },
        get pos() { return sim.pos; },
        collisionBoxes: () => posed().collision,
        damageReact: (h) => sim.damageReact(h),
        combat: sim,
        evaded: (h) => sim.evaded(h),
      },
      attacker: {
        get team() { return sim.team; },
        get pos() { return sim.pos; },
        get right() { return sim.right; },
        get atkPhysic() { return sim.stat.atkPhysic; },
        get atkMagic() { return sim.stat.atkMagic; },
        level: u.level,
        combat: sim,
        attackBoxes: () => {
          const b = posed().attack;
          for (const d of b) d.enable = sim.attackBoxEnabled.get(d.name) ?? true;
          return b;
        },
      },
    };
    const me = su;
    placed.scene.drive = () => ({
      clip: sim.anim.clip, seconds: sim.anim.currTime,
      zeroMoveBone: mb && sim.anim.applyMoveBone && sim.anim.applyMotionOffset ? mb.frame : undefined,
      show: sim.show && sim.gameState !== GUSI_DIE && !me.dormant && !me.removed, alpha: sim.alpha,
    });
    this.units.push(su);
    this.place(su);
    return su;
  }

  /**
   * Put the user unit in: a CX2GUUser sim over `script` at `spawn`, driving `scene` (its motion
   * model, with the equipment in `scene.items`; attached items' ATTACK_LINEs become attack boxes).
   */
  setUser(scene: SceneUnit, script: UserScript, opt: Partial<UserSimOptions> & { boxModel?: Model; slashTraceColors?: Partial<SlashTraceColors> } = {}): StageUser {
    const model = scene.model;
    const mb = findMoveBone(model.frames);
    let su: StageUser | undefined;
    let fxHooks: ReturnType<typeof userEffectHooks> | undefined;
    const sim = new UserSim(script, this.lq, model.clips, {
      pos: this.spawn.pos, lineIndex: this.spawn.lineIndex, moveBone: mb, rand: msvcRand(this.seed + 777), ...opt,
      hooks: {
        damageCheck: (_u, data) => (this.hits && su ? damageCheck(su.attacker, data, sim.hitList, this.units.filter((u) => this.inGame(u)).map((u) => u.hitTarget)) : []),
        attackResult: (_u, h) => this.impact(userImpactParticles(h.react), h.impact),
        // the user's effects go to the stage's NPCEffects (wired below, once the sim exists)
        playEffectSet: (u, n, o) => fxHooks?.playEffectSet?.(u, n, o),
        stopEffectSet: (h) => fxHooks?.stopEffectSet?.(h),
        createParticle: (u, n, p, o) => fxHooks?.createParticle?.(u, n, p, o),
        moveParticle: (h, p, r) => fxHooks?.moveParticle?.(h, p, r),
        createXMesh: (u, n, p, r, m) => fxHooks?.createXMesh?.(u, n, p, r, m),
        moveXMesh: (h, p, r) => fxHooks?.moveXMesh?.(h, p, r),
        weaponBonePos: (u, n) => fxHooks?.weaponBonePos?.(u, n),
        bonePos: (_u, n) => su?.pose.bonePos(n),
        setParticleEmitRate: (h, a, b) => fxHooks?.setParticleEmitRate?.(h, a, b),
        setParticleTrace: (h, b) => fxHooks?.setParticleTrace?.(h, b),
        destroyParticle: (h) => fxHooks?.destroyParticle?.(h),
        // CX2World's run-time colour (render/world.ts reads it through World.colorFade)
        setWorldColor: (c) => this.worldColor.set(argbColor(c)),
        fadeWorldColorToOrigin: (t) => this.worldColor.fadeToOrigin(t),
        upDownCrashCamera: (gap, time) => this.cameraShake.shakeUpDown(gap, time),
        // STOP_OTHER_UNIT (CX2DungeonGame::StopOtherUnit): every other team's unit within `range`
        stopOtherUnit: (_u, time, range) => {
          for (const x of this.units) {
            if (!this.inGame(x) || x.sim.team === sim.team) continue;
            if (Math.hypot(x.sim.pos[0] - sim.pos[0], x.sim.pos[1] - sim.pos[1], x.sim.pos[2] - sim.pos[2]) <= range) x.sim.stopTime = time;
          }
        },
        ...opt.hooks,
        // CX2GUUser::DamageReact's number: Bip01_Head + 70
        damaged: (u, h, r, damage, critical) => {
          const hb = su?.pose.bonePos("Bip01_Head") ?? [u.pos[0], u.pos[1] + 150, u.pos[2]];
          const p: Vec3 = [hb[0], hb[1] + 70, hb[2]];
          if (critical) this.criticalHit(p, u.pos);
          this.showDamage(damage, critical, p, u.dirVector);
          opt.hooks?.damaged?.(u, h, r, damage, critical);
        },
        evaded: (u, h) => {
          this.evasion(su?.pose.bonePos("Bip01_Head") ?? [u.pos[0], u.pos[1] + 150, u.pos[2]]);
          opt.hooks?.evaded?.(u, h);
        },
      },
    });
    const pose = new UnitPose(model, sim, () => scene.matrix, mb?.frame);
    const weapon = (scene.items ?? []).find((it) => it.attach);
    const weaponWorld = weapon ? new Float32Array(weapon.model.frames.length * 16) : undefined;
    const bones: UserBones = {
      bonePos: (n) => pose.bonePos(n),
      boneMatrix: (n) => pose.boneMatrix(n),
      // GetWeaponBonePos: the weapon model's frame
      weaponFramePos: (n) => {
        if (!weapon || !weaponWorld) return undefined;
        const i = weapon.model.frames.findIndex((f) => f.name === n);
        if (i < 0 || !itemWorld(weapon, model, pose.frames(), weaponWorld)) return undefined;
        return [weaponWorld[i * 16 + 12]!, weaponWorld[i * 16 + 13]!, weaponWorld[i * 16 + 14]!];
      },
    };
    const fx = this.effects;
    if (fx) fxHooks = userEffectHooks(fx, new UserEffectUnit(sim, bones));
    // m_pComboManager->SetMyUnit( true ): the interjections / DAMAGE label and the combo font on the stage's effects
    sim.combo.setMyUnit(fx?.particles, fx?.picChars.get("combo"));
    const boxes = new CollisionSet(remapTemplates(this.templatesOf(model), model, opt.boxModel && this.templatesOf(opt.boxModel), opt.boxModel));
    const itemBoxes = (scene.items ?? []).filter((it) => it.attach).map((item) => ({ item, boxes: new CollisionSet(this.templatesOf(item.model)), world: new Float32Array(item.model.frames.length * 16) }))
      .filter((x) => x.boxes.templates.length);
    const posed = () => {
      const w = pose.frames();
      boxes.update(w);
      for (const x of itemBoxes) if (itemWorld(x.item, model, w, x.world)) x.boxes.update(x.world);
      return boxes;
    };
    // Weapon::LoadDataForUser: the slash traces on the weapon model's TRACE_START0 / TRACE_END0
    const hasTrace = weapon && weapon.model.frames.some((f) => f.name === SLASH_TRACE_TOP_BONE) && weapon.model.frames.some((f) => f.name === SLASH_TRACE_BOTTOM_BONE);
    const slash = hasTrace ? new WeaponSlashTrace({ myUnit: true, colors: opt.slashTraceColors }) : undefined;
    const slashFrames = () => ({ up: bones.weaponFramePos!(SLASH_TRACE_TOP_BONE), down: bones.weaponFramePos!(SLASH_TRACE_BOTTOM_BONE) });
    su = {
      sim, scene, pose, boxes, itemBoxes, slash, slashFrames,
      hitTarget: {
        get team() { return sim.team; },
        get dead() { return sim.dead; },
        get pos() { return sim.pos; },
        collisionBoxes: () => posed().collision,
        damageReact: (h) => sim.damageReact(h),
        combat: sim,
        evaded: (h) => sim.evaded(h),
      },
      attacker: {
        get team() { return sim.team; },
        get pos() { return sim.pos; },
        get right() { return sim.right; },
        get atkPhysic() { return sim.stat.atkPhysic; },
        get atkMagic() { return sim.stat.atkMagic; },
        get level() { return sim.level; },
        combat: sim,
        attackBoxes: () => {
          posed();
          const b = [...boxes.attack, ...itemBoxes.flatMap((x) => x.boxes.attack)];
          for (const d of b) d.enable = sim.attackBoxEnabled.get(d.name) ?? true;
          return b;
        },
      },
    };
    scene.drive = () => ({
      clip: sim.anim.clip, seconds: sim.anim.currTime,
      zeroMoveBone: mb && sim.anim.applyMoveBone && sim.anim.applyMotionOffset ? mb.frame : undefined,
      show: sim.show && sim.gameState !== GUSI_DIE, alpha: sim.alpha,
      // ApplyRenderParam: the last buff render param (the hyper mode's red cartoon / outline)
      buffParam: sim.buffs.renderParam, buffParamVersion: sim.buffs.renderParamVersion,
      // CX2GUElsword_SwordMan::CommonRender_Prepare: the way of the sword's cartoon ramp
      cartoonTexType: sim.wayOfSwordCartoonTexType,
    });
    this.user = su;
    this.placeUser();
    // CX2Game's InitNameColor( GetMyUnit()->GetUnitLevel() )
    for (const x of this.units) x.nameColor = npcNameColor(x.placed.unit.level, sim.level);
    return su;
  }

  private place(su: StageSimUnit): void {
    const s = su.sim, sc = su.placed.unit.scale;
    const a = s.addRotateDegree;
    const rot: Vec3 = [(s.dirDegree[0] + su.addRotate[0] + a[0]) * DEG, (s.dirDegree[1] + su.addRotate[1] + a[1]) * DEG, (s.dirDegree[2] + su.addRotate[2] + a[2]) * DEG];
    su.placed.scene.matrix.set(objectMatrix(s.pos, rot, [sc, sc, sc]));
    su.pose.invalidate();
  }

  /** Weapon::OnFrameMove's trace part: fade, then the blade of this frame inside the state's SLASH_TRACE window */
  private slashFrameMove(u: StageUser, dt: number): void {
    const t = u.slash;
    if (!t) return;
    const s = u.sim;
    const st = s.script.states[s.nowState];
    const visible = s.show && s.gameState !== GUSI_DIE;
    const f = visible ? u.slashFrames!() : {};
    t.frameMove(dt, {
      ...f, animTime: s.anim.currTime, window: st?.slashTraces[0], tipWide: st?.slashTraceTipWide ?? 4, visible,
      lineDir: s.dirVector, spinePos: () => u.pose.bonePos("Bip01_Spine") ?? s.pos,
      hyper: s.remainHyperModeTime > 0,
    });
  }

  /** the slash traces to draw (render/slashtrace.ts) */
  slashTraces(): SlashTrace[] {
    return this.user?.slash ? this.user.slash.traces.filter((t) => t.drawable) : [];
  }

  /** the user's matrix: RotateDegree(dirDegree) · Move(pos) (unit scale 1) */
  private placeUser(): void {
    const u = this.user;
    if (!u) return;
    const s = u.sim;
    u.scene.matrix.set(objectMatrix(s.pos, [s.dirDegree[0] * DEG, s.dirDegree[1] * DEG, s.dirDegree[2] * DEG], [1, 1, 1]));
    u.pose.invalidate();
  }

  /** advance the sims by `dt` seconds of game time (fixed 60 Hz steps, at most 0.25 s per call) */
  step(dt: number): void {
    this.acc += Math.min(dt, 0.25);
    while (this.acc >= NPC_SIM_STEP) {
      this.acc -= NPC_SIM_STEP;
      this.time += NPC_SIM_STEP;
      const u = this.user;
      if (u && !u.error) {
        if (this.autoAttack) this.autoInput(u.sim);
        try { u.sim.step(NPC_SIM_STEP); } catch (e) { u.error = String(e); }
        this.placeUser();
        this.slashFrameMove(u, NPC_SIM_STEP);
        if (u.sim.gameState === GUSI_DIE && this.autoRevive) {
          if (this.deadTime < 0) this.deadTime = this.time;
          else if (this.time - this.deadTime > 2) { u.sim.revive(); this.deadTime = -1; }
        }
      }
      for (const su of this.units) {
        if (!this.inGame(su) || su.sim.gameState === GUSI_DIE) continue;
        try { su.sim.step(NPC_SIM_STEP); } catch (e) { su.error = String(e); }
        this.place(su);
        // CX2GameUnit::OnFrameMove's end: UpdateVisibilitySmallGageAndName, the gauge's SetShow / OnFrameMove
        su.showSmallGageAndName = this.smallGageVisible(su);
        if (su.smallGage) { su.smallGage.show = su.showSmallGageAndName; su.smallGage.frameMove(NPC_SIM_STEP); }
        // CX2GUNPC::DyingStart (MODIFY_DUNGEON_STAGING): ShowBossGageUIByUID( uid, false ) hides every boss gauge
        if (su.bossGage && su.sim.dyingStart && !su.bossDyingSeen) { su.bossDyingSeen = true; this.showBossGage(su, false); }
      }
      // CX2GageManager: the user's gauge (CX2MyGageUI::OnFrameMove)
      if (this.gage && this._skillSlot && !this.gage.onWayOfSwordStateUpdated) this.linkSkillSlot();
      if (this.gage && u && !u.error) this.gage.frameMove(userGageData(u.sim, this.gageNickname), NPC_SIM_STEP);
      // then the boss gauges (CX2BossGageUI::OnFrameMove, shown ones only)
      for (const su of this.units) su.bossGage?.frameMove(su.sim.nowHP, su.sim.maxHP);
      // CX2Game::UpdateSkillCoolTime and the skill slot dialog (engine/skillslotui.ts)
      if (this.skillSlot && u && !u.error) this.skillSlot.frameMove(userSkillSlotUnit(u.sim), NPC_SIM_STEP, u.sim.wayOfSword ? u.sim.wayOfSwordState : undefined);
      try { this.effects?.step(NPC_SIM_STEP); } catch (e) { this.effectError ??= String(e); }
      // CX2World::OnFrameMove: the colour fade
      this.worldColor.frameMove(NPC_SIM_STEP);
      // CX2Game::OnFrameMove's ScoreTime list (the combo scores land 0.5 s after a combo ends)
      u?.sim.combo.gameScore.onFrameMove(NPC_SIM_STEP);
      if (this.flow) {
        try { this.flow.frameMove(NPC_SIM_STEP); } catch (e) { this.flowError ??= String(e); }
      } else {
        // the one placed sub-stage: CX2DungeonSubStage::OnFrameMove's ShowBossNameAtStart( 0.01 )
        this.noFlowSubStage.time += NPC_SIM_STEP;
        showBossNameAtStart(this.noFlowSubStage, this.units.filter((x) => this.inGame(x)).map((x) => x.flowNPC), (_n, tex) => this.bossIntro(tex));
      }
    }
    for (const su of this.units) this.place(su);
    this.placeUser();
  }

  // --- small gauges / names (engine/smallgage.ts) ---------------------------------

  /** the game camera (UpdateVisibilitySmallGageAndName's in-front check; undefined: passes) */
  camera?: { eye: Vec3; lookAt: Vec3 };
  /** CX2Game::m_sbRenderNPCName */
  renderNPCName = true;

  private smallGageVisible(su: StageSimUnit): boolean {
    const s = su.sim, u = this.user;
    const my = !!u && !u.error;
    return smallGageVisible({
      showObject: s.show, myUnit: false, nowHp: s.nowHP, colorAlpha: s.alpha, pos: s.pos,
      myUser: my, focusPos: my ? u!.sim.pos : undefined, camera: this.camera,
    });
  }

  /** the units CX2Game's render loop visits (in the game, not GUSI_DIE) */
  private renderedUnits(): StageSimUnit[] {
    return this.units.filter((u) => this.inGame(u) && u.sim.gameState !== GUSI_DIE);
  }

  /** this frame's small gauge faces (RenderGageUI for every unit, in unit order) */
  smallGageQuads(viewProj: ArrayLike<number>, screen: readonly [number, number]): UIQuad[] {
    const out: UIQuad[] = [];
    for (const u of this.renderedUnits()) {
      if (!u.smallGage) continue;
      const s = u.sim;
      out.push(...u.smallGage.render({ pos: s.pos, nowHp: s.nowHP, maxHp: s.maxHP, nowMp: s.nowMP, maxMp: s.maxMP, npc: true }, viewProj, screen));
    }
    return out;
  }

  /** this frame's NPC names (CX2GUNPC::RenderName for NPCs nearer than 4800 to the camera `eye`) */
  npcNameTexts(viewProj: ArrayLike<number>, screen: readonly [number, number], eye: Vec3): ProjectedText[] {
    const out: ProjectedText[] = [];
    if (!this.renderNPCName) return out;
    for (const u of this.renderedUnits()) {
      const s = u.sim;
      if (Math.hypot(s.pos[0] - eye[0], s.pos[1] - eye[1], s.pos[2] - eye[2]) >= NPC_NAME_CAMERA_DISTANCE) continue;
      const t = npcNameText({ name: u.placed.unit.name, pos: s.pos, ...u.nameColor, shown: s.show && s.showName && !!u.showSmallGageAndName }, viewProj, screen);
      if (t) out.push(t);
    }
    return out;
  }

  // --- hits -------------------------------------------------------------------

  /** everything an attack can hit: the user and the NPCs */
  hitTargets(): HitTarget[] {
    return [...(this.user && !this.user.error ? [this.user.hitTarget] : []), ...this.units.filter((u) => this.inGame(u)).map((u) => u.hitTarget)];
  }

  /** the unit is in the game: no error, its sub-stage started and not deleted */
  inGame(u: StageSimUnit): boolean { return !u.error && !u.dormant && !u.removed; }

  // --- sub-stage flow -----------------------------------------------------------

  /** the dungeon flow of this stage (setFlow) */
  flow?: DungeonFlow;
  flowError?: string;
  /** the trigger functions' bindings (set before setFlow to run the dungeon script's triggers) */
  flowLua?: DungeonFlowLua;
  /** ClearSubStage to another stage / the end of the game */
  onStageClear?: (next: NextStage) => void;
  /** a camera shake (UpDownCrashCameraNoReset) */
  onCameraShake?: (gap: number, time: number) => void;
  /** flow sounds played (CurtainHit.ogg, GlassChash.ogg, Go.ogg) */
  readonly flowSounds: string[] = [];
  /** the units' sounds played here (Critical_Hit.wav) */
  readonly unitSounds: string[] = [];
  /** the game camera's shakes (CKTDGCamera): the flow's UpDownCrashCameraNoReset, criticals' UpDownCrashCamera */
  readonly cameraShake = new CameraShake();
  /**
   * CX2World's m_NowColor / m_FadeColor as the units change them (the skills' SetWorldColor, the
   * state ends' FadeWorldColor to the origin colour); attachWorld makes the world draw with it.
   */
  readonly worldColor = new WorldColorFade(() => this.worldOrigin());
  private world?: World;
  private worldOrigin(): Color4 { return this.world ? [...this.world.originColor] : [1, 1, 1, 1]; }
  /** let the units' world colour changes drive `w` (World.colorFade) */
  attachWorld(w: World): void {
    this.world = w;
    w.colorFade = this.worldColor;
    this.worldColor.set(this.worldOrigin());
  }
  /** criticals / misses so far (HUD, gpusnap) */
  readonly rollCounts = { critical: 0, miss: 0 };
  /** UpdateCameraShake: this frame's offsets for a camera at (eye, lookAt) — see render/world.ts shakenCamera */
  shakeCamera(dt: number, eye: Vec3, lookAt: Vec3): ShakeOffset { return this.cameraShake.update(dt, eye, lookAt); }
  private flowUser?: FlowUser;

  /**
   * Run `dungeon`'s stage `stageIndex` sub-stage flow over these units (placed with every
   * sub-stage's units, see stageUnits): every unit goes dormant, then StageStart opens and starts
   * sub-stage 0 (its units wake up).
   */
  setFlow(dungeon: Dungeon, stageIndex: number, opt: { rand?: () => number } = {}): DungeonFlow {
    const self = this;
    this.flowUser = {
      get pos() { return self.target.pos; },
      get lastTouchLine() { return self.user?.sim.lastTouchLine ?? self.spawn.lineIndex; },
      get footOnLine() { return self.user ? self.user.sim.footOnLine : true; },
      get dead() { return !!self.user?.sim.dead; },
    };
    for (const u of this.units) { u.dormant = true; u.removed = false; }
    const fx = () => this.effects;
    const flow = new DungeonFlow(dungeon, stageIndex, this.lq, {
      npcs: () => this.units.filter((u) => this.inGame(u)).map((u) => u.flowNPC),
      users: () => [this.flowUser!],
      createParticle: (p) => {
        const s = fx()?.createParticle(p.name, p.pos, p.major, { minEmitRate: p.minEmitRate, maxEmitRate: p.maxEmitRate, triggerCount: p.triggerCount, triggerTime: -1, drawCount: p.drawCount });
        if (s) {
          if (p.addRotate) s.addRotate = [...p.addRotate];
          if (p.landPosition !== undefined) s.landPosition = p.landPosition;
        }
        return s;
      },
      destroyParticle: (h) => { if (h) fx()?.destroyParticle(h as Parameters<NPCEffects["destroyParticle"]>[0]); },
      sound: (n) => { this.flowSounds.push(n); if (this.flowSounds.length > 50) this.flowSounds.shift(); },
      cameraShake: (g, t) => { this.cameraShake.upDownCrashNoReset(g, t); this.onCameraShake?.(g, t); },
      // CX2DungeonStage::StartGoEffect / StopGoEffect: the blinking GO arrow (a later start replaces the handle, the old arrow lives on)
      goEffect: (t, on) => {
        if (!on) { if (this.goParticle) fx()?.destroyParticle(this.goParticle); this.goParticle = undefined; return; }
        const g = GO_PARTICLES[t];
        if (g) this.goParticle = fx()?.createParticle(g.sequence, g.pos, true, { minEmitRate: 1, maxEmitRate: 1, triggerCount: -1, triggerTime: -1 });
      },
      subStageStart: (sub, data) => {
        for (const u of this.units) {
          if (u.placed.unit.subStage !== sub || !u.dormant) continue;
          u.dormant = false;
          // StateChangeForce(KEYCODE_N_START_STATE or the script's start state)
          const st = data.keyCodeStartState.find(([k]) => k === u.placed.unit.keyCode)?.[1];
          const id = st !== undefined ? u.sim.script.stateIds[st] : undefined;
          if (id !== undefined) u.sim.stateChange(id, true);
        }
      },
      deleteSubStageNPCs: (sub) => { for (const u of this.units) if (u.placed.unit.subStage === sub && !u.dormant) u.removed = true; },
      stageClear: (n) => this.onStageClear?.(n),
      bossIntro: (_npc, tex) => this.bossIntro(tex),
      trigger: this.flowLua ? (f, s) => this.flowLua!.trigger(f, s) : undefined,
    }, opt);
    this.flowLua?.attach(flow);
    this.flow = flow;
    flow.start();
    return flow;
  }

  /**
   * ShowBossNameAtStart's particles in the game minor system: BOSS_DANGER and BOSS_DANGER_ADD
   * (emit rate 1000, trigger count 1) and, with a texture, CX2DungeonGame::ShowBossName's
   * BOSS_NAME with ChangeTexForce( texture ).
   */
  bossIntro(nameTexture: string | undefined): void {
    const fx = this.effects;
    this.bossIntros.push({ time: this.time, texture: nameTexture });
    if (!fx) return;
    const o = { minEmitRate: 1000, maxEmitRate: 1000, triggerCount: 1, triggerTime: -1 };
    fx.createParticle("BOSS_DANGER", [0, 0, 0], false, o);
    fx.createParticle("BOSS_DANGER_ADD", [0, 0, 0], false, o);
    if (nameTexture) fx.createParticle("BOSS_NAME", [0, 0, 0], false, { minEmitRate: -1, maxEmitRate: -1, triggerCount: -1, triggerTime: -1 })?.changeTexForce(nameTexture);
  }
  /** CX2DungeonStage::m_hParticleGo */
  goParticle?: ReturnType<NPCEffects["createParticle"]>;
  /** the boss intros so far (time, BOSS_NAME texture) */
  readonly bossIntros: { time: number; texture?: string }[] = [];
  /** without a flow the placed sub-stage counts as started at time 0 (its ShowBossNameAtStart state) */
  private readonly noFlowSubStage = { time: 0, bossNameWasShown: false };

  /** debug: every live NPC in the game dies (HP 0); the number killed */
  killAll(): number {
    let n = 0;
    for (const u of this.units) if (this.inGame(u) && !u.hitTarget.dead) { u.sim.nowHP = 0; n++; }
    return n;
  }

  /** debug: put the user on the middle of the first enabled line of the waiting sub-stage's start set (main set when none) */
  teleportToNext(): boolean {
    const now = this.flow?.now;
    if (!now || now.started) return false;
    const set = now.data.startLineSet >= 0 ? now.data.startLineSet : now.data.mainLineSet;
    const i = this.lq.lines.findIndex((l) => l.enable && l.lineSet === set);
    const ld = this.lq.line(i);
    if (!ld) return false;
    const p: Vec3 = [(ld.startPos[0] + ld.endPos[0]) / 2, (ld.startPos[1] + ld.endPos[1]) / 2, (ld.startPos[2] + ld.endPos[2]) / 2];
    if (this.user) { this.user.sim.teleport(p); this.user.sim.lineIndex = i; } else { this.spawn.pos = p; this.spawn.lineIndex = i; }
    return true;
  }

  /** HUD line of the flow */
  flowLine(): string | undefined {
    const f = this.flow;
    if (!f) return undefined;
    const r = f.result;
    return f.status() + (r?.clearType === ClearType.GAME ? " 🎉" : "") + (this.flowError ? ` · 錯誤 ${this.flowError}` : "")
      + (f.goEffect !== undefined && f.goEffect !== 0 ? ` · ${GO_ARROW[f.goEffect]} GO!` : "");
  }

  /**
   * DamageReact's critical effects for a defender at `unitPos` whose number is at `numPos`:
   * CriticalHit01 (game major) at numPos + 60 for an NPC (CX2GUNPC: head + 75, + 40 + 20) and
   * numPos + 20 for a user (CX2GUUser: head + 70, + 20), UpDownCrashCamera( 40, 0.3 ) (the user's
   * own unit or within LIMIT_DISTANCE of it), Critical_Hit.wav.
   */
  private criticalHit(numPos: Vec3, unitPos: Vec3, npc?: NPCSim): void {
    this.rollCounts.critical++;
    this.effects?.createParticle("CriticalHit01", [numPos[0], numPos[1] + (npc ? 60 : 20), numPos[2]], true, CREATE_SEQUENCE_DEFAULTS, npc);
    const me = this.user?.sim.pos;
    if (!npc || (me && (me[0] - unitPos[0]) ** 2 + (me[1] - unitPos[1]) ** 2 + (me[2] - unitPos[2]) ** 2 < LIMIT_DISTANCE_SQ)) this.cameraShake.shakeUpDown(40, 0.3, 0.05);
    this.unitSounds.push("Critical_Hit.wav");
    if (this.unitSounds.length > 50) this.unitSounds.shift();
  }

  /** UnitToUnit's miss: EvasionHit01 (game major) at the defender's head + 70 */
  private evasion(head: Vec3, npc?: NPCSim): void {
    this.rollCounts.miss++;
    this.effects?.createParticle("EvasionHit01", [head[0], head[1] + 70, head[2]], true, CREATE_SEQUENCE_DEFAULTS, npc);
  }

  /** the damage number (engine/picchar.ts damageNumber): red for critical / double attacks */
  private showDamage(damage: number, red: boolean, pos: Vec3, dir: Vec3): void {
    const n = damageNumber(damage, red);
    if (n) this.effects?.picChars.draw(n.font, n.text, pos, dir, AlignType.AT_CENTER);
  }

  private impact(list: ImpactParticle[], pos: Vec3, npc?: NPCSim): void {
    const fx = this.effects;
    if (!fx) return;
    for (const p of list) fx.createParticle(p.name, pos, true, { minEmitRate: p.minEmitRate, maxEmitRate: p.maxEmitRate, triggerCount: p.triggerCount, triggerTime: -1, drawCount: p.drawCount }, npc);
  }

  /** autoAttack: walk toward the nearest live NPC on reach, face it and tap Z */
  private autoTap = false;
  private autoInput(s: UserSim): void {
    for (const k of ["left", "right", "z"] as const) s.release(k);
    if (s.dead) return;
    let best: StageSimUnit | undefined, bd = 1200;
    for (const u of this.units) {
      if (!this.inGame(u) || u.hitTarget.dead) continue;
      const d = Math.hypot(u.sim.pos[0] - s.pos[0], u.sim.pos[2] - s.pos[2]);
      if (Math.abs(u.sim.pos[1] - s.pos[1]) < 250 && d < bd) { bd = d; best = u; }
    }
    if (!best) return;
    const dir = s.dirVector;
    const onRight = (best.sim.pos[0] - s.pos[0]) * dir[0] + (best.sim.pos[2] - s.pos[2]) * dir[2] >= 0;
    if (bd > 160 || onRight !== s.right) { if (s.nowState === "ESSI_WAIT" || s.nowState === "ESSI_WALK") s.press(onRight ? "right" : "left"); return; }
    this.autoTap = !this.autoTap;
    if (this.autoTap) s.press("z");
  }

  /** the collision (green / user blue), attack (red; grey when disabled) boxes */
  debugLines(b: LineBatch): void {
    const draw = (d: CollisionData, col: [number, number, number, number]) => {
      if (d.shape === "line" && d.end) b.capsule(d.start, d.end, d.radius, col); else b.sphere(d.start, d.radius, col);
    };
    for (const u of this.units) {
      if (!this.inGame(u) || u.sim.gameState === GUSI_DIE || !u.sim.show) continue;
      for (const d of u.hitTarget.collisionBoxes()) draw(d, d.guard ? [1, 1, 0, 0.9] : [0.2, 1, 0.3, 0.8]);
      const st = u.sim.state, at = u.sim.anim.currTime;
      const live = !!st?.attackTimes.some((w) => at > w.start && at < w.end);
      for (const d of u.attacker.attackBoxes()) draw(d, !d.enable ? [0.5, 0.5, 0.5, 0.5] : live ? [1, 0.1, 0.1, 1] : [1, 0.4, 0.4, 0.55]);
    }
    const us = this.user;
    if (us && us.sim.show && us.sim.gameState !== GUSI_DIE) {
      for (const d of us.hitTarget.collisionBoxes()) draw(d, [0.3, 0.6, 1, 0.8]);
      const st = us.sim.state, at = us.sim.anim.currTime;
      const live = !!st?.attackTimes.some((w) => at > w.start && at < w.end);
      for (const d of us.attacker.attackBoxes()) draw(d, !d.enable ? [0.5, 0.5, 0.5, 0.4] : live ? [1, 0.6, 0.1, 1] : [1, 0.8, 0.4, 0.5]);
    }
  }

  /** the MP and the A S D C slots: name, MP cost, ready / seconds of cool time left */
  skillLine(u: UserSim): string {
    const parts = u.slots.map((sl, k) => {
      const key = "ASDC"[k]!;
      const t = sl && u.skillTables?.templets[sl.id];
      if (!sl || !t) return `${key} —`;
      return `${key} ${t.name} ${skillMP(t, sl.level)}MP ${sl.coolTimeLeft > 0 ? `${sl.coolTimeLeft.toFixed(1)}s` : "✓"}`;
    });
    const f = u.lastSkillFail && u.time - u.lastSkillFail.time < 1 ? u.lastSkillFail : undefined;
    return `MP ${u.nowMP.toFixed(0)}/${u.maxMP}${u.nowSkill !== undefined ? ` · 技能中 ${u.skillTables?.templets[u.nowSkill]?.name ?? u.nowSkill}` : ""} · ${parts.join(" · ")}`
      + (f ? ` · ${"ASDC"[f.slot]} ${f.reason === "cool" ? "冷卻中" : f.reason === "mp" ? "MP 不足" : "此處不能使用"}` : "");
  }

  /** HUD lines */
  statusLines(max = 8): string[] {
    const out: string[] = [];
    const us = this.user;
    if (us) {
      const s = userSimStatus(us.sim), u = us.sim;
      out.push(`玩家（艾索德）${s.state.replace(/^ESSI_/, "")} ${s.stateTime.toFixed(1)}s · ${s.anim} ${s.animTime.toFixed(2)}`
        + ` · ${s.pos.map((v) => v.toFixed(0)).join(",")} · 線 ${s.line}${s.foot ? "" : " 空中"} · ${s.right ? "→" : "←"}`
        + ` · HP ${s.hp.toFixed(0)}/${s.maxHP}${s.invincible ? " · 無敵" : ""} · 命中 ${u.hitCount} · 被擊 ${u.hittedCount}`
        + (u.lastDamage && u.time - u.lastDamage.time < 1 ? ` · 受到 ${ReactType[u.lastDamage.react]} ${u.lastDamage.damage.toFixed(0)}` : "")
        + (s.wsp !== undefined ? ` · 劍之道 ${s.wsp.toFixed(0)}（${WAY_OF_SWORD_STATE_NAMES[s.wss!] ?? ""}）${s.rage > 0 ? ` 破壞之怒 ${s.rage.toFixed(1)}s` : ""}` : "")
        + (us.error ? ` · 錯誤 ${us.error}` : ""));
      out.push(this.skillLine(u)
        + ` · ←→ 移動（連按衝刺）· ↑ 跳 · ↓ 下跳 · Z / X 攻擊 · A S D C 技能 · Q 自動${this.autoAttack ? "（開）" : ""} · R 復活 · B 碰撞框 · F 鏡頭跟隨${this.gage ? " · U 介面" : ""}${this.flow ? " · N 全滅 · G 傳送到下一區" : ""}`);
    } else {
      const t = this.target;
      out.push(`目標 ${t.pos.map((v) => v.toFixed(0)).join(",")} · 線 ${t.lineIndex}（玩家角色未載入）`);
    }
    const fl = this.flowLine();
    if (fl) out.push(fl);
    const shown = this.flow ? this.units.filter((u) => !u.dormant && !u.removed) : this.units;
    for (const su of shown.slice(0, max)) {
      const s = npcSimStatus(su.sim);
      out.push(`${su.placed.unit.name || su.placed.unit.enumName} · ${s.state} ${s.stateTime.toFixed(1)}s · ${s.anim}`
        + ` · AI ${s.aiMessage.replace(/^AI_/, "")} / ${s.moveState}${s.target ? " · 鎖定" : s.patrol ? " · 巡邏" : ""}`
        + ` · ${s.right ? "→" : "←"} 線 ${s.line}${s.foot ? "" : " 空中"}${su.error ? ` · 錯誤 ${su.error}` : ""}`
        + ` · HP ${su.sim.nowHP.toFixed(0)}/${su.sim.maxHP.toFixed(0)}${su.sim.gameState === GUSI_DIE ? " · 已死亡" : ""}`
        + (su.sim.lastDamage && su.sim.time - su.sim.lastDamage.time < 1 ? ` · 受到 ${ReactType[su.sim.lastDamage.react]} ${su.sim.lastDamage.damage.toFixed(0)}` : "")
        + (s.lua ? ` · Lua ${s.lua}` : ""));
    }
    if (shown.length > max) out.push(`…共 ${shown.length} 隻`);
    const fx = this.effects;
    if (fx) {
      const l = fx.live();
      out.push(`特效：特效組 ${l.sets} · 粒子 ${l.particles} · Mesh ${l.meshes} · DamageEffect ${l.damage}${this.effectError ? ` · 錯誤 ${this.effectError}` : ""}`);
    }
    return out;
  }
}
