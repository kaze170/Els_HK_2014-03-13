/**
 * A user character as a scene unit: its motion model (INIT_MOTION of the class script) with its
 * equipment (CX2Eqip) — UT_SKIN parts deformed by the motion's skeleton, UT_ATTACH_ANIM parts
 * posed under their attach frame — drawn like CX2GUUser (RT_CARTOON_BLACK_EDGE, outline 1.2).
 */
import type { XetFile } from "../formats/xet.ts";
import type { GpuModel, XRenderer } from "./gpu.ts";
import { mixClips, type Model } from "./model.ts";
import { addSceneUnit, objectMatrix, type ModelLoader, type SceneUnit, type SceneUnitItem, type TextureLoader, type WorldScene } from "./world.ts";

/** an equipped item: Item.kim templet id, its model and (UT_ATTACH_*) the frame it hangs on */
export interface UserEquip { id: number; model: string; attach?: string }

export interface UserClassInfo {
  /** the class script (CX2GUUser::m_LuaManager) */
  script: string;
  /** INIT_MOTION's motion model with every state's clip */
  motion: string;
  /** the basic equipment (CX2Unit::UC_* default items) */
  equip: readonly UserEquip[];
  /**
   * A model with the same skeleton whose COLLISION_* / ATTACK_SPHERE* frames carry their box
   * meshes: the class motion has the frames but not the meshes (radius 0), the base motion has both.
   */
  boxes?: string;
  /** SEPARATION_MOTION: the unit templet's m_GameMotion0 (UnitTemplet.lua), mixed into the motion (MixAnim) */
  gameMotion?: string;
}

/**
 * UC_ELSWORD_SWORDMAN: Elsword_SwordMan.lua, Motion_Elsword_SwordMan.x and the basic items 1–7
 * (Item.kim: 1–6 UT_SKIN, 7 UT_ATTACH_ANIM on Dummy1_Rhand; render scale / rotate / offset are
 * identity; the tests check these against Item.kim).
 */
export const ELSWORD_SWORDMAN: UserClassInfo = {
  script: "Elsword_SwordMan.lua",
  motion: "Motion_Elsword_SwordMan.x",
  boxes: "Motion_Elsword.x",
  // UC_ELSWORD_SWORDMAN's m_GameMotion0: the shared Elsword motion (Wait_W0 / Wait_W1, ...)
  gameMotion: "Motion_Elsword.x",
  equip: [
    { id: 1, model: "Mesh_ElSword_Basic_Hair_Sorted.x" },
    { id: 2, model: "Mesh_ElSword_Basic_Face_Sorted.x" },
    { id: 3, model: "Mesh_ElSword_Basic_UpBody_Sorted.x" },
    { id: 4, model: "Mesh_ElSword_Basic_LowBody_Sorted.x" },
    { id: 5, model: "Mesh_ElSword_Basic_Hand_Sorted.x" },
    { id: 6, model: "Mesh_ElSword_Basic_Foot_Sorted.x" },
    { id: 7, model: "Mesh_Elsword_Basic_Weapon.X", attach: "Dummy1_Rhand" },
  ],
};

/** CKTDGXRenderer::RT_CARTOON_BLACK_EDGE */
const RT_CARTOON_BLACK_EDGE = 1;

/** Load, upload and add a user unit; returns its scene unit and the files that did not load. */
export async function addUserUnit(
  r: XRenderer, scene: WorldScene, info: UserClassInfo, loadModel: ModelLoader, textures: TextureLoader,
  _readXet?: (name: string) => Promise<XetFile | undefined> | XetFile | undefined,
): Promise<{ unit?: SceneUnit; boxModel?: Model; missing: string[] }> {
  const missing: string[] = [];
  const texCache = new Map<string, Promise<GPUTexture | undefined>>();
  const tex = (n: string) => {
    const k = n.toUpperCase();
    let p = texCache.get(k);
    if (!p) {
      p = (async () => { try { const s = await textures(n); return s ? r.texture(s) : undefined; } catch { return undefined; } })();
      texCache.set(k, p);
    }
    return p;
  };
  const upload = async (m: Model): Promise<GpuModel> => {
    const names = new Set<string>();
    for (const mesh of m.meshes) for (const mat of mesh.materials) if (mat.texture) names.add(mat.texture);
    const got = new Map<string, GPUTexture | undefined>();
    await Promise.all([...names].map(async (n) => got.set(n.toUpperCase(), await tex(n))));
    return r.upload(m, (n) => got.get(n.toUpperCase()));
  };
  const motion = await loadModel(info.motion).catch(() => undefined);
  if (!motion) return { missing: [info.motion] };
  const items: SceneUnitItem[] = [];
  for (const e of info.equip) {
    const m = await loadModel(e.model).catch(() => undefined);
    if (!m) { missing.push(e.model); continue; }
    items.push({ model: m, g: await upload(m), attach: e.attach ? { frame: e.attach } : undefined, clip: e.attach ? m.clips[0] : undefined });
  }
  // InitMotion (SEPARATION_MOTION): MixAnim( m_GameMotion0 ) — its sets the class motion lacks
  const boxModel = info.boxes ? await loadModel(info.boxes).catch(() => undefined) : undefined;
  if (info.boxes && !boxModel) missing.push(info.boxes);
  if (info.gameMotion) {
    const g = info.gameMotion === info.boxes ? boxModel : await loadModel(info.gameMotion).catch(() => undefined);
    if (g) mixClips(motion, g); else missing.push(info.gameMotion);
  }
  const unit: SceneUnit = {
    name: info.motion, model: motion, g: await upload(motion), matrix: objectMatrix([0, 0, 0], [0, 0, 0], [1, 1, 1]),
    renderType: RT_CARTOON_BLACK_EDGE, outlineWidth: 1.2, items, skeletonOnly: true,
  };
  addSceneUnit(r, scene, unit);
  return { unit, boxModel, missing };
}
