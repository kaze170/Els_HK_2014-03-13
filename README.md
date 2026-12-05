# Elsword HK 2014‑03‑13: TypeScript / Bun / WebGPU

A faithful rewrite of the Elsword Hong Kong client (build V4.0313.7). It reads the original
`data/*.kom` archives directly. See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for the design
and the verification strategy.

```sh
bun install
bun run dev          # model viewer on http://0.0.0.0:3000 (WebGPU browser required)
bun test             # unit and fixture tests (GPU tests need a WebGPU adapter, see tools/gpu/README.md)
bun run typecheck
```

Useful tools:

```sh
bun src/tools/gpusnap.ts Motion_Elsword_SwordMan.x --clip Wait --items 1,2,3,4,5,6,128000 --out elsword.png
bun src/tools/gpusnap.ts --npc 2 --clip Damage --out beebomb.png   # NPC: model + XETs from its INIT_MOTION
bun src/tools/gpusnap.ts --world 258 --out ruben.png                # a whole world (WorldData ID or script name)
bun src/tools/gpusnap.ts --dungeon 30000 --stage 0 --sub 0 --out eltree.png   # a dungeon stage with its NPCs placed
bun src/tools/gpusnap.ts --dungeon 32200 --npcsim 6 --target 4300,960,0       # ... after 6 s of their CX2GUNPC state machines + Lua hooks + effects (--nolua / --noeffects: without)
                                                 # (with Elsword, the user unit, at --target or the red team start: --autoattack lets him
                                                 #  walk up and combo, --userkeys "0.2:right+,1:right-,1.1:z,1.4:z" plays keys,
                                                 #  --follow aims the camera at him, --userlog prints his states, --nouser: without;
                                                 #  --boxes: draw the collision boxes; skills: --userkeys "1.0:s" casts slot S,
                                                 #  --userslots 1200,1001,1206,1000 (A S D C), --usermp 300)
bun src/tools/gpusnap.ts --dungeon 30230 --npcsim 3 --flow --flowkill 1 --flownext 2.5 --follow   # the sub-stage flow
                                                 # (line sets, curtains, clear checks, triggers; --sub defaults to all; --flowkill: every NPC
                                                 #  in play dies at those times, --flownext: Elsword is put on the next sub-stage's start set)
bun src/tools/gpusnap.ts --dungeon 32200 --npcsim 2.45 --target 4250,960,0 --follow --pictext "2.0:damage:Miss!|2.1:green:HP+ 120"
                                                 # (damage numbers: hits draw them on their own; --pictext draws any CKTDGPicChar font above Elsword)
bun src/tools/gpusnap.ts --dungeon 32200 --npcsim 2.25 --target 4250,960,0 --follow --autoattack --socket "percentCritical=1000,evadePercent=100000"
                                                 # (hit / crit rolls: m_SocketData's options, --userlevel; without options nothing misses or crits)
bun src/tools/gpusnap.ts --dungeon 32200 --npcsim 7.6 --target 4250,960,0 --follow --autoattack --size 1280x720
                                                 # (combo counter: the combo points, DAMAGE label and Good … Evil interjections; the log prints combos / score)
bun src/tools/gpusnap.ts --dungeon 32200 --npcsim 5.7 --target 4250,960,0 --follow --autoattack
                                                 # (slash traces: Elsword's sword trails inside the states' SLASH_TRACE windows; --noslash: off)
bun src/tools/gpusnap.ts --dungeon 32200 --npcsim 3.3 --target 4250,960,0 --follow --userhyper 3 --userkeys "0.1:ctrl,2.6:s"
                                                 # (hyper mode: Left Ctrl with orbs awakens — red outline / cartoon, FDM x1.2, the _HYPER skills in a red world)
bun src/tools/gpusnap.ts --dungeon 32200 --npcsim 5.7 --target 4250,960,0 --follow --autoattack --userwsp -4800
                                                 # (way of the sword: ±4800 starts in vigor / destruction — sky-blue / scarlet cartoon, Wait_W0 / W1, X damage x2)
bun src/tools/gpusnap.ts --dungeon 32200 --npcsim 2.0 --target 4250,960,0 --follow --autoattack --userhyper 3 --userwsp 4800 --gage
                                                 # (in-game gauge: DLG_PVP_Game_My_State_NEW + DLG_Elsword_WayOfSword — HP / MP / soul bars, orbs, 劍之道 gauge with its flicker and UI particles;
                                                 #  the skill slot bar DLG_GAME_SKILL_SLOT_NEW — icons, LV, cool-time fades, recharge effect, 劍之道 skill glow;
                                                 #  the NPCs' small HP / MP gauges and names; the boss gauge (DLG_BossState_NEW, --bosshp 0.62 to start a boss part-way down); the boss name intro (DANGER + BOSS_NAME_TEX, e.g. --dungeon 30230 --stage 4 --npcsim 1); all text by the FreeType port in DFT_P7.TTC / msjhbd.ttf)
bun src/tools/gpusnap.ts --world 294 --seed 1 --warmup 3 --out chapel.png      # world particles: CRT rand() seed, seconds simulated
                                                 # (--no-particles turns them off)
bun src/tools/gpusnap.ts --particle RWT_GIGA_PROMINENCE_Flame_01 --t 0.5 --distance 1500   # one particle templet
bun src/tools/gpusnap.ts --xmesh ElswordMagnumBlade --t 0.2 --pitch 35   # one XMeshPlayer templet (--player gameMajor|…)
bun src/tools/gpusnap.ts --effectset EffectSet_ELSWORD_MEGA_SLASH --t 0.6   # one effect set played by the character it belongs to
                                                 # (--unit Motion_X.x --clip NAME, --no-unit, --hyper, --set ui|game,
                                                 #  --no-damage: skip its CX2DamageEffect entries)
bun src/tools/imagesweep.ts                      # decode every texture straight from the archives
bun src/tools/extract.ts --ext lua,tet,xet --out assets/raw
bun src/tools/runscripts.ts                      # run every client script on the Lua VM
bun test/kac/compare.ts                          # _OptimizeKeys vs x2.exe (needs: pip install unicorn pefile capstone)
```

