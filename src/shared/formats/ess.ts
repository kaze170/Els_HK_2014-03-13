/**
 * General.ess / Script.ess: the client's string table (CKTDXStringTable::LoadStringTable).
 *
 * UTF-16LE with a BOM; one entry per line, "index\tstring\r\n", every UTF-16 unit of the line
 * XORed with 16 except the line terminator. The loader reads with fgetws (binary mode, 2048-unit
 * buffer, so a line longer than 2047 units is split into several reads), cuts at the first
 * "\r\n", XORs, and keeps the text after the first tab only if the index equals the running
 * line number; otherwise the slot is empty. Literal "\n" sequences become CRLF.
 * GET_STRING(id) returns "" for ids outside the table.
 */
const MAX_LINE = 2048;

function wtoi(s: string): number {
  const m = /^[ \t\n\v\f\r]*([+-]?)(\d*)/.exec(s)!;
  let v = 0;
  for (const c of m[2]!) v = (v * 10 + (c.charCodeAt(0) - 48)) | 0; // MSVC wcstol-free _wtoi wraps
  return m[1] === "-" ? -v | 0 : v;
}

export function parseStringTable(bytes: Uint8Array): string[] {
  const units = new Uint16Array(bytes.buffer, bytes.byteOffset, bytes.byteLength >> 1);
  const out: string[] = [];
  let p = units.length > 0 ? 1 : 0; // fseek(fp, 2, SEEK_CUR): skip the BOM unconditionally
  while (p < units.length) {
    // fgetws: up to MAX_LINE-1 units, stopping after '\n'
    const start = p;
    while (p < units.length && p - start < MAX_LINE - 1) if (units[p++] === 0x0a) break;
    let line = String.fromCharCode(...units.subarray(start, p));
    const nul = line.indexOf("\0");
    if (nul >= 0) line = line.slice(0, nul); // std::wstring(const wchar_t*) stops at NUL
    const crlf = line.indexOf("\r\n");
    if (crlf >= 0) line = line.slice(0, crlf);
    let x = "";
    for (let i = 0; i < line.length; i++) x += String.fromCharCode(line.charCodeAt(i) ^ 16);
    const tab = x.indexOf("\t");
    let content = "";
    if (wtoi(tab >= 0 ? x.slice(0, tab) : x) === out.length && tab >= 0 && tab + 1 < x.length) content = x.slice(tab + 1);
    out.push(content.split("\\n").join("\r\n"));
  }
  return out;
}

export class StringTable {
  constructor(readonly strings: string[]) {}
  static parse(bytes: Uint8Array): StringTable {
    return new StringTable(parseStringTable(bytes));
  }
  /** CKTDXStringTable::GetGeneralString */
  get(id: number): string {
    return id >= 0 && id < this.strings.length ? this.strings[id]! : "";
  }
}
