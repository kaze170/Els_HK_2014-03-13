# Architecture

A TypeScript / Bun / WebGPU rewrite of the Elsword HK client, build **V4.0313.7 (2014‑03‑13)**.
The game data in `data/*.kom` is used unmodified. The goal is to be *faithful*. Where the shipped
binary disagrees with the source, the binary wins: `data/x2.exe` defines engine behaviour,
`d3dx9_43.dll` / `msvcr100.dll` define the library behaviour it depends on, and the shipped
`.fx` files define rendering. Every layer with a reference implementation is checked
differentially against it, bit for bit where the original is deterministic.

```
data/*.kom ──► formats/kom ──► AssetSource (flat, case-insensitive names, like CKTDXDeviceManager)
                                   │
        ┌──────────────────────────┼──────────────────────────────┬─────────────────┐
        ▼                          ▼                              ▼                 ▼
  lua/ (LuaJIT 2.0.2 VM)     formats/ xfile·xmesh·ksm         formats/image     formats/kim·tet·xet
        │                     kacopt (_OptimizeKeys)          (DDS/TGA/BMP)     (preprocessed tables)
        ▼                          ▼                              │                 │
  engine/ luahost·bindings   render/model (frames, clips,        │                 │
  (lua_tinker, KLuaManager)  sampling, skin palette, attach)     │                 │
                                   ▼                              ▼                 │
                             render/gpu (XRenderer.fx port) ◄─────┘                 │
                                   ▼                                                │
                    client/viewer (browser)  ◄── server/main (Bun) ◄────────────────┘
                    tools/gpusnap (headless Dawn)
```

## Source layout

| Path | Role |
|---|---|
| `src/shared/` | Platform-independent code. It runs in Bun and in the browser, and must not import `node:*`. |
| `src/shared/formats/` | Binary formats. Each file is a port of the client's reader and cites the original function. |
| `src/shared/lua/` | LuaJIT 2.0.2 bytecode VM (`bytecode`, `vm`, `types`, `debug`), MSVC number formatting (`number`, `msvcfltout`), and the stdlib (`lib/`). |
| `src/shared/engine/` | The client's Lua environment: `luahost` (lua_tinker / KLuaManager semantics), `startup` (LoadLuaEnum and friends), and `bindings.json` (engine classes and methods recovered from `x2.exe`). |
| `src/shared/render/` | `math` (D3DX row-major conventions), `model` (one representation for `.x` / KSM / KME), `gpu` (XRenderer.fx in WGSL), and `raster` (CPU reference rasterizer). |
| `src/node/` | Bun-only adapters: `KomAssets` (reads straight from `.kom`, no extraction), `DirAssets`, headless Dawn device, and PNG writer. |
| `src/server/main.ts` | Dev server (`bun run dev`, 0.0.0.0:3000). Serves the viewer bundle, `/asset/<name>`, `/api/search`, `/api/items`, and `/api/item/<id>`. |
| `src/client/` | WebGPU model viewer (search, equipment, items, clips, XRenderer techniques). State lives in the URL hash. |
| `src/tools/` | CLIs: `extract`, `inventory`, `imagesweep`, `gpusnap`, `snapshot`, `runscripts`, `luascan`, and `bindings`. |
| `tools/` | Python oracles that run the original DLLs and `x2.exe` code under Unicorn (see *Verification*). |
| `test/` | `bun test` suites (no network or oracles needed), plus `test/x` and `test/kac` differential drivers that do need the oracles. |

## Layers

### Containers: KOM
`formats/kom.ts` reads KOM v0.3: an XML index plus members compressed with zlib. Algorithm 2
members (`.lua`) are XOR/CRC-encrypted with the member name before inflating. `inflate.ts` is a
dependency-free inflater shared with the `.x` bzip0032 path. The client resolves assets by bare,
case-insensitive file name across every archive, and `KomAssets.read(name)` does the same.

### Lua: LuaJIT 2.0.2, Windows x86 build
The shipped scripts are LuaJIT 2.0 bytecode with KOG's own header (`1B 4B 4C 81`; stock LuaJIT
uses `1B 4C 4A 01`; flags 02) and chunkname
`lua_tinker::dobuffer()`. The VM executes it directly; there is no source compiler, because the
client never compiles source. Behaviour that scripts can observe matches the reference build:
- Error messages and their `debug` names.
- `tostring` / `%g` formatting, using a bit-exact port of msvcr100's `$I10_OUTPUT` digit generator,
  including 3-digit exponents.
- `string` patterns and `table.sort` order.
- `next` order for array and hash parts.

`engine/luahost.ts` reproduces lua_tinker class and member dispatch and KLuaManager's
new-environment loading. `startup.ts` brings the state to where data scripts run.

