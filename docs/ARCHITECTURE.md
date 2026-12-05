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
| `src/shared/engine/` | The client's Lua environment: `luahost` (lua_tinker / KLuaManager semantics), `startup` (LoadLuaEnum and friends), `bindings.json` (engine classes and methods recovered from `x2.exe`), `kluamanager` (KLuaManager value access), `unitmanager` (CX2UnitManager data loaders), `world` / `linemap` (CX2WorldManager, CX2World, CKTDGLineMap), `particles` / `particlesim` (CKTDGParticleSystem), `xmeshplayers` / `xmeshsim` (CKTDGXMeshPlayer, CKTDGXSkinAnim play state), `effectsets` / `effectsetsim` (CX2EffectSet templets and instances), `damageeffects` / `damageeffectsim` (CX2DamageEffect templets and instances), `camerashake` (CKTDGCamera shakes), `effectsetunit` (preview: which character / clip a set belongs to), `dungeon` (CX2DungeonManager, CX2Dungeon, stages, sub-stages, NPC placement), `linequery` (CKTDGLineMap spatial queries), `npcstates` / `npcsim` (CX2GUNPC state data, the state machine and CX2GUNPCAI), `npclua` (the NPC scripts' Lua hooks against engine bindings backed by the sim), `randomtable` (CKTDXRandomNumbers' table), `npceffects` (g_pX2Game's effect set / particle / mesh-player / damage-effect managers for the NPCs), `npchit` (DamageData, collision / attack boxes, KTDXCollision, DamageCheck, GetFinalDamage) and `massfile` (KGCMassFileManager name mapping). |
| `src/shared/render/` | `math` (D3DX row-major conventions), `model` (one representation for `.x` / KSM / KME), `gpu` (XRenderer.fx in WGSL), `world` (world scene: draw order, sky domes, cameras, units), `dungeon` (stage NPCs in a world scene), `particles` / `particleview` and `xmesh` (mesh-player drawing and preview), `effectset` (effect-set preview with a posed unit), `npcsim` / `npceffects` (the stage view's live NPCs, hits and effects), `debuglines` (collision-box wireframes), and `raster` (CPU reference rasterizer). |
| `src/node/` | Bun-only adapters: `KomAssets` (reads straight from `.kom`, no extraction), `DirAssets`, headless Dawn device, and PNG writer. |
| `src/server/main.ts` | Dev server (`bun run dev`, 0.0.0.0:3000). Serves the viewer bundle, `/asset/<name>` (after the mass-file mapping), `/api/search`, `/api/items`, `/api/item/<id>`, `/api/npcs`, `/api/npc/<id>`, `/api/worlds`, `/api/world/<id>`, `/api/dungeons`, `/api/dungeon/<id>`, `/api/dungeon/<id>/stage/<s>?sub=`, `/api/particles`, `/api/particle/<system>/<name>`, `/api/xmeshes`, `/api/xmesh/<player>/<name>`, `/api/effectsets` and `/api/effectset/<ui|game>/<name>`. |
| `src/client/` | WebGPU viewer: models, equipment, items, NPCs, clips, XRenderer techniques, whole worlds, dungeon stages, particles, mesh players and effect sets. State lives in the URL hash. |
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

### Data managers
Loaders run the shipped scripts on that state and implement the bound C++ method, reading the
table argument with `kluamanager.ts` (KLuaManager with the default table depth 1: the top of
the stack is the last argument; numeric strings count as numbers, `true` is not a bool).
- **`unitmanager.ts`**, port of `CX2UnitManager` as compiled into HK (`SEPARATION_MOTION`,
  `REFORM_ENTRY_POINT`, `CHANGE_NPC_TEMPLET_STRING_ID`, `SUMMONED_NPC_ADDITIONAL_STAT`, decided
  from the key strings present in `x2.exe`). It loads UnitTemplet, NPCTemplet, NPCStat and
  NpcExtraAbility, with the C++ duplicate and required-key rules.
- **NPC models.** The templet's `MOTION` key is only read by X2TOOL builds (it differs from the
  real model for 181 NPCs). `npcMotion()` runs the NPC's own script and reads `INIT_MOTION`, as
  `CX2GUNPC::InitMotion` does. The model gets `{AniXET, ChangeTexXET}` and no anim XET.
- **Worlds (`world.ts`, `linemap.ts`).** `WorldManager.load()` runs `WorldData.lua`
  (`AddWorldData_LUA`; the first entry with an ID wins). `openWorld()` runs the world script on
  the shared state with `g_pWorld` bound, as `CX2World::OpenScriptFile` does. It records every
  `CreateObject*` result (mesh, skin mesh, sky dome, world layer, particle, light flow, lens
  flare) with its RenderParam, plus light, fog, projection, BGM, and the line map
  (`CKTDGLineMap::LoadLineMap`). HK lacks `LINKED_LINE`, so a line with `LINE_DEPTH` ≠ 0 is
  rejected. Walls take a line index (`FIX_LINE_TYPE_WALL`): the tool-written `LINE_NUM` equals
  the index on every shipped map. `drawState()` folds world colour, fog, and UV scroll into the
  per-object draw constants.
- **Dungeons (`dungeon.ts`).** `DungeonManager.load()` runs `DungeonData.lua` with
  `g_pDungeonManager` bound: `AddDefaultRoomTitle_LUA` and `AddDungeonData` (the
  `AddDungeonData_LUA` keys and defaults of the HK build, `BOSS_DROP_ITEM` / `ENDING_SPEECH<n>` per
  unit type, a duplicate ID keeps the first entry). `openDungeon()` follows
  `CX2Dungeon::OpenScriptFile`: `LoadLuaTinker(file)` on the shared state (trigger functions),
  then the file in a new environment, reading `STAGE_LIST.STAGE<i>` (`StageData::LoadData`),
  `SUB_STAGE<j>` (line sets, `CLEAR_COND<k>` with `NEXT_STAGE<n>` and the condition's list,
  curtains, triggers, secret-stage speech), `DUNGEON_MAP` (x − 40) and the dungeon colours.
  - `NPC_GROUP` is read with `FetchNPCData`'s keys and defaults. The real client gets the list from
    the server (one `START_POS` and one `SUB_NPC` rolled per group); here every alternative is
    kept, and `LEVEL` ≤ 0 becomes `m_MinLevel`.
  - `placeNPC()` reproduces `CX2GUNPC::InitPosition` + `SetIsRightNow`
    (`X2OPTIMIZE_ROBUST_NPC_ROTATION`): start position + `ADD_POS`, rotation = the start line's
    `dirDegree` (`CKTDGLineMap::MakeLine`: y = atan2(−dir.z, dir.x), z = asin(dir.y)), flipped
    by 180° when facing left. `stageUnits()` takes each group's first alternative at its first
    start position, adds `ADD_ROTATE_*`, and the scale `UNIT_SCALE` (−1 → the NPC script's
    `INIT_SYSTEM.UNIT_SCALE`). `applyStageColors()` is `CX2DungeonGame`'s
    `SetOriginColor_LUA` / `SetLightColor_LUA` choice (dungeon colour, else the stage's).
- **Mass-file mapping (`massfile.ts`).** `MassFileMappingList_HK.lua` registers time-windowed
  renames (`KGCMassFileManager`), mostly HK advert boards. `resolve()` applies the windows active
  at the build date (2014-03-13). A later index wins, and targets must exist. `mappedAssets()`
  wraps an asset source with the result. `createClientLua` returns the mapping.
- **Strings.** `formats/ess.ts` reads `General.ess` (UTF-16LE, XOR 16 per line,
  `CKTDXStringTable::LoadStringTable`) for `GET_STRING`.

### Formats
| File | What | Client reference |
|---|---|---|
| `xfile.ts`, `xmesh.ts` | DirectX `.x` (text, binary, bzip0032) to frames, meshes, skin info, and animation | `D3DXLoadMeshHierarchyFromX` (d3dx9_43) |
| `ksm.ts` | KSM skinned mesh, KAC packed animation (`_UnpackKeys`), and KME static mesh | `KTDXDeviceXSkinMesh`, `KTDXAnimationController` |
| `kacopt.ts` | `_OptimizeKeys`: lossy key reduction applied at load (on by default in `loadModel`) | `x2.exe` 0x32988610 |
| `image.ts` | DDS (DXT1/3/5, the various RGB formats), TGA, BMP, and embedded JPEG/PNG | D3DX texture loaders (MipLevels = 1) |
| `kim.ts` | `Item.kim`: 57,106 item templets and 3,811 set items. `Item.lua` is not shipped. | `CX2ItemManager::OpenItemScriptFile`, `KItemFormatTemplet` |
| `tet.ts`, `xet.ts` | Preprocessed effect and texture-change tables; `resolveStage0Texture` is the stage-0 texture choice | `KTDXDeviceTET` / `XET`, `CKTDGXRenderer::_SetNowTexture` |
| `ess.ts` | `General.ess` string table | `CKTDXStringTable` |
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
- **XET texture swaps** (`_SetNowTexture` stage 0). Each model draws with its AniXET event for
  the current animation name and time (`start <= t < end`, seconds), then its ChangeTexXET on
  top. Only when the model has neither does it use the animation's own AniXET. A change texture
  that failed to load falls back. SKIN parts follow the unit's animation; attached items follow
  their own clip and also set their AniXET as the anim XET (`SetAnimXSkinMesh`).
  `GpuModel.stage0` applies the result per draw.

### Rendering (`render/gpu.ts`)
WGSL port of `XRenderer.fx`:
- Techniques: CARTOON, CARTOON_BLACK_EDGE / COLOR_EDGE, ADD_*, REAL_COLOR, BLACK_EDGE.
- Skinning: four-weight skinning from a storage-buffer palette.
- Cartoon ramp: u = v = `dot(N, normalize(L))`, sampled with a POINT, U-clamped sampler.
- Outline: extruded back faces (N·width, CW cull).
- D3D9 defaults: CCW cull and LESSEQUAL depth.
- A NULL stage-0 texture (no file name, or a file that did not load) skips `SetTexture`, so the
  subset samples whatever stage 0 still holds, normally the previous subset's texture. Several
  village meshes depend on this: their second, untextured subset repeats the first. The renderer
  tracks the last bound texture; with nothing bound yet it reads white.
- Stage 0 can be redirected per draw (XET); bind groups are cached per resolved texture.
- Fog (`SetFog` constants: distance and height terms, density, F.w negated for skinned
  meshes), D3DBLEND factors, alpha test, z flags, and the stage-0 UV offset come from RenderParam.
- `instance()` shares one upload between placements, each with its own constants and palette.

D3DX row-major matrices upload unchanged, because the same memory read as column-major is the
column-vector form.

### World scene (`render/world.ts`)
- Object matrix: `S · RotationYawPitchRoll(r.y, r.x, r.z) · T`. Skin meshes play `anims[0]` at
  `fAnimSpeed`.
- Order (`CKTDGManager`): objects in `MapLayerGroup(layer)`. The non-alpha set (not alpha, or
  force-layer such as sky domes) is drawn first, sorted by layer, then the `RENDER_HINT`
  ordering (XMESH before XSKINMESH, render type, no fog before fog), then camera distance
  ascending. The alpha set follows, sorted by layer and distance descending. Distance is
  measured to the bounding-sphere centre.
- Sky domes drop the view translation (`SetViewTrace`), or only x/z, and rotate at
  `rotationSpeed` °/s.
- Projection: FovLH(π / perspective) with the world's near and far. The default camera is the
  start line's absolute line-map camera, or `NomalTrackingCamera` at zoom 0 (distance 1200,
  height 200) on the line closest to the map centre.

- Units (`addSceneUnit`, `render/dungeon.ts`): layer `XL_UNIT_0` (11), matrix
  `Scale(UNIT_SCALE) · RotateDegree(dirDegree + ADD_ROTATE) · Move(pos)`, render type from
  `INIT_SYSTEM.RENDER_PARAM` (default `RT_CARTOON_BLACK_EDGE`), outline 1.2
  (`UNIT_SCALE_COMBINE_ONE`), the world's light position and light colour (`ApplyWorldLightColor`),
  no fog. The NPC plays its wait clip; the state machine (`START_STATE`) is not run.
  The stage camera looks across the median line direction at the units' bounding box.

### Particles (`formats/particle.ts`, `engine/particles.ts`, `engine/particlesim.ts`, `render/particles.ts`)
- **Scripts:** `CParticleEmitterTokenizer` + `CKTDGParticleSystem::OpenScriptFile` ported:
  tokenizer, keyword table, sequence properties, the "no properties after events" rule, time
  specifiers (`initial`, `at`, `from … to`, `final`, `fade so`) and the `FadeAllowed` check.
- **Systems** (X2StateStartUp / CX2Game): UI major (`UIMajorParticle` + `_INT`), UI minor,
  game major (`GameMajorParticle`, `2`…`23`, `_INT`) and game minor (`+ _INT`). World scripts get
  the game systems inside a game (dungeon stages: `openWorld(data, { inGame: true })`, server
  `?game=1`) and the UI systems otherwise (villages).
- **Simulation** (`ParticleEngine`): `CKTDGParticleSystem::OnFrameMove` (live list, flagged
  sequences deleted on the next pass, TRACE / FINAL sequences created the next frame),
  `CParticleEventSequence::OnFrameMove` (latency, trigger time / count, gravity, black hole,
  land bounce, emit-rate excess accumulation), `CreateNewParticle` (spherical and box emit
  radius, `EMITRADIUSMIN`), `RunEvent` (fade and instant firing rules) and every event type.
  Templet rolls (`TRIGGERCOUNT`, `DRAWCOUNT`, `LANDPOS`, …) happen once per templet as in
  `ProcessEventSequenceBlock`. Random numbers come from an MSVC `rand()` LCG (`msvcRand(seed)`)
  with `RandomNumber` / `RandomFloat` reproduced.
- **World objects** (`WorldParticleObject` = `CX2WorldObjectParticle`): created with draw count 1
  and no cull check, the recorded Lua setters applied after the clone (`SetParticleType` does
  not reopen textures), `delayTime` defers creation.
