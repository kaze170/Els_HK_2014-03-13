/**
 * CKTDGPicChar (KTDXLIB/KTDGPicChar.cpp): text drawn as particles, one particle per character.
 *
 * A pic char owns one sequence instance of a UI-major particle templet (PicCharDamage, PicCharRed,
 * …: emit rate 0, so the instance lives on and only DrawText creates particles). Its m_TextureMap
 * is not the templet's TEXTURE events but one texture per character code —
 * LoadPicCharGroup(group) opens "<group><c>.dds" for c = 32..124, LoadPicCharGroup(group, list)
 * opens "<group><list[i]>.dds" keyed by list[i] — and each particle gets SetTextureID(char code).
 * A code whose file did not open has no texture entry, so its particle is not drawn (it still
 * advances the pen): "PC_" has no lower-case files of its own, but texture names are
 * case-insensitive in the KOMs, so 'i' finds PC_I.dds.
 *
 * DrawText(str, pos, dir, align, gap):
 *   - dir.y = 0 (not renormalized); the pen advances dir · width per character, where width is
 *     SetWidth's value or, when -1, the new particle's size.x;
 *   - AT_RIGHT starts at pos − dir · width · len, AT_CENTER at pos − dir · width · len / 2;
 *   - gap 0 creates every character now; gap > 0 creates the first now and queues the string
 *     (m_StrDataList): OnFrameMove creates the next one each time `gap` seconds accumulated.
 *   The positions faithfully follow the C++: character i is created at the pen position (the
 *   first one is SetPos'ed to the aligned start after creation).
 * DrawText(int) is _itow (decimal, truncated). SetColor overrides each new particle's colour.
 * Characters are bytes after ConvertWCHARToChar; only codes < MAX_PIC_CHAR_GROUP_NUM draw. Here
 * a non-ASCII UTF-16 unit counts as one undrawn cell (the client's multibyte bytes would be
 * signed-char codes without textures).
 *
 * CX2Data::LoadPicChar1..10 builds the game's instances (PIC_CHARS); CX2Game::OnFrameMove calls
 * OnFrameMove on the five damage fonts.
 */
import type { Vec3 } from "./linemap.ts";
import type { ParticleSystemId } from "./particles.ts";
import type { ParticleEngine, Particle, SequenceInstance } from "./particlesim.ts";

export const MAX_PIC_CHAR_GROUP_NUM = 200;

/** CKTDGPicChar::ALINE_TYPE */
export enum AlignType { AT_LEFT = 0, AT_RIGHT, AT_CENTER }

/** LoadPicCharGroup: texture file per character code. */
export function picCharGroupTextures(group: string, charList?: string): Map<number, string> {
  const m = new Map<number, string>();
  if (charList === undefined) {
    for (let c = 32; c < 125; c++) m.set(c, `${group}${String.fromCharCode(c)}.dds`);
  } else {
    for (const ch of charList) m.set(ch.charCodeAt(0) & 0xff, `${group}${ch}.dds`);
  }
  return m;
}

export type RGBA = [number, number, number, number];

/** One CX2Data pic char: its group (or the pic char whose textures it shares), templet, width, colour. */
export interface PicCharDef {
  group: string;
  charList?: string;
  sequence: string;
  /** SetWidth (-1: the particle's size.x) */
  width: number;
  /** SetColor */
  color?: RGBA;
}

export type PicCharId = "damage" | "red" | "blue" | "green" | "yellow" | "gameScore" | "techPoint" | "scoreBonus" | "comboBig" | "combo";

const DIGITS = "0123456789";
/** CX2Data::LoadPicChar1..10 (the copies share their source's textures: same group here). */
export const PIC_CHARS: Record<PicCharId, PicCharDef> = {
  damage: { group: "PC_", sequence: "PicCharDamage", width: 30 },
  red: { group: "PC_", sequence: "PicCharRed", width: 26 },
  blue: { group: "PC_", sequence: "PicCharBlue", width: 30 },
  green: { group: "PC_", sequence: "PicCharGreen", width: 30 },
  yellow: { group: "PC_", sequence: "PicCharYellow", width: 30 },
  gameScore: { group: "HQ_CPC_", charList: DIGITS, sequence: "GameScorePicChar", width: 11 },
  techPoint: { group: "HQ_CPC_", charList: DIGITS, sequence: "ScoreBonusPicChar", width: 11, color: [1, 0, 0, 1] },
  scoreBonus: { group: "HQ_CPC_", charList: DIGITS, sequence: "ScoreBonusPicChar", width: -1 },
  comboBig: { group: "HQ_Combo_", charList: DIGITS + ";", sequence: "ComboPicCharBig", width: -1 },
  combo: { group: "HQ_Combo_", charList: DIGITS + ";", sequence: "ComboPicChar", width: -1 },
};

