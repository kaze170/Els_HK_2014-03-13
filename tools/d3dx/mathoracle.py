#!/usr/bin/env python3
"""
d3dx9_43.dll quaternion math as ground truth (D3DXQuaternionNormalize / D3DXQuaternionMultiply),
run under Unicorn with the same harness as xoracle.py. These dispatch on CPU features inside the DLL,
so the exact float results (rsqrt vs sqrt+div) are taken from the DLL rather than assumed.

  python3 tools/d3dx/mathoracle.py < ops.jsonl > out.jsonl
  op line: {"op": "normalize", "q": [x,y,z,w]} | {"op": "multiply", "a": [...], "b": [...]}
  floats are passed and returned as u32 bit patterns.
"""
import json
import os
import struct
import sys

sys.path.insert(0, os.path.dirname(__file__))
from xoracle import D3DXEmu  # noqa: E402


def main():
    emu = D3DXEmu()
    emu.init_d3dx()
    out_q, a_q, b_q = emu.alloc(16), emu.alloc(16), emu.alloc(16)
    fn = {"normalize": emu.d3dx.exports["D3DXQuaternionNormalize"], "multiply": emu.d3dx.exports["D3DXQuaternionMultiply"]}
    for line in sys.stdin:
        if not line.strip():
            continue
        op = json.loads(line)
        if op["op"] == "normalize":
            emu.mu.mem_write(a_q, struct.pack("<4I", *op["q"]))
            emu.call(fn["normalize"], [out_q, a_q], cdecl=False)
        else:
            emu.mu.mem_write(a_q, struct.pack("<4I", *op["a"]))
            emu.mu.mem_write(b_q, struct.pack("<4I", *op["b"]))
            emu.call(fn["multiply"], [out_q, a_q, b_q], cdecl=False)
        sys.stdout.write(json.dumps(list(struct.unpack("<4I", bytes(emu.mu.mem_read(out_q, 16))))) + "\n")


if __name__ == "__main__":
    main()
