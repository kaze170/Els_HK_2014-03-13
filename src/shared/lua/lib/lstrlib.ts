/**
 * Lua 5.1 pattern matching engine (lstrlib.c match machinery as used by LuaJIT 2.0 lib_string.c),
 * operating on byte strings. Character classes follow the "C" locale.
 */
import { LuaError } from "../types.ts";

export const L_ESC = 0x25; // '%'
const SPECIALS = "^$*+?.([%-";
const MAXCCALLS = 200;
const CAP_UNFINISHED = -1;
const CAP_POSITION = -2;
const LUA_MAXCAPTURES = 32;

export interface MatchState {
  src: string;
  pat: string;
  level: number;
  capStart: number[];
  capLen: number[];
  depth: number;
}

function isalpha(c: number) { return (c >= 65 && c <= 90) || (c >= 97 && c <= 122); }
function isdigit(c: number) { return c >= 48 && c <= 57; }
function islower(c: number) { return c >= 97 && c <= 122; }
function isupper(c: number) { return c >= 65 && c <= 90; }
function isspace(c: number) { return c === 32 || (c >= 9 && c <= 13); }
function iscntrl(c: number) { return c < 32 || c === 127; }
function ispunct(c: number) { return (c >= 33 && c <= 47) || (c >= 58 && c <= 64) || (c >= 91 && c <= 96) || (c >= 123 && c <= 126); }
function isalnum(c: number) { return isalpha(c) || isdigit(c); }
function isxdigit(c: number) { return isdigit(c) || (c >= 97 && c <= 102) || (c >= 65 && c <= 70); }

export function hasPatternSpecials(p: string): boolean {
  for (let i = 0; i < p.length; i++) if (SPECIALS.includes(p[i])) return true;
  return false;
}

export function newMatchState(src: string, pat: string): MatchState {
  return { src, pat, level: 0, capStart: new Array(LUA_MAXCAPTURES), capLen: new Array(LUA_MAXCAPTURES), depth: 0 };
}

function checkCapture(ms: MatchState, l: number): number {
  l -= 0x31; // '1'
  if (l < 0 || l >= ms.level || ms.capLen[l] === CAP_UNFINISHED) throw new LuaError("invalid capture index");
  return l;
}

function captureToClose(ms: MatchState): number {
  let level = ms.level;
  for (level--; level >= 0; level--) if (ms.capLen[level] === CAP_UNFINISHED) return level;
  throw new LuaError("invalid pattern capture");
}

function classEnd(ms: MatchState, p: number): number {
  const pat = ms.pat;
  const c = pat.charCodeAt(p++);
  if (c === L_ESC) {
    if (p >= pat.length) throw new LuaError("malformed pattern (ends with '%')");
    return p + 1;
  }
  if (c === 0x5b /* [ */) {
    if (pat.charCodeAt(p) === 0x5e /* ^ */) p++;
    do {
      if (p >= pat.length) throw new LuaError("malformed pattern (missing ']')");
      const cc = pat.charCodeAt(p++);
      if (cc === L_ESC && p < pat.length) p++;
    } while (pat.charCodeAt(p) !== 0x5d /* ] */);
    return p + 1;
  }
  return p;
}

function singleClass(c: number, cl: number): boolean {
  let res: boolean;
  switch (cl | 0x20) {
    case 0x61: res = isalpha(c); break; // a
    case 0x63: res = iscntrl(c); break; // c
    case 0x64: res = isdigit(c); break; // d
    case 0x6c: res = islower(c); break; // l
    case 0x70: res = ispunct(c); break; // p
    case 0x73: res = isspace(c); break; // s
    case 0x75: res = isupper(c); break; // u
    case 0x77: res = isalnum(c); break; // w
    case 0x78: res = isxdigit(c); break; // x
    case 0x7a: res = c === 0; break; // z
    default: return cl === c;
  }
  return isupper(cl) ? !res : res;
}

function matchBracketClass(ms: MatchState, c: number, p: number, ec: number): boolean {
  const pat = ms.pat;
  let sig = true;
  if (pat.charCodeAt(p + 1) === 0x5e) {
    sig = false;
    p++;
  }
  while (++p < ec) {
    const pc = pat.charCodeAt(p);
    if (pc === L_ESC) {
      p++;
      if (singleClass(c, pat.charCodeAt(p))) return sig;
    } else if (pat.charCodeAt(p + 1) === 0x2d /* - */ && p + 2 < ec) {
      p += 2;
      if (pc <= c && c <= pat.charCodeAt(p)) return sig;
    } else if (pc === c) return sig;
  }
  return !sig;
}

function singleMatch(ms: MatchState, s: number, p: number, ep: number): boolean {
  if (s >= ms.src.length) return false;
  const c = ms.src.charCodeAt(s);
  const pc = ms.pat.charCodeAt(p);
  switch (pc) {
    case 0x2e: return true; // .
    case L_ESC: return singleClass(c, ms.pat.charCodeAt(p + 1));
    case 0x5b: return matchBracketClass(ms, c, p, ep - 1);
    default: return pc === c;
  }
}