Viewer URLs keep their state in the hash: `#m=<main model>&p=<part>,…&i=<item id>,…&c=<clip>`,
`#n=<npc id>`, `#w=<world id>` (地圖 tab: drag to orbit, right-drag or Shift-drag to pan, wheel to zoom), or
`#d=<dungeon id>&s=<stage>&ss=<sub-stage|all>` (副本 tab: the loaded dungeon expands into its stages and sub-stages; the NPCs run
their CX2GUNPC state machines, AI and script Lua hooks, with their effect sets / particles / mesh players / damage effects, chasing Elsword, the user unit (CX2GUUser state machine: ←/→ walk, double tap dash, ↑ jump, ↓ down-jump, Z / X combos, A / S / D / C: skills (MP and cool times in the HUD), Q: auto attack, R: revive, B: collision boxes, F: camera follow); NPCs and Elsword hit each other, react (with the CKTDGPicChar damage numbers over their heads), die and fade out, with each unit's state and HP in the HUD; with `ss=all` (or a one-sub-stage stage) the sub-stage flow runs: only the started sub-stage's NPCs are in play, line sets open and close, curtains break, a cleared stage loads the next one, the blinking 「GO!!」 arrow points to the next sub-stage, and the HUD shows the clear conditions (N: kill all, G: go to the next start set); `&sock=percentCritical:1000,evadePercent:100000` gives Elsword socket hit / crit options, so hits roll misses (「閃啊」) and crits (red numbers, CRITICAL burst, camera crash); Elsword's hits drive the combo counter (points, Good … Evil, HUD 連擊 / 分數); his sword swings leave CKTDGSlashTrace trails; hits fill the soul gage and 100 soul makes an orb, and Left Ctrl spends the orbs on the hyper mode (覺醒): a red outline, final damage × 1.2, the skills' _HYPER versions in a red world — `#hyper=3` starts with 3 orbs; the 劍之道 gauge fills toward vigor with X and toward destruction with Z: vigor (sky-blue) multiplies MP gain and cuts vigor skills' MP, destruction (scarlet) doubles X damage and turns a hit into a destruction rage — `#wsp=4800` / `#wsp=-4800` starts there; the in-game gauge (HP / MP / soul bars, orbs, hyper time, name and the 劍之道 gauge) sits top-left and the skill slot bar (icons, cool-time fades and seconds, the 劍之道 skill glow) bottom-centre, the NPCs show their small HP gauges and level-coloured names, a hit boss shows its multi-line boss gauge, U hides them; a boss sub-stage opens with the 「DANGER」 banner and the boss's name sliding across), or
`#pt=<system>:<templet>` (粒子 tab: one particle templet looping at the origin), or
`#xm=<player>:<templet>` (網格特效 tab: one XMeshPlayer templet looping at the origin), or
`#es=<ui|game>:<set>[&hyper=1]` (特效組 tab: one effect set played in a loop by the skill animation it belongs to, including its damage effects:
main meshes, particles, children, camera shakes).
