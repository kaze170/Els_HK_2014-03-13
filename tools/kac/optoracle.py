#!/usr/bin/env python3
"""
Ground truth for src/shared/formats/kacopt.ts: run the shipped x2.exe's own _OptimizeKeys
(0x32988610, the X2OPTIMIZE_ANIMATION_LOSSY_COMPRESSION key reducer called from
_ReadFromMemoryDeserializer at 0x3298a1f5) under Unicorn, with the real d3dx9_43.dll for
D3DXQuaternionNormalize/Multiply.

The UCRT math imports (api-ms-win-crt-math: ceil, _libm_sse2_sin_precise, _libm_sse2_sqrt_precise,
_CIatan2) are not shipped with the client, so they are stubbed: sin/sqrt/ceil in Python (double),
_CIatan2 as the x87 FPATAN instruction. Everything else is the client's machine code.

The two uninitialised `_IsEqualSign` accumulators live at fixed stack slots ([esp+0x48] and
[esp+0x8c] after the prologue); each request sets their initial values ("acc": [a48, a8c]).

  python3 tools/kac/optoracle.py < in.jsonl > out.jsonl
  in:  {"s": [[t,x,y,z]...], "t": [[t,x,y,z]...], "r": [[t,x,y,z,w]...], "acc": [0, 0], "tol": 0.001}
       (all numbers are u32 float bit patterns, except acc)
  out: {"s": [...], "t": [...], "r": [...]} in the same encoding
"""
import json
import math
import os
import struct
import sys

import pefile
from unicorn import UC_HOOK_CODE
from unicorn.x86_const import UC_X86_REG_ESP, UC_X86_REG_EIP, UC_X86_REG_XMM0

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "d3dx"))
import xoracle  # noqa: E402

xoracle.HEAP_SIZE = 0x08000000  # keep the emulated heap clear of x2.exe at 0x32830000
from xoracle import D3DXEmu, STACK_BASE, STACK_SIZE, EXIT_ADDR  # noqa: E402

X2 = os.path.join(os.path.dirname(__file__), "..", "..", "data", "x2.exe")
OPTIMIZE_KEYS = 0x32988610
IAT = {
    "D3DXQuaternionNormalize": 0x3348FB44,
    "D3DXQuaternionMultiply": 0x3348FB88,
    "ceil": 0x3348F890,
    "_libm_sse2_sin_precise": 0x3348F898,
    "_CIatan2": 0x3348F870,
    "_libm_sse2_sqrt_precise": 0x3348F874,
}
MATH_STUBS = 0x00400000  # page for the math stubs and a scratch double
TRAPS = 0x00410000  # one hlt per unbound import


def f2d(xmm):
    return struct.unpack("<d", struct.pack("<Q", xmm & 0xFFFFFFFFFFFFFFFF))[0]


def d2xmm(v):
    return struct.unpack("<Q", struct.pack("<d", v))[0]


