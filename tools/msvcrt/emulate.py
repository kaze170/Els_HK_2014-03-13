#!/usr/bin/env python3
"""
Run the client's own C runtime (data/msvcr100.dll, VS2010 10.00.30319.1) under the Unicorn x86
emulator to obtain ground-truth printf output for the Lua number formatting tests.
Requires: pip install unicorn pefile. Cases can be generated with tools/msvcrt/gencases.py.

  python3 tools/msvcrt/emulate.py cases.tsv > out.tsv
    input lines:  <hex64 double bits>\t<printf format>
    output lines: <hex64>\t<format>\t<result>

Only the handful of KERNEL32 imports touched by DllMain/_CRT_INIT and sprintf are implemented;
any other import stops emulation with its name so the stub table can be extended.
"""
import struct
import sys

import pefile
from unicorn import Uc, UC_ARCH_X86, UC_MODE_32, UC_HOOK_CODE, UcError
from unicorn.x86_const import (
    UC_X86_REG_EAX, UC_X86_REG_ECX, UC_X86_REG_EDX, UC_X86_REG_ESP, UC_X86_REG_EIP,
    UC_X86_REG_FS, UC_X86_REG_GDTR, UC_X86_REG_CS, UC_X86_REG_DS, UC_X86_REG_SS, UC_X86_REG_ES,
)

DLL = sys.argv[2] if len(sys.argv) > 2 else "data/msvcr100.dll"

STACK_BASE, STACK_SIZE = 0x00100000, 0x00100000
HEAP_BASE, HEAP_SIZE = 0x10000000, 0x04000000
STUB_BASE = 0x7F000000
TEB_BASE = 0x7FFD0000
PEB_BASE = 0x7FFE0000
GDT_BASE = 0x7FFF0000
SCRATCH = 0x00300000  # call-site trampoline, strings, output buffer
EXIT_ADDR = SCRATCH + 0xFF0


