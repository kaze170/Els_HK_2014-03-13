/**
 * Drawing the NPCs' effects (engine/npceffects.ts) in a world scene: the mesh-player instances
 * through an XMeshDrawer and the particle sequences through a ParticleRenderer, sorted with the
 * world objects (render/world.ts drawWorld, scene.extra).
 *
 * Resources load ahead of time from the NPCs' effect refs (npcEffectRefs), since CreateInstance
 * opens its mesh synchronously: a templet whose resources did not load is not created (NULL),
 * as in the client when a file is missing.
 */
import { picCharTextureNames } from "../engine/picchar.ts";
import { NPCEffects, type NPCEffectRefs, type NPCEffectSources, type NPCEffectsOptions } from "../engine/npceffects.ts";
import type { XMeshTemplet } from "../formats/xmeshplayer.ts";
import type { XetFile } from "../formats/xet.ts";
import type { TextureSource, XRenderer } from "./gpu.ts";
import type { Model } from "./model.ts";
import { ParticleRenderer } from "./particles.ts";
import { loadParticleResources, particleDrawEntries, type DrawEntry, type WorldCamera, type WorldParticles, type WorldScene } from "./world.ts";
import { XMeshDrawer } from "./xmesh.ts";

export interface StageEffects {
  fx: NPCEffects;
  drawer: XMeshDrawer;
  particles: WorldParticles;
  /** resources that did not load */
  missing: string[];
  entries(pass: GPURenderPassEncoder, cam: WorldCamera, count: { particles: number }): DrawEntry[];
  /** the SetOverUI particles (drawn after the dialogs) */
  overUIEntries(pass: GPURenderPassEncoder, cam: WorldCamera, count: { particles: number }): DrawEntry[];
  destroy(): void;
}

export async function buildStageEffects(
  r: XRenderer, src: NPCEffectSources, refs: NPCEffectRefs,
  loadModel: (n: string) => Promise<Model | undefined>,
  loadTexture: (n: string) => Promise<TextureSource | undefined> | TextureSource | undefined,
  loadXet: (n: string) => Promise<XetFile | undefined>,
  o: NPCEffectsOptions,
): Promise<StageEffects> {
  const drawer = new XMeshDrawer(r);
  const templets: XMeshTemplet[] = [];
  for (const m of refs.meshes) { const t = src.players.players[m.player].get(m.name); if (t) templets.push(t); }
  await drawer.preload(templets, loadModel, loadTexture, loadXet);
  const owned: GPUTexture[] = [];
  const tex = async (n: string) => {
    try {
      const s = await loadTexture(n);
      if (!s) return undefined;
      const g = r.texture(s);
      if (g !== s) owned.push(g);
      return g;
    } catch { return undefined; }
  };
  const res = await loadParticleResources(r, { systems: src.systems, rand: o.rand, xet: loadXet }, refs.particles, loadModel, loadTexture, tex);
  // the pic-char fonts' per-character textures (engine/picchar.ts; not TEXTURE events)
  const picTex = [...new Map((src.picCharTextures ?? picCharTextureNames()).map((n) => [n.toUpperCase(), n])).entries()].filter(([k]) => !res.textures.has(k));
  await Promise.all(picTex.map(async ([k, n]) => res.textures.set(k, await tex(n))));
  // ChangeTexForce's textures (the boss names)
  const extra = [...new Map((src.extraTextures ?? []).map((n) => [n.toUpperCase(), n])).entries()].filter(([k]) => !res.textures.has(k));
  await Promise.all(extra.map(async ([k, n]) => res.textures.set(k, await tex(n))));
  // without the server's list every code is tried, as OpenTexture does: absent files are not "missing"
  const optional = new Set(src.picCharTextures ? [] : picTex.map(([k]) => k));
  const fx = new NPCEffects(src, drawer.resolver, o);
  fx.xmeshes.onCreate = (inst) => {
    if (!inst.skin) return;
    inst.boneMatrix = (n) => drawer.frameMatrix(inst, n);
    inst.attackBoxes = () => drawer.attackBoxes(inst);
  };
  const particles: WorldParticles = {
    engine: fx.particles, objects: [], renderer: new ParticleRenderer(r.device, r.format, r.depthFormat, r.sampleCount),
    textures: res.textures, meshes: res.meshes, meshAssets: res.meshAssets, step: () => {},
  };
  const missing = [...new Set([...drawer.missing, ...res.missing, ...[...res.textures].filter(([n, g]) => !g && !optional.has(n)).map(([n]) => n)])];
  return {
    fx, drawer, particles, missing,
    entries(pass, cam, count) {
      const c = { instances: 0 };
      return [...drawer.entries(pass, fx.xmeshes, cam, c), ...particleDrawEntries(pass, particles, cam, count)];
    },
    overUIEntries: (pass, cam, count) => particleDrawEntries(pass, particles, cam, count, true),
    destroy() {
      drawer.destroy();
      particles.renderer.destroy();
      particles.screenRenderer?.destroy();
      for (const x of particles.overUIRenderers ?? []) x.destroy();
      particles.meshes.destroy();
      for (const g of owned) g.destroy();
    },
  };
}

/** draw the effects with the scene (drawWorld calls scene.extra) */
export function attachStageEffects(scene: WorldScene, se: StageEffects): void {
  (scene.extra ??= []).push((pass, cam, count) => se.entries(pass, cam, count));
  (scene.overUI ??= []).push((pass, cam, count) => se.overUIEntries(pass, cam, count));
  const destroy = scene.destroy.bind(scene);
  scene.destroy = () => { se.destroy(); destroy(); };
}
