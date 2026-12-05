/**
 * The dialogs' strings (CKTDGUIStatic's UIStringData: the gauge's MP numbers, level and name, hyper
 * mode time; the skill slots' keys and cool times) as positioned spans over the canvas. The fonts
 * are the HK client's (CONFIG_HK_SERVICE.LUA: CreateNewUIUKFont "DFPPOP1W7U-B5" weight 600 with an
 * outline), loaded from DFT_P7U.TTF. A string's FONT_INDEX is a UK font (USE_UK_FONT, the default:
 * XUF_DODUM_11_NORMAL 13 px, _13_SEMIBOLD 15, _15_BOLD 17, _20_BOLD 23, HEADLINE_30 33, the mapped
 * 11 / 15 13 and 17) or, with USE_UK_FONT false, a UI font (MapUIFontToUKFont: 0 -> 17 px, 1 -> 13 px).
 * Colours multiply by the dialog's and the control's (CKTDGUIStatic::OnFrameRender).
 * FONT_STYLE: FS_SHADOW 1, FS_SHELL 2 (outline); SORT_FLAG: DT_LEFT 0, DT_CENTER 1, DT_RIGHT 2.
 * "#CRRGGBB" in a message switches the colour (CKTDGFontManager's colour codes).
 */
import type { DialogData, RGBA } from "../shared/engine/uidialog.ts";

const UK_FONT_SIZE: Record<number, number> = { 0: 13, 1: 15, 2: 17, 3: 23, 4: 33, 6: 13, 7: 17 };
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
const mul = (a: RGBA, b: RGBA, c: RGBA): RGBA => [a[0] * b[0] * c[0], a[1] * b[1] * c[1], a[2] * b[2] * c[2], a[3] * b[3] * c[3]];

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
          px: (((s.useUkFont ?? true) ? UK_FONT_SIZE[s.fontIndex] : UI_FONT_SIZE[s.fontIndex]) ?? 13) * sy, style: s.fontStyle,
          color: css(mul(s.color, d.color, c.color)), outline: css(mul(s.outlineColor, d.color, c.color)), msg: s.msg,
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
