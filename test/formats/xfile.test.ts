import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { deflateRawSync } from "node:zlib";
import { childObjects, lockImage, parseXFile, type XFile, type XNode, type XObject } from "../../src/shared/formats/xfile.ts";

const RAW = "assets/raw";
const read = (p: string) => new Uint8Array(readFileSync(p));

interface ONode { type: string; name: string; ref: boolean; data?: string; children?: ONode[] }

/** Compare against an ID3DXFile enumeration recorded from d3dx9_43.dll (tools/d3dx/xoracle.py). */
function expectSameAsD3dx(x: XFile, objs: ONode[]) {
  const cmp = (a: XNode, o: ONode) => {
    if ("ref" in a) {
      expect(o.ref).toBe(true);
      expect(a.ref).toBe(o.name);
      return;
    }
    expect(x.templates.get(a.type)!.guid).toBe(o.type);
    expect(a.name).toBe(o.name);
    expect(Buffer.from(lockImage(a, x.templates).bytes).toString("hex")).toBe(o.data ?? "");
    expect(a.children.length).toBe(o.children?.length ?? 0);
    a.children.forEach((c, i) => cmp(c, o.children![i]!));
  };
  expect(x.objects.length).toBe(objs.length);
  x.objects.forEach((o, i) => cmp(o, objs[i]!));
}

/** Wrap a text .x body into the "tzip" MSZIP container, 32 KB blocks, previous block as dictionary. */
function toTzip(txt: Uint8Array, level = 6): Uint8Array {
  const body = txt.subarray(16);
  const parts: Uint8Array[] = [new TextEncoder().encode("xof 0303tzip0032"), new Uint8Array(new Uint32Array([txt.length]).buffer)];
  for (let p = 0; p < body.length; p += 32768) {
    const blk = body.subarray(p, p + 32768);
    const z = deflateRawSync(blk, p ? { level, dictionary: body.subarray(p - 32768, p) } : { level });
    const h = new Uint8Array(6);
    new DataView(h.buffer).setUint16(0, blk.length, true);
    new DataView(h.buffer).setUint16(2, z.length + 2, true);
    h[4] = 0x43, h[5] = 0x4b;
    parts.push(h, new Uint8Array(z));
  }
  return Buffer.concat(parts);
}

describe("DirectX .x", () => {
  const arrow = read("data/arrow.x");
  const oracle = JSON.parse(readFileSync("test/formats/fixtures/arrow.d3dx.jsonl", "utf8")) as { hr: number; objects: ONode[] };

  test("text file matches d3dx9_43 enumeration", () => {
    const x = parseXFile(arrow);
    expect(x.header).toEqual({ major: 3, minor: 3, format: "txt", floatSize: 32 });
    expect(oracle.hr).toBe(0);
    expectSameAsD3dx(x, oracle.objects);
  });

  test("tzip container (MSZIP with cross-block dictionary)", () => {
    const z = toTzip(arrow);
    const x = parseXFile(z);
    expect(x.header.format).toBe("tzip");
    expectSameAsD3dx(x, oracle.objects);
  });

  test("standard stored blocks (with NLEN) are rejected, as by d3dx9_43 (hr 0x88760390)", () => {
    expect(() => parseXFile(toTzip(arrow, 0))).toThrow();
  });

  test("mesh semantics are reachable", () => {
    const x = parseXFile(arrow);
    const meshes: XObject[] = [];
    const walk = (o: XObject) => { if (o.type === "Mesh") meshes.push(o); childObjects(o).forEach(walk); };
    x.objects.forEach(walk);
    expect(meshes.length).toBeGreaterThan(0);
    const m = meshes[0]!;
    expect((m.data.vertices as ArrayLike<unknown>).length).toBe(m.data.nVertices as number);
    expect(childObjects(m, "MeshNormals").length).toBe(1);
  });

  test("unresolved references are dropped like d3dx", () => {
    const txt = `xof 0303txt 0032
Frame A { FrameTransformMatrix { 1,0,0,0, 0,1,0,0, 0,0,1,0, 0,0,0,1;; } }
AnimationSet S { Animation { { A } } Animation { { Missing } } }
`;
    const x = parseXFile(new TextEncoder().encode(txt));
    const set = x.objects[1]!;
    const [a0, a1] = childObjects(set, "Animation");
    expect(a0!.children).toEqual([{ ref: "A" }]);
    expect(a1!.children).toEqual([]);
    expect(x.unresolvedRefs).toEqual(["Missing"]);
  });

  const samples = ["Mesh_Elsword_AC_Upbody_131263_Sorted.X", "Mesh_Eve_AC_Upbody_81466_Sorted.X", "Elder_Wally_Castle_Lab_Stage5_gr1.Y"];
  test.skipIf(!existsSync(RAW))("client bzip samples (incl. NLEN-less stored blocks)", () => {
    for (const f of samples) {
      const x = parseXFile(read(`${RAW}/${f}`));
      expect(x.header.format).toBe("bzip");
      expect(x.objects.length).toBeGreaterThan(0);
    }
  });
});
