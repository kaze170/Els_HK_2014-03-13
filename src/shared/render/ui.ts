/**
 * Drawing KTDGUI dialogs (engine/uidialog.ts) the way CKTDGUIStatic::OnFrameRender does: each shown
 * picture is one D3DFVF_XYZRHW quad (screen pixels from UpdateVertex, the picture's colour, its
 * texture's UV corners) with the picture's SRC / DEST blend, drawn DRAW_COUNT times, in control /
 * picture order. The quads go through ParticleRenderer's 24-byte vertex pipeline with the screen
 * view-projection (engine/particlesim.ts screenViewProj), z test off.
 *
 * Dialogs draw in layer order, then insertion order (CKTDGUIDialogManager's sort).
 */
import { PARTICLE_VERTEX_STRIDE, screenViewProj, UI_HEIGHT, UI_WIDTH, type ParticleBatch } from "../engine/particlesim.ts";
import { dialogQuads, type DialogData, type UIQuad } from "../engine/uidialog.ts";
import type { TextureSource, XRenderer } from "./gpu.ts";
import { ParticleRenderer } from "./particles.ts";
import type { DrawEntry, WorldCamera, WorldScene } from "./world.ts";

const colorByte = (v: number) => (v >= 1 ? 255 : v <= 0 ? 0 : Math.trunc(v * 255 + 0.5));

/** one quad as two triangles (LT RT LB, LB RT RB) in ParticleRenderer's vertex layout */
export function quadVertices(q: UIQuad): ArrayBuffer {
  const buf = new ArrayBuffer(6 * PARTICLE_VERTEX_STRIDE);
  const f = new Float32Array(buf), u8 = new Uint8Array(buf);
  const c = q.color.map(colorByte);
  let v = 0;
  for (const i of [0, 1, 2, 2, 1, 3]) {
    const o = v * PARTICLE_VERTEX_STRIDE;
    f[o / 4] = q.pos[i]!.x; f[o / 4 + 1] = q.pos[i]!.y; f[o / 4 + 2] = 0;
    u8[o + 12] = c[0]!; u8[o + 13] = c[1]!; u8[o + 14] = c[2]!; u8[o + 15] = c[3]!;
    f[o / 4 + 4] = q.uv[i]!.x; f[o / 4 + 5] = q.uv[i]!.y;
    v++;
  }
  return buf;
}

export class UIRenderer {
  private readonly quads: ParticleRenderer;
  private readonly textures = new Map<string, GPUTexture | undefined>();
  private readonly owned: GPUTexture[] = [];
  /** textures that did not load (upper case) */
  readonly missing = new Set<string>();

  constructor(readonly r: XRenderer, private readonly loadTexture: (name: string) => Promise<TextureSource | undefined> | TextureSource | undefined) {
    this.quads = new ParticleRenderer(r.device, r.format, r.depthFormat, r.sampleCount);
  }

  /** load the dialogs' textures (their atlas entries) */
  async preload(dialogs: DialogData[]): Promise<void> {
    const names = new Map<string, string>();
    for (const d of dialogs) {
      for (const c of d.controls) {
        for (const p of c.pictures) if (p.tex) names.set(p.tex.file.toUpperCase(), p.tex.file);
        if (c.slot?.itemTex) names.set(c.slot.itemTex.file.toUpperCase(), c.slot.itemTex.file);
      }
      // the atlas: textures code sets at run time (skill icons) — the names are case-insensitive
      for (const k of Object.keys(d.atlas)) if (!names.has(k)) names.set(k, k);
    }
    await this.preloadTextures([...names.values()]);
  }

  /** load textures by name (case-insensitive) */
  async preloadTextures(files: readonly string[]): Promise<void> {
    const names = new Map(files.map((n) => [n.toUpperCase(), n] as const));
    await Promise.all([...names].filter(([k]) => !this.textures.has(k)).map(async ([k, n]) => {
      let g: GPUTexture | undefined;
      try {
        const s = await this.loadTexture(n);
        if (s) { g = this.r.texture(s); if (g !== s) this.owned.push(g); }
      } catch { g = undefined; }
      this.textures.set(k, g);
      if (!g) this.missing.add(k);
    }));
  }

  /**
   * This frame's entries for the dialogs (prepare before the pass is encoded: the vertices are
   * uploaded here). `screen` is the target size: the UI is laid out at 1024 x 768 and scaled.
   */
  entries(pass: GPURenderPassEncoder, dialogs: DialogData[], screen: readonly [number, number] = [UI_WIDTH, UI_HEIGHT]): DrawEntry[] {
    const scale: [number, number] = [screen[0] / UI_WIDTH, screen[1] / UI_HEIGHT];
    const order = dialogs.map((d, i) => [d, i] as const).sort((a, b) => a[0].layer - b[0].layer || a[1] - b[1]);
    return this.quadEntries(pass, order.flatMap(([d]) => dialogQuads(d, scale)), screen);
  }

  /**
   * Entries for screen quads in order (one prepare per renderer and frame: the vertices share one
   * buffer). A quad with file "" is untextured (no texture bound: reads as white).
   */
  quadEntries(pass: GPURenderPassEncoder, quads: UIQuad[], screen: readonly [number, number] = [UI_WIDTH, UI_HEIGHT]): DrawEntry[] {
    const groups = quads.map((q) => ({ srcBlend: q.srcBlend, destBlend: q.destBlend, batches: [{ texture: q.file, vertices: quadVertices(q), count: 1, drawCount: Math.max(0, q.drawCount) }] as ParticleBatch[] }));
    const prepared = this.quads.prepareQuads(groups, screenViewProj(screen), (n) => (n ? this.textures.get(n.toUpperCase()) : this.r.white));
    return prepared.map((d) => ({ layer: 0, forceLayer: false, alpha: true, hint: [0, 0, 0] as [number, number, number], dist: 0, draw: () => this.quads.drawQuads(pass, d) }));
  }

  destroy(): void {
    this.quads.destroy();
    for (const g of this.owned) g.destroy();
  }
}

/**
 * draw `quads( camera )` over the scene before the dialogs (CX2Game::OnFrameRender's RenderGageUI
 * loop runs before FrontUIRender): the units' small gauges (engine/smallgage.ts). `ui` must be a
 * renderer of its own.
 */
export function attachScreenQuads(scene: WorldScene, ui: UIRenderer, quads: (cam: WorldCamera, screen: readonly [number, number]) => UIQuad[]): void {
  (scene.ui ??= []).unshift((pass: GPURenderPassEncoder, cam: WorldCamera) => {
    const screen = cam.screen ?? [UI_WIDTH, UI_HEIGHT];
    return ui.quadEntries(pass, quads(cam, screen), screen);
  });
  const destroy = scene.destroy.bind(scene);
  scene.destroy = () => { ui.destroy(); destroy(); };
}

/** draw `dialogs()` over the scene (FrontUIRender's dialog pass, WorldScene.ui) */
export function attachUI(scene: WorldScene, ui: UIRenderer, dialogs: () => DialogData[]): void {
  (scene.ui ??= []).push((pass: GPURenderPassEncoder, cam: WorldCamera) => ui.entries(pass, dialogs(), cam.screen ?? [UI_WIDTH, UI_HEIGHT]));
  const destroy = scene.destroy.bind(scene);
  scene.destroy = () => { ui.destroy(); destroy(); };
}
