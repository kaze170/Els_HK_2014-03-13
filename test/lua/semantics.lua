-- Differential semantics test: output must match the reference LuaJIT 2.0.2 (KOG build).
local out = {}
local function p(...) local t = {} for i = 1, select('#', ...) do t[#t+1] = tostring((select(i, ...))) end print(table.concat(t, " | ")) end

-- numbers & formatting
p(1/3, 10/2, 1e15, 1e100, -0.0, 2^53, 123456789012345, 0.1+0.2, 1e-5, 100, -7 % 3, 7 % -3, 5.5 % 2)
p(math.huge, -math.huge)
p(string.format("%5.2f|%-8s|%05d|%x|%X|%o|%e|%g|%g|%g|%c|%q", 3.14159, "ab", 42, 255, 255, 8, 12345.678, 0.0001, 1e20, 123456789, 65, "a\nb\"c\0d"))
p(string.format("%+d %+.3g % d %#x %#o %.0f %#.0f %10.4s|", 5, 2/3, 7, 255, 8, 2.5, 3.0, "abcdefgh"))
p(string.format("%s %s %s", nil, true, {} ~= nil))
p(tonumber("0x1F"), tonumber("  12.5  "), tonumber("1e3"), tonumber("abc"), tonumber("10", 2), tonumber("ff", 16), tonumber(""), tonumber("0x"), tonumber(".5"), tonumber("5."), tonumber("inf"), tonumber("-nan") ~= tonumber("-nan"))
p("10" + 5, "3" * "4", 10 .. 20, "0x10" + 0, -"2")
p(math.floor(-3.5), math.ceil(-3.5), math.max(3, 7, 1), math.min(3, 7, 1), math.abs(-4), math.fmod(7, 3), math.fmod(-7, 3))
p(math.modf(3.7), math.modf(-3.7), math.frexp(8), math.ldexp(0.5, 4), math.sqrt(16), math.pi)
p(math.log(8, 2), math.log10(1000), math.exp(0), 2^0.5, (-8)^(1/3))

-- strings
local s = "Hello, World! 123 abc"
p(s:len(), s:upper(), s:lower(), s:sub(2, 5), s:sub(-3), s:sub(0), s:sub(5, 2), s:byte(1, 3), s:rep(2, "-"), s:reverse())
p(s:find("World"), s:find("o", 6), s:find("%d+"), s:find("(%a+), (%a+)"), s:find(".", 1, true), s:find("xyz"))
p(s:match("(%d+)"), s:match("^(%a+)"), s:match("()ll()"), s:match("%s(%a+)$"))
p(s:gsub("o", "0"), s:gsub("%a+", string.upper), s:gsub("(%w+)", "<%1>", 2), ("abc"):gsub("", "-"))
p(("hello world from lua"):gsub("(%w+) (%w+)", "%2 %1"), ("$name is $age"):gsub("%$(%w+)", {name="Bob", age=42}))
local words = {} for w in ("one two  three"):gmatch("%a+") do words[#words+1] = w end p(table.concat(words, ","))
for k, v in ("a=1, b=2, c=3"):gmatch("(%w+)=(%w+)") do p(k, v) end
p(("THE (quick) fox"):find("%((%a+)%)"), ("f[a]b"):match("%b[]"), ("THE (quick) fox"):match("%f[%a]%a+"), ("  trim  "):match("^%s*(.-)%s*$"))
p(string.char(72, 105), ("%d"):format(42), #"\0ab", ("x"):rep(0), ("abc"):byte(-1))

-- tables
local t = {10, 20, 30, nil, 50}
p(#t, select('#', unpack({1, 2, 3})), unpack({1, 2, 3}, 2))
local t2 = {} for i = 1, 10 do t2[i] = i * i end table.remove(t2, 1) table.insert(t2, 1, 0) table.insert(t2, 99) p(table.concat(t2, " "), #t2, table.remove(t2), table.maxn(t2))
local arr = {5, 3, 8, 1, 9, 2, 7, 3, 5, 5, 0, 4}
table.sort(arr) p(table.concat(arr, ","))
table.sort(arr, function(a, b) return a > b end) p(table.concat(arr, ","))
-- unstable sort with ties: order must match Lua's quicksort exactly
local recs = {} for i = 1, 20 do recs[i] = {k = i % 4, id = i} end
table.sort(recs, function(a, b) return a.k < b.k end)
local ids = {} for i = 1, #recs do ids[i] = recs[i].id end p(table.concat(ids, ","))
local keys = {} for k in pairs({a=1}) do keys[#keys+1] = k end p(#keys)
local cnt = 0 for i, v in ipairs({1, 2, nil, 4}) do cnt = cnt + 1 end p(cnt)
local tt = {1, 2, 3, x = 1, y = 2} local n = 0 for k, v in pairs(tt) do n = n + 1 end p(n)
-- clearing fields during traversal
local big = {} for i = 1, 100 do big["k" .. i] = i end
local sum = 0 for k, v in pairs(big) do sum = sum + v big[k] = nil end p(sum, next(big))

-- closures, upvalues, varargs
local function counter() local c = 0 return function() c = c + 1 return c end end
local c1, c2 = counter(), counter() c1() c1() p(c1(), c2())
local fns = {} for i = 1, 3 do fns[i] = function() return i end end p(fns[1](), fns[2](), fns[3]())
local function va(...) local a, b = ... return select('#', ...), a, b, ... end p(va(1, nil, 3))
local function tail(n, acc) if n == 0 then return acc end return tail(n - 1, acc + n) end p(tail(10000, 0))
local function multi() return 1, 2, 3 end p(multi(), (multi()), ({multi()})[3], #{multi(), multi()})
do local x = 1 local function f() x = x + 1 return x end f() p(x) end

-- metatables
local V = {} V.__index = V
V.__add = function(a, b) return setmetatable({x = a.x + b.x}, V) end
V.__eq = function(a, b) return a.x == b.x end
V.__lt = function(a, b) return a.x < b.x end
V.__le = function(a, b) return a.x <= b.x end
V.__tostring = function(v) return "V(" .. v.x .. ")" end
V.__concat = function(a, b) return tostring(a) .. "&" .. tostring(b) end
V.__call = function(self, y) return self.x * y end
V.__unm = function(a) return setmetatable({x = -a.x}, V) end
function V.get(self) return self.x end
local v1, v2 = setmetatable({x = 1}, V), setmetatable({x = 2}, V)
p(tostring(v1 + v2), v1 == setmetatable({x = 1}, V), v1 < v2, v1 <= v2, v2 > v1, v1 .. v2, v1(10), tostring(-v1), v1:get())
local proxy = setmetatable({}, {__index = function(t, k) return k .. "!" end, __newindex = function(t, k, v) rawset(t, k, v * 2) end})
proxy.a = 5 p(proxy.a, proxy.zzz, rawget(proxy, "zzz"))
local chain = setmetatable({}, {__index = setmetatable({a = 1}, {__index = {b = 2}})}) p(chain.a, chain.b, chain.c)

-- errors
p(pcall(error, "boom"))
p(pcall(error, {code = 1}) == false)
p(select(2, pcall(function() local x = nil; return x.y end)) ~= nil)
p(pcall(function() return 1, 2, 3 end))
p(xpcall(function() error("bad") end, function(m) return "handled:" .. tostring(m) end))
p(type(print), type(nil), type({}), type("s"), type(2), type(true))
p(rawequal(t, t), rawequal(t, {}), rawlen == nil, getmetatable("abc").__index == string)

-- numeric for with float step & coercion
local acc = {} for i = 1, 2, 0.25 do acc[#acc+1] = i end p(table.concat(acc, " "))
acc = {} for i = 10, 1, -3 do acc[#acc+1] = i end p(table.concat(acc, " "))
acc = {} for i = "1", "3" do acc[#acc+1] = i end p(table.concat(acc, " "))

-- random (LuaJIT Tausworthe PRNG must be bit-exact)
math.randomseed(12345) p(math.random(), math.random(100), math.random(5, 10), math.random(1000000))
math.randomseed(0) local r = {} for i = 1, 8 do r[i] = math.random(1, 6) end p(table.concat(r, ""))

-- bit
p(bit.band(0xff, 0x0f), bit.bor(1, 2, 4), bit.bxor(5, 3), bit.lshift(1, 31), bit.rshift(-1, 28), bit.arshift(-256, 4), bit.tohex(255), bit.tohex(-1, -4), bit.bnot(0), bit.rol(1, 33), bit.bswap(0x12345678))

-- string comparison & misc
p("a" < "b", "abc" < "abd", "Z" < "a", "" < "a", "a\0b" < "a\0c", 1 < 2, not nil, nil == false)
p(string.format("%3d|%-3d|", 7, 7), ("x"):format(), tostring(nil), tostring(1e300 * 1e10))
