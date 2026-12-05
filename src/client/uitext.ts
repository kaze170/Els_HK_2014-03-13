/**
 * The game's text over the canvas: the dialogs' strings (CKTDGUIStatic's UIStringData: the gauge's
 * MP numbers, level and name, hyper mode time; the skill slots' keys and cool times) and the NPC
 * names (CX2GUNPC::RenderName, engine/smallgage.ts), drawn by the client's own FreeType text
 * renderer on the CPU (engine/freetypefont.ts: CKTDGFreeTypeFont's glyph cells, outlines and pen
 * steps) — the HK fonts DFT_P7.TTC ("DFPPOP1W7U-B5") with msjhbd.ttf ("JhengHeiBold") for missing
 * characters, fetched from /asset/. Each line is rendered once into a cached sprite and drawn
 * onto a 2D canvas the size of the WebGPU canvas's backing store (the UI's resolution scale is
 * its height / 768). Names are drawn first (CX2Game's render loop runs before FrontUIRender).
 */
import { TrueTypeFont } from "../shared/formats/ttf.ts";
import { HK_MAIN_FONT_FILE, HK_SUB_FONT_FILE, renderTextLine, textRunLines, UKFontSet, type TextRun } from "../shared/engine/freetypefont.ts";

let faces: TrueTypeFont[] | undefined;
let loading = false;
let fonts: UKFontSet | undefined;
let fontsHeight = 0;
const sprites = new Map<string, HTMLCanvasElement | OffscreenCanvas>();

function loadFonts(): void {
  if (loading) return;
  loading = true;
  const get = (n: string) => fetch(`/asset/${n}`).then((r) => (r.ok ? r.arrayBuffer() : undefined)).then((b) => (b ? new TrueTypeFont(new Uint8Array(b)) : undefined));
  // the main face first (it covers the UI's text); the sub face when it arrives
  get(HK_MAIN_FONT_FILE).then((main) => {
    if (!main) return;
    faces = [main];
    fonts = undefined;
    return get(HK_SUB_FONT_FILE).then((sub) => { if (sub) { faces = [main, sub]; fonts = undefined; sprites.clear(); } });
  }).catch((e) => console.warn("UI font unavailable", e));
}

function sprite(key: string, make: () => { width: number; height: number; data: Uint8Array }): HTMLCanvasElement | OffscreenCanvas {
  let s = sprites.get(key);
  if (s) { sprites.delete(key); sprites.set(key, s); return s; }
  const img = make();
  s = typeof OffscreenCanvas !== "undefined" ? new OffscreenCanvas(img.width, img.height) : Object.assign(document.createElement("canvas"), { width: img.width, height: img.height });
  const c = s.getContext("2d") as CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;
  c.putImageData(new ImageData(new Uint8ClampedArray(img.data), img.width, img.height), 0, 0);
  sprites.set(key, s);
  if (sprites.size > 400) sprites.delete(sprites.keys().next().value!);
  return s;
}

let lastKey = "";

/** draw `runs` (screen pixels of a `width` x `height` target) on `canvas`, resized to match */
export function drawTextRunsOnCanvas(canvas: HTMLCanvasElement, runs: readonly TextRun[], width: number, height: number): void {
  if (canvas.width !== width || canvas.height !== height) { canvas.width = width; canvas.height = height; lastKey = ""; }
  if (runs.length) loadFonts();
  if (faces && (!fonts || fontsHeight !== height)) { fonts = new UKFontSet(faces, height / 768); fontsHeight = height; sprites.clear(); lastKey = ""; }
  const key = fonts ? JSON.stringify(runs) : "";
  if (key === lastKey) return;
  lastKey = key;
  const ctx = canvas.getContext("2d")!;
  ctx.clearRect(0, 0, width, height);
  if (!fonts) return;
  for (const r of runs) {
    const f = fonts.font(r.fontIndex);
    if (!f) continue;
    for (const l of textRunLines(r, f)) {
      if (!l.text) continue;
      const s = sprite(`${r.fontIndex}|${r.color}|${r.outline}|${l.text}`, () => renderTextLine(f, l.text, r.color, r.outline));
      ctx.drawImage(s, l.left, l.top);
    }
  }
}
