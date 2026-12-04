-- Differential stress test of LuaJIT table layout: pairs order, # borders, next after deletion.
local seed = 1
local function rnd(n) seed = (seed * 1103515245 + 12345) % 2147483648; return seed % n end
local out = {}
local function dump(t)
  local parts = {}
  for k, v in pairs(t) do parts[#parts + 1] = tostring(k) .. "=" .. tostring(v) end
  out[#out + 1] = #t .. ":" .. table.concat(parts, ",")
end
local keys = {}
for i = 1, 60 do keys[#keys + 1] = "k" .. i end
for i = 1, 20 do keys[#keys + 1] = string.rep("x", i) end
keys[#keys + 1] = ""
for round = 1, 300 do
  local t = {}
  local n = 1 + rnd(80)
  for i = 1, n do
    local op = rnd(10)
    if op < 3 then t[1 + rnd(40)] = i
    elseif op < 6 then t[keys[1 + rnd(#keys)]] = i
    elseif op < 7 then t[rnd(2000) - 1000 + 0.5] = i
    elseif op < 8 then t[rnd(2) == 0] = i
    elseif op < 9 then t[#t + 1] = i
    else
      local k = next(t)
      if k ~= nil then t[k] = nil end
    end
  end
  dump(t)
  -- deletion during traversal must keep next() working
  for k in pairs(t) do if rnd(2) == 0 then t[k] = nil end end
  dump(t)
end
-- constructors / templates (TDUP, TNEW sizing, TSETM)
local function f(...) return ... end
dump({1, 2, 3, nil, 5, a = 1, b = 2, [10] = 3})
dump({f(1, 2, 3, 4, 5, 6, 7, 8, 9)})
dump({x = 1, y = 2, z = 3, w = 4, [1] = "a", [2] = "b"})
dump({nil, nil, 3})
dump({[1] = 1, [2] = 2, [4] = 4})
local big = {} for i = 1, 1000 do big[i * 3] = i end dump(big)
local s = {} for i = 1, 200 do s["key_" .. i * 7] = i end dump(s)
for _, line in ipairs(out) do print(line) end
