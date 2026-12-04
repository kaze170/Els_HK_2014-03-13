/**
 * Compare parseXFile against d3dx9_43.dll enumeration output (tools/d3dx/xoracle.py).
 *   python3 tools/d3dx/xoracle.py FILES... > /tmp/oracle.jsonl
 *   bun test/x/compare.ts /tmp/oracle.jsonl [assets/raw]
 * Streams the JSONL (sweep outputs reach GBs); accepts "data" (hex) or "sha1" (xoracle.py --hash)
 * and skips a truncated last line.
 */
import { createHash } from "node:crypto";
import { createReadStream, readFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { join } from "node:path";
import { lockImage, parseXFile, type XFile, type XNode } from "../../src/shared/formats/xfile.ts";

interface ONode { type: string; name: string; ref: boolean; size?: number; data?: string; sha1?: string; strings?: Record<string, string>; children?: ONode[]; error?: number }
interface ORes { file: string; hr?: number; objects?: ONode[]; fault?: string }

const [oraclePath, dir = "assets/raw"] = process.argv.slice(2);
let files = 0, same = 0;
const diffs = new Map<string, string[]>();
const note = (k: string, f: string) => (diffs.get(k) ?? diffs.set(k, []).get(k)!).push(f);

function cmpNode(x: XFile, a: XNode, o: ONode, path: string): string | undefined {
  if ("ref" in a) {
    if (!o.ref) return `${path}: reference vs object`;
    return a.ref === o.name ? undefined : `${path}: ref ${a.ref} != ${o.name}`;
  }
  if (o.ref) return `${path}: object vs reference`;
  const guid = x.templates.get(a.type)?.guid;
  if (guid !== o.type) return `${path}: type ${a.type}(${guid}) != ${o.type}`;
  if (a.name !== o.name) return `${path}: name ${a.name} != ${o.name}`;
  const img = lockImage(a, x.templates);
  if (o.sha1 !== undefined) {
    if (img.bytes.length !== o.size) return `${path}/${a.type}: size ${img.bytes.length} != ${o.size}`;
    if (createHash("sha1").update(img.bytes).digest("hex") !== o.sha1) return `${path}/${a.type}: data hash differs`;
  } else {
    const ob = Buffer.from(o.data ?? "", "hex");
    if (img.bytes.length !== ob.length) return `${path}/${a.type}: size ${img.bytes.length} != ${ob.length}`;
    for (let i = 0; i < ob.length; i++) {
      if (img.bytes[i] !== ob[i]) return `${path}/${a.type}: byte ${i} (${img.bytes[i]} != ${ob[i]})`;
    }
  }
  const kids = o.children ?? [];
  if (a.children.length !== kids.length) return `${path}/${a.type}: ${a.children.length} children != ${kids.length}`;
  for (let i = 0; i < kids.length; i++) {
    const r = cmpNode(x, a.children[i]!, kids[i]!, `${path}/${a.type}[${i}]`);
    if (r) return r;
  }
  return undefined;
}

let truncated = 0;
for await (const line of createInterface({ input: createReadStream(oraclePath!), crlfDelay: Infinity })) {
  if (!line) continue;
  let o: ORes;
  try { o = JSON.parse(line) as ORes; } catch { truncated++; continue; }
  files++;
  let x: XFile | undefined, err: string | undefined;
  try { x = parseXFile(new Uint8Array(readFileSync(join(dir, o.file)))); } catch (e) { err = String(e); }
  if (o.fault) { note(`oracle fault: ${o.fault.slice(0, 80)}`, o.file); continue; }
  if (o.hr !== 0) { if (err) same++; else note(`d3dx rejects (hr ${o.hr!.toString(16)}), we accept`, o.file); continue; }
  if (!x) { note(`we reject: ${err!.slice(0, 80)}`, o.file); continue; }
  const objs = o.objects ?? [];
  let r: string | undefined = x.objects.length !== objs.length ? `${x.objects.length} top objects != ${objs.length}` : undefined;
  for (let i = 0; !r && i < objs.length; i++) r = cmpNode(x, x.objects[i]!, objs[i]!, `[${i}]`);
  if (r) note(r.replace(/\d+/g, "#").slice(0, 100), `${o.file}: ${r}`);
  else same++;
}
console.log(`${files} files: ${same} identical${truncated ? ` (${truncated} unparsable lines skipped)` : ""}`);
for (const [k, fs] of [...diffs].sort((a, b) => b[1].length - a[1].length)) console.log(`${String(fs.length).padStart(6)}  ${k}\n          e.g. ${fs[0]}`);
