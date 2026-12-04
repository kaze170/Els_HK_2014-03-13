# Headless WebGPU

`src/node/gpu.ts` (used by `src/tools/gpusnap.ts` and `test/render/gpu.test.ts`) runs the WebGPU
renderer through Dawn (`webgpu` devDependency). Dawn needs a Vulkan loader + driver. On a machine
without a GPU, use SwiftShader — e.g. the build shipped inside the `@sparticuz/chromium` npm package:

```sh
mkdir -p /tmp/wg && cd /tmp/wg && npm i @sparticuz/chromium
node -e "require('@sparticuz/chromium').default.executablePath()"   # unpacks into /tmp
export VK_ICD_FILENAMES=/tmp/vk_swiftshader_icd.json LD_LIBRARY_PATH=/tmp
bun src/tools/gpusnap.ts Motion_Elsword_Buff_NPC.X --t 1.2 --out /tmp/a.png
```

Note: Dawn's binding destroys the native instance when the `GPU` object is garbage-collected, which
crashes in-flight work; `headlessDevice()` keeps it alive for the life of the process.

With the instance kept alive, Dawn runs under Bun directly (`bun run gpusnap NAME ...`, `bun test
test/render/gpu.test.ts`); the earlier "segfaults Bun" symptom was the same GC teardown.
`test/render/gpu.test.ts` skips itself when no adapter is found.

## Browser viewer

`bun run dev` serves `src/client` on `0.0.0.0:$PORT` (default 3000): search `.x`/`.y` meshes, pick a
main model (the skeleton + animation sets, usually `Motion_*.x`), add equipment meshes as parts
(bound by frame index, as in `CKTDGXSkinAnim::CopyModelFrameStructure`), switch clips and
XRenderer techniques. The state is kept in the URL hash, e.g.
`#m=Motion_Elsword_SwordMan.x&p=Mesh_Elsword_Cash_Upbody1000_Sorted.X&c=ComboZ1`.

Headless Chromium check (SwiftShader WebGPU): `@sparticuz/chromium` + `puppeteer-core`, with
`LD_LIBRARY_PATH` including the NSS libs from its `al2023.tar.br` and flags
`--enable-unsafe-webgpu --enable-features=Vulkan --use-vulkan=swiftshader --use-webgpu-adapter=swiftshader`.
