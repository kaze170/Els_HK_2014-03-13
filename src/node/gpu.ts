/**
 * Headless WebGPU (Dawn via the `webgpu` package) for tools and tests.
 * Needs a Vulkan driver; on machines without a GPU point VK_ICD_FILENAMES at a SwiftShader ICD
 * (see tools/gpu/README.md). Returns undefined when no adapter is available.
 */
export async function headlessDevice(features: GPUFeatureName[] = ["texture-compression-bc"]): Promise<GPUDevice | undefined> {
  let mod: { create: (o: string[]) => GPU; globals: object };
  try {
    mod = (await import("webgpu")) as never;
  } catch {
    return undefined;
  }
  Object.assign(globalThis, mod.globals);
  // Dawn's node binding tears down the native instance when the GPU object is collected, which
  // crashes in-flight work (SwiftShader asserts / segfaults) — keep it alive for the process.
  const gpu = (keepAlive.gpu ??= mod.create([]));
  const adapter = await gpu.requestAdapter();
  if (!adapter) return undefined;
  keepAlive.adapters.push(adapter);
  return adapter.requestDevice({ requiredFeatures: features.filter((f) => adapter.features.has(f)) });
}

const keepAlive: { gpu?: GPU; adapters: GPUAdapter[] } = { adapters: [] };

/** Render into an offscreen RGBA8 target and read the pixels back. */
export async function renderOffscreen(device: GPUDevice, width: number, height: number, format: GPUTextureFormat, record: (pass: GPURenderPassEncoder) => void, clear: GPUColor = { r: 40 / 255, g: 44 / 255, b: 52 / 255, a: 1 }): Promise<Uint8Array> {
  const color = device.createTexture({ size: [width, height], format, usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC });
  const depth = device.createTexture({ size: [width, height], format: "depth24plus", usage: GPUTextureUsage.RENDER_ATTACHMENT });
  const enc = device.createCommandEncoder();
  const pass = enc.beginRenderPass({
    colorAttachments: [{ view: color.createView(), loadOp: "clear", storeOp: "store", clearValue: clear }],
    depthStencilAttachment: { view: depth.createView(), depthLoadOp: "clear", depthStoreOp: "store", depthClearValue: 1 },
  });
  record(pass);
  pass.end();
  const bpr = Math.ceil((width * 4) / 256) * 256;
  const read = device.createBuffer({ size: bpr * height, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
  enc.copyTextureToBuffer({ texture: color }, { buffer: read, bytesPerRow: bpr }, [width, height]);
  device.queue.submit([enc.finish()]);
  await read.mapAsync(GPUMapMode.READ);
  const src = new Uint8Array(read.getMappedRange());
  const out = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) out.set(src.subarray(y * bpr, y * bpr + width * 4), y * width * 4);
  read.unmap();
  read.destroy(); color.destroy(); depth.destroy();
  return out;
}
