/**
 * The user unit (usersim.ts UserSim) as g_pX2Game's effect managers see it — CX2GUUser as
 * CX2EffectSet / CX2DamageEffect's unit (GetPos, GetRotateDegree, GetBonePos, GetWeaponBonePos,
 * GetPowerRate) and as its damage effects' attacker — and the UserSimHooks that play its effect
 * sets, particles and mesh-player instances on an NPCEffects (the same engines the NPCs use, so
 * one renderer draws everything).
 */
import type { Mat4 } from "../render/math.ts";
import type { DamageEffect, DamageEffectOwner } from "./damageeffectsim.ts";
import type { EffectSetInstance, EffectUnit } from "./effectsetsim.ts";
import type { Vec3 } from "./linemap.ts";
import type { DamageData, HitResult } from "./npchit.ts";
import { npcEffectRefs, type NPCBones, type NPCEffectRefs, type NPCEffects, type NPCEffectSources } from "./npceffects.ts";
import type { SequenceInstance } from "./particlesim.ts";
import { GAGE_UI_PARTICLES } from "./gageui.ts";
import { SKILL_SLOT_UI_PARTICLES } from "./skillslotui.ts";
import { USER_EFFECT_NAMES, type UserSim, type UserSimHooks } from "./usersim.ts";
import type { UserScript } from "./userstates.ts";
import type { XMeshInstance } from "./xmeshsim.ts";
import type { CombatUnit } from "./combatstat.ts";

/** Where the user's bones and weapon frames are (the stage's UnitPose + the attached weapon). */
export interface UserBones extends NPCBones {
  /** a frame of the weapon model (TRACE_START0 ...) in world space */
  weaponFramePos?(name: string): Vec3 | undefined;
}

/** CX2GUUser for the effect managers. */
export class UserEffectUnit implements EffectUnit, DamageEffectOwner {
  constructor(readonly sim: UserSim, readonly bones?: UserBones) {}
  get pos(): Vec3 { return this.sim.pos; }
  get landPos(): Vec3 { return this.sim.landPos; }
  get isRight(): boolean { return this.sim.right; }
  get dirVector(): Vec3 { return this.sim.dirVector; }
  get rotateDegree(): Vec3 { return this.sim.dirDegree; }
  get scaleByUnit(): Vec3 { return [1, 1, 1]; }
  bonePos(name: string): Vec3 | undefined { return this.bones?.bonePos(name); }
  boneMatrix(name: string): Mat4 | undefined { return this.bones?.boneMatrix?.(name); }
  /** GetHeadBonePos: Bip01_Head + 70 in y, else pos + 170 */
  headBonePos(): Vec3 {
    const h = this.bonePos("Bip01_Head");
    const p = this.sim.pos;
    return h ? [h[0], h[1] + 70, h[2]] : [p[0], p[1] + 170, p[2]];
  }
  /** GetWeaponBonePos( 0, name, 0 ) */
  weaponBonePos(_weapon: number, name: string): Vec3 { return this.sim.weaponBonePos(name); }
  animTime(): number | undefined { return this.sim.anim.currTime; }
  /** GetPowerRate: the running state's m_fPowerRate (a skill level's rate) */
  get powerRate(): number { return this.sim.powerRate; }
  get attacker(): { team: number; atkPhysic: number; atkMagic: number; level: number; combat: CombatUnit } {
    const s = this.sim;
    return { team: s.team, atkPhysic: s.stat.atkPhysic, atkMagic: s.stat.atkMagic, level: s.level, combat: s };
  }
  effectHit(_e: DamageEffect, data: DamageData, h: HitResult): void { this.sim.effectAttackResult(data, h); }
}

/**
 * UserSimHooks for the effects of `unit` on `fx`: effect sets (custom position = the
 * PlayEffectSet( ..., true, pos, rotate, dir ) form), particles (Major / Minor) and mesh-player
 * instances, and the weapon frames for GetWeaponBonePos.
 */
export function userEffectHooks(fx: NPCEffects, unit: UserEffectUnit): UserSimHooks {
  return {
    playEffectSet: (_u, name, o) => fx.play(name, unit, {
      hyper: o.hyper, powerRate: o.powerRate, lifeTime: o.lifeTime, useAnimationTiming: o.useAnimationTiming,
      custom: o.custom ? { position: o.custom.position, rotationDegree: o.custom.rotateDegree } : undefined,
    }),
    stopEffectSet: (h) => { if (h && typeof h === "object") fx.stopEffectSet(h as EffectSetInstance); },
    createParticle: (_u, name, pos, o) => {
      const s = fx.createParticle(name, pos, o.major, { minEmitRate: o.minEmitRate ?? -1, maxEmitRate: o.maxEmitRate ?? -1, triggerCount: o.triggerCount ?? -1, triggerTime: -1 });
      if (!s) return undefined;
      if (o.rotateDegree) { s.axisAngleDegree = [...o.rotateDegree]; if (o.addRotate) s.addRotate = [...o.rotateDegree]; }
      if (o.landPosition !== undefined) s.landPosition = o.landPosition;
      return s;
    },
    moveParticle: (h, pos, rot) => {
      const s = h as SequenceInstance;
      if (!fx.isLiveParticle(s)) return;
      s.setPosition(pos);
      s.axisAngleDegree = [...rot];
      s.addRotate = [...rot];
    },
    createXMesh: (_u, name, pos, rot, major) => fx.createXMesh(name, pos, rot, rot, 0, major),
    moveXMesh: (h, pos, rot) => {
      const m = h as XMeshInstance;
      if (!fx.isLiveXMesh(m)) return;
      m.pos = [...pos];
      m.rotate = [...rot];
      m.moveAxisDegree = [...rot];
    },
    weaponBonePos: (_u, name) => unit.bones?.weaponFramePos?.(name),
    bonePos: (_u, name) => unit.bones?.bonePos(name),
    setParticleEmitRate: (h, min, max) => { const s = h as SequenceInstance; if (fx.isLiveParticle(s)) s.setEmitRate(min, max); },
    setParticleTrace: (h, b) => { const s = h as SequenceInstance; if (fx.isLiveParticle(s)) s.traceOverride = b; },
    destroyParticle: (h) => { const s = h as SequenceInstance; if (fx.isLiveParticle(s)) fx.destroyParticle(s); },
    // CX2DamageEffect::CreateInstance( this, name, powerRate, pos, rotate, rotate, landY )
    createDamageEffect: (_u, name, powerRate, pos, rot, landY) => fx.damage.create(unit, name, powerRate, [...pos], [...rot], [...rot], landY),
  };
}

/**
 * The templets the user unit can create: its states' EFFECT_SET_LIST(_EX) sets and the particles /
 * meshes its C++ state functions name (USER_EFFECT_NAMES), closed like npcEffectRefs.
 */
export function userEffectRefs(src: NPCEffectSources, script: UserScript): NPCEffectRefs {
  // the user's gauge (gageui.ts) creates its sequences on the same game-minor system
  const names = new Set<string>([...USER_EFFECT_NAMES, ...GAGE_UI_PARTICLES]);
  for (const st of Object.values(script.states)) for (const e of st.effectSets) names.add(e.name);
  const refs = npcEffectRefs(src, undefined, names);
  // the skill slot bar's recharge sequences (skillslotui.ts) on the UI-major system
  for (const n of SKILL_SLOT_UI_PARTICLES) if (src.systems.systems.uiMajor?.has(n) && !refs.particles.some((q) => q.system === "uiMajor" && q.sequence === n)) refs.particles.push({ system: "uiMajor", sequence: n });
  return refs;
}