/** the damage fonts CX2Game drives (GetPicChar / Red / Blue / Green / Yellow) */
export const DAMAGE_PIC_CHARS: readonly PicCharId[] = ["damage", "red", "blue", "green", "yellow"];
/** the fonts a stage drives: the damage fonts + CX2ComboManager's combo font (GetComboPicChar) */
export const GAME_PIC_CHARS: readonly PicCharId[] = [...DAMAGE_PIC_CHARS, "combo"];

/** the UI-major templets of `ids` (for resource bundles) */
export function picCharParticles(ids: readonly PicCharId[] = GAME_PIC_CHARS): { system: ParticleSystemId; sequence: string }[] {
  return [...new Set(ids.map((i) => PIC_CHARS[i].sequence))].map((sequence) => ({ system: "uiMajor" as const, sequence }));
}

/** every texture file `ids` may open (exists or not) */
export function picCharTextureNames(ids: readonly PicCharId[] = GAME_PIC_CHARS): string[] {
  const out = new Set<string>();
  for (const i of ids) for (const n of picCharGroupTextures(PIC_CHARS[i].group, PIC_CHARS[i].charList).values()) out.add(n);
  return [...out];
}

interface StrData { str: string; align: AlignType; pos: Vec3; dir: Vec3; nowIndex: number; nowRemain: number; maxRemain: number }

/** CKTDGPicChar over a ParticleEngine. */
export class PicChar {
  readonly seq: SequenceInstance | undefined;
  width: number;
  color: RGBA | undefined;
  private strData: StrData[] = [];
  /** drawn strings (newest last; capped) for HUDs and tests */
  readonly log: { text: string; pos: Vec3; time: number }[] = [];
  private time = 0;

  /**
   * `textures` maps character codes to texture files; `exists` filters them (OpenTexture
   * failing: no entry in m_TextureMap).
   */
  constructor(engine: ParticleEngine, system: ParticleSystemId, sequence: string, textures: Map<number, string>, o: { width?: number; color?: RGBA; exists?: (file: string) => boolean } = {}) {
    this.seq = engine.create(system, sequence, [0, 0, 0]);
    this.width = o.width ?? -1;
    this.color = o.color;
    if (this.seq) {
      this.seq.textures.clear();
      for (const [code, file] of textures) if (!o.exists || o.exists(file)) this.seq.textures.set(code, file);
    }
  }

  static fromDef(engine: ParticleEngine, def: PicCharDef, exists?: (file: string) => boolean): PicChar {
    return new PicChar(engine, "uiMajor", def.sequence, picCharGroupTextures(def.group, def.charList), { width: def.width, color: def.color, exists });
  }

  /** OnFrameMove: the queued (gap time) strings */
  onFrameMove(dt: number): void {
    this.time += dt;
    for (let i = 0; i < this.strData.length; i++) {
      const d = this.strData[i]!;
      if (d.str.length === d.nowIndex) { this.strData.splice(i, 1); i--; continue; }
      d.nowRemain += dt;
      if (d.nowRemain >= d.maxRemain) {
        this.drawCharAt(d.str, d.nowIndex, d.pos, d.dir);
        d.nowRemain = 0;
        d.nowIndex++;
      }
    }
  }

  /** Clear: the sequence's particles and the queued strings */
  clear(): void {
    this.seq?.clearAllParticle();
    this.strData.length = 0;
  }

  /** queued strings still drawing */
  get pending(): number { return this.strData.length; }

