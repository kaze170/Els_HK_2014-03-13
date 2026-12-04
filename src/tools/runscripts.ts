/**
 * Smoke-run every compiled script on the client Lua state (after LoadLuaEnum), each in its own
 * KLuaManager-style environment, and summarise failures and the engine methods they call.
 *   bun src/tools/runscripts.ts [--match REGEX] [--context] [--json out.json]
 */
import { DirAssets } from "../node/assets.ts";
import { createClientLua } from "../shared/engine/startup.ts";

const args = process.argv.slice(2);
const opt = (k: string) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : undefined; };
const match = opt("--match") ? new RegExp(opt("--match")!, "i") : undefined;
const assets = new DirAssets();
const t0 = performance.now();
const { host } = createClientLua(assets, {}, args.includes("--context"));
console.log(`startup ${(performance.now() - t0).toFixed(0)} ms, errors: ${host.errors.length}`);
for (const e of host.errors) console.log("  " + e);
host.errors.length = 0;

const startupGlobals = host.vm.globals.clone();
const scripts = assets.names().filter((n) => /\.lua$/i.test(n) && (!match || match.test(n))).sort();
const byMsg = new Map<string, string[]>();
let ok = 0;
const t1 = performance.now();
// Dialog scripts run on the shared global table (CKTDGUIDialog::OpenScriptFile ->
// CKTDXApp::LoadLuaTinker), so they see the functions and controls earlier dialogs left there;
// failures are retried once after everything else has loaded to approximate that ordering.
// Other scripts get a fresh environment each (KLuaManager with bInNewEnv).
const run = (s: string) => (/^DLG_/i.test(s) ? host.loadLuaTinker(s) : host.loadManager(s) !== undefined);
const retry: string[] = [];
for (const s of scripts) {
  const before = host.errors.length;
  if (run(s)) ok++;
  else retry.push(s);
  host.errors.length = before;
}
for (const s of retry) {
  const before = host.errors.length;
  if (run(s)) ok++;
  for (const e of host.errors.slice(before)) {
    const msg = e.slice(e.indexOf(": ") + 2).replace(/lua_tinker::dobuffer\(\):\d+: /, "").slice(0, 120);
    (byMsg.get(msg) ?? byMsg.set(msg, []).get(msg)!).push(s);
  }
}
void startupGlobals;
console.log(`ran ${scripts.length} scripts in ${((performance.now() - t1) / 1000).toFixed(1)} s: ok ${ok}, failed ${scripts.length - ok}`);
for (const [m, fs] of [...byMsg].sort((a, b) => b[1].length - a[1].length).slice(0, 40)) {
  console.log(`${String(fs.length).padStart(5)}  ${m}   [${fs.slice(0, 3).join(", ")}${fs.length > 3 ? ", …" : ""}]`);
}
const callCount = new Map<string, number>();
for (const c of host.calls) callCount.set(`${c.cls}::${c.method}`, (callCount.get(`${c.cls}::${c.method}`) ?? 0) + 1);
console.log(`\nunimplemented engine calls: ${host.calls.length} (${callCount.size} distinct)`);
for (const [k, n] of [...callCount].sort((a, b) => b[1] - a[1]).slice(0, 60)) console.log(`${String(n).padStart(7)}  ${k}`);
if (opt("--json")) await Bun.write(opt("--json")!, JSON.stringify({ errors: Object.fromEntries(byMsg), calls: Object.fromEntries(callCount) }, null, 1));