class Oracle:
    def __init__(self):
        emu = D3DXEmu()
        emu.init_d3dx()
        self.emu = emu
        mu = emu.mu
        pe = pefile.PE(X2, fast_load=True)
        base, size = pe.OPTIONAL_HEADER.ImageBase, pe.OPTIONAL_HEADER.SizeOfImage
        mu.mem_map(base, (size + 0xFFF) & ~0xFFF)
        mu.mem_write(base, pe.get_memory_mapped_image()[:size])
        # CRT feature word read by the float->int64 helper at 0x33363ea0: bit 0x20 selects the
        # scalar path instead of AVX-512 (both truncate identically; Unicorn has no AVX-512).
        mu.mem_write(0x3362A958, struct.pack("<I", 0x20))
        # Bind every other import to msvcr100 where it exists (memmove etc.), else to a trap.
        pe.parse_data_directories([pefile.DIRECTORY_ENTRY["IMAGE_DIRECTORY_ENTRY_IMPORT"]])
        mu.mem_map(MATH_STUBS, 0x1000)
        trap = TRAPS
        mu.mem_map(TRAPS, 0x4000)
        mu.mem_write(TRAPS, b"\xF4" * 0x4000)  # hlt: emulation stops, run() names the import
        self.traps = {}
        for d in pe.DIRECTORY_ENTRY_IMPORT:
            for imp in d.imports:
                name = imp.name.decode() if imp.name else f"ord{imp.ordinal}"
                if name in emu.crt.exports:
                    target = emu.crt.exports[name]
                else:
                    target = trap + 4 * len(self.traps)
                    self.traps[target] = f"{d.dll.decode()}!{name}"
                mu.mem_write(imp.address, struct.pack("<I", target))
        scratch = MATH_STUBS + 0x800
        self.scratch = scratch
        stubs = {
            "ceil": MATH_STUBS + 0x00,     # [hook] ; fld qword [scratch] ; ret
            "sin": MATH_STUBS + 0x20,      # [hook: xmm0 = sin(xmm0)] ; ret
            "sqrt": MATH_STUBS + 0x40,     # [hook: xmm0 = sqrt(xmm0)] ; ret
            "atan2": MATH_STUBS + 0x60,    # fpatan ; ret   (atan2(st1, st0), pops one)
        }
        mu.mem_write(stubs["ceil"], b"\xDD\x05" + struct.pack("<I", scratch) + b"\xC3")
        mu.mem_write(stubs["sin"], b"\xC3")
        mu.mem_write(stubs["sqrt"], b"\xC3")
        mu.mem_write(stubs["atan2"], b"\xD9\xF3\xC3")
        for name, slot in IAT.items():
            target = {
                "D3DXQuaternionNormalize": emu.d3dx.exports["D3DXQuaternionNormalize"],
                "D3DXQuaternionMultiply": emu.d3dx.exports["D3DXQuaternionMultiply"],
                "ceil": stubs["ceil"],
                "_libm_sse2_sin_precise": stubs["sin"],
                "_CIatan2": stubs["atan2"],
                "_libm_sse2_sqrt_precise": stubs["sqrt"],
            }[name]
            mu.mem_write(slot, struct.pack("<I", target))

        def hook(mu, addr, size, ud):
            if addr == stubs["ceil"]:
                x = struct.unpack("<d", bytes(mu.mem_read(mu.reg_read(UC_X86_REG_ESP) + 4, 8)))[0]
                mu.mem_write(scratch, struct.pack("<d", float(math.ceil(x)) if math.isfinite(x) else x))
            elif addr == stubs["sin"]:
                mu.reg_write(UC_X86_REG_XMM0, d2xmm(math.sin(f2d(mu.reg_read(UC_X86_REG_XMM0)))))
            elif addr == stubs["sqrt"]:
                x = f2d(mu.reg_read(UC_X86_REG_XMM0))
                mu.reg_write(UC_X86_REG_XMM0, d2xmm(math.sqrt(x) if x >= 0 else float("nan")))

        mu.hook_add(UC_HOOK_CODE, hook, begin=MATH_STUBS, end=MATH_STUBS + 0x7F)
        self.mark = emu.heap_top

    def run(self, req):
        emu, mu = self.emu, self.emu.mu
        emu.reset_heap(self.mark)
        arrays = []
        ptrs = []
        for key, stride in (("s", 4), ("t", 4), ("r", 5)):
            keys = req[key]
            buf = emu.alloc(max(1, len(keys)) * stride * 4)
            mu.mem_write(buf, b"".join(struct.pack(f"<{stride}I", *k) for k in keys))
            p_start, p_end = emu.alloc(4), emu.alloc(4)
            mu.mem_write(p_start, struct.pack("<I", buf))
            mu.mem_write(p_end, struct.pack("<I", buf + len(keys) * stride * 4))
            arrays.append(stride)
            ptrs += [p_start, p_end]
        tol = struct.unpack("<I", struct.pack("<f", req.get("tol", 0.001)))[0]
        # Seed the uninitialised accumulator slots. emu.call() puts the return address at
        # esp0 = top - 0x1000 - len(frame); _OptimizeKeys: push ebp; and esp,-16; sub esp,0xe8;
        # push esi; push edi  ->  esp = align16(esp0 - 4) - 0xf0.
        esp0 = STACK_BASE + STACK_SIZE - 0x1000 - 4 * 8
        body = ((esp0 - 4) & ~0xF) - 0xF0
        mu.mem_write(STACK_BASE + STACK_SIZE - 0x2000, b"\0" * 0x1000)
        a48, a8c = req.get("acc", [0, 0])
        mu.mem_write(body + 0x48, struct.pack("<I", a48 & 0xFFFFFFFF))
        mu.mem_write(body + 0x8C, struct.pack("<I", a8c & 0xFFFFFFFF))
        try:
            emu.call(OPTIMIZE_KEYS, ptrs + [tol])
        except RuntimeError:
            eip = mu.reg_read(UC_X86_REG_EIP)
            if eip - 1 in self.traps or eip in self.traps:
                raise RuntimeError(f"x2.exe called unbound import {self.traps.get(eip - 1) or self.traps[eip]}")
            raise
        out = {}
        for (key, stride), (ps, pe_) in zip((("s", 4), ("t", 4), ("r", 5)), zip(ptrs[0::2], ptrs[1::2])):
            a, b = emu.rd(ps), emu.rd(pe_)
            n = (b - a) // (stride * 4)
            raw = bytes(mu.mem_read(a, n * stride * 4)) if n > 0 else b""
            out[key] = [list(struct.unpack_from(f"<{stride}I", raw, i * stride * 4)) for i in range(n)]
        return out


def main():
    o = Oracle()
    for line in sys.stdin:
        if line.strip():
            sys.stdout.write(json.dumps(o.run(json.loads(line))) + "\n")
            sys.stdout.flush()


if __name__ == "__main__":
    main()
