/**
 * Live NPCs in the dungeon stage view: every placed stage unit whose script parses runs a
 * CX2GUNPC state machine (engine/npcsim.ts) on the world's line map at a fixed 60 Hz, and its
 * scene unit (render/world.ts addSceneUnit) is driven by the sim — the skin anim's clip / time
 * (with the move bone's x/z zeroed, m_bApplyMotionOffset) and the CX2GUNPC matrix
 * Scale(UNIT_SCALE) · RotateDegree(dirDegree + ADD_ROTATE) · Move(pos).
 *
 * The AI's target is a stand-in user unit ("player"): a point on the line map at the first
 * red-team start position (or the first start position), which the viewer can walk along the
 * lines (walkTarget).
 *
 * With `lua` set (a factory giving each script's NPCLuaHooks, see engine/npclua.ts and
 * luaWorld) the scripts' Lua hooks run against these units. With `effects` set (before `add`)
 * their effect sets / particles / mesh players / damage effects run on it (engine/npceffects.ts),
 * one effect frame after each sim frame; bone positions come from a CPU pose of the unit (NPCPose).
 *
 * Hits (engine/npchit.ts, `hits`): every unit gets its model's COLLISION_* / ATTACK_* boxes,
 * posed from NPCPose each check. An NPC inside an ATTACK_TIME window runs DamageCheck against
 * the stand-in player and the other teams' units; the stand-in has Elsword's three collision
 * spheres and HP, and `playerAttack` swings Elsword's ground combo (ESSI_COMBO_Z1..Z4
 * DAMAGE_DATA, a sphere in front of the stand-in) at the NPCs, which react, die and fade out.
 * Impact particles are the client's: FireDamageImpact* (NPC attacker) / DamageImpact* (user).
 */
import type { StageUnit } from "../engine/dungeon.ts";
import type { LineMap, Vec3 } from "../engine/linemap.ts";
import { LineQuery } from "../engine/linequery.ts";
import { findMoveBone, NPCSim, npcSimStatus, type NPCLuaHooks, type NPCTargetUnit } from "../engine/npcsim.ts";
import type { NPCLuaWorld } from "../engine/npclua.ts";
import type { NPCScript } from "../engine/npcstates.ts";
import { msvcRand } from "../engine/particlesim.ts";
import { CollisionSet, damageCheck, finalDamage, HitUnitList, modelCollisionTemplates, npcImpactParticles, ReactType, STANDIN_COMBO, userImpactParticles, type CollisionData, type CollisionTemplate, type DamageHit, type HitAttacker, type HitResult, type HitTarget, type ImpactParticle } from "../engine/npchit.ts";
import { GUSI_DIE } from "../engine/npcstates.ts";
import type { LineBatch } from "./debuglines.ts";
import type { NPCBones, NPCEffects } from "../engine/npceffects.ts";
import type { Mat4 } from "./math.ts";
import { combine, sampleLocal, type Model } from "./model.ts";
import { objectMatrix, type SceneUnit } from "./world.ts";

const DEG = Math.PI / 180;
export const NPC_SIM_STEP = 1 / 60;

/** a stage unit as addStageUnits placed it */
export interface PlacedStageUnit { unit: StageUnit; model: Model; scene: SceneUnit }

export interface StageSimUnit {
  placed: PlacedStageUnit;
  sim: NPCSim;
  addRotate: Vec3;
  error?: string;
  pose: NPCPose;
  /** the model's collision / attack boxes */
  boxes: CollisionSet;
  hitTarget: HitTarget;
  attacker: HitAttacker;
}

/** The stand-in user unit's combat state (Elsword-like). */
export interface StandInPlayer {
  team: number;
  hp: number;
  maxHP: number;
  right: boolean;
  atkPhysic: number;
  atkMagic: number;
  defPhysic: number;
  defMagic: number;
  level: number;
  /** next ESSI_COMBO_Z index and the time of the last swing */
  combo: number;
  swingTime: number;
  swingState?: string;
  /** the last swing's attack sphere (debug view) */
  swingBox?: CollisionData;
  lastHit?: { time: number; react: ReactType; damage: number };
  hits: number;
  hitted: number;
}

