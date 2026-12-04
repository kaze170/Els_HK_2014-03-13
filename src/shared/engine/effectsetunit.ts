/**
 * Preview helpers: which character an effect set belongs to and which of its motion clips it was
 * made for. The client plays sets from hard-coded states (CX2GUElsword::..._EventProcess etc.),
 * so there is no table; this guesses from the set name's class / job abbreviations
 * ("Effectset_SA_AV_ICE_STORM" -> Aisha, "EffectSet_ELSWORD_MEGA_SLASH" -> Elsword) and then looks for
 * a clip whose name contains the rest ("MEGA_SLASH" -> "SP1a_MegaSlash").
 */

/** UNIT_CLASS enum family (UC_<FAMILY>_...) by name token: class names and job abbreviations */
const FAMILY_TOKENS: Record<string, string[]> = {
  ELSWORD: ["ELSWORD", "ES", "ESK", "EMK", "ETK", "ELK", "ERS", "EIS", "EL"],
  LIRE: ["RENA", "LIRE", "LE", "LCR", "LSR", "LWS", "LGA", "LNW", "RNW", "LTR"],
  ARME: ["AISHA", "ARME", "AV", "AHM", "ADM", "ABM", "AEM", "AVP", "ADW"],
  RAVEN: ["RAVEN", "RF", "RST", "ROT", "RBM", "RRF", "RVC", "RWT"],
  EVE: ["EVE", "EN", "EEG", "EAT", "ENS", "EEP", "EBS"],
  CHUNG: ["CHUNG", "CSI", "CIC", "CFG", "CSG", "CHG", "CIP", "CDC", "CTT"],
  ARA: ["ARA", "AN", "ALH", "ALD", "ASD", "AYR"],
  ELESIS: ["ELESIS", "SSK", "SPK", "SGM", "SBH"],
  ADD: ["ADD", "APT", "ALP"],
};
const TOKEN_FAMILY = new Map<string, string>();
for (const [f, ts] of Object.entries(FAMILY_TOKENS)) for (const t of ts) TOKEN_FAMILY.set(t, f);

/** Leading tokens that classify a skill rather than name it. */
const SKILL_PREFIX = new Set(["SA", "SI", "A", "P", "B", "EFFECT", "SP", "COMBO"]);

/** Words that say what the effect is, not which motion: a run made only of these never matches. */
const GENERIC = new Set(["DAMAGE", "ATTACK", "FINISH", "START", "END", "MEMO", "PROJECTILE", "PROJECTICLE", "EFFECT", "SMALL", "BIG", "SHOT", "HYPER", "HIT", "WAIT", "LANDING", "READY", "LOOP"]);

function tokens(setName: string): string[] {
  return setName.replace(/^effectset_?/i, "").split(/[_\s]+/).filter(Boolean);
}

/** The UNIT_CLASS family (e.g. "ELSWORD") a set name points at, if any. */
export function effectSetFamily(setName: string): string | undefined {
  for (const t of tokens(setName)) {
    const f = TOKEN_FAMILY.get(t.toUpperCase());
    if (f) return f;
  }
  return undefined;
}

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, "");

/**
 * The clip a set most likely accompanies: the longest run of the name's skill words (after the
 * class token) contained in a clip name, at least 5 letters; ties go to the shortest clip name
 * (the base motion over _Ready / _End variants). `score` is the matched run's letter count.
 */
export function scoreEffectSetClip(setName: string, clips: string[]): { clip: string; score: number } | undefined {
  let ts = tokens(setName);
  const fi = ts.findIndex((t) => TOKEN_FAMILY.has(t.toUpperCase()));
  if (fi >= 0) ts = ts.slice(fi + 1);
  while (ts.length && SKILL_PREFIX.has(ts[0]!.toUpperCase())) ts = ts.slice(1);
  const nclips = clips.map((c) => ({ c, n: norm(c) }));
  let best: { clip: string; score: number; n: number } | undefined;
  for (let len = ts.length; len >= 1; len--) {
    for (let start = 0; start + len <= ts.length; start++) {
      const run = ts.slice(start, start + len);
      if (run.every((t) => GENERIC.has(t.toUpperCase()) || /^(FX|EFFECT)?\d*$/i.test(t))) continue;
      const key = norm(run.join(""));
      if (key.length < 5 || (best && key.length <= best.score)) continue;
      const hit = nclips.filter((x) => x.n.includes(key)).sort((a, b) => a.n.length - b.n.length || a.c.localeCompare(b.c))[0];
      if (hit) best = { clip: hit.c, score: key.length, n: hit.n.length };
    }
  }
  return best && { clip: best.clip, score: best.score };
}

export function matchEffectSetClip(setName: string, clips: string[]): string | undefined {
  return scoreEffectSetClip(setName, clips)?.clip;
}

/** The best (motion file, clip) over a family's motion files; earlier files win ties. */
export function pickEffectSetMotion(setName: string, motions: { file: string; clips: string[] }[]): { file: string; clip?: string } | undefined {
  let best: { file: string; clip: string; score: number } | undefined;
  for (const m of motions) {
    const s = scoreEffectSetClip(setName, m.clips);
    if (s && (!best || s.score > best.score)) best = { file: m.file, clip: s.clip, score: s.score };
  }
  return best ? { file: best.file, clip: best.clip } : motions[0] && { file: motions[0].file };
}

/** UNIT_CLASS enum names of a family's classes come as UC_<FAMILY>_<JOB>. */
export function classFamily(unitClassEnum: string): string | undefined {
  const m = /^UC_([A-Z]+)_/.exec(unitClassEnum);
  return m?.[1];
}
