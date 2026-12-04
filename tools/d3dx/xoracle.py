#!/usr/bin/env python3
"""
Ground truth for the .x parser: run the client's own d3dx9_43.dll (with msvcr100.dll standing in
for msvcrt.dll) under Unicorn and enumerate files through ID3DXFile, exactly the API that
D3DXLoadMeshHierarchyFromXInMemory uses internally.

  python3 tools/d3dx/xoracle.py [--hash] [--list PATHS.txt] [FILE...] > out.jsonl

--hash replaces "data" with "sha1" (hex SHA-1 of the Lock() image) — full sweeps otherwise produce
~80 KB of JSON per mesh. --list reads newline-separated paths (safe for names containing spaces).

For each input file one JSON line:
  {"file": name, "hr": HRESULT of CreateEnumObject, "objects": [node...]}
  node = {"type": guid, "name": str, "ref": bool, "size": n, "data": hex,
          "children": [node...]}
`data` is the ID3DXFileData::Lock() image (template layout, no padding, STRING members inline and
NUL-terminated).

The three template sets D3DX registers itself (D3DRM_XTEMPLATES, XSKINEXP_TEMPLATES,
XEXTENSIONS_TEMPLATES) are taken from the DLL image and registered first.
"""
import hashlib
import json
import os
import struct
import sys

import pefile
from unicorn import Uc, UC_ARCH_X86, UC_MODE_32, UC_HOOK_CODE, UcError
from unicorn.x86_const import UC_X86_REG_EAX, UC_X86_REG_ESP, UC_X86_REG_EIP

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "msvcrt"))
import emulate  # noqa: E402  (KERNEL32 stubs, segments, calling helpers)
from emulate import STACK_BASE, STACK_SIZE, STUB_BASE, TEB_BASE, PEB_BASE, GDT_BASE, SCRATCH, EXIT_ADDR  # noqa: E402

DATA = os.path.join(os.path.dirname(__file__), "..", "..", "data")
HEAP_BASE, HEAP_SIZE = 0x20000000, 0x30000000
D3DRM_XTEMPLATES = (0x1C9D78, 3278)        # file offsets in d3dx9_43.dll
XEXTENSIONS_TEMPLATES = 0x1468
XSKINEXP_TEMPLATES = 0x1AC8
STRING_TYPES = {
    "a42790e1-7810-11cf-8f52-0040333594a3",  # TextureFilename
    "6f0d123b-bad2-4167-a0d0-80224f25fabb",  # SkinWeights
    "d55b097e-bdb6-4c52-b03d-6051c89d0e42",  # EffectString
    "3014b9a0-62f5-478c-9b86-e4ac9f4e418b",  # EffectParamFloats
    "1dbc4c88-94c1-46ee-9076-2c28818c9481",  # EffectParamString
    "e13963bc-ae51-4c5d-b00f-cfa3a9d97ce5",  # EffectParamDWord
    "e331f7e4-0559-4cc2-8e99-1cec1657928f",  # EffectInstance
}


class Module:
    def __init__(self, path):
        self.pe = pefile.PE(path)
        self.base = self.pe.OPTIONAL_HEADER.ImageBase
        self.size = (self.pe.OPTIONAL_HEADER.SizeOfImage + 0xFFF) & ~0xFFF
        self.exports = {e.name.decode(): self.base + e.address
                        for e in self.pe.DIRECTORY_ENTRY_EXPORT.symbols if e.name}