class Emu:
    def __init__(self):
        pe = pefile.PE(DLL)
        self.pe = pe
        self.base = pe.OPTIONAL_HEADER.ImageBase
        size = (pe.OPTIONAL_HEADER.SizeOfImage + 0xFFF) & ~0xFFF
        mu = Uc(UC_ARCH_X86, UC_MODE_32)
        self.mu = mu
        mu.mem_map(self.base, size)
        mu.mem_write(self.base, pe.get_memory_mapped_image()[: size])
        for b, s in [(STACK_BASE, STACK_SIZE), (HEAP_BASE, HEAP_SIZE), (STUB_BASE, 0x10000),
                     (TEB_BASE, 0x1000), (PEB_BASE, 0x1000), (GDT_BASE, 0x1000), (SCRATCH, 0x10000)]:
            mu.mem_map(b, s)
        self.heap_top = HEAP_BASE
        self.tls = {}
        self.fls = {}
        self.next_tls = 1
        self.last_error = 0
        self.exports = {e.name.decode(): self.base + e.address
                        for e in pe.DIRECTORY_ENTRY_EXPORT.symbols if e.name}
        # Imports -> stub addresses (each stub is a HLT-free address we hook).
        self.stubs = {}
        i = 0
        for d in pe.DIRECTORY_ENTRY_IMPORT:
            for imp in d.imports:
                name = imp.name.decode() if imp.name else f"ord{imp.ordinal}"
                addr = STUB_BASE + i * 4
                mu.mem_write(addr, b"\xC3\x90\x90\x90")
                mu.mem_write(imp.address, struct.pack("<I", addr))
                self.stubs[addr] = name
                i += 1
        self.proc_stubs = {}
        self.setup_segments()
        mu.mem_write(EXIT_ADDR, b"\xF4")  # hlt
        mu.hook_add(UC_HOOK_CODE, self.on_stub, begin=STUB_BASE, end=STUB_BASE + 0xFFFF)

    # -- segments: FS -> TEB ------------------------------------------------------------------
    def setup_segments(self):
        mu = self.mu

        def desc(base, limit, access, flags):
            return struct.pack("<HHBBBB", limit & 0xFFFF, base & 0xFFFF, (base >> 16) & 0xFF,
                               access, ((limit >> 16) & 0xF) | (flags << 4), (base >> 24) & 0xFF)
        gdt = b"\0" * 8
        gdt += desc(0, 0xFFFFF, 0x9B, 0xC)        # 1: code
        gdt += desc(0, 0xFFFFF, 0x93, 0xC)        # 2: data
        gdt += desc(TEB_BASE, 0xFFF, 0x93, 0x4)   # 3: fs
        gdt += desc(0, 0xFFFFF, 0x93, 0xC)        # 4: stack (flat data, ring 0)
        mu.mem_write(GDT_BASE, gdt)
        mu.reg_write(UC_X86_REG_GDTR, (0, GDT_BASE, len(gdt) - 1, 0x0))
        mu.reg_write(UC_X86_REG_SS, 4 << 3)
        mu.reg_write(UC_X86_REG_DS, 2 << 3)
        mu.reg_write(UC_X86_REG_ES, 2 << 3)
        mu.reg_write(UC_X86_REG_FS, 3 << 3)
        # TEB: SEH list end, stack limits, self pointer, PEB, TLS slots.
        teb = bytearray(0x1000)
        struct.pack_into("<I", teb, 0x00, 0xFFFFFFFF)
        struct.pack_into("<I", teb, 0x04, STACK_BASE + STACK_SIZE)
        struct.pack_into("<I", teb, 0x08, STACK_BASE)
        struct.pack_into("<I", teb, 0x18, TEB_BASE)
        struct.pack_into("<I", teb, 0x24, 1)  # thread id
        struct.pack_into("<I", teb, 0x30, PEB_BASE)
        mu.mem_write(TEB_BASE, bytes(teb))

    # -- helpers ------------------------------------------------------------------------------
    def rd(self, a, n=4):
        return struct.unpack("<I", self.mu.mem_read(a, 4))[0] if n == 4 else bytes(self.mu.mem_read(a, n))

    def arg(self, i):
        esp = self.mu.reg_read(UC_X86_REG_ESP)
        return self.rd(esp + 4 + 4 * i)

    def cstr(self, a, wide=False):
        out = bytearray()
        while True:
            if wide:
                c = struct.unpack("<H", self.mu.mem_read(a, 2))[0]
                a += 2
                if c == 0:
                    return out.decode("utf-16le", "replace") if False else "".join(map(chr, struct.unpack(f"<{len(out)//2}H", out)))
                out += struct.pack("<H", c)
            else:
                c = self.mu.mem_read(a, 1)[0]
                a += 1
                if c == 0:
                    return out.decode("latin-1")
                out.append(c)

    def alloc(self, n, zero=True):
        n = (n + 15) & ~15
        a = self.heap_top
        self.heap_top += n + 16
        if self.heap_top > HEAP_BASE + HEAP_SIZE:
            raise RuntimeError("emulated heap exhausted")
        if zero:
            self.mu.mem_write(a, b"\0" * n)
        return a

    def ret(self, value, nargs):
        mu = self.mu
        esp = mu.reg_read(UC_X86_REG_ESP)
        retaddr = self.rd(esp)
        mu.reg_write(UC_X86_REG_EAX, value & 0xFFFFFFFF)
        mu.reg_write(UC_X86_REG_ESP, esp + 4 + 4 * nargs)
        mu.reg_write(UC_X86_REG_EIP, retaddr)

    # -- KERNEL32 stubs -----------------------------------------------------------------------
    def on_stub(self, mu, address, size, user):
        name = self.stubs.get(address) or self.proc_stubs.get(address)
        if name is None:
            return
        h = getattr(self, "k_" + name, None)
        if h is None:
            raise RuntimeError(f"unimplemented import {name}")
        h()

    def proc_addr(self, name):
        for a, n in list(self.stubs.items()) + list(self.proc_stubs.items()):
            if n == name:
                return a
        a = STUB_BASE + 0x8000 + 4 * len(self.proc_stubs)
        self.mu.mem_write(a, b"\xC3\x90\x90\x90")
        self.proc_stubs[a] = name
        return a

    # process / module
    def k_GetModuleHandleW(self):
        n = self.arg(0)
        name = self.cstr(n, True).lower() if n else ""
        self.ret(self.base if (not n or "msvcr100" in name) else (0x7C800000 if "kernel32" in name else 0), 1)

    def k_GetModuleHandleA(self):
        self.ret(0x7C800000, 1)

    def k_GetProcAddress(self):
        name = self.cstr(self.arg(1))
        known = {"FlsAlloc", "FlsGetValue", "FlsSetValue", "FlsFree", "InitializeCriticalSectionEx",
                 "CreateEventExW", "CreateSemaphoreExW", "SetThreadStackGuarantee",
                 "CreateThreadpoolTimer", "SetThreadpoolTimer", "WaitForThreadpoolTimerCallbacks",
                 "CloseThreadpoolTimer", "CreateThreadpoolWait", "SetThreadpoolWait",
                 "CloseThreadpoolWait", "FlushProcessWriteBuffers", "FreeLibraryWhenCallbackReturns",
                 "GetCurrentProcessorNumber", "GetLogicalProcessorInformation",
                 "CreateSymbolicLinkW", "SetDefaultDllDirectories", "EnumSystemLocalesEx",
                 "CompareStringEx", "GetDateFormatEx", "GetLocaleInfoEx", "GetTimeFormatEx",
                 "GetUserDefaultLocaleName", "IsValidLocaleName", "LCMapStringEx",
                 "GetCurrentPackageId", "GetTickCount64", "GetFileInformationByHandleExW",
                 "SetFileInformationByHandleW"}
        if name in ("FlsAlloc", "FlsGetValue", "FlsSetValue", "FlsFree"):
            self.ret(self.proc_addr(name), 2)
        else:
            self.ret(0, 2)  # pretend the OS (XP-era) lacks newer APIs -> CRT uses fallbacks
        _ = known

    def k_GetCurrentThreadId(self): self.ret(1, 0)
    def k_GetCurrentProcessId(self): self.ret(1, 0)
    def k_GetCurrentThread(self): self.ret(0xFFFFFFFE, 0)
    def k_GetCurrentProcess(self): self.ret(0xFFFFFFFF, 0)
    def k_GetLastError(self): self.ret(self.last_error, 0)

    def k_SetLastError(self):
        self.last_error = self.arg(0)
        self.ret(0, 1)

    def k_GetTickCount(self): self.ret(123456, 0)

    def k_QueryPerformanceCounter(self):
        self.mu.mem_write(self.arg(0), struct.pack("<Q", 1000))
        self.ret(1, 1)

    def k_GetSystemTimeAsFileTime(self):
        self.mu.mem_write(self.arg(0), struct.pack("<Q", 130390000000000000))
        self.ret(0, 1)

    def k_GetVersionExA(self):
        p = self.arg(0)
        self.mu.mem_write(p + 4, struct.pack("<IIII", 5, 1, 2600, 2))  # Windows XP SP3
        self.ret(1, 1)

    def k_GetVersionExW(self): self.k_GetVersionExA()
    def k_GetVersion(self): self.ret(0x0A280105, 0)
    def k_IsProcessorFeaturePresent(self): self.ret(1 if self.arg(0) in (6, 10) else 0, 1)  # SSE/SSE2

    def k_EncodePointer(self): self.ret(self.arg(0), 1)
    def k_DecodePointer(self): self.ret(self.arg(0), 1)

    def k_InitializeCriticalSectionAndSpinCount(self): self.ret(1, 2)
    def k_InitializeCriticalSection(self): self.ret(0, 1)
    def k_EnterCriticalSection(self): self.ret(0, 1)
    def k_LeaveCriticalSection(self): self.ret(0, 1)
    def k_DeleteCriticalSection(self): self.ret(0, 1)
    def k_InterlockedIncrement(self):
        p = self.arg(0); v = (self.rd(p) + 1) & 0xFFFFFFFF; self.mu.mem_write(p, struct.pack("<I", v)); self.ret(v, 1)
    def k_InterlockedDecrement(self):
        p = self.arg(0); v = (self.rd(p) - 1) & 0xFFFFFFFF; self.mu.mem_write(p, struct.pack("<I", v)); self.ret(v, 1)
    def k_InterlockedExchange(self):
        p = self.arg(0); old = self.rd(p); self.mu.mem_write(p, struct.pack("<I", self.arg(1))); self.ret(old, 2)
    def k_InterlockedCompareExchange(self):
        p = self.arg(0); old = self.rd(p)
        if old == self.arg(2): self.mu.mem_write(p, struct.pack("<I", self.arg(1)))
        self.ret(old, 3)

    # TLS / FLS
    def k_TlsAlloc(self):
        i = self.next_tls; self.next_tls += 1; self.ret(i, 0)
    def k_TlsGetValue(self): self.ret(self.tls.get(self.arg(0), 0), 1)
    def k_TlsSetValue(self):
        self.tls[self.arg(0)] = self.arg(1); self.ret(1, 2)
    def k_TlsFree(self): self.ret(1, 1)
    def k_FlsAlloc(self):
        i = self.next_tls; self.next_tls += 1; self.ret(i, 1)
    def k_FlsGetValue(self): self.ret(self.fls.get(self.arg(0), 0), 1)
    def k_FlsSetValue(self):
        self.fls[self.arg(0)] = self.arg(1); self.ret(1, 2)
    def k_FlsFree(self): self.ret(1, 1)

    # heap
    def k_HeapCreate(self): self.ret(0x00500000, 3)
    def k_GetProcessHeap(self): self.ret(0x00500000, 0)
    def k_HeapSetInformation(self): self.ret(1, 4)
    def k_HeapAlloc(self):
        n = self.arg(2); self.ret(self.alloc(max(n, 1), True), 3)
    def k_HeapFree(self): self.ret(1, 3)
    def k_HeapSize(self): self.ret(0x1000, 3)
    def k_HeapReAlloc(self):
        old, n = self.arg(2), self.arg(3)
        a = self.alloc(n, True)
        if old:
            self.mu.mem_write(a, bytes(self.mu.mem_read(old, min(n, 0x1000))))
        self.ret(a, 4)
    def k_HeapValidate(self): self.ret(1, 3)
    def k_VirtualAlloc(self):
        self.ret(self.alloc(self.arg(1), True), 4)
    def k_VirtualFree(self): self.ret(1, 3)

    # environment / startup
    def k_GetCommandLineA(self):
        a = self.alloc(16); self.mu.mem_write(a, b"x2.exe\0"); self.ret(a, 0)
    def k_GetCommandLineW(self):
        a = self.alloc(32); self.mu.mem_write(a, "x2.exe\0".encode("utf-16le")); self.ret(a, 0)
    def k_GetEnvironmentStringsW(self):
        a = self.alloc(64); self.mu.mem_write(a, "A=B\0\0".encode("utf-16le")); self.ret(a, 0)
    def k_FreeEnvironmentStringsW(self): self.ret(1, 1)
    def k_GetStartupInfoW(self):
        p = self.arg(0); self.mu.mem_write(p, struct.pack("<I", 68) + b"\0" * 64); self.ret(0, 1)
    def k_GetStdHandle(self): self.ret(0xFFFFFFFF, 1)  # no console (GUI app)
    def k_GetFileType(self): self.ret(0, 1)
    def k_SetHandleCount(self): self.ret(self.arg(0), 1)
    def k_GetModuleFileNameW(self):
        p, n = self.arg(1), self.arg(2)
        s = "C:\\Elsword\\data\\x2.exe\0".encode("utf-16le")
        self.mu.mem_write(p, s[: n * 2]); self.ret(len(s) // 2 - 1, 3)
    def k_GetModuleFileNameA(self):
        p, n = self.arg(1), self.arg(2)
        s = b"C:\\Elsword\\data\\x2.exe\0"
        self.mu.mem_write(p, s[:n]); self.ret(len(s) - 1, 3)

    # code pages / locale ("C" locale only uses these lightly)
    def k_GetACP(self): self.ret(950, 0)   # Traditional Chinese (Hong Kong client)
    def k_GetOEMCP(self): self.ret(950, 0)
    def k_IsValidCodePage(self): self.ret(1, 1)
    def k_GetCPInfo(self):
        p = self.arg(1)
        info = struct.pack("<I", 2) + b"?\0" + bytes([0x81, 0xFE, 0, 0]) + b"\0" * 8
        self.mu.mem_write(p, info); self.ret(1, 2)
    def k_MultiByteToWideChar(self):
        src, n, dst, cap = self.arg(2), self.arg(3), self.arg(4), self.arg(5)
        data = self.cstr(src).encode("latin-1") + b"\0" if n == 0xFFFFFFFF else self.rd(src, n) if n else b""
        w = data.decode("latin-1").encode("utf-16le")
        cnt = len(w) // 2
        if cap:
            self.mu.mem_write(dst, w[: cap * 2])
        self.ret(cnt, 6)
    def k_WideCharToMultiByte(self):
        src, n, dst, cap = self.arg(2), self.arg(3), self.arg(4), self.arg(5)
        if n == 0xFFFFFFFF:
            s = self.cstr(src, True) + "\0"
        else:
            s = "".join(chr(c) for c in struct.unpack(f"<{n}H", self.mu.mem_read(src, 2 * n))) if n else ""
        b = s.encode("latin-1", "replace")
        if cap:
            self.mu.mem_write(dst, b[:cap])
        self.ret(len(b), 8)
    def k_GetStringTypeW(self):
        src, n, out = self.arg(1), self.arg(2), self.arg(3)
        if n == 0xFFFFFFFF:
            n = len(self.cstr(src, True)) + 1
        chars = struct.unpack(f"<{n}H", self.mu.mem_read(src, 2 * n)) if n else ()
        res = []
        for c in chars:
            ch = chr(c); t = 0
            if ch.isupper(): t |= 0x1
            if ch.islower(): t |= 0x2
            if ch.isdigit(): t |= 0x4
            if ch in " \t\n\r\v\f": t |= 0x8
            if ch in "!\"#$%&'()*+,-./:;<=>?@[\\]^_`{|}~": t |= 0x10
            if c < 32 or c == 127: t |= 0x20
            if ch == " ": t |= 0x40
            if ch in "0123456789abcdefABCDEF": t |= 0x80
            if ch.isalpha(): t |= 0x100
            res.append(t)
        self.mu.mem_write(out, struct.pack(f"<{len(res)}H", *res)); self.ret(1, 4)
    def k_LCMapStringW(self):
        src, n, dst, cap = self.arg(2), self.arg(3), self.arg(4), self.arg(5)
        if n == 0xFFFFFFFF:
            n = len(self.cstr(src, True)) + 1
        data = bytes(self.mu.mem_read(src, 2 * n))
        flags = self.arg(1)
        s = data.decode("utf-16le")
        if flags & 0x100: s = s.lower()
        if flags & 0x200: s = s.upper()
        if cap:
            self.mu.mem_write(dst, s.encode("utf-16le")[: cap * 2])
        self.ret(n, 6)
    def k_GetUserDefaultLCID(self): self.ret(0x0C04, 0)
    def k_GetLocaleInfoW(self): self.ret(0, 4)
    def k_GetLocaleInfoA(self): self.ret(0, 4)
    def k_IsValidLocale(self): self.ret(1, 2)
    def k_EnumSystemLocalesA(self): self.ret(1, 2)
    def k_GetConsoleCP(self): self.ret(950, 0)
    def k_GetConsoleMode(self): self.ret(0, 2)
    def k_IsDebuggerPresent(self): self.ret(0, 0)
    def k_SetUnhandledExceptionFilter(self): self.ret(0, 1)
    def k_UnhandledExceptionFilter(self): self.ret(1, 1)
    def k_TerminateProcess(self): raise RuntimeError("TerminateProcess called")
    def k_ExitProcess(self): raise RuntimeError("ExitProcess called")
    def k_RaiseException(self): raise RuntimeError("RaiseException called")
    def k_RtlUnwind(self): self.ret(0, 4)
    def k_LoadLibraryW(self): self.ret(0, 1)
    def k_LoadLibraryExW(self): self.ret(0, 3)
    def k_FreeLibrary(self): self.ret(1, 1)
    def k_Sleep(self): self.ret(0, 1)
    def k_OutputDebugStringA(self): self.ret(0, 1)
    def k_OutputDebugStringW(self): self.ret(0, 1)
    def k_CloseHandle(self): self.ret(1, 1)
    def k_DuplicateHandle(self): self.ret(1, 7)
    def k_CreateEventW(self): self.ret(0x100, 4)
    def k_SetEvent(self): self.ret(1, 1)
    def k_ResetEvent(self): self.ret(1, 1)
    def k_WaitForSingleObject(self): self.ret(0, 2)
    def k_WaitForSingleObjectEx(self): self.ret(0, 3)
    def k_GetSystemInfo(self):
        p = self.arg(0); self.mu.mem_write(p, b"\0" * 36); self.mu.mem_write(p + 4, struct.pack("<I", 0x1000)); self.mu.mem_write(p + 20, struct.pack("<I", 1)); self.ret(0, 1)
    def k_GetThreadTimes(self):
        for i in range(1, 5):
            self.mu.mem_write(self.arg(i), struct.pack("<Q", 0))
        self.ret(1, 5)
    def k_GetProcessTimes(self): self.k_GetThreadTimes()
    # interlocked singly-linked lists (concurrency runtime bookkeeping)
    def k_InitializeSListHead(self):
        self.mu.mem_write(self.arg(0), b"\0" * 8); self.ret(0, 1)
    def k_InterlockedPushEntrySList(self):
        head, entry = self.arg(0), self.arg(1)
        old = self.rd(head); self.mu.mem_write(entry, struct.pack("<I", old)); self.mu.mem_write(head, struct.pack("<I", entry)); self.ret(old, 2)
    def k_InterlockedPopEntrySList(self):
        head = self.arg(0); first = self.rd(head)
        if first: self.mu.mem_write(head, struct.pack("<I", self.rd(first)))
        self.ret(first, 1)
    def k_InterlockedFlushSList(self):
        head = self.arg(0); first = self.rd(head); self.mu.mem_write(head, struct.pack("<I", 0)); self.ret(first, 1)
    def k_QueryDepthSList(self): self.ret(0, 1)
    def k_SwitchToThread(self): self.ret(0, 0)
    def k_GetThreadPriority(self): self.ret(0, 1)
    def k_SetThreadPriority(self): self.ret(1, 2)
    def k_GetProcessAffinityMask(self):
        self.mu.mem_write(self.arg(1), struct.pack("<I", 1)); self.mu.mem_write(self.arg(2), struct.pack("<I", 1)); self.ret(1, 3)
    def k_GetTimeZoneInformation(self):
        self.mu.mem_write(self.arg(0), b"\0" * 172); self.ret(0, 1)

    # -- calling ------------------------------------------------------------------------------
    def call(self, addr, args, cdecl=True):
        mu = self.mu
        esp = STACK_BASE + STACK_SIZE - 0x1000
        frame = struct.pack("<I", EXIT_ADDR) + b"".join(struct.pack("<I", a & 0xFFFFFFFF) for a in args)
        esp -= len(frame)
        mu.mem_write(esp, frame)
        mu.reg_write(UC_X86_REG_ESP, esp)
        try:
            mu.emu_start(addr, EXIT_ADDR, count=50_000_000)
        except UcError as e:
            raise RuntimeError(f"emulation fault {e} at eip={mu.reg_read(UC_X86_REG_EIP):#x}")
        return mu.reg_read(UC_X86_REG_EAX)

    def init(self):
        entry = self.base + self.pe.OPTIONAL_HEADER.AddressOfEntryPoint
        r = self.call(entry, [self.base, 1, 0])  # DllMain(hinst, DLL_PROCESS_ATTACH, NULL)
        if r != 1:
            raise RuntimeError(f"DllMain failed ({r})")

    def snprintf_double(self, fmt, bits):
        buf = SCRATCH + 0x1000
        fmtp = SCRATCH + 0x100
        self.mu.mem_write(fmtp, fmt.encode("latin-1") + b"\0")
        self.mu.mem_write(buf, b"\0" * 0x800)
        lo, hi = bits & 0xFFFFFFFF, bits >> 32
        n = self.call(self.exports["_snprintf"], [buf, 0x7FF, fmtp, lo, hi])
        return bytes(self.mu.mem_read(buf, 0x800)).split(b"\0", 1)[0].decode("latin-1"), n


def main():
    emu = Emu()
    emu.init()
    out = sys.stdout
    for line in open(sys.argv[1]):
        line = line.rstrip("\n")
        if not line:
            continue
        h, fmt = line.split("\t", 1)
        s, _ = emu.snprintf_double(fmt, int(h, 16))
        out.write(f"{h}\t{fmt}\t{s}\n")


if __name__ == "__main__":
    main()