- **Drawing** (PT_3D_PLANE only): one vertex batch per texture in `m_TextureMap` order,
  billboard matrices `BT_NONE/ALL/X/Y/Z`, XYZ + diffuse + UV triangle lists, each batch drawn
  `DRAWCOUNT` times. State: sequence SRC/DEST blend, z test per `ZENABLE`, no z write, no culling,
  texture × diffuse. The back buffer is X8R8G8B8, so `DESTALPHA` = 1 and the default
  SRCALPHA / DESTALPHA pair is additive. Sequences join the alpha set of the world sort
  (layer, then far → near by sequence position), `RENDER_HINT_DEFAULT`.
- **Mesh particles** (`ParticleMeshDrawer`): a clone opens its resources by its templet type
  (`OpenMesh` / `OpenSkinMesh`: mesh, CHANGETEXXET, MULTITEXXET, ANIXET + ANINAME), so a later
  `SetParticleType` leaves it without textures or mesh and it draws nothing. PT_MESH:
  `OnFrameRenderMesh_Draw`, per particle `Scale(size · scaleFactor · scaleByUnit) · RotateDegree(rotate +
  rotateLocal) · billboard · Move(pos + crash)`. PT_SKINMESH (`SKINMESH_PARTICLE_TEST`): each particle
  has its own skin anim, posed in `CParticle::OnFrameMove` (S · R · T, no billboard) and looping
  animation 0, so a particle created this frame has no pose yet. Per particle RenderParam: render type
  = MESHRENDERTYPE, light = LIGHTPOS roll, colour = particle colour, cartoon edge width =
  distance / 700 (≤ 700) or / 1000, alpha blend with the sequence blend modes, z / z-write / cull /
  alpha test from the templet, stage-0 UV offset = TEX0UV, stage-0 texture via `_SetNowTexture`
  (ANIXET at the event timer, CHANGETEXXET); drawn DRAWCOUNT times.
- **Back buffer:** `XRenderer` maps D3DBLEND_DESTALPHA → one and INVDESTALPHA → zero for every
  mesh too (X8R8G8B8 has no alpha).
- **Preview** (`render/particleview.ts`, 粒子 tab, `gpusnap --particle`): one templet at the origin,
  restarted 0.5 s after everything it spawned is gone; templets with EMITRATE 0 (rate given by the
  creating code) emit at 30 / s in the viewer or `--emit` in gpusnap.
- **PT_2D_PLANE** (`buildScreenParticleBatches`, OnFrameRender_VERTEX_PARTICLE_RHW): screen-pixel quads
  (1024 × 768 design space, × viewport / 1024 × 768 for RESOLUTION_CONVERT positions and for every
  size), no billboard, `(int)x − 0.5` corners. `world.ts` draws them with a second ParticleRenderer
  and `screenViewProj` (pixels → NDC, y down) in the same layer sort; `WorldCamera.screen` is the
  viewport. The combo counter is their first user.
- Not drawn yet: MULTITEXXET stages 1 / 2.

### Mesh players (`formats/xmeshplayer.ts`, `engine/xmeshplayers.ts`, `engine/xmeshsim.ts`, `render/xmesh.ts`)
- **Compiler:** `CKTDGXMeshPlayer::Compile` / `CXMeshPlayerTokenizer` (shares `scanTokens` with the
  particle tokenizer). Error messages, the "no properties after events" rule, `fade so` / `initial` /
  `final` times and FadeAllowed are the C++ ones. `ProcessRenderType` has no `RT_ADD_*` names. A templet
  that fails stays registered with what it parsed; a later templet of the same name replaces it.
- **Players:** four separate maps as X2StateStartUp opens them: UI major (+ `_INT`), UI minor, game
  major (+ `_INT`), game minor. 63 / 1 / 3,373 / 40 templets, no compile error.
- **Instances** (`CXMeshInstance`, HK defines: X2OPTIMIZE_PARTICLE_AND_ETC_SIMULATION with
  VELOCITY_ACCUM_BUG_FIX, so die events never run; FIX_XMESH_PLAYER_GRAVITY_ERROR_TEST; LOCAL_ROTATE_EFFECT;
  RAVEN_WEAPON_TAKER, so a crash-land gives IS_DYING_BY_CRASH):
  - Rolls at creation: play count, life time, light pos, outline width, draw count, gravity, black hole, land.
  - Per frame: PlayProcess (LT_PLAY_COUNT counts IsAnimationEnd, LT_TIME counts seconds) → RunEvent
    (anim-time events against the skin anim's time with `final` = max animation time, global events
    against m_fGlobalTime with `final` = m_fFinalTime) → position gap, gravity and accumulated velocity in
    the move-axis frame, land bounce, DIRSPEED along the rotated +X axis, black hole.
  - Then the skin anim advances by dt × ANISPEED.
  - CreateInstance runs one 0.0001 s frame. Without a skin anim (X_MESH), PlayProcess and RunEvent return
    early, as in the client.
- **Skin anim** (`XSkinAnim`, the CKTDGXSkinAnim play state):
  - ChangeAnim resets the times. The new track's speed ramps 0 → playSpeed over the previous transition
    time; the transition becomes max(period / 10, 0.03).
  - XAP_LOOP restarts and counts; XAP_ONE stops; ONE_WAIT waits, all once past max − transition.
  - XAS_STOP is not rendered (Render_Prepare NORENDER), so a templet without ANINAME never draws.
  - Not done: the cross-fade weight from the old track.
- **Drawing:** world matrix S(size) · YPR(rotate + rotateLocal) · billboard · T(pos + crash). The render
  param is the instance's: renderType, lightPos, outline = distance / OUTLINEWIDE (or 1), colours, alpha
  blend on, templet z / cull / blend / alpha test, stage-0 UV offset. Skin textures follow ANIXET /
  CHANGETEXXET at the current animation. Drawn DRAWCOUNT times. 393 templets set DRAWCOUNT 0 (invisible
  attack-box dummies).
- Alpha draw entries go through the world sort (`drawSorted`), with hint XMESH 1 / skin 2.
- **Preview:** 網格特效 tab and `gpusnap --xmesh`. One templet at the origin, restarted 0.5 s after it
  dies (LT_MANUAL after 10 s).
- Not done: slash traces, light-flow render types, multi-texture stages 1 / 2, `RT_CARTOON_FADE*`.

### Effect sets (`engine/effectsets.ts`, `engine/effectsetsim.ts`, `engine/camerashake.ts`, `render/effectset.ts`)
- **Templets:** `CX2EffectSet::AddEffectSetTemplet_LUA`, run on a client Lua state with `g_pEffectSet`
  bound to one CX2EffectSet per set. Load order is UIEffectSet.lua → UIEffectSet_INT.lua (UI set),
  then EffectSet.lua → EffectSet_INT.lua (game set). The first templet of a name wins.
  - `EFFECTn` / `CAMERA_SHAKEn` come from `KLuaManager::BeginTable("EFFECT", n)`, which formats the key
    `EFFECT<n>`. Reading starts at 0 and stops at the first missing key. Entries with an invalid type or
    no NAME are skipped, but the index still advances.
  - Field defaults, `LIMIT_DISTANCE` squaring (shakes: 0 → 800², −1 → ignore) and float rounding follow
    the C++. As everywhere in KLuaManager, booleans are read from numbers (`TRUE` / `FALSE`).
  - HK data: UI 56, game 2,969 sets, no file error, 15 duplicates. One CAMERA_SHAKE is skipped because
    FISHING_SUCCESS has a bad SHAKE_TYPE. In total 17,792 effects and 1,364 shakes.
- **Instances** (`EffectSetEngine`, CX2EffectSet::OnFrameMove). Each frame runs in order:
  - **Create:** elapsed += dt; START_TIME 0 creates at once.
    - ESTT_ANIM waits on the unit's GetNowAnimationTime. A unit without a skin anim counts as ready,
      and SetUseAnimationTiming(false) switches to elapsed time. ESTT_CUSTOM uses elapsed time.
    - LIMIT_DISTANCE is checked against my unit. HYPER_NAME replaces the name when hyper.
    - Meshes call CreateInstance(pos, rot, rot) and set the scale; SetLandHeightOnStart gets the land
      height. Particles get axis / add-rotate, scale factor and land.
    - TRACE_MATRIX divides the scale by the unit's scale (and by the target-mesh scale).
  - **Delete:** the BONE_TRACE_TARGET_MESH mesh died, DELETE_SHAKE_COUNT was reached, or lifeTime > 0
    passed. Otherwise the set lives while some effect is uncreated or some live effect is not
    PASSIVE_EFFECT. Deleting destroys every effect it owns.
  - **Update:** TRACE / TRACE_MORE follow the position. TRACE_MATRIX meshes take the bone's combine
    matrix (GetCombineMatrix → SetUseDXMatrix).
  - **Shake:** each camera shake fires once, within LIMIT_DISTANCE of my unit or always with −1.
- **Positions:** custom position, else the target mesh's bone, else the unit's bone (`_HEAD_BONE` =
  Bip01_Head + 70), weapon bone, land or position. The offset is applied along the flat direction
  vector (mirrored when facing left), +Y, and GetZVector. Scale is SCALE × SCALE_ON_LEFT × instance
  scale. Rotation is ROTATE + unit rotation + local rotation.