  /** DrawText( WCHAR* / int, pos, dirVec, alineType, fGapTime ) */
  drawText(text: string | number, pos: Vec3, dirVec: Vec3, align: AlignType = AlignType.AT_CENTER, gapTime = 0): void {
    const str = typeof text === "number" ? String(Math.trunc(text)) : text;
    if (!this.seq || this.seq.deleted || !str.length) return;
    this.log.push({ text: str, pos: [...pos], time: this.time });
    if (this.log.length > 64) this.log.shift();
    const dir: Vec3 = [dirVec[0], 0, dirVec[2]];
    let p: Vec3 = [...pos];
    const aligned = (w: number): Vec3 => {
      switch (align) {
        case AlignType.AT_RIGHT: return sub(p, scale(dir, w * str.length));
        case AlignType.AT_CENTER: return sub(p, scale(dir, (w * str.length) / 2));
        default: return p;
      }
    };
    if (gapTime === 0) {
      for (let i = 0; i < str.length; i++) {
        const ch = code(str, i);
        if (ch >= MAX_PIC_CHAR_GROUP_NUM) continue;
        const part = this.newParticle(p, ch);
        const w = this.width === -1 ? part.size[0] : this.width;
        if (i === 0) {
          p = aligned(w);
          part.pos = [...p];
        }
        p = add(p, scale(dir, w));
      }
    } else {
      const ch = code(str, 0);
      if (ch < MAX_PIC_CHAR_GROUP_NUM) {
        const part = this.newParticle(p, ch);
        const w = this.width === -1 ? part.size[0] : this.width;
        p = aligned(w);
        part.pos = [...p];
      }
      this.strData.push({ str, align, pos: p, dir, nowIndex: 1, nowRemain: 0, maxRemain: gapTime });
    }
  }

  /** DrawText( str, index, … ): character `index` at pos + dir · width · index */
  private drawCharAt(str: string, index: number, pos: Vec3, dir: Vec3): void {
    const ch = code(str, index);
    if (ch >= MAX_PIC_CHAR_GROUP_NUM || !this.seq) return;
    const part = this.newParticle(pos, ch);
    const w = this.width === -1 ? part.size[0] : this.width;
    part.pos = add(pos, scale(dir, w * index));
  }

  private newParticle(pos: Vec3, ch: number): Particle {
    const part = this.seq!.createNewParticle([...pos]);
    part.textureID = ch;
    if (this.color) part.color = [...this.color];
    return part;
  }
}

/** a character's code as the client's narrow string sees it (non-ASCII: an undrawn byte) */
function code(s: string, i: number): number {
  const c = s.charCodeAt(i);
  return c < 128 ? c : 128;
}

function add(a: Vec3, b: Vec3): Vec3 { return [a[0] + b[0], a[1] + b[1], a[2] + b[2]]; }
function sub(a: Vec3, b: Vec3): Vec3 { return [a[0] - b[0], a[1] - b[1], a[2] - b[2]]; }
function scale(a: Vec3, k: number): Vec3 { return [a[0] * k, a[1] * k, a[2] * k]; }

/** CX2Data's pic chars over one engine (those whose templets exist), driven like CX2Game. */
export class PicChars {
  readonly fonts = new Map<PicCharId, PicChar>();
  constructor(engine: ParticleEngine, ids: readonly PicCharId[] = GAME_PIC_CHARS, exists?: (file: string) => boolean) {
    for (const id of ids) {
      const def = PIC_CHARS[id];
      if (!engine.systems.systems.uiMajor.has(def.sequence)) continue;
      this.fonts.set(id, PicChar.fromDef(engine, def, exists));
    }
  }
  get(id: PicCharId): PicChar | undefined { return this.fonts.get(id); }
  draw(id: PicCharId, text: string | number, pos: Vec3, dir: Vec3, align = AlignType.AT_CENTER, gapTime = 0): void {
    this.fonts.get(id)?.drawText(text, pos, dir, align, gapTime);
  }
  /** CX2Game::OnFrameMove's PicChar OnFrameMove calls */
  onFrameMove(dt: number): void { for (const f of this.fonts.values()) f.onFrameMove(dt); }
}

/**
 * The number a damaged unit shows (CX2GUNPC / CX2GUUser::DamageReact): the final damage
 * truncated, red when the hit was critical or a double attack, the normal font otherwise;
 * nothing for 0 damage. NPC: Bip01_Head (or pos + 150) + 75; user: Bip01_Head + 70.
 */
export function damageNumber(damage: number, red: boolean): { font: PicCharId; text: number } | undefined {
  if (!(damage > 0)) return undefined;
  return { font: red ? "red" : "damage", text: Math.trunc(damage) };
}