class D3DXEmu(emulate.Emu):
    def __init__(self):  # noqa: super().__init__ is single-module; set up the same state here
        self.crt = Module(os.path.join(DATA, "msvcr100.dll"))
        self.d3dx = Module(os.path.join(DATA, "d3dx9_43.dll"))
        self.pe = self.crt.pe
        self.base = self.crt.base
        mu = Uc(UC_ARCH_X86, UC_MODE_32)
        self.mu = mu
        for m in (self.crt, self.d3dx):
            mu.mem_map(m.base, m.size)
            mu.mem_write(m.base, m.pe.get_memory_mapped_image()[: m.size])
        for b, s in [(STACK_BASE, STACK_SIZE), (HEAP_BASE, HEAP_SIZE), (STUB_BASE, 0x10000),
                     (TEB_BASE, 0x1000), (PEB_BASE, 0x1000), (GDT_BASE, 0x1000), (SCRATCH, 0x10000)]:
            mu.mem_map(b, s)
        self.heap_top = HEAP_BASE
        self.sizes, self.cls, self.free = {}, {}, {}
        self.tls, self.fls, self.next_tls, self.last_error = {}, {}, 1, 0
        self.exports = self.crt.exports
        self.stubs, self.proc_stubs = {}, {}
        i = 0
        for m in (self.crt, self.d3dx):
            for d in m.pe.DIRECTORY_ENTRY_IMPORT:
                dll = d.dll.decode().lower()
                for imp in d.imports:
                    name = imp.name.decode() if imp.name else f"ord{imp.ordinal}"
                    if dll == "msvcrt.dll" and name in self.crt.exports:
                        target = self.crt.exports[name]   # bind msvcrt -> msvcr100
                    else:
                        target = STUB_BASE + i * 4
                        mu.mem_write(target, b"\xC3\x90\x90\x90")
                        self.stubs[target] = name
                        i += 1
                    mu.mem_write(imp.address, struct.pack("<I", target))
        self.setup_segments()
        mu.mem_write(EXIT_ADDR, b"\xF4")
        mu.hook_add(UC_HOOK_CODE, self.on_stub, begin=STUB_BASE, end=STUB_BASE + 0xFFFF)

    # Heap: power-of-two size classes with free lists (a pure bump allocator runs out on the
    # largest meshes, whose token buffers are grown by repeated realloc).
    @staticmethod
    def _cls(n):
        c = 16
        while c < n:
            c <<= 1
        return c

    def alloc(self, n, zero=True):
        c = self._cls(max(n, 1))
        fl = self.free.get(c)
        if fl:
            a = fl.pop()
        else:
            a = self.heap_top
            self.heap_top += c
            if self.heap_top > HEAP_BASE + HEAP_SIZE:
                raise RuntimeError("emulated heap exhausted")
        self.cls[a] = c
        if zero:
            self.mu.mem_write(a, b"\0" * min(n, c))
        return a

    def release(self, a):
        c = self.cls.pop(a, None)
        if c is not None:
            self.sizes.pop(a, None)
            self.free.setdefault(c, []).append(a)

    def reset_heap(self, mark):
        self.heap_top = mark
        self.sizes = {a: n for a, n in self.sizes.items() if a < mark}
        self.cls = {a: c for a, c in self.cls.items() if a < mark}
        self.free = {c: [a for a in l if a < mark] for c, l in self.free.items()}

    def k_HeapAlloc(self):
        n = self.arg(2); a = self.alloc(max(n, 1), True); self.sizes[a] = n; self.ret(a, 3)
    def k_HeapFree(self):
        self.release(self.arg(2)); self.ret(1, 3)
    def k_HeapSize(self): self.ret(self.sizes.get(self.arg(2), 0), 3)
    def k_HeapReAlloc(self):
        old, n = self.arg(2), self.arg(3)
        if old and old in self.cls and n <= self.cls[old]:
            self.sizes[old] = n
            return self.ret(old, 4)
        a = self.alloc(max(n, 1), True)
        if old:
            self.mu.mem_write(a, bytes(self.mu.mem_read(old, min(n, self.sizes.get(old, 0)))))
            self.release(old)
        self.sizes[a] = n
        self.ret(a, 4)

    # -- extra imports used by d3dx9 ------------------------------------------------------------
    def k_GetModuleHandleA(self):
        n = self.arg(0)
        name = self.cstr(n).lower() if n else ""
        self.ret(self.d3dx.base if not n or "d3dx9" in name else 0x7C800000 if "kernel32" in name else 0, 1)

    def k_GetModuleHandleW(self):
        n = self.arg(0)
        name = self.cstr(n, True).lower() if n else ""
        self.ret(self.crt.base if "msvcr" in name else 0x7C800000 if "kernel32" in name else 0, 1)

    def k_DisableThreadLibraryCalls(self): self.ret(1, 1)
    def k_LoadLibraryA(self): self.ret(0, 1)
    def k_GlobalMemoryStatus(self):
        p = self.arg(0); self.mu.mem_write(p, struct.pack("<8I", 32, 50, 1 << 30, 1 << 29, 1 << 30, 1 << 29, 1 << 31, 1 << 30)); self.ret(0, 1)
    def k_IsBadReadPtr(self): self.ret(0, 2)
    def k_IsBadWritePtr(self): self.ret(0, 2)
    def k_IsBadCodePtr(self): self.ret(0, 1)
    def k_CreateMutexA(self): self.ret(0x200, 3)
    def k_ReleaseMutex(self): self.ret(1, 1)
    def k_RegOpenKeyA(self): self.ret(2, 3)  # ERROR_FILE_NOT_FOUND
    def k_RegQueryValueExA(self): self.ret(2, 6)
    def k_RegCloseKey(self): self.ret(0, 1)
    def k_GetVersion(self): self.ret(0x0A280105, 0)
    def k_LocalFree(self): self.ret(0, 1)
    def k_FormatMessageA(self): self.ret(0, 7)

    def k_CompareStringA(self):
        flags, s1, n1, s2, n2 = self.arg(1), self.arg(2), self.arg(3), self.arg(4), self.arg(5)
        a = self.cstr(s1) if n1 == 0xFFFFFFFF else bytes(self.mu.mem_read(s1, n1)).decode("latin-1")
        b = self.cstr(s2) if n2 == 0xFFFFFFFF else bytes(self.mu.mem_read(s2, n2)).decode("latin-1")
        if flags & 1:  # NORM_IGNORECASE
            a, b = a.lower(), b.lower()
        self.ret(1 if a < b else 3 if a > b else 2, 6)

    def call(self, addr, args, cdecl=True):
        # No instruction budget (large meshes need hundreds of millions); verify we returned.
        mu = self.mu
        esp = STACK_BASE + STACK_SIZE - 0x1000
        frame = struct.pack("<I", EXIT_ADDR) + b"".join(struct.pack("<I", a & 0xFFFFFFFF) for a in args)
        esp -= len(frame)
        mu.mem_write(esp, frame)
        mu.reg_write(UC_X86_REG_ESP, esp)
        try:
            mu.emu_start(addr, EXIT_ADDR)
        except UcError as e:
            raise RuntimeError(f"emulation fault {e} at eip={mu.reg_read(UC_X86_REG_EIP):#x}")
        if mu.reg_read(UC_X86_REG_EIP) != EXIT_ADDR:
            raise RuntimeError(f"emulation stopped at eip={mu.reg_read(UC_X86_REG_EIP):#x}")
        return mu.reg_read(UC_X86_REG_EAX)

    # -- COM helpers ----------------------------------------------------------------------------
    def vcall(self, obj, index, *args):
        vt = self.rd(obj)
        fn = self.rd(vt + 4 * index)
        return self.call(fn, [obj, *args])

    def out_ptr(self):
        p = self.alloc(16)
        return p

    def guid(self, a):
        d1, d2, d3 = struct.unpack("<IHH", self.mu.mem_read(a, 8))
        d4 = bytes(self.mu.mem_read(a + 8, 8)).hex()
        return f"{d1:08x}-{d2:04x}-{d3:04x}-{d4[:4]}-{d4[4:]}"

    def init_d3dx(self):
        self.init()  # msvcr100 DllMain
        r = self.call(self.d3dx.base + self.d3dx.pe.OPTIONAL_HEADER.AddressOfEntryPoint, [self.d3dx.base, 1, 0])
        if r != 1:
            raise RuntimeError(f"d3dx9 DllMain failed ({r})")
        pp = self.out_ptr()
        hr = self.call(self.d3dx.exports["D3DXFileCreate"], [pp])
        if hr != 0:
            raise RuntimeError(f"D3DXFileCreate failed {hr:#x}")
        self.file = self.rd(pp)
        img = open(os.path.join(DATA, "d3dx9_43.dll"), "rb").read()
        blobs = [img[D3DRM_XTEMPLATES[0]: D3DRM_XTEMPLATES[0] + D3DRM_XTEMPLATES[1]]]
        for off in (XSKINEXP_TEMPLATES, XEXTENSIONS_TEMPLATES):
            blobs.append(img[off: img.index(b"\0", off)])
        for blob in blobs:
            a = self.alloc(len(blob) + 1)
            self.mu.mem_write(a, blob)
            hr = self.vcall(self.file, 5, a, len(blob))  # RegisterTemplates
            if hr != 0:
                raise RuntimeError(f"RegisterTemplates failed {hr:#x}")
        self.heap_mark = self.heap_top

    def strings_in(self, data, base_ok):
        out = {}
        for off in range(0, len(data) - 3):
            v = struct.unpack_from("<I", data, off)[0]
            if HEAP_BASE <= v < self.heap_top or base_ok(v):
                try:
                    s = self.cstr(v)
                except UcError:
                    continue
                if len(s) < 4096:
                    out[str(off)] = s
        return out

    def node(self, d, depth=0):
        mu = self.mu
        sz = self.out_ptr()
        mu.mem_write(sz, struct.pack("<I", 0))
        self.vcall(d, 4, 0, sz)  # GetName(NULL, &size)
        n = self.rd(sz)
        name = ""
        if n:
            buf = self.alloc(n + 1)
            self.vcall(d, 4, buf, sz)
            name = self.cstr(buf)
        g = self.out_ptr()
        self.vcall(d, 8, g)  # GetType
        isref = self.vcall(d, 9) & 0xFF
        rec = {"type": self.guid(g), "name": name, "ref": bool(isref)}
        if not isref:
            ps, pp = self.out_ptr(), self.out_ptr()
            hr = self.vcall(d, 6, ps, pp)  # Lock
            if hr == 0:
                size, ptr = self.rd(ps), self.rd(pp)
                data = bytes(mu.mem_read(ptr, size)) if size else b""
                rec["size"] = size
                if HASH:
                    rec["sha1"] = hashlib.sha1(data).hexdigest()
                else:
                    rec["data"] = data.hex()
                self.vcall(d, 7)  # Unlock
            else:
                rec["lockHr"] = hr
            cn = self.out_ptr()
            self.vcall(d, 10, cn)
            kids = []
            for i in range(self.rd(cn)):
                cp = self.out_ptr()
                hr = self.vcall(d, 11, i, cp)
                if hr != 0:
                    kids.append({"error": hr})
                    continue
                c = self.rd(cp)
                kids.append(self.node(c, depth + 1))
                self.vcall(c, 2)  # Release
            rec["children"] = kids
        return rec

    def enumerate(self, blob):
        self.reset_heap(self.heap_mark)
        src = self.alloc(len(blob) + 16)
        self.mu.mem_write(src, blob)
        lm = self.alloc(16)
        self.mu.mem_write(lm, struct.pack("<II", src, len(blob)))  # D3DXF_FILELOADMEMORY
        pe = self.out_ptr()
        hr = self.vcall(self.file, 3, lm, 3, pe)  # CreateEnumObject(..., D3DXF_FILELOAD_FROMMEMORY = 3)
        res = {"hr": hr & 0xFFFFFFFF}
        if hr != 0:
            return res
        en = self.rd(pe)
        cn = self.out_ptr()
        hr = self.vcall(en, 4, cn)
        objs = []
        for i in range(self.rd(cn)):
            cp = self.out_ptr()
            hr = self.vcall(en, 5, i, cp)
            if hr != 0:
                objs.append({"error": hr & 0xFFFFFFFF})
                break
            c = self.rd(cp)
            objs.append(self.node(c))
            self.vcall(c, 2)
        res["objects"] = objs
        self.vcall(en, 2)
        return res


HASH = False


def main():
    global HASH
    args, paths = sys.argv[1:], []
    while args:
        a = args.pop(0)
        if a == "--hash":
            HASH = True
        elif a == "--list":
            with open(args.pop(0), encoding="utf-8") as f:
                paths += [ln.rstrip("\r\n") for ln in f if ln.strip()]
        else:
            paths.append(a)
    emu = D3DXEmu()
    emu.init_d3dx()
    for path in paths:
        try:
            blob = open(path, "rb").read()
        except OSError as e:
            sys.stdout.write(json.dumps({"file": os.path.basename(path), "fault": f"open: {e}"}) + "\n")
            continue
        try:
            res = emu.enumerate(blob)
        except Exception as e:  # emulation fault: report and continue with a fresh instance
            res = {"fault": str(e)}
            emu = D3DXEmu()
            emu.init_d3dx()
        res["file"] = os.path.basename(path)
        sys.stdout.write(json.dumps(res) + "\n")
        sys.stdout.flush()


if __name__ == "__main__":
    main()