/** Elsword's COLLISION_SPHERE1_Face / 2_Upbody / 3_Lowbody (Motion_Elsword.x, bind pose) */
const PLAYER_BOXES: readonly { name: string; y: number; r: number }[] = [
  { name: "Face", y: 117, r: 46.77 }, { name: "Upbody", y: 74, r: 44.17 }, { name: "Lowbody", y: 10, r: 51.96 },
];

/** The skin anim's frame matrices for the sim's current clip / time (computed on demand, cached per frame). */
export class NPCPose implements NPCBones {
  private readonly world: Float32Array;
  private readonly index = new Map<string, number>();
  private stamp = -1;
  constructor(readonly model: Model, readonly sim: NPCSim, readonly matrix: () => Mat4, readonly moveBone?: number) {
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

export class StageNPCSim {
  readonly lq: LineQuery;
  readonly units: StageSimUnit[] = [];
  readonly target: NPCTargetUnit;
  time = 0;
  private acc = 0;
  /** the first exception from the effects' step (they stop being reported after it) */
  effectError?: string;
  /** the Lua hooks for a script (undefined: the script's Lua functions are not run) */
  lua?: (script: NPCScript) => NPCLuaHooks | undefined;
  /** the world the Lua bindings see: these units, the stand-in player, the line map */
  readonly luaWorld: NPCLuaWorld;
  /** the game's effect managers for these units (set before `add`) */
  get effects(): NPCEffects | undefined { return this.luaWorld.effects as NPCEffects | undefined; }
  set effects(fx: NPCEffects | undefined) { this.luaWorld.effects = fx; }
  /** run DamageCheck for the NPCs' attacks (and let playerAttack hit them) */
  hits = true;
  /** the stand-in swings at NPCs within reach on its own (every 0.3 s) */
  autoAttack = false;
  readonly player: StandInPlayer = {
    team: 0, hp: 8000, maxHP: 8000, right: true, atkPhysic: 1000, atkMagic: 1000, defPhysic: 300, defMagic: 300, level: 10,
    combo: 0, swingTime: -10, hits: 0, hitted: 0,
  };
  private readonly playerTarget: HitTarget;
  private readonly templates = new WeakMap<Model, CollisionTemplate[]>();

  constructor(readonly lineMap: LineMap, seed = 1) {
    this.lq = new LineQuery(lineMap);
    const s = lineMap.redTeamStart[0] ?? [...lineMap.startPos.entries()].sort((a, b) => a[0] - b[0])[0]?.[1];
    this.target = { name: "player", pos: s ? [...s.pos] : [0, 0, 0], lineIndex: s?.lineIndex ?? 0 };
    this.seed = seed;
    this.luaWorld = {
      lineMap, lq: this.lq,
      npcs: () => this.units.map((u) => u.sim),
      users: () => [this.target],
      time: () => this.time,
      bonePos: (npc, bone) => this.units.find((u) => u.sim === npc)?.pose.bonePos(bone),
    };
    const self = this;
    this.playerTarget = {
      get team() { return self.player.team; },
      get dead() { return !!self.target.dead; },
      get pos() { return self.target.pos; },
      collisionBoxes: () => this.playerBoxes(),
      damageReact: (h) => this.playerDamageReact(h),
    };
  }
  private seed: number;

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
      hp: u.stat?.maxHP, stat: u.stat,
      hooks: {
        ...fx?.simHooks(() => self),
        damageCheck: (_npc, data) => (this.hits && su ? damageCheck(su.attacker, data, sim.hitList, this.hitTargets()) : []),
        attackResult: (npc, h) => this.impact(npcImpactParticles(h.react), h.impact, npc),
      },
    });
    self = sim;
    const pose = new NPCPose(placed.model, sim, () => placed.scene.matrix, mb?.frame);
    fx?.addUnit(sim, pose, u.scale);
    let tpl = this.templates.get(placed.model);
    if (!tpl) { tpl = modelCollisionTemplates(placed.model); this.templates.set(placed.model, tpl); }
    const boxes = new CollisionSet(tpl);
    const posed = () => { boxes.update(pose.frames()); return boxes; };
    su = {
      placed, sim, pose, boxes, addRotate: [u.rotateDegree[0] - u.dirDegree[0], u.rotateDegree[1] - u.dirDegree[1], u.rotateDegree[2] - u.dirDegree[2]],
      hitTarget: {
        get team() { return sim.team; },
        get dead() { return sim.nowHP <= 0 || sim.gameState === GUSI_DIE; },
        get pos() { return sim.pos; },
        collisionBoxes: () => posed().collision,
        damageReact: (h) => sim.damageReact(h),
      },
      attacker: {
        get team() { return sim.team; },
        get pos() { return sim.pos; },
        get right() { return sim.right; },
        get atkPhysic() { return sim.stat.atkPhysic; },
        get atkMagic() { return sim.stat.atkMagic; },
        level: u.level,
        attackBoxes: () => {
          const b = posed().attack;
          for (const d of b) d.enable = sim.attackBoxEnabled.get(d.name) ?? true;
          return b;
        },
      },
    };
    placed.scene.drive = () => ({
      clip: sim.anim.clip, seconds: sim.anim.currTime,
      zeroMoveBone: mb && sim.anim.applyMoveBone && sim.anim.applyMotionOffset ? mb.frame : undefined,
      show: sim.show && sim.gameState !== GUSI_DIE, alpha: sim.alpha,
    });
    this.units.push(su);
    this.place(su);
    return su;
  }

  private place(su: StageSimUnit): void {
    const s = su.sim, sc = su.placed.unit.scale;
    const a = s.addRotateDegree;
    const rot: Vec3 = [(s.dirDegree[0] + su.addRotate[0] + a[0]) * DEG, (s.dirDegree[1] + su.addRotate[1] + a[1]) * DEG, (s.dirDegree[2] + su.addRotate[2] + a[2]) * DEG];
    su.placed.scene.matrix.set(objectMatrix(s.pos, rot, [sc, sc, sc]));
    su.pose.invalidate();
  }

  /** advance the sims by `dt` seconds of game time (fixed 60 Hz steps, at most 0.25 s per call) */
  step(dt: number): void {
    this.acc += Math.min(dt, 0.25);
    while (this.acc >= NPC_SIM_STEP) {
      this.acc -= NPC_SIM_STEP;
      this.time += NPC_SIM_STEP;
      if (this.autoAttack) this.autoSwing();
      for (const su of this.units) {
        if (su.error || su.sim.gameState === GUSI_DIE) continue;
        try { su.sim.step(NPC_SIM_STEP); } catch (e) { su.error = String(e); }
        this.place(su);
      }
      try { this.effects?.step(NPC_SIM_STEP); } catch (e) { this.effectError ??= String(e); }
    }
    for (const su of this.units) this.place(su);
  }

  // --- hits -------------------------------------------------------------------

  /** everything an attack can hit: the stand-in player and the NPCs */
  hitTargets(): HitTarget[] {
    return [this.playerTarget, ...this.units.filter((u) => !u.error).map((u) => u.hitTarget)];
  }

  private impact(list: ImpactParticle[], pos: Vec3, npc?: NPCSim): void {
    const fx = this.effects;
    if (!fx) return;
    for (const p of list) fx.createParticle(p.name, pos, true, { minEmitRate: p.minEmitRate, maxEmitRate: p.maxEmitRate, triggerCount: p.triggerCount, triggerTime: -1, drawCount: p.drawCount }, npc);
  }

  private playerBoxes(): CollisionData[] {
    const p = this.target.pos;
    return PLAYER_BOXES.map((b) => ({ shape: "sphere", guard: false, name: b.name, enable: true, radius: b.r, start: [p[0], p[1] + b.y, p[2]] }));
  }

  /** the stand-in's facing direction on its line */
  private playerDir(): Vec3 {
    const d = this.lq.line(this.target.lineIndex)?.dirVector ?? [1, 0, 0];
    const s = this.player.right ? 1 : -1;
    return [d[0]! * s, d[1]! * s, d[2]! * s];
  }

  /** the stand-in takes a hit (no reaction states: knock-back along the line, HP refills at 0) */
  private playerDamageReact(h: DamageHit): ReactType {
    const p = this.player, d = h.data;
    if (d.reactType === ReactType.NO_DAMAGE) return ReactType.NO_DAMAGE;
    const dmg = d.noDamage ? 0 : finalDamage(d, { physic: h.attacker.atkPhysic, magic: h.attacker.atkMagic, level: h.attacker.level }, { physic: p.defPhysic, magic: p.defMagic });
    p.hp -= dmg;
    if (p.hp <= 0) p.hp = p.maxHP;
    p.hitted++;
    p.lastHit = { time: this.time, react: d.reactType, damage: dmg };
    const dir = this.lq.line(this.target.lineIndex)?.dirVector ?? [1, 0, 0];
    const t = this.target.pos, a = h.attacker.pos;
    const away = Math.sign((t[0] - a[0]) * dir[0]! + (t[2] - a[2]) * dir[2]!) || (h.attacker.right ? 1 : -1);
    if (d.backSpeed.x > 0) this.walkTarget(away, 0.12, d.backSpeed.x, false);
    return d.reactType;
  }

  /**
   * One swing of the stand-in's ground combo (ESSI_COMBO_Z1..Z4, the next one within 0.8 s of
   * the last): DamageCheck of a sphere in front of it against the NPCs. Returns the hits.
   */
  playerAttack(): HitResult[] {
    const p = this.player, t = this.target;
    if (this.time - p.swingTime > 0.8) p.combo = 0;
    const c = STANDIN_COMBO[p.combo]!;
    p.combo = (p.combo + 1) % STANDIN_COMBO.length;
    p.swingTime = this.time;
    p.swingState = c.state;
    const dir = this.playerDir();
    const box: CollisionData = { shape: "sphere", guard: false, name: "Sword", enable: true, radius: 70, start: [t.pos[0] + dir[0] * 90, t.pos[1] + 80, t.pos[2] + dir[2] * 90] };
    p.swingBox = box;
    if (!this.hits) return [];
    const attacker: HitAttacker = { team: p.team, pos: t.pos, right: p.right, atkPhysic: p.atkPhysic, atkMagic: p.atkMagic, level: p.level, attackBoxes: () => [box] };
    const res = damageCheck(attacker, c.data, new HitUnitList(), this.units.filter((u) => !u.error).map((u) => u.hitTarget));
    for (const h of res) {
      p.hits++;
      this.impact(userImpactParticles(h.react), h.impact);
    }
    return res;
  }

  private autoSwing(): void {
    if (this.time - this.player.swingTime < 0.3) return;
    const t = this.target.pos;
    let best: StageSimUnit | undefined, bd = 220;
    for (const u of this.units) {
      if (u.error || u.hitTarget.dead) continue;
      const d = Math.hypot(u.sim.pos[0] - t[0], u.sim.pos[2] - t[2]);
      if (Math.abs(u.sim.pos[1] - t[1]) < 200 && d < bd) { bd = d; best = u; }
    }
    if (!best) return;
    const dir = this.lq.line(this.target.lineIndex)?.dirVector ?? [1, 0, 0];
    this.player.right = (best.sim.pos[0] - t[0]) * dir[0]! + (best.sim.pos[2] - t[2]) * dir[2]! >= 0;
    this.playerAttack();
  }

  /** the collision (green / player blue), attack (red; grey when disabled) and swing (orange) boxes */
  debugLines(b: LineBatch): void {
    const draw = (d: CollisionData, col: [number, number, number, number]) => {
      if (d.shape === "line" && d.end) b.capsule(d.start, d.end, d.radius, col); else b.sphere(d.start, d.radius, col);
    };
    for (const u of this.units) {
      if (u.error || u.sim.gameState === GUSI_DIE || !u.sim.show) continue;
      for (const d of u.hitTarget.collisionBoxes()) draw(d, d.guard ? [1, 1, 0, 0.9] : [0.2, 1, 0.3, 0.8]);
      const st = u.sim.state, at = u.sim.anim.currTime;
      const live = !!st?.attackTimes.some((w) => at > w.start && at < w.end);
      for (const d of u.attacker.attackBoxes()) draw(d, !d.enable ? [0.5, 0.5, 0.5, 0.5] : live ? [1, 0.1, 0.1, 1] : [1, 0.4, 0.4, 0.55]);
    }
    for (const d of this.playerBoxes()) draw(d, [0.3, 0.6, 1, 0.8]);
    const p = this.player;
    if (p.swingBox && this.time - p.swingTime < 0.2) draw(p.swingBox, [1, 0.6, 0.1, 1]);
  }

  /** walk the stand-in target along the line map (`dir` -1 / +1, world units per second) */
  walkTarget(dir: number, dt: number, speed = 400, face = true): void {
    const t = this.target, lq = this.lq;
    if (face && dir) this.player.right = dir > 0;
    let li = t.lineIndex;
    let line = lq.line(li);
    if (!line) return;
    let move = dir * speed * dt;
    const p: Vec3 = [...t.pos];
    for (let guard = 0; guard < 8 && Math.abs(move) > 1e-6 && line; guard++) {
      const d = line.dirVector;
      const end = move > 0 ? line.endPos : line.startPos;
      const left = Math.hypot(end[0] - p[0], end[1] - p[1], end[2] - p[2]);
      if (Math.abs(move) <= left) {
        for (let k = 0; k < 3; k++) p[k]! += d[k]! * move;
        move = 0;
        break;
      }
      for (let k = 0; k < 3; k++) p[k] = end[k]!;
      move -= Math.sign(move) * left;
      const next = move > 0 ? line.nextLine : line.beforeLine;
      const nl = lq.line(next);
      if (!nl || !nl.enable) break;
      li = next;
      line = nl;
    }
    t.pos = p;
    t.lineIndex = li;
  }

  /** HUD lines */
  statusLines(max = 8): string[] {
    const t = this.target;
    const p = this.player;
    const out = [`目標（玩家替身）${t.pos.map((v) => v.toFixed(0)).join(",")} · 線 ${t.lineIndex} · ${p.right ? "→" : "←"} · HP ${p.hp.toFixed(0)}/${p.maxHP}`
      + ` · 命中 ${p.hits} · 被擊 ${p.hitted}${p.lastHit && this.time - p.lastHit.time < 1 ? ` · 受到 ${ReactType[p.lastHit.react]} ${p.lastHit.damage.toFixed(0)}` : ""}`
      + `${p.swingState && this.time - p.swingTime < 0.5 ? ` · ${p.swingState}` : ""} · ←/→ 移動 · Z 攻擊 · X 自動攻擊${this.autoAttack ? "（開）" : ""} · B 碰撞框`];
    for (const su of this.units.slice(0, max)) {
      const s = npcSimStatus(su.sim);
      out.push(`${su.placed.unit.name || su.placed.unit.enumName} · ${s.state} ${s.stateTime.toFixed(1)}s · ${s.anim}`
        + ` · AI ${s.aiMessage.replace(/^AI_/, "")} / ${s.moveState}${s.target ? " · 鎖定" : s.patrol ? " · 巡邏" : ""}`
        + ` · ${s.right ? "→" : "←"} 線 ${s.line}${s.foot ? "" : " 空中"}${su.error ? ` · 錯誤 ${su.error}` : ""}`
        + ` · HP ${su.sim.nowHP.toFixed(0)}/${su.sim.maxHP.toFixed(0)}${su.sim.gameState === GUSI_DIE ? " · 已死亡" : ""}`
        + (su.sim.lastDamage && su.sim.time - su.sim.lastDamage.time < 1 ? ` · 受到 ${ReactType[su.sim.lastDamage.react]} ${su.sim.lastDamage.damage.toFixed(0)}` : "")
        + (s.lua ? ` · Lua ${s.lua}` : ""));
    }
    if (this.units.length > max) out.push(`…共 ${this.units.length} 隻`);
    const fx = this.effects;
    if (fx) {
      const l = fx.live();
      out.push(`特效：特效組 ${l.sets} · 粒子 ${l.particles} · Mesh ${l.meshes} · DamageEffect ${l.damage}${this.effectError ? ` · 錯誤 ${this.effectError}` : ""}`);
    }
    return out;
  }
}
