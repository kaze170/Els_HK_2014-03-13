import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { parseXFile } from "../../src/shared/formats/xfile.ts";
import { buildScene, frames, vertexInfluences } from "../../src/shared/formats/xmesh.ts";

const quad = `xof 0303txt 0032
Material Red { 1.0;0.0;0.0;1.0;; 5.0; 1.0;1.0;1.0;; 0.0;0.0;0.0;; TextureFilename { "red.tga"; } }
Frame Root {
  FrameTransformMatrix { 1,0,0,0, 0,1,0,0, 0,0,1,0, 10,0,0,1;; }
  Frame Bone { FrameTransformMatrix { 1,0,0,0, 0,1,0,0, 0,0,1,0, 0,0,0,1;; } }
  Mesh Quad {
    4; 0;0;0;, 1;0;0;, 1;1;0;, 0;1;0;;
    2; 4;0,1,2,3;, 3;0,2,1;;
    MeshNormals { 2; 0;0;-1;, 0;0;1;; 2; 4;0,0,0,0;, 3;1,1,1;; }
    MeshTextureCoords { 4; 0;0;, 1;0;, 1;1;, 0;1;; }
    MeshMaterialList { 1; 1; 0;; {Red} }
    XSkinMeshHeader { 1; 2; 1; }
    SkinWeights { "Bone"; 2; 0, 1; 1.0, 1.0; 1,0,0,0, 0,1,0,0, 0,0,1,0, 0,0,0,1;; }
  }
}
AnimTicksPerSecond { 30; }
AnimationSet Walk { Animation { { Bone } AnimationKey { 2; 2; 0;3;0,0,0;;, 30;3;1,2,3;;; } } }
`;

describe("xmesh", () => {
  const s = buildScene(parseXFile(new TextEncoder().encode(quad)));

  test("hierarchy, triangulation, normal splitting, materials", () => {
    expect(s.root.name).toBe("Root");
    expect(s.root.matrix[12]).toBe(10);
    expect(s.root.children.map((f) => f.name)).toEqual(["Bone"]);
    const m = s.root.meshes[0]!;
    // quad -> fan (0,1,2),(0,2,3); triangle (0,2,1) uses another normal -> 3 split vertices
    expect([...m.indices]).toEqual([0, 1, 2, 0, 2, 3, 4, 5, 6]);
    expect([...m.source]).toEqual([0, 1, 2, 3, 0, 2, 1]);
    expect([...m.triFace]).toEqual([0, 0, 1]);
    expect([...m.normals!.subarray(12, 15)]).toEqual([0, 0, 1]);
    expect([...m.uvs!.subarray(10, 12)]).toEqual([1, 1]);
    expect([...m.triMaterial]).toEqual([0, 0, 0]); // short face index list repeats its last entry
    expect(m.materials[0]).toMatchObject({ name: "Red", power: 5, texture: "red.tga" });
    expect(m.skin!.bones[0]!.frame).toBe("Bone");
    const inf = vertexInfluences(m);
    expect([inf.weight[0], inf.weight[4 * 4], inf.weight[2 * 4]]).toEqual([1, 1, 0]); // vertex 4 comes from file vertex 0
  });

  test("animation", () => {
    expect(s.ticksPerSecond).toBe(30);
    const set = s.animationSets[0]!;
    expect(set.name).toBe("Walk");
    expect(set.length).toBe(30);
    const a = set.animations[0]!;
    expect(a.frame).toBe("Bone");
    expect(a.keys[0]!.type).toBe(2);
    expect([...a.keys[0]!.values]).toEqual([0, 0, 0, 1, 2, 3]);
  });

  test("arrow.x", () => {
    const sc = buildScene(parseXFile(new Uint8Array(readFileSync("data/arrow.x"))));
    const fs = frames(sc.root);
    expect(fs.length).toBe(6);
    expect(fs.flatMap((f) => f.meshes).map((m) => [m.vertexCount, m.indices.length / 3])).toEqual([[58, 56], [98, 96]]);
  });
});
