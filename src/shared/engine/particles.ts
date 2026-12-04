/**
 * The client's four particle systems (CX2Data), compiled as X2StateStartUp does:
 *   UI major   UIMajorParticle.txt + UIMajorParticle_INT.txt          (ResetUIMajorParticle, INT_RESOURCE_DEVIDE)
 *   UI minor   UIMinorParticle.txt                                     (the _INT line is commented out)
 *   game major GameMajorParticle.txt, GameMajorParticle2..23.txt, GameMajorParticle_INT.txt
 *   game minor GameMinorParticle.txt + GameMinorParticle_INT.txt
 * Each OpenScriptFile adds templets to the same system (a later name replaces an earlier one).
 *
 * World scripts see g_pMajorParticle / g_pMinorParticle = the game systems when g_pX2Game exists
 * (dungeon / training / PvP games) and the UI systems otherwise (villages, squares),
 * CX2World::OpenScriptFile.
 */
import { compileParticleScript, type ParticleSequence } from "../formats/particle.ts";

export type ParticleSystemId = "uiMajor" | "uiMinor" | "gameMajor" | "gameMinor";

export const PARTICLE_SYSTEM_FILES: Record<ParticleSystemId, string[]> = {
  uiMajor: ["UIMajorParticle.txt", "UIMajorParticle_INT.txt"],
  uiMinor: ["UIMinorParticle.txt"],
  gameMajor: ["GameMajorParticle.txt", ...Array.from({ length: 22 }, (_, i) => `GameMajorParticle${i + 2}.txt`), "GameMajorParticle_INT.txt"],
  gameMinor: ["GameMinorParticle.txt", "GameMinorParticle_INT.txt"],
};

export interface ParticleSystems {
  systems: Record<ParticleSystemId, Map<string, ParticleSequence>>;
  /** per file: compile error (m_strLastError) or missing file */
  errors: { file: string; error: string }[];
}

export function loadParticleSystems(read: (name: string) => Uint8Array | undefined): ParticleSystems {
  const errors: ParticleSystems["errors"] = [];
  const systems = {} as ParticleSystems["systems"];
  for (const id of Object.keys(PARTICLE_SYSTEM_FILES) as ParticleSystemId[]) {
    const m = new Map<string, ParticleSequence>();
    for (const f of PARTICLE_SYSTEM_FILES[id]) {
      const b = read(f);
      if (!b) { errors.push({ file: f, error: "not found" }); continue; }
      const r = compileParticleScript(b, m);
      if (r.error) errors.push({ file: f, error: r.error });
    }
    systems[id] = m;
  }
  return { systems, errors };
}


/** Templets named by `refs` plus their TRACE / FINAL sequences (transitively), for shipping to a client. */
export function subsetParticleSystems(ps: ParticleSystems, refs: { system: string; sequence: string }[]): Partial<Record<ParticleSystemId, Record<string, ParticleSequence>>> {
  const out: Partial<Record<ParticleSystemId, Record<string, ParticleSequence>>> = {};
  const visit = (sys: ParticleSystemId, name: string) => {
    const o = (out[sys] ??= {});
    if (name in o) return;
    const t = ps.systems[sys].get(name);
    if (!t) return;
    o[name] = t;
    for (const n of [...t.traceSeqNames, ...t.finalSeqNames]) visit(sys, n);
  };
  for (const r of refs) if (r.system in ps.systems) visit(r.system as ParticleSystemId, r.sequence);
  return out;
}

/** Inverse of subsetParticleSystems (JSON from the server). */
export function particleSystemsFromSubset(sub: Partial<Record<ParticleSystemId, Record<string, ParticleSequence>>>): ParticleSystems {
  const systems = {} as ParticleSystems["systems"];
  for (const id of Object.keys(PARTICLE_SYSTEM_FILES) as ParticleSystemId[]) systems[id] = new Map(Object.entries(sub[id] ?? {}));
  return { systems, errors: [] };
}
