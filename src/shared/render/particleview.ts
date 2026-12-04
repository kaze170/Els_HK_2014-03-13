/**
 * Particle preview: one templet of a particle system created at the origin
 * (CreateSequence(NULL, name, 0,0,0) with the templet's own emit rate / trigger settings) and
 * created again once it has died, so finite effects loop. Drawn with the world sort
 * (render/world.ts particleDrawEntries) on an empty scene.
 */
import type { ParticleSystemId } from "../engine/particles.ts";
import { defaultRand, ParticleEngine, type SequenceInstance } from "../engine/particlesim.ts";
import { ParticleType } from "../formats/particle.ts";
import type { XRenderer } from "./gpu.ts";
import { lookAtLH, mul, perspectiveFovLH, type Vec3 } from "./math.ts";
import { ParticleRenderer } from "./particles.ts";
import {
  drawSorted, loadParticleResources, particleDrawEntries,
  type ModelLoader, type TextureLoader, type WorldCamera, type WorldParticleOptions, type WorldParticles,
} from "./world.ts";

export interface ParticlePreview {
  system: ParticleSystemId;
  name: string;
  particles: WorldParticles;
  /** current root instance (undefined while waiting to restart) */
  root?: SequenceInstance;
  /** times the effect was (re)started */
  starts: number;
  /** seconds since the current start */
  time: number;
  /** textures / meshes that failed to load */
  missing: string[];
  step(dt: number): void;
  restart(): void;
  destroy(): void;
}

export async function buildParticlePreview(
  r: XRenderer, opts: WorldParticleOptions, system: ParticleSystemId, name: string,
  loadModel: ModelLoader, textures: TextureLoader,
  /** pause: seconds between loops; emit: CreateSequence's min / max emit rate (many templets have 0 and get it from code) */
  opt: { pause?: number; emit?: [number, number] } = {},
): Promise<ParticlePreview | undefined> {
  const t = opts.systems.systems[system].get(name);
  if (!t) return undefined;
  const owned: GPUTexture[] = [];
  const cache = new Map<string, Promise<GPUTexture | undefined>>();
  const tex = (n: string) => {
    const k = n.toUpperCase();
    let p = cache.get(k);
    if (!p) {
      p = (async () => {
        try {
          const src = await textures(n);
          if (!src) return undefined;
          const g = r.texture(src);
          if (g !== src) owned.push(g);
          return g;
        } catch { return undefined; }
      })();
      cache.set(k, p);
    }
    return p;
  };
  const res = await loadParticleResources(r, opts, [{ system, sequence: name }], loadModel, textures, tex);
  const missing = [...res.missing, ...[...res.textures].filter(([, g]) => !g).map(([n]) => n)];
  const engine = new ParticleEngine(opts.systems, opts.rand ?? defaultRand);
  const pause = opt.pause ?? 0.5;
  let wait = 0;
  const pv: ParticlePreview = {
    system, name, missing, starts: 0, time: 0,
    particles: {
      engine, objects: [], renderer: new ParticleRenderer(r.device, r.format, r.depthFormat, r.sampleCount),
      textures: res.textures, meshes: res.meshes, meshAssets: res.meshAssets,
      step: (dt) => pv.step(dt),
    },
    restart() {
      pv.root = engine.create(system, name, [0, 0, 0], { cullCheck: false, minEmitRate: opt.emit?.[0] ?? -1, maxEmitRate: opt.emit?.[1] ?? -1 });
      pv.starts++;
      pv.time = 0;
    },
    step(dt) {
      engine.step(dt);
      pv.time += dt;
      // restart once everything this effect spawned (TRACE / FINAL included) is gone
      if (engine.instances().length === 0) {
        pv.root = undefined;
        wait += dt;
        if (wait >= pause) { wait = 0; pv.restart(); }
      }
    },
    destroy() {
      pv.particles.renderer.destroy();
      pv.particles.meshes.destroy();
      for (const g of owned) g.destroy();
    },
  };
  pv.restart();
  return pv;
}

/** Orbit camera for the preview (FovLH π/4, near 10, far 50000 like the world default). */
export function previewCamera(aspect: number, center: Vec3, distance: number, yaw: number, pitch: number): WorldCamera {
  const eye: Vec3 = [
    center[0] - distance * Math.cos(pitch) * Math.sin(yaw),
    center[1] + distance * Math.sin(pitch),
    center[2] - distance * Math.cos(pitch) * Math.cos(yaw),
  ];
  const view = lookAtLH(new Float32Array(16), eye, center, [0, 1, 0]);
  const fovy = Math.PI / 4, near = 10, far = 50000;
  const proj = perspectiveFovLH(new Float32Array(16), fovy, aspect, near, far);
  return { eye, lookAt: center, view, proj, viewProj: mul(new Float32Array(16), view, proj), fovy, near, far };
}

export function drawParticlePreview(pass: GPURenderPassEncoder, pv: ParticlePreview, cam: WorldCamera): { drawn: number; particles: number } {
  const count = { particles: 0 };
  const drawn = drawSorted(particleDrawEntries(pass, pv.particles, cam, count));
  return { drawn, particles: count.particles };
}

/** Summary of a templet for lists and HUDs. */
export function particleTypeName(t: ParticleType): string {
  return ["3D", "2D", "MESH", "SKIN"][t] ?? String(t);
}
