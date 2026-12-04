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
 */
import type { StageUnit } from "../engine/dungeon.ts";
import type { LineMap, Vec3 } from "../engine/linemap.ts";
import { LineQuery } from "../engine/linequery.ts";
import { findMoveBone, NPCSim, npcSimStatus, type NPCLuaHooks, type NPCTargetUnit } from "../engine/npcsim.ts";
import type { NPCLuaWorld } from "../engine/npclua.ts";
import type { NPCScript } from "../engine/npcstates.ts";
import { msvcRand } from "../engine/particlesim.ts";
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
}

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
  }
  private seed: number;

  /** attach a sim to a placed unit (its scene unit becomes driven) */
  add(placed: PlacedStageUnit, script: NPCScript): StageSimUnit {
    const u = placed.unit;
    const mb = findMoveBone(placed.model.frames);
    // one rand() stream per NPC (each unit has its own random seed in the game)
    const fx = this.effects;
    let self: NPCSim | undefined;
    const sim = new NPCSim(script, this.lq, placed.model.clips, {
      pos: u.pos, lineIndex: u.lineIndex, right: u.right, dirDegree: u.dirDegree,
      rand: msvcRand(this.seed + this.units.length), targets: [this.target], moveBone: mb,
      lua: this.lua?.(script), npcId: u.npcID, uid: this.units.length + 1, keyCode: u.keyCode,
      hooks: fx?.simHooks(() => self),
    });
    self = sim;
    const pose = new NPCPose(placed.model, sim, () => placed.scene.matrix, mb?.frame);
    fx?.addUnit(sim, pose, u.scale);
    const su: StageSimUnit = { placed, sim, pose, addRotate: [u.rotateDegree[0] - u.dirDegree[0], u.rotateDegree[1] - u.dirDegree[1], u.rotateDegree[2] - u.dirDegree[2]] };
    placed.scene.drive = () => ({
      clip: sim.anim.clip, seconds: sim.anim.currTime,
      zeroMoveBone: mb && sim.anim.applyMoveBone && sim.anim.applyMotionOffset ? mb.frame : undefined,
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
      for (const su of this.units) {
        if (su.error) continue;
        try { su.sim.step(NPC_SIM_STEP); } catch (e) { su.error = String(e); }
        this.place(su);
      }
      try { this.effects?.step(NPC_SIM_STEP); } catch (e) { this.effectError ??= String(e); }
    }
    for (const su of this.units) this.place(su);
  }

  /** walk the stand-in target along the line map (`dir` -1 / +1, world units per second) */
  walkTarget(dir: number, dt: number, speed = 400): void {
    const t = this.target, lq = this.lq;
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
    const out = [`目標（玩家替身）${t.pos.map((v) => v.toFixed(0)).join(",")} · 線 ${t.lineIndex} · ←/→ 移動`];
    for (const su of this.units.slice(0, max)) {
      const s = npcSimStatus(su.sim);
      out.push(`${su.placed.unit.name || su.placed.unit.enumName} · ${s.state} ${s.stateTime.toFixed(1)}s · ${s.anim}`
        + ` · AI ${s.aiMessage.replace(/^AI_/, "")} / ${s.moveState}${s.target ? " · 鎖定" : s.patrol ? " · 巡邏" : ""}`
        + ` · ${s.right ? "→" : "←"} 線 ${s.line}${s.foot ? "" : " 空中"}${su.error ? ` · 錯誤 ${su.error}` : ""}`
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
