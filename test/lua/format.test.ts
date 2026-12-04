/**
 * printf-style float formatting (string.format %e/%f/%g, tostring).
 * - glibc mode is checked against fixtures/format-glibc.tsv, produced by Python's correctly rounded
 *   formatter (identical to glibc: exact binary value, ties-to-even).
 * - MSVC 2010 mode (the shipped client's CRT) is checked against fixtures/format-msvc.tsv: ground truth
 *   from the client's own msvcr100.dll _snprintf, run under emulation by tools/msvcrt/emulate.py
 *   (cases from tools/msvcrt/gencases.py 6000 20100412). The digits come from $I10_OUTPUT's 80-bit
 *   approximation (see msvcfltout.ts), then _fptostr rounds the digit string half-up and pads with
 *   zeros past digit 17.
 */
import { afterEach, expect, test } from "bun:test";
import { crt, formatFloat, number2str } from "../../src/shared/lua/index.ts";

const saved = { ...crt };
afterEach(() => Object.assign(crt, saved));
const f = (fmt: string, x: number) => {
  const m = /^%(#?)\.(\d+)([efg])$/.exec(fmt)!;
  return formatFloat({ flags: m[1]!, width: 0, precision: Number(m[2]), conv: m[3]! }, x);
};

test("glibc mode matches correctly rounded oracle", async () => {
  crt.msvcExponent = false;
  crt.exactRounding = true;
  const text = await Bun.file(new URL("./fixtures/format-glibc.tsv", import.meta.url)).text();
  const f64 = new Float64Array(1), u64 = new BigUint64Array(f64.buffer);
  let n = 0;
  for (const line of text.split("\n")) {
    if (!line) continue;
    const [h, alt, prec, conv, want] = line.split("\t");
    u64[0] = BigInt("0x" + h);
    const got = formatFloat({ flags: alt!, width: 0, precision: Number(prec), conv: conv! }, f64[0]!);
    if (got !== want) expect(`${f64[0]} %${alt}.${prec}${conv} -> ${got}`).toBe(`-> ${want}`);
    n++;
  }
  expect(n).toBe(5000);
});

test("glibc mode ties", () => {
  crt.msvcExponent = false;
  crt.exactRounding = true;
  expect(f("%.0f", 2.5)).toBe("2");
  expect(f("%.0f", 0.5)).toBe("0");
  expect(f("%.2f", 0.125)).toBe("0.12");
  expect(number2str(123456789012345)).toBe("1.2345678901234e+14");
});

test("MSVC mode matches msvcr100.dll oracle", async () => {
  const text = await Bun.file(new URL("./fixtures/format-msvc.tsv", import.meta.url)).text();
  const f64 = new Float64Array(1), u64 = new BigUint64Array(f64.buffer);
  let n = 0;
  for (const line of text.split("\n")) {
    if (!line) continue;
    const [h, fmt, want] = line.split("\t");
    const m = /^%([-+ #0]*)(\d*)(?:\.(\d+))?([eEfgG])$/.exec(fmt!)!;
    u64[0] = BigInt("0x" + h);
    const spec = { flags: m[1]!, width: m[2] ? Number(m[2]) : 0, precision: m[3] === undefined ? -1 : Number(m[3]), conv: m[4]! };
    const got = formatFloat(spec, f64[0]!);
    if (got !== want) expect(`${f64[0]} ${fmt} -> ${got}`).toBe(`-> ${want}`);
    n++;
  }
  expect(n).toBe(6000);
});

test("MSVC 2010 mode (default)", () => {
  expect(crt.msvcExponent && !crt.exactRounding).toBe(true);
  expect(f("%.0f", 2.5)).toBe("3");
  expect(f("%.0f", 0.5)).toBe("1");
  expect(f("%.2f", 0.125)).toBe("0.13");
  expect(number2str(123456789012345)).toBe("1.2345678901235e+014");
  expect(number2str(1e15)).toBe("1e+015");
  expect(number2str(1e-5)).toBe("1e-005");
  // Digits beyond the 17th significant digit are zero-filled.
  expect(f("%.20f", 0.1)).toBe("0.10000000000000001000");
  expect(f("%.25e", 1 / 3)).toBe("3.3333333333333331000000000e-001");
  expect(f("%.3e", 0)).toBe("0.000e+000");
  expect(f("%.0e", 25)).toBe("3e+001");
  expect(f("%.3g", 0.0001234567)).toBe("0.000123");
  expect(f("%#.3g", 1)).toBe("1.00");
  expect(f("%.0f", 1e300).length).toBe(301);
  // $I10_OUTPUT works on an approximation: exact ties at the 18th digit usually round down.
  expect(f("%.17g", -434654370382165.875)).toBe("-434654370382165.87");
  expect(f("%.16e", -25590564578817.8125)).toBe("-2.5590564578817812e+013");
  // Zero with '#' gets `precision` digits after the point, and -0 keeps its sign.
  expect(f("%#.4g", 0)).toBe("0.0000");
  expect(f("%#.2g", -0)).toBe("-0.00");
});
