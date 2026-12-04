#!/usr/bin/env bash
# Regenerate differential fixtures from reference LuaJIT 2.0.2 (built from the vendored
# source_2014-03 luajitLib/LuaJIT-2.0.2/src, see docs). Usage: test/lua/regen.sh /path/to/ljbuild
set -euo pipefail
LJ="${1:?path to reference LuaJIT build dir}"
cd "$(dirname "$0")"
export LUA_PATH="$LJ/?.lua;;"
# Stripped dumps (like the shipped client scripts).
for src in semantics tables errors; do
  "$LJ/luajit" -b "$src.lua" "fixtures/$src.luac"
  "$LJ/luajit" "fixtures/$src.luac" > "fixtures/$src.expected"
done
# With debug info (-g): line numbers, local and upvalue names in messages.
"$LJ/luajit" -b -g errors.lua fixtures/errors_g.luac
"$LJ/luajit" fixtures/errors_g.luac > fixtures/errors_g.expected
