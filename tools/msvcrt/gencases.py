#!/usr/bin/env python3
"""Generate printf float test cases for tools/msvcrt/emulate.py.

Output lines are `hex64<TAB>format`, in the form emulate.py reads. The format grammar is
limited to what LuaJIT's string.format accepts: up to 5 flags from "-+ #0", a width of at most
2 digits, and a precision of at most 2 digits.

The value mix is chosen to exercise the MSVC CRT's quirks:
  - uniformly random bit patterns, including denormals and +-0;
  - short decimals, which often sit exactly on rounding boundaries;
  - doubles whose exact expansion ties at the 18th significant digit;
  - integers scaled by powers of two.

Usage: python3 tools/msvcrt/gencases.py COUNT SEED > cases.tsv
"""
import random
import struct
import sys
from decimal import Decimal


def bits(x):
    return struct.unpack("<Q", struct.pack("<d", x))[0]


def value(rng):
    k = rng.random()
    if k < 0.30:
        while True:
            b = rng.getrandbits(64)
            if (b >> 52) & 0x7FF != 0x7FF:
                return b
    if k < 0.36:
        return rng.getrandbits(52) | (rng.getrandbits(1) << 63)  # denormal (or zero)
    if k < 0.40:
        return rng.choice([0, 1 << 63])
    if k < 0.65:
        x = rng.randrange(1, 10 ** rng.randrange(1, 19)) / 10 ** rng.randrange(0, 22)
    elif k < 0.80:
        # Exact 18-significant-digit expansion ending in 5: a tie at digit 17.
        while True:
            n = rng.randrange(10**15, 10**16) + rng.randrange(1, 32) / 32
            x = n / 10 ** rng.randrange(0, 4)
            d = Decimal(x).normalize().as_tuple().digits
            if len(d) == 18 and d[-1] == 5:
                break
    else:
        x = float(rng.randrange(1, 2**53)) * 2.0 ** rng.randrange(-80, 80)
    if rng.random() < 0.5:
        x = -x
    return bits(x)


def fmt(rng):
    flags = "".join(rng.sample("-+ #0", rng.randrange(0, 4)))
    width = str(rng.randrange(1, 40)) if rng.random() < 0.3 else ""
    r = rng.random()
    prec = "" if r < 0.1 else "." + str(rng.randrange(0, 20) if r < 0.8 else rng.randrange(0, 100))
    return "%" + flags + width + prec + rng.choice("eEfgG")


def main():
    count, seed = int(sys.argv[1]), int(sys.argv[2])
    rng = random.Random(seed)
    for _ in range(count):
        print(f"{value(rng):016x}\t{fmt(rng)}")


if __name__ == "__main__":
    main()