- **Camera shake** (`CameraShake`, KTDGCamera's crash and shake state machines): up / down / left /
  right crash, up-down and left-right shakes (with NO_RESET variants), and random eye / look-at shakes.
  GetRightVec = cross(Y, look direction); RandomFloat uses the CRT rand().
- **Preview:** the 特效組 tab and `gpusnap --effectset`.
  - The set is played by a unit at the origin facing right. The unit is a character motion `.x`
    playing the skill's clip, so ESTT_ANIM timing and bone positions follow the animation.
  - The game plays sets from hard-coded unit states, so there is no table of which set goes with
    which skill. `effectsetunit` guesses: the class or job token in the name gives the family
    (`AV` → Aisha), and the longest run of skill words found in a clip name gives the clip
    (`MEGA_SLASH` → `SP1a_MegaSlash`). Runs made only of generic words such as DAMAGE / ATTACK never
    match. 1,367 game sets get a family and 929 get a clip.
  - Camera shakes offset the preview camera. The set restarts after it and everything it left behind
    have ended.
- **ET_DAMAGE_EFFECT:** the entry is created on the damage-effect engine (next section) with power
  rate = (instance POWER_RATE, or the unit's when negative) × POWER_RATE_SCALE, then SetScale. TRACE
  calls SetPos, TRACE_MATRIX calls SetUseDXMatrix on its main mesh, and BONE_TRACE_TARGET_MESH uses
  the main mesh. Without a damage engine the entry is only counted.
- **Not done:**
  - Weapon and riding-pet bones fall back to the unit's frames.
  - TRACE_MATRIX on particles.

### Damage effects (`engine/damageeffects.ts`, `engine/damageeffectsim.ts`)
- **Templets:** X2Game runs DamageEffect.lua → DamageEffect_INT.lua through one KLuaManager
  (`LoadAndDoMemory`) into a fresh environment whose `__index` is the globals. Every table-valued
  global of that environment is a templet named after the damage effect.
  - With DAMAGE_EFFECT_WORK each CEffect re-reads its table in the constructor (LoadStartParticle,
    LoadPassiveParticle, LoadTimeParticle, LoadCameraData, LoadScreenData, LoadSoundData,
    LoadDamageEffect, LoadDieDamageEffect, LoadSinMoveData, LoadLockOnData, LoadBlackHoleData,
    LoadHitParticle, LoadHitDamageEffect, LoadAfterImage). The reads never depend on the instance,
    so they are done once into plain data.
  - Keys follow the HK defines. SERV_RENA_NIGHT_WATCHER, SERV_ADD_CHUNG_SHELLING_GUARDIAN and
    SERV_RAVEN_VETERAN_COMMANDER are on (their strings are in `x2.exe`). SERV_ELESIS_SECOND_CLASS_CHANGE
    and LOOP_CREATE_DAMAGE_EFFECT are off, so ONLY_APPLY_ROTATE and LOOP_* are not read.
  - HK data: 3,240 templets, no script error, and every one names a main mesh. All main meshes are
    skin meshes on the game-major XMeshPlayer.
  - `damageEffectClosure` gives the templets, meshes and particles that a set of names needs, by
    following CREATE_ / DIE_DAMAGE_EFFECT children. The server sends that closure with each effect set.
- **Instances** (`DamageEffectEngine` = CX2DamageEffect, `DamageEffect` = CEffect):
  - **CreateInstance** creates the main mesh (MAIN_EFFECT_NAME, CreateInstance(pos, rot, rot) at the
    land height). It returns nothing when the templet or main mesh is missing.
  - **First frame:** START_ and PASSIVE_PARTICLE. Positions are BONE (the main mesh's frame),
    UNIT_BONE (the owner's), IMPACT_POINT and POS. Then come APPLY_ROTATED_OFFSET (x along the
    flattened direction, z along (−dir.z, 0, dir.x)), ROTATE_* / MOVE_ANGLE_*_PER_FRAME, scale,
    TRACE / TRACE_MORE, SCALE_BY_MAINEFFECT_SCALE_Y, SHOW_INNER_LANDHEIGHT, REVERSE_Y and FORCE_DIE.
    A particle is dropped when the effect option is above its SHOW_LEVEL (default OL_LOW).
  - **Every frame:**
    - Passive particles follow the main mesh's matrix as of the previous frame, because the damage
      effect runs before the mesh player.
    - TIME_PARTICLE, CAMERA, SCREEN and SOUND fire when the skin animation's event timer
      (`XSkinAnim.eventTimer`, the C++ EventTimer) crosses EVENT_TIME, or on the global time with
      USE_GLOBAL_TIME.
    - CAMERA honours UNIT_SELECT and every CRASH_TYPE: DECT_UP_DOWN is ShakeUpDown(gap, time, 0.05),
      and RANDOM is a 15-step random shake.
    - CREATE_DAMAGE_EFFECT spawns children (new instances of the same engine) at their global time.
    - SIN_MOVE_DATA bobs the mesh by move · sin(t / T · 2π).
    - Crash-land and REFRESH_LAND_POS use a land provider. The default is a flat line at the effect's
      land height.
  - **Death:** when the main mesh dies or crashes, DIE_DAMAGE_EFFECT children are created
    (LAND_CRASH_ONLY / LIFE_TIME_ONLY, DEPT_DIE_POS). DestroyInstance creates them too unless
    silent. Disposal destroys FORCE_DIE particles and sets the rest to auto-die.
  - SOUND entries are counted, not played. SCREEN goes to a `clearScreen` callback.
- **Preview:** effect sets carry their damage effects in the 特效組 tab (HUD line 傷害特效) and in
  `gpusnap --effectset` (`--no-damage` turns them off). Most attack meshes are
  `DummyAttackBox_*.X` collision boxes, which the mesh player never draws. What shows is their
  particles and children.
- **Not done:**
  - Nothing that needs the damage manager, other units or a line map: DAMAGE_DATA and DamageCheck
    (so no HIT_PARTICLE / HIT_DAMAGE_EFFECT, and the impact point stays (0, 0, 0)), LOCK_ON_DATA,
    BLACKHOLE_DATA, FOLLOW_LINE, scale by unit, and a defender's IMPACT position.
  - AFTER_IMAGE, reserved (delayed) and parabolic instances, the reflected-plane x flip, and the
    line-map direction for rotated die offsets without a mesh.

### NPC state machine (`engine/npcstates.ts`, `engine/linequery.ts`, `engine/npcsim.ts`, `render/npcsim.ts`)
- **Data** (`readNPCScript`): what CX2GUNPC::InitState / LoadStateData / InitPhysic and
  CX2GUNPCAI::LoadAIDataFromLUA read, parsed once per script as in the HK build
  (X2OPTIMIZE_NPC_ADAPTIVE_FRAME_MOVE + NPC_NONHOST_SIMULATION). State ids are GUSI_END + i in
  INIT_STATE order. EVENT_PROCESS entries are `{ SCT, next state, condition table / function }`.
  The server serves it at `/api/npcscript/<npc id>`.
- **Line map queries** (`LineQuery`): ReBuildLineGroup, GetLandPosition, CanDown, CanPassUp,
  CrossedWall, IsOnLine (GetNearestWithBound), IsOnLineConnect, GetNearestLine and
  KTDXCollision::LineToLine, with LINEMAP_OPTIMIZE_AND_BUG_FIX / BUFFER_OVERRUN_BUG_FIX. The
  client's quirks are kept (they are listed in the file header).
- **Sim** (`NPCSim.step(dt)` = DoFrameMove, host side, one frame per step):
  1. A queued StateChange runs CommonStateEnd (COOL_TIME → m_fCoolTime, the TRANSITION flag,
     DELETE_EFFECT_SET_ON_STATE_END), StateStartHost (one rand(), VIEW_TARGET, RIGHT) and
     CommonStateStart (ChangeAnim / Play, ANIM_SPEED, ADD_POS, SPEED_X/Y, G / DOWN_ACCEL, PASSIVE_SPEED,
     EVENT_INTERVAL, one rand() for the ARA sound roll). STATE_COOL_TIME rejects a change until the
     state's own timer has run out.
  2. CommonFrameMoveHost: the AI. Targeting runs every TARGET_INTERVAL (TP_RANDOM:
     `fRate = fRate·0.5 + 0.5` per candidate, then Oneshot(fRate·100) and `rand() % n`). A kept
     target must be *dead*, as in the client. TargetUpdate handles the lost range, the pivot and
     the patrol roll. Moving covers patrol, random jump / down every JUMP_INTERVAL,
     FollowTargetPath and the walk / dash / direction-change timers. It ends in PushAIMessage
     when the message changes.
  3. CommonFrameMove: TIME_SPEED, effect sets (by animation time), the skin anim (ANIM_WAIT_TIME,
     ANIM_SPEED_SET start / end timers, sounds on EventTimerOneshot with a rand() % 100 roll),
     m_fCoolTime, PhysicProcess, PASSIVE_SPEED, then the event intervals.
  4. CommonEventProcess: AI_DIR_CHANGE (ALLOW_DIR_CHANGE). Nothing runs while a change is queued or
     while WAIT is cooling down. Then the events in order; the first state change wins. AI
     messages persist until an event consumes them. Condition tables check the interval,
     distances, above / below, play count, Y speed, state time, ANIM_TIMER, target, height, view
     direction, foot, same line and RATE (Oneshot).
  5. BackupPosition (position and line).
- **PhysicProcess:**
  - X speed decays by RELOAD_ACCEL. Without LAND_CONNECT, gravity applies (G, MAX_G_SPEED,
    DOWN_ACCEL).
  - Movement follows the line direction (flattened in the air), plus the line speed and the move
    bone's motion offset (APPLY_ANIM_MOVE). CanPassUp blocks rising. CrossedWall restores x/z.
  - Landing tries IsOnLine (r 30), then IsOnLineConnect, then a −2-linked line end, then CanDown,
    then the backup position. The rotation is the line's dirDegree, turned 180° when facing left.
- **Skin anim additions** (`XSkinAnim`): EventTimerOneshot / ResetOneshot, and the move bone
  ("Bip01"; CKTDXDeviceXSkinMesh's default). Its local x/z feed `m_MotionOffset`, and the renderer
  zeroes them (m_bApplyMotionOffset).
- **Preview:** in the 副本 tab every placed NPC whose script parses is driven by a sim at 60 Hz
  (`StageNPCSim`), and the HUD shows each NPC's state, AI message, MoveState and target. The AI's
  target is a stand-in "player" at the first red-team start position, walked along the lines
  with ←/→. `gpusnap --dungeon ID --npcsim S [--target x,y,z]` renders the stage after S seconds.
- **Not done:**
  - Other units: push / pass, and other NPCs as targets (damage, HP and dying: see Hits below).
  - Group AI, AI_FLY, escape / flee, target priorities other than TP_RANDOM, and the remaining
    condition-table fields (MP, flags, commands, user counts, timers; MY_HP_LESS / MORE_THAN_PERCENT
    and ATTACK_SUCCESS are read).
  - Line-map rects, bungee lines, extra damage (frozen / shock / slow) and triggers.
  - Sounds are reported in the HUD log only.
  - FollowTargetPath's jump / down probes are an approximation of the client's.

### NPC script Lua hooks (`engine/npclua.ts`, `engine/randomtable.ts`)
- **Call points** (X2GUNPC.cpp): CommonStateStart ends with the state's LUA_STATE_START_FUNC;
  CommonFrameMove calls COMMON_FRAME_FUNC then the state's LUA_FRAME_MOVE_FUNC (after
  PASSIVE_SPEED); CommonStateEnd calls LUA_STATE_END_FUNC; SCT_CONDITION_FUNCTION and a condition
  table's CONDITION_FUNCTION run through `lua_tinker::call<bool>` before the RATE roll. Every call
  is `f(g_pKTDXApp, g_pX2Game, this)` with the function looked up in the script's KLuaManager
  environment, then the globals. Errors are caught as under lua_tinker's pcall: the call returns
  false / nothing and the NPC carries on (`NPCLua.errors` keeps `"<fn>: <file>:<line>: msg"`).
- **Bindings:** 184 method bodies on 15 classes are implemented (`LuaHost.implement`) against the
  NPCSim: CX2GUNPC / CX2GameUnit (state change, position / speed / direction, flags, ints, vectors,
  numbers, the ten TIME_ELAPSED timers, AnimTimer / AnimEventTimer, GetRandVal on the
  CKTDXRandomNumbers table, HP / MP, AI enable, line groups, targets), CX2Game (units, nearest /
  farthest user and NPC, key-code NPCs, IsHost), CKTDGLineMap, CKTDXApp time, effect sets,
  particles, mesh players and damage effects (renderer callbacks in `NPCLuaWorld`, otherwise
  opaque handles), and the handle classes' IsEqual. Value returns (D3DXVECTOR3, ...) are copies;
  `X&` returns alias the engine object; pointer returns the C++ can leave NULL push nil. All other
  methods stay recorded LuaHost stubs with the C++ default result.
- **Random table:** `s_RandomTable` (32,000 entries, from `x2.exe`'s .rdata). GetRandomInt(i) =
  `table[i mod 32000] / 320`; GetRandVal(off) reads it at the NPC's random-table index + off.
- **Fixes this needed elsewhere:** `bindings.ts` now finds `class_name<T>` strings split over lines
  (8 more named classes: CParticleEventSequence, CKTDGXMeshPlayer::CXMeshInstance, the handle
  classes, ...); LuaHost strips `&` / `const` from return types so by-reference class returns
  (CX2Camera::GetCamera → CKTDGCamera&) get their metatable.
- **Preview:** `StageNPCSim.lua` gives each script its hooks. The viewer builds a browser Lua state
  (`client/npclua.ts`: the startup scripts and each NPC script prefetched from `/asset/`, since
  LuaHost reads files synchronously) and runs the hooks client-side; the HUD shows the last Lua
  cue. `gpusnap --npcsim S` runs them too (`--nolua` turns them off) and prints the hook-call and
  error counts.
- **Effect:** scripts whose transitions are condition functions now move. WilliamPporu_Hard
  stayed in WAIT_IDLE without them; with CF_WILLIAM_PPORU_HAS_TARGET it walks to the player and
  runs its attacks. 65 of the 2,653 placed (NPC, world) pairs reach states in 15 s that they never
  reach without Lua.
- **Not done:** coroutines (none in the VM), sounds, world colour and camera effects; other
  units' damage / HP, so hooks that check them see full health; the remaining stubs by call count
  (GetNearNPCUnitUIDInStart_LUA, GetDirVecToDegree, IsChangedGameUnitScaleByBuff,
  SetWorldColor_LUA, ...).

### NPC effects (`engine/npceffects.ts`, `render/npceffects.ts`)
- **Managers:** `NPCEffects` is g_pX2Game's CX2EffectSet, game major / minor CKTDGParticleSystem,
  game major / minor CKTDGXMeshPlayer and CX2DamageEffect, on the same engines as the effect-set
  preview. It is stepped once per sim frame after the units (sets, damage effects, mesh players,
  particles). Damage effects land on the stage's line map (GetLandPosition).
- **What creates effects:**
  - the states' EFFECT_SET entries (CommonFrameMove_EffectSet, by animation time, with
    EFFECT_SET_LIFE_TIME, HYPER and DELETE_EFFECT_SET_ON_STATE_END) through NPCSimHooks;
  - the Lua bindings (`NPCLuaEffects`): PlayEffectSet_LUA (custom position), StopEffectSet_LUA,
    CreateSequence_LUA / GameUnitCreateSequence_LUA (name, pos, emit rate, trigger count / time),
    CreateInstance_LUA for meshes (pos, angle, move axis, layer) and damage effects (unit, name,
    pos, land height; power rate = GetPowerRate() + 1; rotation = the unit's or vRot), with the
    instance setters (sequence SetPosition / SetAddRotate / SetAxisAngle / SetLandPosition /
    SetScaleFactor / SetDrawCount / SetAutoDie, mesh SetPos / SetRotateDegree /
    SetMoveAxisAngleDegree / SetScale_LUA, damage effect Get/SetPos / GetMainEffect),
    IsLiveInstance / DestroyInstance, and GetMajorParticle_LUA / GetMajorMeshPlayer_LUA returning
    NULL once the instance is gone. A missing templet gives NULL (nil) and an unknown set gives
    INVALID_EFFECTSET_HANDLE, as in the client. ClearEffectSet_LUA only forgets the handle.
- **Units:** `NPCEffectUnit` is the CX2GUNPC an effect set / damage effect reads: position, land
  position, facing, dir vector, rotation, UNIT_SCALE, animation time and bones. Bones come from
  `NPCPose` (render/npcsim.ts), a CPU pose of the sim's clip / time with the unit matrix, cached
  per frame; GetBonePos_LUA reads it too.
- **Resources:** CreateInstance opens meshes synchronously, so what an NPC can create is listed
  ahead of time (`npcEffectRefs`): its states' effect sets plus every string constant of its
  script's bytecode (`bytecodeStrings`) that names a game effect set, game particle, game
  mesh-player templet or damage effect, closed over the sets' entries and the damage effects'
  children. The server sends the templets as one bundle (`GET /api/npceffects?ids=…`,
  `npcEffectBundle`); `buildStageEffects` loads their meshes / textures / XETs and adds the
  instances to the scene's draw sort (`scene.extra` in drawWorld). 514 of the 666 placed scripts
  reference at least one templet; 116 have state EFFECT_SETs.
- **Preview:** the 副本 tab and `gpusnap --npcsim S` (`--noeffects` turns them off) draw the
  effects; the HUD / log shows the live set / particle / mesh / damage-effect counts.
- **Not done:** sounds, camera shakes (simulated, not applied to the view), screen clears,
  slash traces, weapon particles (AttachWeaponParticle_LUA) and the
  NPCs' native C++ effects (X2GUNPCFunc.cpp StepSmoke / DownSmoke ...).

### Hits and damage (`engine/npchit.ts`, `render/debuglines.ts`)
- **Boxes:** `modelCollisionTemplates` is CKTDXDeviceXSkinMesh::AddCollisionData: every frame
  named COLLISION_* / ATTACK_* (SPHERE<n>[_name], LINE_START<n>[_name] + LINE_END<n>, GUARD at the
  front of the collision list). The radius is D3DXFrameCalculateBoundingSphere of the frame's
  helper meshes (on the frame itself, as in Motion_Elsword.x, or on a child frame, as in
  Motion_Bee_Basic.x); boxes with radius 0 are skipped. `CollisionSet` poses them from the
  combined frame matrices (point = frame translation, radius × the frame's x scale,
  GetScaleRadius); SetEnableAttackBox toggles attack boxes by name. Bee: collision 69.28 /
  103.92 / 51.96, attack Head 69.28 / Bee 60.62; Elsword: Face 46.77, Upbody 44.17, Lowbody
  51.96, Lfoot / Rfoot 38.97.
- **Tests:** SphereToSphere (d < r1 + r2, midpoint), LineToSphere (the centre's projection,
  rejected behind the start or beyond the length), LineToLine (linequery's, eps = rA + rB) and
  CollisionDataCheck: disabled boxes skipped, a guard contact keeps scanning, the first non-guard
  contact hits (at the guard point if one was touched), guard only = CT_GUARD.
- **DamageData:** SetDamageDataFromLUA's keys and defaults (REACT_TYPE, DAMAGE { PHYSIC, MAGIC },
  BACK_SPEED_X / Y, STOP_TIME_ATT / DEF, RE_ATTACK + HIT_GAP, ENABLE / DISABLE_ATTACKBOX,
  FORCE_FLY, ARRANGED_FLY, FLIP_DIR, DUNGEON_RATE, ...). `readState` adds DAMAGE_DATA,
  SUPER_ARMOR_TIME%d (with the global flag), INVINCIBLE { start, end, force, show } and
  NEVER_DIE_THIS_STATE; INIT_COMPONENT SKY_DIE.
- **NPC attacks** (`NPCSim`): state start loads the DamageData (attack-box toggles applied, hit
  list and bHit cleared). After the event intervals, each ATTACK_TIME window whose
  `start < animTime < end` runs DamageCheck through `hooks.damageCheck`; UnitToUnit skips the own
  team, the attacker, dead units and the hit list, and calls the defender's DamageReact. A hit
  sets bHit (ATTACK_SUCCESS), the attacker's STOP_TIME_ATT and, with RE_ATTACK, the hit list
  decays by HIT_GAP.
- **NPC reactions** (`NPCSim.damageReact`): NO_DAMAGE when dead or invincible; attacker side from
  the dir vector (flipped when facing left, ARRANGED_FLY by facing); back speed (FLIP_SAME_DIR,
  front / back); STOP_TIME_DEF unless super armor; DamageReactStateChange for SMALL / BIG (land
  when < 210 above the land height, else AIR with BACK_SPEED_Y + 700 / BACK_SPEED_Y), DOWN, UP /
  FLY (fly count), DRAG_UP and FLIP_DIR; GetFinalDamage's main term
  (`atk × rate × max(0, 1 − def / (348 + 62 × attacker level)) × DUNGEON_RATE`). Super armor =
  a SUPER_ARMOR_TIME window, the state flag or the global timer; invincibility = the INVINCIBLE
  window or its forced time. A stop time freezes DoFrameMove (the queued state change still runs).
- **Dying:** at HP <= 0 outside DYING_END / NEVER_DIE states, CommonEventProcess goes to
  DYING_LAND_FRONT / BACK on a line (by the last attacker side), DYING_SKY in the air with
  SKY_DIE, else waits to land. A DYING_END state plays at DYING_SPEED, fades (alpha −1.5 / s)
  after its motion, hides and ends in GUSI_DIE; DYING_END_IMMEDIATE ends at once. NPC HP / attack
  / defence come from NPCStat + hard level × the stage level (`npcLevelStat`, StageUnit.stat).
- **Stage view** (`StageNPCSim`): each unit gets its model's boxes posed from NPCPose; NPCs attack
  the stand-in player (Elsword's three collision spheres, HP, knock-back along its line) and other
  teams. `playerAttack` (Z) swings Elsword's ESSI_COMBO_Z1..Z4 DAMAGE_DATA (checked against
  Elsword_SwordMan.lua) with a sphere in front of the stand-in; X toggles auto attack, B draws the
  boxes (`debuglines`: line lists over the scene, collision green, attack red, guard yellow,
  player blue, swing orange). Impacts create the client's particles: FireDamageImpact* when an NPC
  hits, DamageImpact* when the user hits (`npcEffectRefs` always includes them). Faded units are
  hidden (SceneUnit drive `show` / `alpha`). `gpusnap --npcsim S --autoattack --boxes`.
- **Not done:** hit / evasion rolls, criticals, buffs, enchants, guard reduction, revenge and
  reflect, DIE_FLY, damage effects as attackers, MP / soul gains, damage numbers, the 2-D
  ATTACK_TIME projectile sequence, the hit white blink, StopAllUnit lists, camera crash and the
  stand-in's own motions / reactions.
- The stand-in described above was replaced by the user unit in the next milestone (below);
  `STANDIN_COMBO` stays as a checked copy of Elsword's Z combo DAMAGE_DATA.

### Player character (`engine/userstates.ts`, `engine/usersim.ts`, `render/user.ts`)
- **Script:** `readUserScript` reads a class script (Elsword_SwordMan.lua) the way CX2GUUser::Init
  / InitState do: INIT_PHYSIC (RELOAD_ACCEL 2000, G_ACCEL 4000, MAX_G_SPEED −2000, WALK 500, RUN
  740, JUMP 1500, DASH_JUMP 2300), INIT_COMPONENT's unit size (70 × 150) and, per state table,
  ANIM_NAME / PLAY_TYPE / TRANSITION / ANIM_SPEED, LAND_CONNECT, APPLY_MOTION_OFFSET, SPEED_X / Y,
  PASSIVE_SPEED, SPEED_TIME%d, INVINCIBLE, SUPER_ARMOR(_TIME), ATTACK_TIME%d, DAMAGE_DATA,
  ENABLE / DISABLE_ATTACKBOX, EVENT_PROCESS_TIME%d (key window + change time), SOUND_PLAY%d and
  FLIP_DIR_END. `ELSWORD_SWORDMAN_STATES` lists the 58 tables the sim uses (InitStateCommon's
  common states, the basic moves, the first-class combos).
- **Frame** (`UserSim.step`, CX2GUUser::OnFrameMove): SetInputData, then (unless a hit stop time
  is running) DoStateEndStartFuture → FrameMoveFuture + CommonFrameMoveFuture → EventProcess →
  FrameMove + CommonFrameMove (physics, landing, animation, attack windows, invincibility).
- **Input** (CKTDIDevice / InputData): per key `one` (edge), `pure` (held), `oneDouble` and
  `pureDouble` (a re-press within 0.4 s, held). canNotAttack / canNotJump timers clear Z / X / C
  and ↑. Combos are edge triggered: holding Z swings once.
- **States:** WAIT (Fatal at ≤ 25 % HP) / WALK / DASH (double tap) / DASH_END, JUMP_READY → UP →
  DOWN → LANDING (WAIT jumps straight to JUMP_UP), down-jump through CanDown lines, DASH_JUMP and
  its landing; COMBO_Z1..Z4, X1..X3 (+ X3a), DASH_COMBO_Z1 / Z2 / X, the dash-jump combos DJ_Z1..Z3
  (a key during Z1 / Z2 queues the next attack for the motion's end; Z3 checks damage at
  0.26 < t < 0.37 and lands in Z3_LANDING after a hit) and DJ_X1 / X2 (X2 dives at MAX_G_SPEED
  and lands in X2_LANDING). Physics: line following with LineQuery, gravity, reload accel to the
  passive speed, wall / edge falls (y −45 off a ground line), anim move from the move bone.
- **Hits:** ATTACK_TIME windows call `hooks.damageCheck` with the state's DAMAGE_DATA (hit list,
  STOP_TIME_ATT on a hit). `damageReact` is CX2GUUser::DamageReact + DamageReactStateChange:
  NO_DAMAGE when dead or invincible, attacker side, back speed, STOP_TIME_DEF, GetFinalDamage,
  SMALL / BIG (FRONT / BACK, AIR_SMALL in the air), DOWN (AIR_DOWN), UP / FLY (fly count) →
  landing → DOWN → STANDUP; HP 0 → DIE_FRONT / BACK, fade, GUSI_DIE. `revive` restores HP.
- **Model:** the class motion (Motion_Elsword_SwordMan.x, 170 clips) is only the skeleton
  (SetAnimXSkinMesh without AddModelXSkinMesh: `SceneUnit.skeletonOnly`); the body is the basic
  equipment from Item.kim, drawn as `SceneUnit.items`: items 1–6 UT_SKIN
  (Mesh_ElSword_Basic_*_Sorted.x, skinned on the motion's bones) and item 7 UT_ATTACH_ANIM
  (Mesh_Elsword_Basic_Weapon.X on Dummy1_Rhand, clip "normal"; `itemWorld` = attachRoot +
  combine). RT_CARTOON_BLACK_EDGE with outline 1.2. The class motion's COLLISION / ATTACK_SPHERE
  frames have no helper meshes (radius 0), so the boxes come from Motion_Elsword.x by frame name
  (`remapTemplates`); the weapon adds ATTACK_LINE Sword (UpdateEquipCollisionData).
- **Stage view** (`StageNPCSim.setUser`): the user spawns at the red team start (or `--target`),
  is the NPCs' AI target and takes their hits; its attacks hit NPCs through the same DamageCheck.
  ←/→ walk (double tap: dash), ↑ jump, ↓ down-jump, Z / X attack, A / S / D / C skills, Q auto
  attack (walks up and taps Z), R revive, B boxes, F camera follow; the HUD shows the user's state, clip, HP and hits. The
  server serves the parsed script at `GET /api/userscript/<file>`. `gpusnap --npcsim S` adds the
  user (`--nouser`, `--userstate`, `--userkeys "t:key,t:key+,t:key-"`, `--userlog`, `--follow`).
- **Not done:** hyper mode, soul gains, wall jump / climbing, unit push, guard, buffs, other
  classes, slash traces, sounds (logged only).

### Skills (`engine/skills.ts`, `engine/usersim.ts`, `engine/usereffects.ts`)
- **Templets:** `loadSkillData` runs the skill scripts on a recording client Lua state (the
  CX2SkillTree loaders stay unimplemented; their recorded calls carry each script's table): 544
  skill templets (type, MP and cool time per level, use condition, power-rate type, abilities such
  as SA_FORCE_DOWN_ABS), the power-rate tables 0–4, 1,393 skill-tree entries and the classes'
  default skills. `skillDataForClass(d, 1, extra)` keeps the sword man's (the server serves it at
  `GET /api/skills?class=1&extra=…`). `skillMP` / `skillCoolTime` / `skillAbility` /
  `skillPowerRate` read a level; `checkSkillUseCondition` is GROUND / AIR.
- **SpecialAttack** (CX2GUUser::CommonSpecialAttackEventProcess + the sword man's): A S D C are
  slots 0–3 (Q W E R, slot B, is not simulated). Once per frame: the use condition, cool time
  (STR_ID_226) and MP (STR_ID_2549) checks, MP −= cost, cool time = the level's, and the change
  to the skill's state (`ELSWORD_SKILL_STATES`), whose DAMAGE_DATA is scaled by the level's power
  rate (m_NowStateData.m_fPowerRate, also GetPowerRate for its effect sets). Called from the
  ground states after Z / X, from JUMP_UP / DOWN / DASH_JUMP with ASUT_AIR, and through
  SKILL_CANCEL_AFTER (COMBO_Z1 / Z2 after 0.01 s, the states' SKILL_CANCEL_AFTER). SKIP_POINT_C
  counts A S D C; canNotAttack masks only Z / X.
- **Skill states** (Elsword_SwordMan.lua tables + their C++ functions): MEGA_SLASH (1200: the
  dash at 0.5 s, EffectSet_ELSWORD_MEGA_SLASH at 0.1 s), ASSAULT_SLASH (1201: ring + dust
  particles at 0.37 s that follow the blade, RT_DOWN after 0.4 s), FLAME_GEYSER (1001: at 0.7666 s
  the effect set at the weapon's TRACE_START0 with a custom position, GroundShockWaveBlue and
  ImpactTickBlue), FATAL_FURY (1000: hit list cleared at 0.35 / 0.95 / 1.54 / 2.3 s, three
  FatalFury02 + impact + shock-wave hits, RT_DOWN and dash × 1.5 back speed at 2.3 s, the
  FatalFury01 mesh at 3.0 s), KICK (1204: fForceDownValue = −SA_FORCE_DOWN_ABS) and SWORD_WAVE
  (1206: EFFECT_SET_LIST_EX, the projectile set at 0.45 s; WALK / DASH / SKILL_CANCEL_AFTER).
- **Common state data:** EFFECT_SET_LIST(_EX) sets play once at their start time
  (CommonFrameMove_EffectSet) and stop on their delete conditions (ESDC_DAMAGE_REACT /
  STATE_END / DIE); STOP_OTHER_UNIT { t, time } calls StopOtherUnit( time / 2, 800 ) then
  ( time, 700 ) on the other teams' units (CX2DungeonGame).
- **Effects:** `UserEffectUnit` is CX2GUUser for CX2EffectSet / CX2DamageEffect (GetPos,
  GetBonePos, GetWeaponBonePos from the attached weapon's frames, GetPowerRate) and the attacker
  of its damage effects; `userEffectHooks` plays its sets / particles / meshes on the stage's
  NPCEffects, and `userEffectRefs` preloads them (the server's `/api/npceffects?user=…`).
- **Damage effects that hit** (`damageeffectsim.ts`): DAMAGE_DATA from the templet × the power
  rate; while the mesh's (or global) time is in ATTACK_TIME, DamageCheck tests the skin mesh's
  ATTACK_SPHERE / LINE frames (`XMeshDrawer.attackBoxes`) against the engine's `hitTargets`
  (other teams, hit list with HIT_GAP / RE_ATTACK); AttackResult gives the owner its MP
  (HIT_ADD_MP) and hit stop and plays HIT_PARTICLE / HIT_DAMAGE_EFFECT;
  DAMAGE_DATA_CHANGE_TIME switches to DAMAGE_DATA_NEXT. The NPCs' damage effects hit the user
  the same way.
- **HUD / tools:** the stage HUD shows MP, the slots' names, MP costs and cool times and the
  last failure (冷卻中 / MP 不足). `gpusnap --npcsim` gives the user skills (`--userslots
  1200,1001,1206,1000`, `--usermp 300`); `--userkeys "1.0:s"` casts.
- **Not done:** hyper (_HYPER states, the hyper stone), the way-of-sword MP × 0.7, NowLearnSkill,
  ROLLING (1205, no table), memo / item cool-time changes, slot B, the skill cut-in / camera,
  after images and slash traces, DamagePerSec.

### Dungeon sub-stage flow (`engine/dungeonflow.ts`, `engine/dungeonlua.ts`, `render/npcsim.ts`)

The host's side of CX2DungeonGame / CX2DungeonStage / CX2DungeonSubStage / CX2Curtain, with the
network handshake collapsed for a single player.

- **Line sets** (KTDGLineMap EnableLineSet / DisableAllLineData): a set's lines toggle `enable`
  and the line groups are rebuilt; negative sets are ignored. StageStart turns every line off.
  Each sub-stage has a MAIN, START and END set.
- **Flow:** StageStart opens sub-stage 0 and starts it at once. SubStageOpen(n) does three things:
  StartGoEffect with the cleared sub-stage's GO_TYPE, before = now, and line-set changes (before's
  END set off, then now's START set on; in the shipped maps they are the same set). Sub-stage n > 0
  starts when my unit's last-touched line is in its START set (MAIN when it has none). That runs
  CloseBeforeSubStage, then now.CreateCurtain, then SubStageStart. SubStageStart breaks before's
  curtains, turns its sets off and deletes its NPCs, turns now's START / MAIN / END sets on, stops
  the GO effect, wakes the sub-stage's NPCs (KEYCODE_N_START_STATE), counts them for the clear
  check and forgets the killed key codes.
- **Clear check** (CheckIfSubStageCleared): the first enabled condition that is met counts, then
  waits its DELAY. Conditions:
  - KILL_ALL_ACTIVE_NPC.
  - PORTAL_AFTER_KILL_ALL_ACTIVE_NPC: the magic squares appear once, then a user must stand on a
    portal line.
  - KILL_KEYCODE_NPC / KILL_NPC_TYPE: there were some at the start and none is left alive.
  - KILL_KEYCODE_NPC_ANY.
  - KILL_KEYCODE_NPC_COUNT: the killed key codes.
  - TIME.

  After the delay: ChangeLineTypeAfterStageClear (with a magic square on each line), then a
  `rand() % 100` roll over the NEXT_STAGE rates. The last entry is the fallback; a solo party
  takes the normal entry of STAGE_SECRET. ClearSubStage opens the next sub-stage, or reports
  STAGE / STAGE_FORCE (load another stage) or GAME (won).
- **Triggers:** every INTERVAL, CONDITION_FUNC(g_pKTDXApp, dungeonGame, subStage) runs, then
  REACT_FUNC if it returned true (once for ONE_TIME triggers). DungeonFlowLua runs them on the
  dungeon script's globals (LoadLuaTinker). It binds CX2DungeonGame ClearSubStage / GetDungeon
  and the counters, CX2Dungeon / CX2DungeonStage (GetNowSubStage, Start/Stop/IsGoEffectOn) and
  CX2DungeonSubStage (ClearSubStage, GetChecked/DoneClearSubStage, GetStarted, WinWhenTimeOut).
  The unit queries come from NPCLua.
- **Curtains:** CurtainRing / CurtainRingCounter (±5 along the line) and CurtainCenter (z + 45)
  sit at the line's start or end, +200 y, turned dirDegree.y + 90 ± 20. A user within 10 (xz) /
  200 (y) hits a curtain once until moving 15 away: CurtainHitTick (land at the line), Circle, a
  camera shake, CurtainHit.ogg. Breaking it plays CurtainBreakSlash / 1–3 / Circle,
  GlassChash.ogg. Curtains only look like walls: the disabled sets are what keep units in.
- **Stage view** (`StageNPCSim.setFlow`): every sub-stage's units are placed (`--sub all`).
  Units of sub-stages that have not started are dormant: hidden, not stepped, not hit, invisible
  to Lua. Units of a cleared sub-stage are removed when the next one starts. The flow steps after
  the units and effects in each 60 Hz frame; its particles go through the stage's NPCEffects
  (`FLOW_PARTICLES` preloaded, `/api/npceffects?flow=1`). The HUD shows the stage, sub-stage,
  conditions, monsters left and GO arrow, and the viewer loads the next stage 3 s after a stage
  clear. N kills everything in play and G puts the user on the next start set (debug).
  `gpusnap --flow [--flowkill t,…] [--flownext t,…]` does the same headless.
- **GO arrow:** StartGoEffect creates GameMajorParticle SubStageGoRight / Left / Up / Down
  (`GO_PARTICLES`, PT_2D_PLANE 200 × 150, layer 22) at screen (850, 300) / (180, 300) / (500, 200) /
  (500, 600), with emit rate 1. Each arrow lives 0.7 s, so it blinks: first at 1 s, then once a
  second. StopGoEffect (SubStageStart) destroys it. As in the source (outside X2TOOL), a second
  start without a stop replaces the handle and leaves the old arrow running.
- **Not done:** party timers (the 20 s go-next wait, loading handshakes), ending
  speech / the end-of-game delay and result, secret / elite stage choice, PlayGuide, the
  rebirth position, NPCs created by triggers (CreateNPCReq_LUA / PushCreateNPCReq_Lua are
  stubs), sounds (logged only), the camera shake (reported, not applied to the stage camera).

### Damage numbers (`engine/picchar.ts`, `engine/npceffects.ts`, `render/npceffects.ts`, `render/npcsim.ts`)

CKTDGPicChar draws text as particles, one particle per character.

- **Fonts** (CX2Data::LoadPicChar1..10, `PIC_CHARS`): each pic char owns one sequence instance of
  a UI-major templet. Emit rate 0 and no trigger keep the instance alive; only DrawText creates
  particles. The damage fonts are "PC_" on PicCharDamage (width 30, gold, 0.8 s), and copies on
  PicCharRed (26, 1.5 s), PicCharBlue, PicCharGreen and PicCharYellow (30). The score and combo
  fonts (HQ_CPC_ / HQ_Combo_ with a char list) are defined, but nothing draws them yet.
- **Textures** (LoadPicCharGroup): the instance's m_TextureMap is keyed by character code, not
  by TEXTURE event. It opens `<group><c>.dds` for c = 32..124, or each character of the list,
  and each particle gets SetTextureID(code). If a file does not open, that code has no entry, so
  its particle is not drawn but still takes up a cell. The KOM names are case-insensitive, so
  "Miss!" finds PC_M / PC_I / PC_S / PC_!. The server sends the files that exist
  (`/api/npceffects` → `picCharTextures`). The stage effects preload them next to the templets'
  textures.
- **DrawText:** dir.y is set to 0 (not renormalized). The pen advances dir · width per character,
  using SetWidth, or the particle's size.x when the width is -1. AT_RIGHT and AT_CENTER shift the
  start back by width · len and width · len / 2. With a gap time, the first character is drawn
  now and OnFrameMove draws one more each time the gap has elapsed. DrawText(int) is `_itow`
  (truncated). SetColor overrides each new particle's colour. A non-ASCII UTF-16 unit is one
  undrawn cell.
- **Where:** the five damage fonts live on the stage's NPCEffects (`fx.picChars`). They step
  before the particle systems, like CX2Game::OnFrameMove. The billboards draw with the world
  camera on layer 21 with no z test, so they are always on top. A damaged NPC shows its final
  damage at Bip01_Head + 75 (pos + 150 + 75 without a head bone). The user shows it at Bip01_Head
  + 70. Both use the unit's line direction, centred, in the normal font. Red (critical / double
  attack) comes from DamageReact's critical roll (see "Hit / crit rolls").
- `gpusnap --pictext "t:font:text|…"` draws any font above the user, and the log lists every
  string each font drew.
- **Not done:** HP+ / MP+ from drain / heal / sockets, the combo counter and score fonts
  (CX2ComboManager), and the game option that limits numbers to my unit's hits.

### Hit / crit rolls (`engine/combatstat.ts`, `engine/npchit.ts`, `engine/camerashake.ts`, `render/npcsim.ts`)

The port of CX2AdditionalStatByBuff, CX2DamageManager::CalcHitDodgePercent, UnitToUnit's miss
and DamageReact's critical roll. The `combatstat.ts` header has every formula.

- **Stats:** every unit (NPCs and the user) carries a `CombatStats(level, socketOptions)`. Its six
  stats start at InitAdditionalBasicStatValue's values: accuracy 1, avoidance 1, critical rate 0,
  critical attack 1.5, anti-critical 0, critical defence 1. NPCStat.lua's ACCURACY / AVOIDANCE
  are overwritten at the end of Init, so NPCs keep these values. The socket options
  (`m_SocketData`: anti-evade, evade, percent critical, critical) feed the option values.
  Accuracy, avoidance and the critical rate go through UpdateResultValueWithOptionData with
  `socketFormula`. That is SocketOptionForm.lua's CalculateFinal*Percent, written out from its
  bytecode and checked against the script on the client's Lua state.
- **Miss:** `damageCheck` (UnitToUnit; damage effects go through the same path) rolls
  `GetRandomFloat(defender index + SRO_HIT_DODGE) > accuracy − (avoidance − 1)`. It skips the
  roll for NO_MISS, HP_PERCENT_UP / MP_PERCENT_UP, an invincible defender or a NO_DAMAGE react.
  On a miss the defender joins the hit list, has no DamageReact and no AttackResult, and its
  `evaded` hook runs. That hook plays EvasionHit01 (game major; the HK texture says 「閃啊」) at
  Bip01_Head + 70. The C++ "Miss!" PicChar call is commented out, so no text is drawn.
- **Critical:** DamageReact rolls `GetRandomFloat(index + SRO_ATTACK_CRITICAL) − anti-critical
  <= critical rate + CRITICAL_RATE`. The damage is multiplied by critical attack (+
  APPLY_CRITICAL_DAMAGE_PERCENT for users) × the defender's critical defence. The factor applies
  only when it is ≥ 1, except for a user's DT_MAGIC / MIX / WEAPON_MAGIC / WEAPON_MIX damage. A
  critical hit draws the red number and CriticalHit01 at the number + 60 (NPC) / + 20 (user). It
  plays `Critical_Hit.wav` (logged) and runs `UpDownCrashCamera(40, 0.3)` when the defender is my
  unit or is within LIMIT_DISTANCE of it.
- **Random index:** the user re-rolls its table index with `rand()` on every state change and
  every 0.3 s (RANDOM_SEED_RESET_TIME). An NPC re-rolls on every state change and adds 1234 at
  the start of each DamageReact. Without the 0.3 s re-roll, a user standing still would roll the
  same value for every hit.
- **Camera shake:** `NPCStageSim.shakeCamera(dt, eye, lookAt)` runs `CameraShake` (KTDGCamera's
  crash / shake timers, also driven by the flow's CameraShake hook). `world.ts shakenCamera`
  moves a camera by the offset. As in KTDGCamera, the offset moves the camera only on the frames
  where the 0.05 s gap runs out. gpusnap and the live viewer's world camera both apply it.
- **Without socket options** nothing misses, and hits are critical only when the roll is ≤ 0. To
  see the rolls, use `gpusnap --socket "percentCritical=1000,evadePercent=100000"` (Lv10:
  critical 43.4 %, avoidance 1.3 → 30 % of the bees' hits miss) and `--userlevel`. The log prints
  the user's combat stats, the roll counts and the sounds, and the number of frames the camera
  shake moved. In the viewer, `#d=32200&s=0&ss=0&sock=percentCritical:1000,evadePercent:100000`
  gives Elsword the same options; the HUD counts 爆擊 / 閃避.

### Combo counter (`engine/combomanager.ts`, `engine/usersim.ts`, `engine/particlesim.ts`, `render/world.ts`)

The port of CX2ComboManager and CX2Game's ScoreTime list. The `combomanager.ts` header has the
C++ flow.

- **Counting:** `UserSim.combo` (every CX2GameUnit has one, interval 1.3 s). `attackCheck` adds a
  combo per defender hit (AttackResult), with the defender's GetFinalDamage (no critical) as the
  current damage, now carried back in `HitResult.baseDamage`. A damage-effect hit
  (`effectAttackResult`) adds one with the damage the defender's DamageReact really took
  (`HitResult.damage`, criticals included). HP / MP_PERCENT_UP and NO_DAMAGE add nothing. The
  user's frame move runs `combo.onFrameMove`, except during its hit stop.
- **On screen** (SetMyUnit, from `NPCStageSim.setUser`): the 13 interjections NewComboGood …
  NewComboEvil and NewComboDamage sit idle on the stage's game-major engine; the combo font is
  the `combo` PicChar (ComboPicChar, HQ_Combo_ digits), now one of `GAME_PIC_CHARS`. Each hit
  re-creates the DAMAGE label, clears the font and draws the combo **points**,
  `Σ ceil(damage / (400 + (level + 5) × 60))`, right-aligned at (−100, 327). The digits fly in at
  2350 px/s for 0.1 s and stop in front of the label's 「00% DAMAGE」, so 11 points read
  "1100% DAMAGE". The point bands 5 / 10 / 15 / 20 / 30 / 40 / 55 / 70 / 85 / 100 / 125 / 150 /
  200 fire each interjection once per combo; a new one clears the others.
- **Ending:** 1.3 s without a hit ends the combo: combos of 2+ go to `comboCounts`; the score
  `ceil(n / 5) × n` (DUNGEON_RANK_NEW) goes to `comboScoreFull` and, 0.5 s later, to the
  `GameScore` (AddGameScore draws nothing in this build). The DAMAGE label goes 0.7 s after the
  reset; the digits and interjections fade out on their own.
- **New engine pieces:** `SequenceInstance.clearAllParticle` (ClearAllParticle), `PicChar.clear`
  (Clear) and the PT_2D_PLANE renderer (see Particles).
- **Preview:** gpusnap logs `combo:` (hits, max, finished combos, score), the interjections and the
  combo ends. The viewer HUD shows 連擊 · 連擊點數 · 最高 · 分數.

### Slash traces (`engine/slashtrace.ts`, `engine/userstates.ts`, `render/slashtrace.ts`, `render/npcsim.ts`)

The port of CKTDGSlashTrace and the trace part of CX2GameUnit::Weapon (the weapon swing trails).
The `slashtrace.ts` header has the C++ flow.

- **SlashTrace** is the vertex ring: each add pushes a pair, so `start = (start + N − 2) % N`,
  `[start] = up` and `[start + 1] = down`. It is drawn as one triangle strip of N − 2 primitives
  from `start`, wrapping round. The SMOOTH curve (the default) keeps four spline points. When the
  blade moves more than 20 between the two inner points, it inserts Catmull-Rom samples (at most 50).
  Because of this, the trail lags one spline point behind the blade. The up vertex keeps the colour's
  alpha; the down vertex gets alpha / 10 (colour gradation). `onFrameMove` fades every alpha byte by
  `dt / disableTime`, rounding the way D3DXCOLOR → D3DCOLOR does. The first visible add after
  everything has faded seeds the ring by collapsing every vertex onto `up`. Straight-line,
  constant-width and circular adds are ported too.
- **WeaponSlashTrace** holds the two traces Weapon::LoadDataForUser makes:
  - the trace: 400 vertices for my unit (150 for others), fading in 0.4 s, drawn once;
  - the tip: fading in 0.5 s, drawn 3 times.

  Default colours are 0xcc5555ff (hyper 0xccff3333 / tip 0xffff3333); `ItemTemplet.slashTraceColors`
  can override them. Each frame both traces fade. Then, inside the state's `SLASH_TRACE {start, end, type}`
  window (start ≤ animation time < end), the blade TRACE_START0 → TRACE_END0 is added. The tip is
  `up → up + dir · SLASH_TRACE_TIP_WIDE` (default 4). Outside the window, invisible black pairs keep
  the ring moving.
- **States:** `readUserState` parses SLASH_TRACE / SLASH_TRACE%d and SLASH_TRACE_TIP_WIDE into
  `UserState.slashTraces` / `slashTraceTipWide`. Elsword's combos, dash / jump attacks and stand-up
  attacks use {0, 100}, COMBO_Z1 uses {0.07, 100} and the skills use {0.1, 100}.
- **Driving:** `NPCStageSim.setUser` creates the trace when the weapon model has both bones. After
  each user step (Weapon::OnFrameMove runs after DoFrameMove), `slashFrameMove` reads the weapon's
  frame positions in world space and feeds the state's window. `slashTraces()` lists the
  drawable traces.
- **Render** (`attachSlashTraces`, the akRSICKTDGSlashTrace states): there is no texture, so the
  colour is the vertex colour. Alpha is the vertex alpha + 0.5 (ADDSIGNED). Blending is src-alpha /
  one (DESTALPHA reads 1 on the X8R8G8B8 back buffer). The depth test is less-equal with no depth
  write and no culling. Each trace is one alpha entry on layer 14 (XL_EFFECT_0).
- **Preview:** gpusnap logs `slash trace:` (frames traced, visible vertices); `--noslash` turns
  the trails off. The viewer draws them with the user.

### Hyper mode and buffs (`engine/buffs.ts`, `engine/usersim.ts`, `engine/world.ts`, `render/world.ts`, `render/gpu.ts`)

The port of the awakening (覺醒, CX2GUUser HyperModeStart / CommonHyperModeFrameMove / HyperModeEnd)
and the part of the CX2BuffTemplet system it runs on.

- **Soul:** `nowSoul` fills the 100-point gage. The defender gains 2 · (1 + charge speed) per hit;
  the attacker gains 1 · (1 + charge speed) once per frame it hits (damage effects too). Neither
  gains while it holds 3 orbs. Each frame `while (FlushSoul(100))` turns 100 soul into an orb, at
  most 3, playing Dama.ogg for a new one.
- **Trigger:** Left Ctrl (`ctrl`, `CKTDIDevice` one-press) with orbs and no hyper time left. It is
  checked on the ground, in DASH / DASH_END and in `SKILL_CANCEL_AFTER` windows after the skill branch
  (the SwordMan's ELSE_IF_CAN_HYPER sites).
- **ESSI_HYPER_MODE:** HyperModeStart sets `lastStateHyperModeCount = count` and spends every orb. Each
  frame calls `SetWorldColor(0xff222222)`. At 0.05 s the HyperModeChangeCenter / Line particles appear at
  Dummy1_Rhand. At 0.83 s come GroundShockWave, WhiteShockWave and ImpactTick, `UpDownCrashCamera(30, 0.4)`,
  then the buff (`SetBuffFactorToGameUnitByBuffFactorID(1)`). When the animation ends the unit goes to
  WAIT, or to JUMP_DOWN if it is off a line. CommonStateEnd fades the world colour back to the origin
  colour over 1 s.
- **Buffs** (`BuffManager`): `loadBuffData` runs BattleFieldBuffTemplet.lua / BattleFieldBuffFactor.lua
  (319 templets). `buffDataFor` keeps the factors you ask for and their templets; the server serves them
  at `GET /api/buffs?factors=1`. A factor rolls its RATE and becomes a templet instance; accumulation
  limits are handled. Behaviours ported:
  - ChangeStat (the AdditionalStat lists in `combatstat.ts`: FDM melee / range, final defence,
    accuracy, critical …);
  - ChangeHyperMode (remain = GetHyperModeTime = (force time, else 30 · orbs) · (1 + socket %); the
    HyperBoost trails);
  - EffectSetWithDamage.

  The Time finalizer ends a buff. RENDER_PARAM displayers push the buff render param.
  Templet 5 (the hyper mode) gives FDM × 1.2 to melee and range. Its render param is renderType 2, CTT 1
  (CartoonFire.BMP), outline 1.7 and outline colour (1, 0.3, 0.07).
- **Damage:** `finalDamage` applies step 3 of GetFinalDamage: + d · (defender final defence − 1)
  + d · (attacker FDM(melee) − 1).
- **Hyper skills:** while hyper time is left, `specialAttack` picks the `_HYPER` state (MEGA_SLASH,
  FLAME_GEYSER, ASSAULT_SLASH, FATAL_FURY; KICK and SWORD_WAVE have none). Effect sets are played with
  the hyper flag. The skill FrameMoves start with ChangeWorldColorByHyperMode (red while hyper, else
  0xff222222). FLAME_GEYSER_H uses GroundShockWaveRed / ImpactTickRed; ASSAULT_SLASH_H uses the red ring
  and goes DOWN at 0.45 s. The sword trail switches to the hyper colours.
- **World colour:** `WorldColorFade` is m_NowColor / m_FadeColor. SetWorldColor stops the fade;
  FadeWorldColor moves linearly over the given time. `NPCStageSim.attachWorld(w)` sets `w.colorFade`,
  and the world meshes and sky domes read it through `worldNowColor` in their per-frame `drawState`.
- **Render param:** the user SceneUnit's `drive()` returns `buffs.renderParam` plus a version counter.
  On a change, ApplyRenderParam switches between the unit's own param (with the world light colour) and
  the buff's render type, colour, outline and cartoon ramp. `XRenderer.setCartoonTextureByType` holds the
  per-CTT ramps, and bind groups are cached per (stage-0 texture, ramp).
- **Preview:** in the viewer, `#hyper=3` starts with 3 orbs; the HUD shows 覺醒 orbs, soul and the time
  left. In gpusnap, `--userhyper 3 --userkeys "0.1:ctrl"` does the same.

### Way of the Sword (`engine/wayofsword.ts`, `engine/usersim.ts`, `engine/npchit.ts`, `render/world.ts`, `render/gpu.ts`)

The port of Elsword's 劍之道 (CX2GUElsword_SwordMan, ELSWORD_WAY_OF_SWORD).

- **Constants:** `loadWayOfSword` runs WayOfSword.lua over OpenWayOfSwordScript's defaults
  (`WAY_OF_SWORD_DEFAULTS`): skill type consts 96 / 72 / 42 (command / active / special) and
  damage react 36, the per-state consts, thresholds ±4800 and a destruction rage gain of 1500. The
  server serves them at `GET /api/wayofsword`.
- **Types:** DAMAGE_DATA's `WAY_OF_SWORD_TYPE` (1–3 vigor, 4–6 destruction: Z is vigor, X is
  destruction) and the skill templet's `m_iWOSType` (1 destruction, 2 vigor).
- **The point (WSP):** AttackResult adds, once per frame that it hits (damage effects too),
  CalcWayOfSwordPoint = (DAMAGE physic + magic) · type const · state const (the vigor table for
  types 1–3) · game-mode const. A valid damage react adds the damage-react const · state const. The
  point is clamped to ±4800.
- **WayOfSwordStateChange** (CommonFrameMove): ≥ 4800 is vigor, ≤ −4800 destruction, otherwise
  toward vigor / toward destruction / centre. Vigor and destruction only end when the point
  reaches 0 or crosses it, because the toward branches exclude them (faithful hysteresis). Start /
  End play EffectSet_VigorStart / End or EffectSet_DestructionStart / End, flash the world
  (0xff222255 / 0xff552222, fading back in 4 s), play the voices and set the wait state.
- **Vigor:** the MP on attack is HIT_ADD_MP · 0.8 · rate (type 1 × 3, 2–3 × 4), the MP on a
  damage react is 3 · 0.8 · 2, and skills with `m_iWOSType` 2 cost 70 % MP.
- **Destruction:** GetFinalDamage_WayOfSword multiplies destruction attacks (type 4 × 2, 5–6 × 1.5)
  after the dungeon rate. A hit taken without super armor and with no rage time left becomes a
  destruction rage: 100 % damage reduction, WSP + 1500, 6 s of super armor (DestructionRageFrameMove),
  ESSI_DESTRUCTION_RAGE (BoostPowerEnd), MonsterAngryWind and Counter_Particle01, the
  ELSWORD_ANGRY_WIND damage effect, and `UpDownCrashCamera(30, 0.4)`.
- **ESSI_SWORD_WAIT:** WAIT goes there after 0.1 s in vigor or destruction. The animation is
  Wait_W0 (vigor), Wait_W1 (destruction) or Fatal (HP ≤ 25 %). The clips come from the unit
  templet's m_GameMotion0 (Motion_Elsword.x), which InitMotion mixes into the class motion under
  SEPARATION_MOTION. `mixClips` in model.ts does the same: tracks are mapped by frame name, and
  names the class motion already has keep its own clip.
- **Render:** RT_CARTOON_BLACK_EDGE with CTT 8 CartoonSkyBlue.bmp (vigor) or CTT 9
  CartoonScarlet.bmp (destruction) and a white outline. `drive().cartoonTexType` reaches
  ApplyRenderParam.
- **Preview:** in the viewer, `#wsp=4800` (vigor) or `#wsp=-4800` (destruction) sets the start point;
  the HUD shows a 劍之道 gauge, the state and the rage time. gpusnap takes `--userwsp N`.

### In-game gauge (`engine/uidialog.ts`, `engine/gageui.ts`, `render/ui.ts`, `client/uitext.ts`)

The player's gauge: CX2MyGageUI / CX2ElswordMyGageUI (X2GageUI.cpp) on the KTDGUI dialog subset.

- **Dialogs:** `loadDialog` runs DLG scripts on a LuaHost with the CKTDGUIDialog / Control /
  Static / CPictureData / Button bindings implemented. `g_pUIDialog` is the dialog, and later
  scripts add to it as OpenScriptFile does. A picture's `SetTex( file, key )` opens the texture
  (size from the header) and its `.TET` (same name, last 3 characters replaced by `TET`), and takes
  the upper-case key's piece. `SetPoint{…}` follows SetPointData_ (USE_TEXTURE_SIZE, IS_RECT,
  ADD_SIZE, COLOR, SRC / DEST_BLEND, DRAW_COUNT) and SetAutoPointByTextureSize. LEFT_TOP / COLOR
  arrive as `D3DXVECTOR2(...)` / `D3DXCOLOR(...)` userdata. The result (`DialogData`) is plain JSON:
  the server sends it at `GET /api/dialog?scripts=a.lua,b.lua`.
- **Runtime:** `UIDialog` / `UIControl` / `UIPicture` cover what CX2GageUI calls: SetShow,
  SetOffsetPos, RemovePictureByIndex, SetSize / SetSizeX / SetSizeY( inverse ), SetString,
  uvOrgTexture + SetTextureUV, and SetFlicker. The flicker is ping-pong alpha from min to max
  over the time, ticked by the static's OnFrameMove.
- **Drawing:** `dialogQuads` is CKTDGUIStatic::OnFrameRender → UpdateVertex. Each shown picture
  with a point and a texture becomes one quad at (point + dialog pos + offset) × the resolution
  scale (1024 × 768 base), snapped to (int) − 0.5. Its colour is point × dialog × control colour,
  with the picture's blend, drawn DRAW_COUNT times. `UIRenderer` pushes the quads through
  ParticleRenderer's 24-byte pipeline (`prepareQuads`, z off) with `screenViewProj`.
  `WorldScene.ui` / `overUI` are FrontUIRender: the dialogs draw after the world, then the
  SetOverUI particles. Over-UI particles have their own renderers (`particleDrawEntries(…, true)`).
- **Gauge:** `MyGageUI.frameMove` is OnFrameMove on a `GageData` (`userGageData` from the user sim),
  stepped by StageNPCSim after the units.
  - UpdateGageForUV crops HP / MP / MP_ACTIVE by width and the soul (RAGE) by height from the
    bottom.
  - The 100 / 200 MP marks move when the max MP changes (W / maxMP · 100 − W / 3, W = 224).
  - Orb i shows while i < the hyper count. A newly shown orb spawns HyperBallTick (trigger 10)
    and HyperBallRing at its centre, over the UI.
  - Strings: the hyper time ("N秒", `#CFF0000` under 8 s, STR_ID_180 from the HK General.ess),
    "%d/%d" MP, and "Lv" / level / name.
  - InitStatusUI empties the MP bars; InitWakeOrb drops the Chung / Raven / Ara orbs.
- **劍之道:** the EL_BLUE / EL_RED statics follow UpdateUIElswordWSP. The changed flag starts
  true and is set by a state change. Centre shows the background and the gray icon; toward shows
  bar + normal icon; full shows bar + EL_EFFECT with Flicker(0.4, 1, 0.1) + the full icon, and
  plays elswrod_vitality / demolition_UI_01..03 at the full icon's centre (over UI, resolution
  converted). UIFrameMoveElswordWSP crops the bar (and the effect strip) to wsp / threshold.
- **Text:** the statics' strings go through the FreeType text path below (`client/uitext.ts` in
  the viewer, the snapshot's pixels in gpusnap). A string's FONT_INDEX is a UK font (USE_UK_FONT,
  default true); with USE_UK_FONT false it is a UI font mapped by MapUIFontToUKFont. Colours
  multiply by the dialog and control colours. FS_SHELL is an outline, SORT_FLAG is the alignment,
  and `#CRRGGBB` codes colour runs.
- **Preview:** the viewer shows the gauge in 副本 with the user unit (U hides the UI and the WSP
  particles). gpusnap takes `--gage` and prints the shown pictures, strings and created sequences.

### Skill slot bar (`engine/skillslotui.ts`)

REFORM_UI_SKILLSLOT: CX2UISkillTreeNew's DLG_GAME_SKILL_SLOT_NEW.lua dialog (CX2Game's
m_pDLGSkillSlot) and the code that edits it.

- **Slots:** `uidialog.ts` loads CKTDGUISlot (`CreateSlot`, SetItemTex / SetItemTex2,
  SetMouseOverTex, SetPoint, SetMouseOverPoint). The normal point's corners are fixed when SetPoint
  runs: LEFT_TOP + the "invisible" item's 1 × 1 size + ADD_SIZE 44, so the icons are 45 × 45. A
  slot draws its item over that point, then its additional pictures in key order. `addAtlasPiece`
  puts the textures code sets at run time into the dialog's atlas
  (`GET /api/dialog?…&pieces=FILE:KEY,…`; `skillSlotPieces` lists them).
- **Layout:** SetSkillUIType( true ) (type A, the option's default): the dialog at (0, 0), no slot
  guide, the hot keys from CX2KeyPad's defaults (A S D C / Q W E R), and no swap offsets. Slot B is
  not expanded: the LOCK pictures and the buy-guide button show, and SkillHotKeyEx is at alpha 0.5.
- **Icons:** CX2EquippedSkillSlotData::UpdateUI runs when the equipped ids / levels change. The
  item is the templet's `m_wstrIconTextureName` / `PieceName` (`skills.ts` iconTexture /
  iconPiece). With m_bShowSkillLevel, the "LV.n" piece of DLG_UI_Common_Texture_NewSkill_01.tga
  is drawn at 25 × 14, 30 px lower. A disabled B slot gets HQ_ImpossibleEqip.tga at alpha 0.3.
- **Cool time:** UpdateSkillCoolTime runs every frame:
  - Slot frames are at alpha 0.3, and 1 when the slot has a skill.
  - While a slot cools down: its black fade and ceil( left ).
  - While MP is short (`UserSim.actualMPConsume`, × 0.7 for a vigor skill in VIGOR): the fade
    alone.
  - When a fade clears (not right after a slot change): UI-major OutBox_Skill_Recharge01 / 02
    (latency 0.1) at the slot's centre, over the UI, and Skill_Refresh.ogg (logged).
- **劍之道 glow:** the gauge's `onWayOfSwordStateUpdated` is the end of UpdateUIElswordWSP's
  changed branch. StageNPCSim links it to `updateElswordSkillSlotEffect`, which is
  UpdateElswordSkillSlotEffect:
  - In VIGOR, vigor skills (m_iWOSType 2) show SKII_B_EFFECT.
  - In DESTRUCTION, destruction skills (1) show SKII_R_EFFECT.
  - Both use SetFlicker( 0.4, 1, 0.1 ).
  - The B statics are shown and then hidden again, because slot B is not enabled.
- **Preview:** the viewer draws the bar under the gauge's U toggle, and its keys / cool times go
  through `client/uitext.ts`. gpusnap `--gage` adds it and prints the icons, cool strings,
  fades, glows and recharges.

### FreeType text (`formats/ttf.ts`, `engine/freetypefont.ts`, `client/uitext.ts`)

The HK client is built with USE_FREE_TYPE + USE_FREE_TYPE_SUB_FONT: CKTDGFreeTypeFont renders
glyphs with FreeType into cache textures. This port does the same on the CPU so text looks the
same in the browser and in gpusnap.

- **Fonts:** CONFIG_HK_SERVICE.LUA installs DFT_P7.TTC ("DFPPOP1W7U-B5"; face 0 of the TTC, which
  has the CJK glyphs that DFT_P7U.TTF lacks) and msjhbd.ttf ("JhengHeiBold", the sub font used for
  characters the main face lacks). Its UK fonts at 600 weight are 0 → 13 px, 1 → 15, 2 → 17,
  3 → 23, 4 → 33 with a 1 px outline, and 6 → 13, 7 → 17 without; MapUIFontToUKFont maps UI font
  0 → 7 and 1 → 6 (`HK_UK_FONTS`, `HK_UI_FONT_TO_UK`).
- **`ttf.ts`:** a TrueType reader (TTC face 0, cmap 4 / 12, simple and composite glyf, hmtx) and a
  non-zero-winding scanline rasterizer with coverage antialiasing.
- **Cells:** FT_Set_Char_Size( size << 6 ) at 72 dpi, so px = size × the resolution scale (height /
  768). A cell is `cacheSize` = size + 2 + 2 × outline square: padding x = max( bearing x, 0 ),
  padding y = ascender − bearing y, the glyph offset by the outline. The outline glyph is
  FT_Bitmap_Embolden( outline << 7 ) (`emboldenBitmap`). Its width is max( advance + 2 × outline,
  the emboldened width ).
- **OutTextXY / OutTextMultiline:** the outline pass for every line, then the text pass. The pen
  advances by the cell width − 2 (− 1 without an outline). GetLeftPos centres on (int)( width / 2 )
  and right-aligns at −width + size. Lines are cacheSize − 1 apart. FS_NONE / FS_SHADOW make the
  outline transparent.
- **Viewer:** `client/uitext.ts` renders each line once into a cached sprite and draws the sprites
  on a 2D canvas over the WebGPU canvas, at the backing store's size.
- **gpusnap:** with `--gage`, the names and the dialogs' strings are blended into the read-back
  pixels.

### NPC small gauges and names (`engine/smallgage.ts`)

CX2SmallGageUI (CX2GameUnit::CreateGageUI) and CX2GUNPC::RenderName.

- **Who:** NCT_BASIC and NCT_THING_HOUSE NPCs. The script's INIT_COMPONENT SMALL_HP_BAR_YELLOW /
  _RED / _BLUE picks the HP texture by team (red with the user's team, the monsters' yellow).
  DRAW_SMALL_MP_BAR adds the MP bar (Small_HP_bar_Blue.TGA).
- **Visibility:** UpdateVisibilitySmallGageAndName runs every frame. The unit must be shown, alive
  and at alpha > 0.5; the user must exist; the unit must be within 1000 of the focus unit and not
  behind the camera. The gauge's alpha moves 400 / s toward 255 or 0.
- **DrawSmallGage:** the unit's position − 7 is projected, then offset x − 25, y + 28: a black
  50 × 7 back, then the HP texture at ( 48 × hp / max ) × 5. The MP bar is 5 px lower, and while
  the MP is full its alpha blinks down 0.03 a frame. Sizes scale with the resolution.
- **Names:** the state's SHOW_NAME (and the gauge's visibility), not dying, and the camera within
  4800. The name is projected at position − 80 and culled outside 0..1 depth, then drawn in UK
  font 2 (17 px), FS_SHELL, centred. InitNameColor colours it by the level difference: black over
  +8, red over +2, orange over −4, green over −10, gray below.
- **Order:** the gauges are screen quads drawn before the dialogs, and the names are drawn before
  the dialogs' strings. The viewer's U hides the names with the dialogs.

### Boss gauge (`engine/bossgage.ts`)

CX2BossGageUI over DLG_BossState_NEW.lua (SERV_BOSS_GAUGE_HP_LINES), one dialog per boss.

- **Created:** for stage NPCs with HAVE_BOSS_GAGE whose script's INIT_COMPONENT sets both
  BOSS_GAGE_FACE_TEX and BOSS_GAGE_FACE_TEX_PIECE (CX2GUNPC::InitComponent →
  CreateAndInsertBossGageUI). 222 of the 1847 NPC scripts set a face, all on DLG_BossState.tga.
  InitUI puts the dialog at (207, 100) (skill slot UI type A) and hides it. SetBossGageTexture
  sets Boss_State_Face's picture 0. `StageNPCSim.attachBossGages` takes a dialog factory: gpusnap
  loads the script, the viewer fetches `/api/dialog` with `bossGagePieces`.
- **Shown / hidden:** DamageReact shows the boss's gauge and hides the other bosses' on a damaging
  reaction (IsDamagedReaction: not NO_DAMAGE / SENSOR / REVENGE / REFLECT / THROW) without
  m_bNoDamage. The UI must be shown (the viewer's U). DyingStart hides every boss gauge.
- **OnFrameMove:** BOSS_GAUGE_HP_LINES splits the HP (`bossHpBar`).
  - The current line's colour counts down through _O, _YG, _G, _B, _PB, _V and wraps; the last line
    is the plain (yellow) BOSS_HP1 / BOSS_HP2.
  - Pictures 5 / 6 are cut to 557 × the line's part, and the 11 px left cap goes first.
  - The next colour fills pictures 3 / 4 while a line above the last is damaged.
  - PC_n.dds digits show the remaining lines, then the "x". `pLineX->pos.x =` only moves the
    picture's pos field, not the point that is drawn, so it is kept as such.
- **Preview:** the gauges draw after the user's gauge and the skill bar. gpusnap `--gage` logs each
  boss gauge, and `--bosshp f` starts the bosses at f × max HP with the gauge shown.

### Boss name intro (`engine/dungeonflow.ts` `showBossNameAtStart`)

CX2DungeonSubStage::ShowBossNameAtStart and CX2DungeonGame::ShowBossName: the 「DANGER」 banner
and the boss's name image that slide across the screen when a boss sub-stage starts.

- **Data:** the stage NPC data's SHOW_BOSS_NAME, SHOW_SUB_BOSS_NAME and SHOW_BOSS_NAME_DELAY_TIME
  (default −1; any other value forces SHOW_BOSS_NAME on) are in `DungeonNPC` / `StageUnit`.
  - The HK scripts have 271 SHOW_BOSS_NAME, 38 SHOW_SUB_BOSS_NAME and 3 delays (16 s, 33200–33202).
  - The NPC script's BOSS_NAME_TEX is read only for a HAVE_BOSS_GAGE NPC (CX2GUNPC::InitComponent).
    It becomes `FlowNPC.bossNameTexture`.
- **When:** the sub-stage's OnFrameMove calls it after the clear check, with its elapsed time. It runs
  once per sub-stage (m_bBossNameWasShown), after 0.01 s. Every NPC in the game list is checked:
  - SHOW_BOSS_NAME, past its delay: BOSS_DANGER + BOSS_DANGER_ADD, then BOSS_NAME with a texture.
  - else SHOW_SUB_BOSS_NAME: the danger pair alone. (A delayed boss that is also a sub-boss gets
    only this, since the flag is set at once.)
- **Particles:** all three are GameMinorParticle PT_2D_PLANE screen planes (layer 21,
  RESOLUTIONCONVERT, lifetime 4 s), created at (0, 0, 0).
  - The danger pair has emit rate 1000 and trigger count 1. HQ_DANGER.dds blinks between alpha
    0.2 and 1, flies in from the left, nearly stops at 0.2 s and leaves to the right at 3.5 s.
  - BOSS_NAME (NoAlphaImage.dds, 488 × 70) mirrors it from the right.
  - `SequenceInstance.changeTexForce` (ChangeTexForce) swaps every texture to BOSS_NAME_TEX.
- **Loading:** `BOSS_INTRO_PARTICLES` joins the stage's particle refs (server `/api/npceffects`,
  gpusnap). The scripts' BOSS_NAME_TEX files travel as `extraTextures`. `buildStageEffects` loads
  them into the texture table under upper-case keys.
- **Running:** `StageNPCSim` passes the flow a `bossIntro` hook. Without a flow, the one placed
  sub-stage counts as started at time 0. gpusnap logs `boss intro (ShowBossNameAtStart)`.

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
| Unit / NPC scripts | `CX2UnitManager` source | 55 unit templets, 1,847 NPCs (3 duplicate IDs rejected), 1,743 stats, 8 extra abilities, no script errors. 1,751 NPC scripts give an `INIT_MOTION`; 20 scripts are not shipped and 6 PvP bots have none. |
| World scripts | `CX2World` / `CKTDGLineMap` source | 539 / 550 WorldData entries open (11 scripts not shipped); 17,507 objects, 18,457 lines, no unbound engine calls; tool `LINE_NUM` = line index on every map (`test/engine/world.test.ts`) |
| Dungeon scripts | `CX2DungeonManager` / `CX2Dungeon` / stage / sub-stage source | 229 DungeonData entries, 229 / 229 dungeon scripts open; 1,190 stages, 2,018 sub-stages, 15,037 NPC_GROUP entries, no unbound calls. 14,943 NPCs land on their world's line map (56 start keys missing, 38 in two worlds whose scripts are not shipped) (`test/engine/dungeon.test.ts`) |
| Particle scripts | `CKTDGParticleSystem` / `CParticleEmitterTokenizer` source | All 27 system files compile with no error: 8,771 game major, 367 game minor, 1,200 UI major, 49 UI minor templets. 758 world particle objects in 83 worlds simulate with finite vertices; every texture they use exists. All 10,387 templets simulate 1 s with no exception and finite vertices / matrices (9,573 draw something); 20 meshes, 90 textures and 115 XETs they name are not in the shipped data (`test/formats/particle.test.ts`) |
| XMeshPlayer scripts | `CKTDGXMeshPlayer` / `CXMeshPlayerTokenizer` / `CXMeshInstance` source | All 6 files compile with no error (3,477 templets). With their real meshes, 3,431 instances are created (42 meshes are not shipped), and none throws or produces non-finite matrices during 10 s at 60 Hz. 2,858 end by themselves. The 694 that never draw are explained by the data: 393 have DRAWCOUNT 0, the others have no ANINAME or name an animation the mesh lacks (`test/formats/xmeshplayer.test.ts`) |
| Effect sets | `CX2EffectSet` / `KTDGCamera` source | UI 56 + game 2,969 sets load with no script error. Every set plays for 10 s on a stand-in unit: no exception and no non-finite camera values. 2,381 sets end by themselves. 15,376 effects are created; 219 fail on 153 templet names that are not in the shipped scripts (`test/engine/effectset.test.ts`) |
| Damage effects | `CX2DamageEffect` source | 3,240 templets load with no script error; every one names a main mesh. With damage effects on, all 3,025 sets play for 20 s at 60 Hz: no exception and no non-finite values. 1,279 sets contain damage effects, and 1,186 of them end by themselves. The sets create 2,138 damage effects; the engine creates 2,853 in total (715 children), plus 5,410 particles and 225 camera shakes. 60 creates fail, on 46 distinct resources (templets or meshes that are not shipped) (`test/engine/damageeffect.test.ts`) |
| NPC state machine | `CX2GUNPC` / `CX2GUNPCAI` / `CKTDGLineMap` source | Bee.lua parses (23 states, no missing table or unknown next state). In El_Forest_West_Stage3 it runs deterministically (MSVC rand() seed 1): START → WAIT → WALK → WAIT → ATTACK, then the 10 s random jump (JUMP_UP → JUMP_DOWN → LANDING), never below its line. Every (NPC, world) pair placed by the 229 dungeons (2,653 pairs, 666 scripts) runs 5 s at 60 Hz: no exception and no non-finite position or rotation. 27 states name a clip their model lacks (`test/engine/npc.test.ts`) |
| NPC Lua hooks | `CX2GUNPC` / `CX2Game` / lua_tinker source | The 2,653 pairs run 20 s at 60 Hz with their Lua hooks (about 1.37 M hook calls): 0 Lua errors, no exception, no non-finite value. 4 pairs leave the line map, the same ones as with the hooks off. In stage 10 of dungeon 32200, WilliamPporu_Hard attacks only with its condition functions (`test/engine/npclua.test.ts`) |
| NPC effects | `CX2EffectSet` / `CKTDGParticleSystem` / `CKTDGXMeshPlayer` / `CX2DamageEffect` Lua bindings | The 2,653 pairs run 20 s with hooks and effects: 355 effect sets (1,423 set effects; 3 entries name templets that are not shipped), 7,864 particle sequences, 204 mesh instances and 700 damage effects created, no exception, no non-finite particle, 0 Lua errors, no created name missing from the refs. Karuso_Battle_Master's MAGIC_ATTACK_C plays its sets and Lua damage effects deterministically (`test/engine/npceffects.test.ts`) |
| Hits / damage | `KTDXCollision` / `CX2DamageManager` / `CX2GUNPC` source | Bee and Elsword box radii match AddCollisionData; Bee's DAMAGE_DATA / INVINCIBLE parse; the stand-in combo matches Elsword_SwordMan.lua; the 14 impact particles exist in game major. In El_Forest_West_Stage3 a level-10 Bee (HP 5,354) lunges, hits the stand-in once (DOWN), takes SMALL_DAMAGE from the front, dies in BEE_DYING_LAND, fades and ends in GUSI_DIE. One stage per world (345 worlds, 5,685 units, 43 models without boxes) runs 15 s with Lua, effects and the auto-attacking stand-in: no exception, no non-finite value, 4,426 player hits, 73 NPC hits, 56 kills; 26 Lua errors from script bugs reached only when states are interrupted (a nil global `pDamageEffect` in Lizardman_Older_Black, a missing `MovePos`), one unshipped particle (WALLY_9TH_Spark) (`test/engine/npchit.test.ts`) |
| Skills | `CX2SkillTree` / `CX2GUUser::SpecialAttack` / `CX2GUElsword_SwordMan` / `CX2DamageEffect` source | 544 templets, power-rate tables 0–4, 1,393 tree entries, 52 classes' defaults, no script error; Elsword's skills 1000 / 1001 / 1200 / 1201 / 1204 / 1206 have the MP / cool times of the scripts. A S D C cast from WAIT and from COMBO_Z1 (SKILL_CANCEL_AFTER), spend MP, start the cool time and fail on cool time / MP / in the air; STOP_OTHER_UNIT, the code-played and EFFECT_SET_LIST_EX sets, KICK's force-down, FATAL_FURY's three impacts and mesh. A damage effect's attack boxes hit the other team on its HIT_GAP with the power-rate-scaled DAMAGE_DATA and give the owner HIT_ADD_MP; in El_Forest_West_Stage3 FLAME_GEYSER's pillar hits the Bees and returns MP (`test/engine/usersim.test.ts`, `test/engine/damageeffect.test.ts`) |
| Dungeon flow | `CX2DungeonGame` / `CX2DungeonStage` / `CX2DungeonSubStage` / `CX2Curtain` / `CKTDGLineMap` source | EnableLineSet with group rebuild; the open → start → clear → open → go next → start sequence with its line sets, GO effect, curtains (create, hit range and re-arm, break) and the condition delay; all seven clear conditions, the rate roll / fallback / STAGE_SECRET and ChangeLineTypeAfterStageClear. Elder Wally Castle Lab stage 2 walks its three sub-stages through line sets {0,1} → {1,2,3} → {3,4}. Altera Below Tunnel's trigger turns the GO arrow on at y ≥ 19,000 with no Lua error. The GO arrow's blink (on at 1.0–1.7 s, 2.0–2.7 s, …) is tested. gpusnap on 30040 stage 0 with `--flowkill 1` shows 「GO!!」 at (850, 300) at 2.1 s but not at 1.5 s, and with `--flownext 2.2` it is gone at 3.2 s. With instant kills, 162 dungeons' first stages play to their end; the other 67 have no clear condition (46), a portal to step on (6) or only trigger-made NPCs (15) (`test/engine/dungeonflow.test.ts`) |
| Damage numbers | `CKTDGPicChar` / `CX2Data::LoadPicChar*` / `CX2GUNPC` / `CX2GUUser::DamageReact` source | All five damage templets ship. The PC_ group opens 75 of its 93 codes (lower case through the case-insensitive KOM names). AT_LEFT / RIGHT / CENTER positions, dir.y = 0, width −1 = size.x, the red font's width 26, SetColor, gap-time drawing, and the hop / squash / fade over the 0.8 s lifetime match. The font sequences outlive their particles. In dungeon 32200 the bees' hits on Elsword and his combo hits on the bees draw their truncated damage above the heads (`test/engine/picchar.test.ts`, `npceffects.test.ts`) |
| Hit / crit rolls | `CX2AdditionalStatByBuff` / `CX2DamageManager` / `CX2GUNPC` / `CX2GUUser::DamageReact` / `KTDGCamera` source, SocketOptionForm.lua | socketFormula matches CalculateFinalCritical / Evade / AnitEvadePercent run on the client's Lua state at 18 sample points to 1e-6 (finalCriticalPercent(100, 10) = 0.043478). The basic stats, the update formulas, the miss / critical conditions, the multiplier rules and the NO_MISS / HP_PERCENT_UP bypasses are tested with forced table indices. A miss joins the hit list without DamageReact. A Bee's CRITICAL_RATE 2 hit does ×1.5. In dungeon 32200 at Lv10 with percent critical 1000 and evade 100000, Elsword's combo lands 7 crits in 9 s (red numbers, CRITICAL burst, Critical_Hit.wav, camera crash) and 1 of the bees' 5 hits misses (「閃啊」) (`test/engine/combatstat.test.ts`) |
| Player character | `CX2GUUser` / `CX2GUElsword_SwordMan` source, Item.kim | Elsword_SwordMan.lua: INIT_PHYSIC / unit size and the 58 tables parse with no missing table; every ANIM_NAME is a clip of Motion_Elsword_SwordMan.x. Input edges / holds / double presses; walk speed, dash at RUN_SPEED, standing jump (WAIT → JUMP_UP → DOWN → LANDING), landing on and dropping through a platform; tapped Z chains Z1..Z4 (held Z swings once), X1..X3, DASH_COMBO_Z1 / Z2, DASH_JUMP → DJ_Z1..Z3 → DASH_JUMP_LANDING; ATTACK_TIME runs DamageCheck with the state's DAMAGE_DATA; SMALL / BIG / DOWN (invincible) / FLY reactions with GetFinalDamage; death, fade and revive; equipment 1–7 match Item.kim (UT_SKIN / UT_ATTACH_ANIM on Dummy1_Rhand); boxes remapped from Motion_Elsword.x (Face / Upbody / Lowbody, Lfoot / Rfoot) and the sword's ATTACK_LINE posed at the right hand (`test/engine/usersim.test.ts`) |
| Skill slot bar | `CKTDGUISlot` / `CX2UISkillTreeNew` / `CX2Game::UpdateSkillCoolTime` / `UpdateElswordSkillSlotEffect` source | DLG_GAME_SKILL_SLOT_NEW.lua builds 23 controls (8 slots) with no script error. The icons and LV.1 pieces, the 45 × 45 slot boxes, the locked B row, the fades / ceil cool times / MP-short fades, the recharge effect and sound, and the vigor / destruction glow follow the source (`test/engine/skillslotui.test.ts`). gpusnap `--gage` shows the blue glow on D / C in vigor and the red glow on A / S in destruction |
| NPC small gauges / names | `CX2SmallGageUI` / `CX2GUNPC::RenderName` / `InitNameColor` / `CKTDGFreeTypeFont` source | 1847 NPC scripts read: SMALL_HP_BAR yellow 1403, blue 64, red 3; 107 draw the MP bar. The visibility rules, alpha fade, bar layout, MP blink, name bands and the FreeType cell / outline / pen metrics follow the source (`test/engine/smallgage.test.ts`). gpusnap `--gage` on dungeon 32200 shows the hit Bees' yellow bars and orange 「巨蜂」 names (Lv10 against Lv10) and the gauge's text in DFT_P7.TTC |
| Boss name intro | `CX2DungeonSubStage::ShowBossNameAtStart` / `CX2DungeonGame::ShowBossName` / `CKTDGParticleSystem::ChangeTexForce` source | The timing, the once-only flag, the sub-boss branch, the delay and the stage data counts are tested (`test/engine/bossintro.test.ts`). gpusnap on dungeon 30230 stage 4: at 0.02 s 瓦利７號's intro starts. At 1 s 「DANGER」 (red, blinking) and 「瓦利7號」 sit mid-screen. At 3.7 s they leave to the right and left. |
| Boss gauge | `CX2BossGageUI` / `CX2GageManager` / `CX2GUNPC::DamageReact` / `DyingStart` source | DLG_BossState_NEW.lua loads with no script error. The line colours (including the wrap past six), bar lengths, the bottom bar, the digits and the show / hide rules follow the source (`test/engine/bossgage.test.ts`). gpusnap on dungeon 30230 stage 4: the user's hits show 瓦利７號's single yellow line. On 30260 stage 3 with `--bosshp 0.62`, 寄生花厄泰拉西亞's four lines show _YG over _O at 267 px and x3 |
| Gauge UI | `CKTDGUIControl` / `CKTDGUIStatic` / `CX2MyGageUI` / `CX2ElswordMyGageUI` source | DLG_PVP_Game_My_State_NEW.lua + DLG_Elsword_WayOfSword.lua build 15 controls and 30 pictures over 6 textures with no script error, and the points and TET pieces match the scripts. HP / MP / soul crops, the MP guide marks, the orbs and their sparkles, the red hyper time, the 劍之道 state pictures / crop / flicker and the full-state particles follow the source (`test/engine/gageui.test.ts`) |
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
- **Damage numbers:** there is no heal / drain text.
- **Way of the Sword:** the rage's status cures and groggy time, the REVENGE / REFLECT exceptions
  beyond a normal react, the PvP game-mode const (1.5) and the "+3 · adv" MP term are not ported.
- **Combo counter:** the summon (owned NPC) path, PvP rate, the dungeon-result combo / score
  screens and the rank are not wired; NPCs keep counters but never show them.
- **Slash traces:** the textured trace (enchant / custom textures), DOUBLE_TIP and NPC traces
  (USE_SLASH_TRACE) are not ported.
- **Hit / crit rolls:**
  - Buffs, passives and class skills that change the six stats are not modelled (their factors
    stay neutral).
  - Not modelled: blind, the revenge / reflex-magic window, the SMA evade-up, the per-damage-type
    extra critical rate and double attacks (the other red-number source).
  - Sounds are logged, not played.
- **Lua VM:**
  - Source-text chunks are unsupported (the client ships none).
  - `xpcall` runs its handler after unwinding.
  - GC is not emulated, so GC-dependent key order is synthetic.
  - ITERN is treated as ITERC, and KCDATA throws.
  - `rawequal` is a stub and `rawlen` is missing.
  - There is no coroutine or io library.
- **Bindings:** 5 of about 125 global `def`s are recovered and 436 methods are stubs. `XUF_*`
  is not located yet.
- **Render:** 2D particles, slash traces, XET multi-texture
  stages 1 and 2 (`MOTION_MULTI_TEX_XET`, `MULTI_TEX_SPEED`) are not done. Placed NPCs do not run
  their state machine in the world view (the 副本 tab runs it). Worlds lack world layers (2D overlays), billboards, light flows, and lens
  flares: these are loaded but not drawn. No frustum culling.
- **Gauge UI:** buff icons, the boss / other units' gauges, party members, the party leader's
  party check, CrashMyStateGageUI's shake, the right-click menu and other classes' portraits /
  gauges are not ported. HyperBallTick's BlackHole / LookPoint are ignored.
- **Small gauges / names:** the buff icons on the gauge, other users' gauges (PvP MP bars, guild /
  title names), the boss name texture (BOSS_NAME_TEX, SHOW_BOSS_NAME's intro) and the font's bold / italic / underline flags are not
  ported. Text has no kerning (the client uses none either).
- **Skill slot bar:** slot B (the expansion item, SKILL_SLOT_UI_TYPE_B and the A / B swap), the
  mouse (drag, right-click, glow, guide descriptions), other classes' icon swaps and resource
  checks, the hyper skill's El essence check, and entangle / silence fades (the user sim has no
  such states) are not ported.
- **Player:** one class (Elsword sword man, basic equipment), the scripted skills (with their _HYPER versions); no
  climbing, push, guard; no other users / PvP.
- **Dungeon flow:** single player only (no party timers or handshakes). There are no boss names,
  ending speech, results or secret-stage choice. Trigger-created NPCs and the GO screen particles
  are missing.
- **Damage effects:** hits are checked against units only (not other damage effects, no
  reflect); no lock-on, black holes or follow-line.
- **Data managers:** Items, units, NPCs, worlds and dungeons are done. Skill and quest templets still load
  only as recorded stub calls. `MappingCharSoundChange.lua` and `CorrelateUnitClassTemplet.lua`
  are not implemented.