### Formats
| File | What | Client reference |
|---|---|---|
| `xfile.ts`, `xmesh.ts` | DirectX `.x` (text, binary, bzip0032) to frames, meshes, skin info, and animation | `D3DXLoadMeshHierarchyFromX` (d3dx9_43) |
| `ksm.ts` | KSM skinned mesh, KAC packed animation (`_UnpackKeys`), and KME static mesh | `KTDXDeviceXSkinMesh`, `KTDXAnimationController` |
| `kacopt.ts` | `_OptimizeKeys`: lossy key reduction applied at load (on by default in `loadModel`) | `x2.exe` 0x32988610 |
| `image.ts` | DDS (DXT1/3/5, the various RGB formats), TGA, BMP, and embedded JPEG/PNG | D3DX texture loaders (MipLevels = 1) |
| `kim.ts` | `Item.kim`: 57,106 item templets and 3,811 set items. `Item.lua` is not shipped. | `CX2ItemManager::OpenItemScriptFile`, `KItemFormatTemplet` |
| `tet.ts`, `xet.ts` | Preprocessed effect and texture-change tables | `KTDXDeviceTET` / `XET` |
| `pe.ts` | PE reader used to recover strings and tables from `x2.exe` | none |

### Models and animation (`render/model.ts`)
All three mesh sources become one `Model`: a frame tree, meshes with materials and FVF-derived
vertex streams, and clips. The behaviour matches the client:
- **Sampling.** Key times are found by `lower_bound`, with lerp or slerp between keys. Local
  matrices are S·R·T using the conjugated D3DX quaternion. `Combined = Local · Parent` and
  palette = `BoneOffset · Combined`.
- **Playback.** D3DXPLAYBACK modes 0 (loop), 1 (once) and 2 (ping-pong). 4800 ticks per second for KAC.
- **Draw order.** `skinMeshDrawOrder` visits the frame, then its siblings, then its first child.
  It skips `COLLISION*`, `ATTACK*` and `Bip01_Footsteps*`.
- **Equipment.**
  - `UT_SKIN` parts copy owner frame matrices by index, as in `CopyModelFrameStructure`
    (`attachWorld`).
  - `UT_ATTACH_*` items hang on a named owner frame with the templet's per-unit
    scale, yaw-pitch-roll and offset (`attachRoot`). They also loop their own `m_AniName` clip.

### Rendering (`render/gpu.ts`)
WGSL port of `XRenderer.fx`:
- Techniques: CARTOON, CARTOON_BLACK_EDGE / COLOR_EDGE, ADD_*, REAL_COLOR, BLACK_EDGE.
- Skinning: four-weight skinning from a storage-buffer palette.
- Cartoon ramp: u = v = `dot(N, normalize(L))`, sampled with a POINT, U-clamped sampler.
- Outline: extruded back faces (N·width, CW cull).
- D3D9 defaults: CCW cull, LESSEQUAL depth, and a NULL texture reads white.

D3DX row-major matrices upload unchanged, because the same memory read as column-major is the
column-vector form. Fog is not ported yet.

## Verification

| Subsystem | Reference | Result |
|---|---|---|
| KOM | — | 97,893 / 97,893 members extract and pass CRC |
| Lua VM | Reference LuaJIT 2.0.2 built from the client's vendored source | All differential scripts identical (`test/lua`) |
| Number formatting | Real `msvcr100.dll` under Unicorn (`tools/msvcrt`) | Bit-exact |
| `.x` loading | Real `d3dx9_43.dll` `D3DXLoadMeshHierarchyFromX` under Unicorn (`tools/d3dx/xoracle.py`, `test/x/compare.ts`) | **25,312 / 25,312** xof files identical (every `.x`/`.y` that is not KSM/KME) |
| `_OptimizeKeys` | `x2.exe`'s own function under Unicorn, with real d3dx9_43 math (`tools/kac/optoracle.py`, `test/kac/compare.ts`) | 65,930 / 65,930 tracks bit-identical, real and synthetic |
| KSM / KME | — | 1,033 / 1,033 and 109 / 109 parse |
| Textures | — | 55,385 / 55,387 decode. The two failures are 0-byte files in the shipped data. |
| Item.kim | Struct layout from `X2Item_Preprocessing.inl` | 57,106 items consistent: sorted IDs, in-range offsets, and set → item references |
| GPU | CPU reference deform and rasterizer | Silhouette match (`test/render/gpu.test.ts`) |

Oracle notes (Unicorn, 32-bit):
- The emulator maps the original PE images at their preferred bases and binds imports to
  msvcr100 exports or to trap stubs.
- It forces the CRT's scalar path, because Unicorn has no AVX-512.
- For `x2.exe`'s `_OptimizeKeys` it also seeds the two uninitialised `_IsEqualSign`
  accumulators. The compiled binary has that bug, and the port reproduces it
  (`signAccumulators`).

`bun test` runs everything that does not need an oracle. Oracle-recorded fixtures, such as
`test/formats/fixtures/kacopt.json`, keep those checks running without Unicorn.

## Known gaps
- **Lua VM:**
  - Source-text chunks are unsupported (the client ships none).
  - `xpcall` runs its handler after unwinding.
  - GC is not emulated, so GC-dependent key order is synthetic.
  - ITERN is treated as ITERC, and KCDATA throws.
  - `rawequal` is a stub and `rawlen` is missing.
  - There is no coroutine or io library.
- **Bindings:** 5 of about 125 global `def`s are recovered and 436 methods are stubs. `XUF_*`
  is not located yet.
- **Render:** Fog, the particle and effect systems (TET/XET are parsed, not played), and XET
  texture swaps in the viewer are not done.
- **Data managers:** Only items (`Item.kim`) are done. NPC, skill, dungeon and quest templets
  still load through the Lua path.
