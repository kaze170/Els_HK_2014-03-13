/**
 * The dialogs' strings (CKTDGUIStatic's UIStringData: the gauge's MP numbers, level and name, hyper
 * mode time) as positioned spans over the canvas. The fonts are the HK client's
 * (CONFIG_HK_SERVICE.LUA: CreateNewUIUKFont "DFPPOP1W7U-B5" weight 600 with an outline;
 * MapUIFontToUKFont maps UI font 0 to the 17 px and 1 to the 13 px one), loaded from DFT_P7U.TTF.
 * FONT_STYLE: FS_SHADOW 1, FS_SHELL 2 (outline); SORT_FLAG: DT_LEFT 0, DT_CENTER 1, DT_RIGHT 2.
 * "#CRRGGBB" in a message switches the colour (CKTDGFontManager's colour codes).
 */
import type { DialogData, RGBA } from "../shared/engine/uidialog.ts";

const UI_FONT_SIZE: Record<number, number> = { 0: 17, 1: 13 };
const FONT_FAMILY = "DFPPOP1W7U-B5";
let fontRequested = false;

function loadFont(): void {
  if (fontRequested || typeof FontFace === "undefined") return;
  fontRequested = true;
  fetch("/asset/DFT_P7U.TTF").then((r) => (r.ok ? r.arrayBuffer() : undefined)).then(async (b) => {
    if (!b) return;
    const f = new FontFace(FONT_FAMILY, b, { weight: "100 900" });
    await f.load();
    document.fonts.add(f);
  }).catch((e) => console.warn("UI font unavailable", e));
}

const css = (c: RGBA) => `rgba(${Math.round(c[0] * 255)},${Math.round(c[1] * 255)},${Math.round(c[2] * 255)},${c[3]})`;

/** "#CFF0000abc" → [["#FF0000", "abc"]] (text before a code keeps the string's colour) */
function colourRuns(msg: string, base: string): [string, string][] {
  const out: [string, string][] = [];
  const re = /#C([0-9A-Fa-f]{6})/g;
  let last = 0, colour = base, m: RegExpExecArray | null;
  while ((m = re.exec(msg))) {
    if (m.index > last) out.push([colour, msg.slice(last, m.index)]);
    colour = `#${m[1]}`;
    last = m.index + m[0].length;
  }
  if (last < msg.length) out.push([colour, msg.slice(last)]);
  return out;
}

let lastKey = "";

/** rebuild `el`'s spans when the shown strings change */
export function drawDialogStrings(el: HTMLElement, dialogs: DialogData[], size: readonly [number, number]): void {
  const sx = size[0] / 1024, sy = size[1] / 768;
  const items: { x: number; y: number; sort: number; px: number; style: number; color: string; outline: string; msg: string }[] = [];
  for (const d of dialogs) {
    if (!d.show) continue;
    for (const c of d.controls) {
      if (!c.show) continue;
      for (const s of c.strings) {
        if (!s.msg) continue;
        items.push({
          x: (s.pos.x + d.pos.x + c.offsetPos.x) * sx, y: (s.pos.y + d.pos.y + c.offsetPos.y) * sy, sort: s.sortFlag,
          px: (UI_FONT_SIZE[s.fontIndex] ?? 13) * sy, style: s.fontStyle, color: css(s.color), outline: css(s.outlineColor), msg: s.msg,
        });
      }
    }
  }
  const key = JSON.stringify(items);
  if (key === lastKey) return;
  lastKey = key;
  if (items.length) loadFont();
  el.replaceChildren(...items.map((it) => {
    const span = document.createElement("span");
    span.style.left = `${it.x}px`;
    span.style.top = `${it.y}px`;
    span.style.fontSize = `${it.px}px`;
    span.style.fontWeight = "600";
    if (it.sort === 1) span.style.transform = "translateX(-50%)";
    else if (it.sort === 2) span.style.transform = "translateX(-100%)";
    const o = it.outline;
    if (it.style === 2) span.style.textShadow = `-1px 0 ${o}, 1px 0 ${o}, 0 -1px ${o}, 0 1px ${o}, -1px -1px ${o}, 1px 1px ${o}, -1px 1px ${o}, 1px -1px ${o}`;
    else if (it.style === 1) span.style.textShadow = `1px 1px ${o}`;
    for (const [colour, text] of colourRuns(it.msg, it.color)) {
      const r = document.createElement("span");
      r.style.position = "static";
      r.style.color = colour;
      r.textContent = text;
      span.append(r);
    }
    return span;
  }));
}