function matchBalance(ms: MatchState, s: number, p: number): number {
  if (p + 1 >= ms.pat.length) throw new LuaError("unbalanced pattern");
  const src = ms.src;
  if (s >= src.length || src.charCodeAt(s) !== ms.pat.charCodeAt(p)) return -1;
  const b = ms.pat.charCodeAt(p), e = ms.pat.charCodeAt(p + 1);
  let cont = 1;
  while (++s < src.length) {
    const c = src.charCodeAt(s);
    if (c === e) {
      if (--cont === 0) return s + 1;
    } else if (c === b) cont++;
  }
  return -1;
}

function maxExpand(ms: MatchState, s: number, p: number, ep: number): number {
  let i = 0;
  while (singleMatch(ms, s + i, p, ep)) i++;
  while (i >= 0) {
    const res = doMatch(ms, s + i, ep + 1);
    if (res !== -1) return res;
    i--;
  }
  return -1;
}

function minExpand(ms: MatchState, s: number, p: number, ep: number): number {
  for (;;) {
    const res = doMatch(ms, s, ep + 1);
    if (res !== -1) return res;
    if (singleMatch(ms, s, p, ep)) s++;
    else return -1;
  }
}

function startCapture(ms: MatchState, s: number, p: number, what: number): number {
  const level = ms.level;
  if (level >= LUA_MAXCAPTURES) throw new LuaError("too many captures");
  ms.capStart[level] = s;
  ms.capLen[level] = what;
  ms.level = level + 1;
  const res = doMatch(ms, s, p);
  if (res === -1) ms.level--;
  return res;
}

function endCapture(ms: MatchState, s: number, p: number): number {
  const l = captureToClose(ms);
  ms.capLen[l] = s - ms.capStart[l];
  const res = doMatch(ms, s, p);
  if (res === -1) ms.capLen[l] = CAP_UNFINISHED;
  return res;
}

function matchCapture(ms: MatchState, s: number, l: number): number {
  l = checkCapture(ms, l);
  const len = ms.capLen[l];
  const cap = ms.src.substr(ms.capStart[l], len);
  if (ms.src.length - s >= len && ms.src.substr(s, len) === cap) return s + len;
  return -1;
}

/** Returns the end index of the match starting at s, or -1. */
export function doMatch(ms: MatchState, s: number, p: number): number {
  if (++ms.depth > MAXCCALLS) throw new LuaError("pattern too complex");
  try {
    const pat = ms.pat;
    for (;;) {
      if (p >= pat.length) return s;
      const pc = pat.charCodeAt(p);
      switch (pc) {
        case 0x28: // (
          if (pat.charCodeAt(p + 1) === 0x29) return startCapture(ms, s, p + 2, CAP_POSITION);
          return startCapture(ms, s, p + 1, CAP_UNFINISHED);
        case 0x29: // )
          return endCapture(ms, s, p + 1);
        case L_ESC: {
          const nc = pat.charCodeAt(p + 1);
          if (nc === 0x62 /* b */) {
            s = matchBalance(ms, s, p + 2);
            if (s !== -1) { p += 4; continue; }
            return -1;
          }
          if (nc === 0x66 /* f */) {
            p += 2;
            if (pat.charCodeAt(p) !== 0x5b) throw new LuaError("missing '[' after '%f' in pattern");
            const ep = classEnd(ms, p);
            const prev = s === 0 ? 0 : ms.src.charCodeAt(s - 1);
            const cur = s < ms.src.length ? ms.src.charCodeAt(s) : 0;
            if (!matchBracketClass(ms, prev, p, ep - 1) && matchBracketClass(ms, cur, p, ep - 1)) { p = ep; continue; }
            return -1;
          }
          if (isdigit(nc)) {
            s = matchCapture(ms, s, nc);
            if (s !== -1) { p += 2; continue; }
            return -1;
          }
          break; // default
        }
        case 0x24: // $
          if (p + 1 === pat.length) return s === ms.src.length ? s : -1;
          break;
      }
      // default
      const ep = classEnd(ms, p);
      const m = singleMatch(ms, s, p, ep);
      const q = pat.charCodeAt(ep);
      switch (q) {
        case 0x3f: { // ?
          if (m) {
            const res = doMatch(ms, s + 1, ep + 1);
            if (res !== -1) return res;
          }
          p = ep + 1;
          continue;
        }
        case 0x2a: return maxExpand(ms, s, p, ep); // *
        case 0x2b: return m ? maxExpand(ms, s + 1, p, ep) : -1; // +
        case 0x2d: return minExpand(ms, s, p, ep); // -
        default:
          if (!m) return -1;
          s++;
          p = ep;
          continue;
      }
    }
  } finally {
    ms.depth--;
  }
}

/** Capture i as a Lua value (string or position number). */
export function getCapture(ms: MatchState, i: number, s: number, e: number): string | number {
  if (i >= ms.level) {
    if (i === 0) return ms.src.slice(s, e);
    throw new LuaError("invalid capture index");
  }
  const l = ms.capLen[i];
  if (l === CAP_UNFINISHED) throw new LuaError("unfinished capture");
  if (l === CAP_POSITION) return ms.capStart[i] + 1;
  return ms.src.substr(ms.capStart[i], l);
}

export function pushCaptures(ms: MatchState, s: number, e: number, wholeIfNone: boolean): (string | number)[] {
  const n = ms.level === 0 && wholeIfNone ? 1 : ms.level;
  const out: (string | number)[] = new Array(n);
  for (let i = 0; i < n; i++) out[i] = getCapture(ms, i, s, e);
  return out;
}
