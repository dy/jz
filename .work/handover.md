# Handover, 2026-11-09

The owner moved the remaining compiler work to one session (jz-52). Two sessions
handed over: the integration session (branch `v1` and the batch branches) and the
decode session (the @audio/decode work, landed on main). This file holds the state
they reported and what was checked. "Reported" is their statement; "checked" was run
or read by jz-52 on the date above.

## State after the takeover (same day)

- main was fast-forwarded to `v1` (b33e45ec7). Checked before it: the stride-cursor
  miscompile below reproduces on 508428d82 (a 5-frame kernel returns 1020 against Node's
  2460 at the default and speed levels) and is gone on v1.
- v1's one red, the ratchet's slice count, was bisected by the integration session to
  f07a4a11d: the runtime's `$__gc_move` now drops dead stubs from the log as it forwards
  them, 56 loop instructions in each of the 8 slice programs that link it. Required
  work. The ratchet's file was also stale-high (float listed 1548, produced 1372), so it
  becomes an equality per host.
- The main checkout's `node_modules` held watr 5.13.3 against a lockfile at 5.13.4, and
  runs made in it were on the wrong optimizer (one `test/iteration.js` failure came from
  that, not from the compiler). Reinstalled with `npm ci`. A checkout that changes
  branch needs its install checked: `node -e "console.log(require('watr/package.json').version)"`.
- `src/optimize/liveness.js`: the 12 lines noted below were rewritten by three's next
  commit; v1's file is identical to three's tip (checked).

## Branches (as handed over)

main = 508428d82, 52 commits ahead of origin/main (6a9fbbc8f), not pushed.

| Branch | Against main | State |
|---|---|---|
| `v1` b33e45ec7 | 39 ahead, 0 behind | To land by fast-forward. Checked: main and origin/main are its ancestors. |
| `intel`, `o3`, `mem`, `minmax`, `three`, `colors`, `batch32` | 4 to 25 ahead | Reported as carried by v1 (cherry-picked, some lines superseded). Checked by added lines: of about 2,160 in the commits with no patch-equivalent in v1, 39 are absent: merged pass lists (`src/optimize/config.js`, `scripts/phase-marks.js`), the relaxed-extremes doc and check, a `pairTests` line, CHANGELOG/CONTRIBUTING lines, and 12 lines of `src/optimize/liveness.js` (three's 35ace0fcb) not yet accounted for. Delete after v1 lands and liveness.js is explained. |
| `watrbump` d631dabf2 | in main | Remove last: v1's and `/tmp/jzw/bis-wt`'s node_modules are symlinks into its worktree. |
| `perf2`, worktree `/Users/div/projects/jz-perf` | at main | Empty. Removed by the decode session with its `v-g11` scratch worktree (checked: neither is listed any more). |

Detached worktrees under `/private/tmp/jzw` (`bis-wt`, `dbg-wt`, `jzc-a`, `jzc-b`,
`main-wt`, `old-wt`): reported as scratch, delete. `dbg-wt` holds four dirty files,
reported as debug toggles.

Remote: every `origin/probe/*` branch is reported as disposable (colors, colors-ab,
colors-diag, colors-final, colors-final2, intel-1..6, mem-1, minmax-ci, minmax-x,
three, three-asm, three-ci, three-stage, three-tip, three-x, three-y, three-z, v1).
Deleting them is a push: the owner's call.

## Red

On main 508428d82 (reported; both fixed in v1):
1. Miscompile from 600b39ecb at O2 and speed. A cursor stepped by a non-literal
   stride around an inner loop indexing by it stays at its entry value:
   `for (f…) { for (i < o.n) out[pos + i] += d[i]; pos += o.h }` adds every frame at 0.
   Cause: integral-loops `hoist` admitted `cursors.has(x)`, so the inner version's
   alias `pos | 0` was taken once at the outer copy's entry. Fix 067aa3b38. Seen as
   the opt3 failure "summary: instanceof narrows a name on both sides".
2. core-wasi: 508428d82's destruct test passes a JS object. Fix b33e45ec7.

On v1 b33e45ec7:
- `perf-ratchet` slice: 230812 loop-body ops against a baseline of 230492 (CI default
  leg). Checked: the ratchet passes on main 508428d82, so one of v1's 39 commits moved
  it. Being bisected by the integration session.

Standing, same on origin/main (reported): the claims job (reference evidence stale: 30
cases missing, 58 stale rows; size against AssemblyScript on 8 cases) and the Porffor
evidence gate (alpha 13 recorded, alpha 19 required).

v1's evidence (reported): full matrix default/opt0/opt3 green locally at 067aa3b38;
integration 222 pass, 1 skip; recursive bootstrap green at 0842de6d6; CI at b33e45ec7
green on opt0, opt3, wasi, fuzz, test262, self-compile. Bench push gate at 067aa3b38,
one unpaired run: 76 strict, 3 band, 10 red, against main d631dabf2's 73, 3, 13; no
longer red hsl, worley, quatmul, threecull, threegeom; new red and unverified
wordcount (2.15× c-wasm) and gainclass (1.08×).

## Findings that were in no file

From the integration session (more in `.claude/worktrees/QUEUE.md`, untracked):
- Compile memory. The Node build of the compiler peaks near 3.2 to 3.3 GB live on v1,
  2.9 GB on d631dabf2; most of the growth comes from dd60857fd..22ef18e30. Root cause
  open. 0842de6d6 gives every Node self build an 8 GB heap, which is room, not a fix.
- The `jz` bench case's speed build: 2651 s and 9.0 GB RSS on the M4 against an 8 GB
  cap (main 7.5 GB). CI's limit is 5400 s.
- x64, not fixed. stdlib-pow: pow4's self-call stays out of line, 1.07 to 1.14× rust on
  every x64 runner. quatmul: 1.11 to 1.24× on Xeon 8573C/6973P and EPYC 9V45, leads on
  7763/9V74/8370C. crc32 against V8: the table-base-in-memarg form wins on Intel (0.98)
  and loses on AMD (0.87 → 1.00); no form leads on both.
- delayline is 1.021× slower on the M4 after o3's readInLoop: the strength-reduce pass
  now applies there.
- hwb against rust on Zen 4/5 is 1.08/1.12× and is not min/max. threegeom needs y/z
  pairing of scalar running extremes.
- A bench build made from a `/tmp` checkout (`/tmp` is a symlink to `/private/tmp`)
  misses the benchlib module override and imports `env.print`. Compare builds from one
  path only.
- CHANGELOG "Unreleased" has no lines for about 50 of the owner's commits.
- Shape-matched passes that came in with v1: `src/optimize/vectorize/ramp.js` (16-wide
  byte map) and `src/optimize/relaxed-extremes.js`.

From the decode session (its notes are `.work/decode.md`):
- Pin audit, read-only, tests not run or mutated: of the 22 decode commits 18 have
  structural pins. 414ad53dc (the counted landing `entry + K·(trips | 0)`, kind-split
  keeping a for head) has none; its only test change relaxes a negative control in
  `test/optimizer.js`. 499d332a5, 22e806bb6 and 6e46329e6 check values only.
- The class behind be07fd142: an inner loop version trusted an enclosing copy's int32
  test of a name the loop itself writes (`if (v >= 0) p += 2` past 2^31 - 1 came back
  -2147483647 for 2147483649 at O2 and speed, no counted loop involved). Pinned in
  `test/integral-loops.js`, "a cursor near 2^31 - 1 stepped in a nest keeps its value
  past the word". Any shared induction analysis keeps that test green.
- Its evidence for be07fd142, 414ad53dc, 508428d82: `npm test` 7204 pass, 1 skip;
  `test:self` 89 pass; matrix, extended, bootstrap, 262 and three not run. Paired 8
  rounds against aecdba61f at the speed tier: decode-tta 0.878× the time, webaudio
  0.981×, decode-qoa 1.043×, decode-dsd 1.020× (inside its spread).
- One kernel compile (an AIFF nest) was SIGKILLed, exit 137. Re-run alone it took 6.84 s
  and 0.6 GB peak RSS, so the session reads the kill as memory pressure from other
  processes (inference; the killed run was not measured).
- The QOA store opening, G12 showing in the plan but not in the wasm types, and
  decode-tta's grade are written up in `.work/decode.md`, "Handed over".

## Local batch branches, tips before deletion

Deleted after the landing; their content is in main by cherry-pick (checked by added
lines, see the table above). A tip can be restored while its objects are still in the
clone: `git branch <name> <sha>`.

```
96fb4fab9 intel
1a62d762d o3
54b5e6e1f mem
e2f0c0155 minmax
611fbe762 three
2d12f13af colors
62fc1e8ee batch32
```

The scratch worktree `/private/tmp/jzw/dbg-wt` (a169cb673) was removed on 2026-11-09
at the owner's word, after a check of its three modified files: the `scope.js` addition
(`unobservedStatic`) and the `frame-effects.js` guard are in main line for line, and
`inline.js` held only debug switches (`OLDS`, `OLDT`, `DBGH`).

## Remote probe branches, tips before deletion

The owner approved deleting the probe branches that have no use (2026-11-09). Checked:
each holds either `probe:` diagnostics marked not for main, or an earlier form of a
commit v1 carries. A tip can be restored while its objects are still in a local clone:
`git push origin <sha>:refs/heads/<name>`.

```
a3d50c4cb2415876c5f708011b746132f657ed74 probe/colors
ed8ae3b4ee4f18f56fb0a11453a6e06e02929a3b probe/colors-ab
cefc1321945d3553b876627480e1b0bd408d9a44 probe/colors-diag
ad49b9b9d279ddd1313a472df4108c47feb6dc7e probe/colors-final
1c14260658d33905cb414c27170da43960665b39 probe/colors-final2
ab06cc193b3b71b0c4b967c012d5a15a684b3a4e probe/intel-1
9707e1dee65d3bd1e7129907cfa673a40d0a647b probe/intel-2
ab46cc56a5ff343d04dad2d6318e253db343cba8 probe/intel-3
23e291505945bb6ae4ac12704aab69aaf6f8d656 probe/intel-4
d4df3ca365f0ade9a8dd89012a67d015e74c0870 probe/intel-5
b75321f4d3d197249e68ebb88f553113a9c3a61c probe/intel-6
54b5e6e1f4d5b3f13aa02e1af9d2fbdf3992e868 probe/mem-1
e2f0c0155ccfde746d4605486d7c0c7d328a56c5 probe/minmax-ci
13789d26fc85e62918018e32d228fc2b0f625195 probe/minmax-x
f78b03479843bca03f823dcd5b9c4679f7ccca52 probe/three
4ee428b48f8ff9670ec3a21cf6e90b68d668bbc7 probe/three-asm
f78b03479843bca03f823dcd5b9c4679f7ccca52 probe/three-ci
555903c93e6d59d4dd9dfa3297e9268caf1e932c probe/three-stage
3f8845cb329561d553e693a5fc6ff8b10f5216d7 probe/three-tip
6dba38618c397440fc45d78618b24252c56d4659 probe/three-x
84cfb634c613a3b5489a642b6eedd7897c73b916 probe/three-y
02f2a41eafd3fe8173a229c391c2bb40df841af6 probe/three-z
b33e45ec7ac0079864c622a4fabb105707b0b3e1 probe/v1
```

## Agent branches of 2026-11-10, tips before deletion

Landed on `main` by cherry-pick or fast-forward (checked: every commit's patch is in
`main`). A tip can be restored while its objects are in the clone: `git branch <name> <sha>`.

```
b8e1c2ede worktree-agent-a58529a9940a7b114   phase 2a, landed as 4329ac723..21e90c516
d19cee4b9 worktree-agent-ac6268c36a2b2510f   phase 3b, landed as d2843e18b..7b662fb90
7b662fb90 land-3b                            the landing branch of 3b, an ancestor of main
6503312a2 worktree-agent-a2d7d1a8604d1235a   phase 3c, landed as 8fe3b4c4b, 094e81fed, corrected by c956bce20
b70b0a25e land-3c                            the landing branch of 3c, an ancestor of main
108607457 worktree-agent-aab0781eee3f918ab   phase 2b, landed as 9ff0ffb2d, 7b43e61f3, 4cb52818a, 0e726f28e
0922b6a92 worktree-agent-a71932a5e8dfc1e8a   phase 2c, landed as 9ea3a640c, corrected by b0f52ced0 (the branch goes on to 2d)
b0f52ced0 land-2c                            the landing branch of 2c, an ancestor of main
69fdca41f worktree-agent-a94139a3c3b6dc7cb   phase 1b, landed as 0b3f3b09e, 69fdca41f (fast-forward)
4aaaddbc3 land-1b                            the tree 1b's batteries ran on: main's tree at 69fdca41f under other commits, not an ancestor
267ad34bb land-fixes                         eight fixes found on the way (2026-11-11), landed by fast-forward as de94b68cc..267ad34bb
```

`wasi-proc-exit` (process.exit under host:'wasi') landed as 751665c63, 803529fff,
a0638326f.

## Branches of the 2d landing (2026-11-11), tips before deletion

Checked with `git cherry` against the landing branch: every patch but the one named is
in `main`.

```
28d57ad53 worktree-agent-a71932a5e8dfc1e8a   phase 2d, landed as 9bafbb6a6 (rebased over the eight fixes, so another patch), eaf0ffabb, 1ee4305aa
080ab484c fix-oob                            the three fixes on 267ad34bb, landed as 8745d4cea, b16d106a1, 6c8338ef8; the timing base "without 2d"
dcd0f60ad land-2d                            the three fixes and 2d on 267ad34bb: the tree 2d's review ran on, not an ancestor
360770d24 land-2d-b                          the same with the subscript bump on ba71f66a6: the first full battery, an ancestor of main
642ef8a46 fix-wide                           the landing tree (the two fixes of 2d's cost in time), an ancestor of main
06a4d9cca bump-subscript                     the subscript bump, landed as 360770d24
```

Kept, not deleted:
- `worktree-agent-ad38f46bbe9197c87` (a48e8b6fe on ba71f66a6): phase 4's memo, handed
  back and held unlanded (the row of phase 4 in `architecture.md`).
- The worktree `.claude/worktrees/bump-subscript`: its `node_modules` is a real
  directory with subscript 10.8.3, which worktrees link while the main checkout's holds
  10.8.2 on disk. Remove it once the main checkout is repaired (`rm -rf
  node_modules/subscript node_modules/.package-lock.json && npm install` there).
  Repaired by the owner on 2026-11-12 (10.8.3 on disk): worktrees link the main
  checkout's modules again, and `bump-subscript` goes with the branches below.

## Branches of 2026-11-12, tips before deletion

```
32a68a16a fix-boolkey      the Boolean fix and the optional-chain and WABT fix on e245ca67e: the tree the seven legs ran on; landed as 49554075d, 7edd3de24 (cherry-picked over the example commit 0ebaad572)
e27e22a82 fix-optns        the optional-chain and WABT fix alone, the same patch as 7edd3de24
e245ca67e fix-wide         main before these fixes: the batteries' unfixed tree
726db51f8 land-b           the landing branch: the two fixes and the unused import, an ancestor of main
```

## Branches of the node-keys landing (2026-11-12), tips before deletion

```
e232efb25 land-nk                            the landing branch: the agent's four commits on 5b0a63dda and the review's three fixes, the tree the battery ran on; an ancestor of main
997ea6733 worktree-agent-aceadade46685f9fd   the node-keys agent's four commits as handed back, on 0ebaad572; landed as f9021e648, f6b4caf27, d4289e960, cf79b518f
06a4d9cca bump-subscript                     the subscript bump (landed as 360770d24); its worktree held the modules the agent's worktree linked
```

## Branches of the pass-table landing (2026-11-12), tips before deletion

```
47103b716 land-d                             the landing branch: eight commits on 6e641dbde, the tree the battery ran on; an ancestor of main
77d1d2846 fix-hosted                         the two CI fixes, the range walk (268279fc0) and the doubled loops on 6e641dbde, without the table: the base of the bench bytes; landed as f2b4a81fe, 4a7728aec, 963a49a64, 47103b716
b8d12a2bd land-c                             the two CI fixes, the agent's two commits and the facts guard: the table as first reviewed, its runners still records the table collected; superseded by land-d
5d73d262a land-5a                            the agent's two commits and the facts guard on 6e641dbde, before the two CI fixes went under them; superseded
e31f723a5 worktree-agent-af27fe75514ac7432   the 5a agent's two commits as handed back (53374f76c, e31f723a5); landed as d462f1b6e, e7e5d1fd2
b8d12a2bd worktree-agent-a7a27ad570fcecfee   the census scout's tree, land-c's tip with no commit of its own; its reports were session scratch, the plan's section on the index holds what was kept
6e641dbde land-nk                            the node-keys landing branch, an ancestor of main
```

## Branches of the 6a landing (2026-11-13), tips before deletion

```
cdc3b0711 land-e                             the landing branch: the writer's eight commits and the review's three on 6beb3dc53, the tree the battery ran on; the notes commit above it; an ancestor of main
6beb3dc53 land-d                             main before 6a: the base of the populations, the census, the bench bytes and the examples timing
07da84014 worktree-agent-a70ba6383107b4dac   the 6a writer's eight commits as handed back, on 6beb3dc53; landed as they are
93f880b86 fix-udiv                           the uint32 division fix on 21112c9aa, built beside the review run; landed as cdc3b0711 (cherry-picked)
d50ccbfbf worktree-agent-a874443978e8f17a0   the first vectorizer scout's tree, no commit of its own; its instrumentation was session scratch, its reports are `.work/maps/vectorize*.md`
cdc3b0711 worktree-agent-af1e6a4d36ea469c7   the loop-facts scout's tree, no commit of its own; its instrumentation was session scratch, its reports are `.work/maps/loop-*.md`
```

## Branches of 2026-11-14 (counter widths held, the pins, 1.0.3), tips as they stand

```
2cfadf01a fix-uext                           the counter-widths landing tree as the battery ran it: 2e9c2ffe7, the extent-guard fix (33690d097, 1267dc7a6), the writer's 3d8d3cb1c and 06d4ea856, the review's 5cf9156fc and 2cfadf01a. Held: see "Counter widths built" in the plan
2cfadf01a box-fix                            fix-uext's tip, where the writer answers the two timing defects; the integrator's trial edit (`ownValue`, `product`) was uncommitted there when it was handed over
f409da3ba worktree-agent-ac63941daac3c6ed9   the writer's two commits as first handed back (68ff8bad5, f409da3ba on 2e9c2ffe7); the branch has moved since, the writer works in it
2e9c2ffe7 land-e                             main's code before the step: the base of every timing and population of it
3d8d3cb1c (detached, worktree bis-table)     the table rule alone, cut to tell its effect from the box's: the line walk times as the base there
cd89b0b74 bench-pins                         2e9c2ffe7 and the pins (Porffor alpha 23, Bend 2.0.40, rustc 1.100.0, AssemblyScript 0.28), pushed to origin for the probe (run 43567712864); these notes go on top
6756402e0 ref-run                            the same pin commit on 2cfadf01a, superseded by bench-pins
1c78b2d3d release-1.0.3 (worktree rel-103)   v1.0.2, with its own node_modules (subscript 10.8.1, watr 5.13.2): where 1.0.3 is ported
557fbd525 worktree-agent-a9152ef4a00edbebc   the counter scout's tree, no commit of its own; its reports are `.work/maps/counter-*.md`
```

Scratch that is not in the repo and would be lost with the session directory: the
populations (`boxpop`, `boxpop2`, `boxprobe` 1 to 3, `mergeprobe` 1 to 3, `cwpop`,
`uextpop`, `udiv`, the four `vec*`), their harness, `popbattery.sh`, `battery.sh`, the
timing scripts (`exbpair.sh`, `pagepair.sh`, `pagealone.sh`, `pagefixed.mjs`,
`linekern.mjs`, `lkcount.mjs`), `relcheck.mjs`. They belong in the repo's generated
suites and `scripts/`; not moved yet.

## Branches of the counter-widths landing (2026-11-14), tips before deletion

```
afc2446f3 box-fix                            the landing tree: the uint32 extent guard, the table rule, the box, the review's fixes, the tier, its absorption, the cold mark set false; these notes go on top
2e9c2ffe7 land-e                             main's code before the step: the base of every timing and population of it
756d7282f worktree-agent-ac63941daac3c6ed9   the box writer's tree as last handed back (the tier and its absorption are cherry-picked from it)
7c5e46f01 v1.0.3 (tag)                       the release line's six commits; its branch release-1.0.3 and bench-pins are deleted on origin
```

Writers at work as this lands, each in a worktree off afc2446f3: counters by a bound test
in the planner, the loop's description (6b), the exact lane and `relaxedFloat` (9a), the
checked peephole table (8), the effects summary (7a, off the import fix `import-writes`).

## Branches of the five-hand-backs landing (2026-11-15), tips before deletion

```
acd02157e integrate                          the landing tree: main (e588b3b33) and 40 commits: the counter writer's two fixes, phase 8, 6b, 9a, the import fix, 7a and the review's four; these notes go on top
238aedd6e worktree-agent-a4519a2dc39ff972e   the counter writer's tree. Its tip is the tier that tests a counter's bound, not landed ("Counters by a bound test" in the plan); its a047f51d0 and ada395f86 are landed as fe734da8c and 260de4584
e2f689420 worktree-agent-ad228c2e8db2ec3e7   the phase 8 writer's tree, landed whole (eight commits, each patch-equal to one of the landing's)
261ced79d import-writes                      the import fix as first cut (c835d2aac, 5dff9fc29 and two briefs), landed and then subsumed by the effects summary
```

At work or held as this lands, each in a worktree off acd02157e:

```
21673f8d7 worktree-agent-af3f6d07ee6e728c6   6c's writer (the tip when this was written)
d9b70dc24 worktree-agent-a0535e0f76860e45e   7b's and 7c's writer (the tip when this was written)
9102a64c5 worktree-agent-a71b879e01b0977a5   9b handed back: the held-out lane, to land next with the five fixes its fixture led to
a48e8b6fe worktree-agent-ad38f46bbe9197c87   phase 4's memo, held by the owner's decision
```

Scratch of this landing, not in the repo, beside what is listed above: the populations
`reentrypop` (a host function that calls back), `boundwrap` (a bound that is a sum),
`tierpop`, `p7check`, `p7more`, `p8check`, `memfuzz` and `memfuzz2` (the phase 7 scout's
aliasing fuzz), the writers' `pop` (9a), `pcbpop`, `boxlenpop` and `entrypop`; the
review's harness `intreview.sh`; the timing scripts `alltimes.sh` (every bench case,
two trees), `stepbis.sh` (a case built at each of several commits), `wasmalt.sh` and
`fixedalt.sh` (a page on a fixed plan, two trees).

## Branches of the landing of the five fixes and the held-out lane (2026-11-15), tips before deletion

```
9102a64c5 worktree-agent-a71b879e01b0977a5   9b's writer's tree: 3fc396ba1 and 9102a64c5, landed as 4f74e5006 and 13f00eb3d
9b938315a (no branch, a scratch worktree)    the integrator's four fixes on acd02157e (4af3c66de, bf974bdae, 57ab7a8ae, 9b938315a), landed as 3e43a1e19, 4fa0fb34a, 8fc82cf25, 2bab745c7
```

At work or held as this lands:

```
9a6971aa5 populations                         the integrator's: the try population, the finalizer population, forward-checked.js's catch clause (on 2bab745c7)
e52d23ad5 worktree-agent-a29e352754b8f20da   the populations' ports (sixteen commits to 11f24c1ef, accepted), then at work on a hang it found: a host function that calls an export back, levels 2, 3 and speed
4524efb83 worktree-agent-a2790de10cf3d3dfc   the exception edge's writer (`.work/exception-edges.md` on that branch): six wrong answers of one class, at work
ccc68ef24 worktree-agent-af3f6d07ee6e728c6   6c's writer: its twelve commits (to e17a85616) reviewed, at work on two wrong answers of the vectorizer older than them
5d7b0c6fe land-6c                             the review tree of 6c: `populations` and the twelve commits
f5fac8880 worktree-agent-a0535e0f76860e45e   7b's and 7c's writer: handed back, fireflies 4.1% and dwa 2.5% slower by the least of sixty, unsettled
238aedd6e worktree-agent-a4519a2dc39ff972e   the tier that tests a counter's bound: not landed, the owner has not ruled
```

watr 5.13.7 (pushed 2026-11-15, the npm release the owner's) fixes `outline`, which shared
one helper between two expressions whose locals repeat at other positions (`size`); jz's
pin is 5.13.5 until it is published.

Deleted with nothing landed, on the owner's word (2026-11-15):

```
a48e8b6fe worktree-agent-ad38f46bbe9197c87   phase 4's memo (on ba71f66a6: `src/optimize/memo.js`, 490 lines, and `test/memo.js`); `.work/phase-4-compile-time.md` and the plan's row hold what it measured
```

Scratch of this landing, not in the repo: the population `trypop` (a parameter of two
kinds used ten ways in five try forms, 2,800 programs, each beside a twin with no try;
on its way into the generated suite as `test/try-population.js`, branch `populations`),
the probe of the binding split's crash, and esbuild's bundle of a CommonJS import (the
test in `test/features.js` carries its text).

## Branches of the land-c landing (2026-11-16), tips before deletion

```
5d3f9d9ae land-c                             the landing branch as the battery ran it: land-b and seven more (the hang fix, the hosted leg's three skips, the held-out lane's two, watr 5.13.7, the -o directory, subscript 10.8.4), on f7092c17b. For main it was replayed over the dataset's refresh bf4e75ff6, where it is ea0795b7d; not an ancestor of main
b49b003c9 land-b                             the populations, 6c and the exception edge on f7092c17b: the tree of the first battery, stopped after its self-compile leg; abd8fd14b on main
5d7b0c6fe land-6c                            6c on the populations, before the exception edge; superseded
9a6971aa5 populations                        the integrator's three commits and the sixteen ports' base; its last is 96ad796d7 on main
ccc68ef24 worktree-agent-af3f6d07ee6e728c6   6c's writer, landed as 49a1a75b9 to f8ec7f7fe
4524efb83 worktree-agent-a2790de10cf3d3dfc   the exception edge's writer, landed as cdb188e97 to abd8fd14b
964a137b5 worktree-agent-aa7af9dd572a6b3b7   the held-out harness's writer, landed as 7795bde16, c97822437
83f6f07bb worktree-agent-a999c751978a0f58a   phase 10's guide, eleven commits on 5d3f9d9ae, landed as b4061dd72 to a79b59c52, with f1e4472d4 after them (its pointer to the old file, renamed for main)
```

At work when this was written, each on the next landing tree `land-d` (the guide's tip
and above): `worktree-agent-a0535e0f76860e45e` (7b, 7c, the counted copy),
`worktree-agent-a8c9abf4b664de951` (the tests' comments and nine deletions),
`worktree-agent-a29e352754b8f20da` (the hang's writer: the reset of a shift, shifts as
the module starts, the store through a binding the call made; next the reset of a Map,
a Set and an object's string field). `worktree-agent-a4519a2dc39ff972e` (238aedd6e, the
counter's bound tier) is still not landed and not ruled on.

The pins: watr 5.13.7 and subscript 10.8.4, both published 2026-11-16; the main
checkout's `node_modules` holds them once `npm install` is run there (worktrees of this
session linked a directory of links to the two checkouts meanwhile).

## Branches of the land-d landing (2026-11-16), tips before deletion

```
e521f93b8 land-d                             7b and 7c, the tests' part of phase 10, the reset of a shift, shifts as the module starts and the store through a binding the call made, 29 commits on 9d0bf1ec2
9d0bf1ec2 land-c                             main as the land-c landing left it
2d83eb5a6 worktree-agent-a0535e0f76860e45e   7b, 7c and the counted copy's writer, landed as dcd903159 to 650e3f5b9 and b2dcc75c8 to 4f8e40cd1
d43bd2d0b worktree-agent-a8c9abf4b664de951   the tests' writer, landed as 185dbcd8e to 147558ec2
```

At work when this was written, each on the tree after this one:
`worktree-agent-a29e352754b8f20da` (the reset's writer): f5537a47b, five commits on
e521f93b8 (a Map's, a Set's and a dictionary's table and an object's field made at start
read as they started; the slot log deleted), checked and waiting for its battery; now on
a Map's lookups (phase 11, class C). `worktree-agent-ac3852370d29a350c` (the array
store's writer): dba289f85, nine commits on e521f93b8, checked; rebasing onto f5537a47b,
then on what an array holds (class B). The briefs for three more writers are session
scratch (`brief-gate.md`, the data-form gate; `brief-forin.md`, the for-in fact the
fixed subscript loses; `brief-ci.md`, the hosted suite split over CI jobs).
`worktree-agent-a4519a2dc39ff972e` (238aedd6e, the counter's bound tier) is still not
landed and not ruled on.

The briefs and the scouts' maps named above (`.work/phase-*.md` but 9b's, `.work/maps/`,
`counter-widths.md`, `node-keys.md`, `exception-edges.md`, `populations-port.md`) are
deleted: `git show df1f0a143:.work/<name>`.

## Branches of the land-e landing (2026-11-17), tips before deletion

```
4157cd976 land-e                             the landing branch as the checks ran it, 49 commits on 92d14e2ba; the record's commit after it
661b51a8f worktree-agent-a29e352754b8f20da   the reset's writer: C and D landed as d6e2ddad6 to 8a4fe07dc, the hang fix as 62ff8a67a, 74901a0d8, the Map finds as ad1fc6d1d to 97d520a45; its last three (the threshold after the exit test, the stress switch, a loop's first walk) were taken over by the compaction's writer
81ebe4a1e worktree-agent-a0a76341c63c68a13   the data-form gate's writer, landed as a29ec8d31
815b3c9e2 worktree-agent-a905fc21058d63473   the CI split's writer, landed as fde6cd535
7d1b37b6a worktree-agent-ae6b74456898f3f46   the lift's writer, landed as 924660154 to 656168edb (the guards change set aside, not landed)
397ccc486 worktree-agent-a951f3f2388f0c6cc   the for-in fact's writer, landed as 381e07647
e667b22fb summary-array-n-l0                 the summary test restated for level 0, landed as 4157cd976
9d0bf1ec2 land-c                             main as the land-c landing left it
```

At work or queued when this was written, each for the tree after this one:
`worktree-agent-a1be0465fdf269fbe` (the compaction's writer: 529b7d23b, three fixes of
wrong answers, the stress form, the walk's scratch by the work, the host's walk by its
threshold, a window a site); `worktree-agent-a417d57c6f092b160` (the holders: 6f2f50491,
on class B's tip e40ffa0ac; first the filled array's mark, a wrong answer this tree
has); `worktree-agent-ac3852370d29a350c` (class B's second part, e40ffa0ac, five
commits, handed back); `worktree-agent-a5f89d0c0c9d7eb2f` (the hoist's writer,
8151718b2: constants read through a temporary to land, the identity folds and the load
sinking held); `kinds-ada0` (cbed52d9b) and `decoders-ada0` (099c77415, the sums in
lanes, held for the bench's parity by tolerance) and `worktree-agent-ada0cb75ccefb0bf6`
(the relaxed floats' writer, now on comparisons); `rulings` (2df97ce3d, the tie band of
8%). `worktree-agent-a4519a2dc39ff972e` (238aedd6e, the counter's bound tier) is still
not landed and not ruled on.

The landing check ran 13 legs in a row and took over six hours before it was cut (the
owner: "anything above 1h is something wrong on our side"): its hosted suite was left to
CI's split job, which this push runs for the first time. The briefs of this landing's
writers are session scratch (`brief-lift.md`, `brief-hoist.md`, `brief-relaxed.md`,
`brief-compact.md`, `brief-holders.md`, `brief-red.md`, and for the next tree
`brief-tests.md`, `brief-lanes.md`).

## Branches of the land-g landing (2026-11-17), tips before deletion

```
39a68420f land-f                             the tree as its first check ran it (17 commits on d58dde69e); the check found the rebinding bug of 24125bd05
3ca2082ab land-g                             the landing branch as the checks ran it: land-f and three commits; the record's commit after it
4157cd976 land-e                             the earlier landing branch, kept until the audit's readers ended
2df97ce3d rulings                            the tie band, landed as 2e26b7e00
e40ffa0ac worktree-agent-ac3852370d29a350c   the element facts' second part, landed as 62c739470 to 24125bd05
```

At work or queued when this was written, each for the tree after this one:
`worktree-agent-a417d57c6f092b160` (the holders, handed back at 7306b6dec: 18c52e9fe a
receiver that may be missing joins the split, dc8898829 the gate's measure, 7306b6dec a
covering loop the split rewrote; its tip carries the rebinding bug of its base, fixed on
main by 93a515485); `worktree-agent-a1be0465fdf269fbe` (the compaction's rules, not
handed back); `kinds-ada0`, `decoders-ada0` and `worktree-agent-ada0cb75ccefb0bf6` (the
relaxed floats' writer: comparisons, B2; the sums in lanes held); the hoist's writer
`worktree-agent-a5f89d0c0c9d7eb2f` (the identity folds and the load sinking held);
`worktree-agent-a4519a2dc39ff972e` (238aedd6e, not ruled on); `tests-time` (the
test-time chain's tree). Workflows running: `jz-tests-time`, `jz-wave0` (the parameter
default, the descriptor, the compile's leftovers, the limits, toPrimitive, the hosted
compiler's helper dependencies, the parser's nested calls in /Users/div/projects/subscript),
`jz-words` (an integer element's word by the level's rule: land-e's callback on x64),
`jz-nanbox` (a NaN's bits never make a box), `jz-settle` (the bench after the tiers
settle). Done this day: `jz-110-audit` (the plan of 1.1.0), `jz-live-compile` (the
kernels' compile cost: a design and its critic), `jz-x64-gaps` (seven cases read on x64:
a plan and its critic). Their outputs and the briefs are session scratch.

Tools found or made this day: `.github/workflows/bench-probe.yml` times a commit beside
the tree on one x64 runner (`base`), and the same builds under V8 flags (`node_flags`);
`bench/lowering.mjs`, printed by examples-perf on three targets a push, is the tree's one
measurement of lowering forms; VS Code's universal binary runs as Node in x64 mode under
Rosetta (instruction counts, not Intel's latencies). Two compilers loaded in one process
share the parser's registrations and the second fails to parse: build each tree's output
in its own process.

## The land-h landing (2026-11-17, the evening)

```
39186ffed land-h   main (85e229c76) and one commit: plasma's lift back; the record's commit after it
```

Handed back since the land-g record and waiting for the next tree: `kinds-ada0`
(3b574224d a loop whose counter is tested with an offset, 185a661f5 an exported
parameter kept as the program's own calls pass it, 531d5a8f8 a BigInt compared with a
string and with a number); `worktree-agent-a1be0465fdf269fbe` (the compaction's twelve
commits, tip edac56627; 3ebce5115 goes straight after 2d03ca18c). Started since:
`jz-baseline-tier` (done: `tier/plan/plan.md` and its critic), `jz-audio-a` (typed
arrays' static `of`, a throw while a module starts, an import in the middle of a line).

## Branches of the land-i landing (2026-11-18), tips before deletion

```
3592bf8dd land-i                             the landing branch as its second check ran it: main (7ec77254c) and 20 commits; the record's commit after it
a0ef2262d (land-i, 18 commits)               the tree as its first check ran it; the check found be5777019's kernel
7306b6dec worktree-agent-a417d57c6f092b160   the holders: landed as 809e342e4, b89506283, be5777019
531d5a8f8 kinds-ada0                         the relaxed floats' writer: landed as a3a164b9a, 0fb954d28, 6eda696f5
edac56627 worktree-agent-a1be0465fdf269fbe   the compaction's rules: landed as 30989e452 to 2d8ba71cb
39186ffed land-h                             the earlier landing branch, the base three workflows name
3ca2082ab land-g                             the landing branch before it, the base the words, the box and the bench workflows name
```

Handed back and waiting for the next tree: `worktree-wf_4473d3a7-3a9-1` (the bench after
the tiers settle, nine commits on 3ca2082ab, tip 9fccec9ad; its last is the integrator's:
the pair rule in the chart and the ledger, the README's method paragraph left as main's
until a dataset is measured by the rule; `settle-result.json` in the session scratch is
the workflow's whole result). Held as before: `decoders-ada0` 099c77415 (the sums in
lanes), `worktree-agent-a5f89d0c0c9d7eb2f` 8151718b2 (the identity folds, the load
sinking), `worktree-agent-a4519a2dc39ff972e` 238aedd6e (not ruled on). Workflows running
when this was written: `jz-words`, `jz-nanbox`, `jz-audio-a`, `jz-wave0`, `jz-tests-time`.

The check of a landing tree: `land.sh` in the session scratch (three core legs, lint, the
file audit, bench bytes by hash against a base, `test:self`, the integration suite, the
examples twice). It reads no kernel's loop shape under a set level: test/minimal-output.js
skips there, and the default leg alone runs it. A writer whose change takes a fact away in
the summary runs that file at the default level before it hands back.

## Branches of the land-j landing (2026-11-18), tips before deletion

```
97fa559ee land-j                        the landing branch as its check ran it: main (7125c4739) and 18 commits; the record's commit after it
9fccec9ad worktree-wf_4473d3a7-3a9-1    the bench after the tiers settle: landed as c3ac25e71 to d4b1ca84c
699464d78 worktree-wf_14e8e92f-2ea-2    the word read off memory: landed as 71f2f063b to 395b88e48
```

Handed back and waiting for the next tree: `worktree-wf_757e86d3-74a-1` (the embedding
lane's small ones, seven commits on 85e229c76, tip 26ea299f6; then its hash to the audio
session). Held as before: `decoders-ada0` 099c77415, `worktree-agent-a5f89d0c0c9d7eb2f`
8151718b2, `worktree-agent-a4519a2dc39ff972e` 238aedd6e. Workflows running when this was
written: `jz-nanbox`, `jz-wave0`, `jz-tests-time`. The workflows' whole results are
session scratch (`settle-result.json`, `words-result.json`, `audio-a-result.json`).

Probes of this day, session scratch under `own/`: `rebind4.mjs`, `rebind5.mjs` (a module
literal over a binding the program writes), `holemix.mjs` (a hole read twice), `numprops.mjs`
(arrays that hold number-named properties), `afill2.mjs` (a kernel's loops by the forms a
test asks for), `foldkept.mjs` (which module literals still fold away).

To do after this landing: the x64 probe of callback, polytri and the word's other moved
cases against 7125c4739, and the revert of polytri's form if it loses there; the gate
`test/bench-claims.js` does not ask a dataset for `meta.passes`; the first reference run
by the pass rule, with the README's method sentence in the commit that brings its data.

## Branches of the land-k landing (2026-11-18), tips before deletion

```
3da3e688f land-k                        the landing branch as its check ran it: main (e46e3705c) and seven commits; the record's commit after it
26ea299f6 worktree-wf_757e86d3-74a-1    the embedding lane's small ones: landed as 3474662e4 to 3da3e688f
```

Waiting, each named in the record: `land-l` (this tree and `tests-time`'s eight, 182eb94ae
to d22ffe40f; the chain's fifth step still being written on `tests-time`); `wave0-loops`
(scratch worktree `w0-loops`, tip 8837fce12; its d3372be72 adds a test to test/optimizer.js,
which land-l's split deletes: move it to the split file when both meet);
`worktree-wf_00b2d799-cc8-10` 782b0c991 (the hosted helper dependencies);
`worktree-wf_00b2d799-cc8-17` b39e6aa36 (Symbol.toPrimitive);
`worktree-wf_00b2d799-cc8-12` 1f6989576 (the limits, a writer repairing its gate);
`nested-call-parse` ce53752 in /Users/div/projects/subscript (a writer repairing a tree).
Workflows running: `jz-nanbox`, `jz-tests-time`. Briefs of the two repairs: session
scratch `w0-fix/`.

## Branches of the land-l landing (2026-11-18), tips before deletion

```
8f1cec4f8 land-l                         the landing branch as its check ran it: main (a27648bc1) and 27 commits; the record's commit after it
4b907722a tests-time (first eight)       landed as 182eb94ae to d22ffe40f; the branch goes on (step five being written)
782b0c991 worktree-wf_00b2d799-cc8-10    the hosted helper dependencies: landed as 445f0af99, 3d8b5caa0
b39e6aa36 worktree-wf_00b2d799-cc8-17    Symbol.toPrimitive: landed as ce9a6ed0f to 1b53404e4
8837fce12 wave0-loops                    wf_00b2d799-cc8-1's twelve and the integrator's fix: landed as b9c9bbbdd to 8f1cec4f8
```

`tests-time` from here: its later steps are picked from 4b907722a on (the branch's own
base is 4157cd976; its first commit's split of test/optimizer.js met six lines main had
added, now in test/optimizer-unroll.js, and d3372be72's unit test is in
test/optimizer-induction.js: a later pick that touches those two files is checked by hand).
Comments that still say the scan drops helpers in the hosted compiler: module/array.js
131-135 and 306, module/collection.js 334-340 and 357-358, module/json.js 241-243,
module/typedarray.js about 3096, module/string.js about 225, src/wat/assemble/stdlib-pull.js
601-605, test/self-compile-includes.js (header, test name, message).
Writers at work (Agent tool, briefs in session scratch): `w0-fix/brief-limits.md` on
`worktree-wf_00b2d799-cc8-12`; `audio-b/brief-audio-b.md` in a worktree of its own.
Workflows running: `jz-nanbox` (repair), `jz-tests-time` (step five).

## Branches of the land-m landing (2026-11-18, the night), tips before deletion

```
93bd6202f land-m                         the landing branch as its check ran it: main (86df52211) and 13 commits; the record's commit after it
1a748c898 worktree-agent-ab0f34829902a23e5  the embedding lane's six (c5d1c3520 to 1a748c898): landed as c442b6f39 to d75c13129
93bd6202f land-m-fix                     scratch worktree `bisect-m`, where the two regressions were bisected
```

Waiting: `land-o` f28925d2c (land-m at 69271d30a, the limits' 21 commits of
`worktree-wf_00b2d799-cc8-12`, c8d17fdfa and f28925d2c; lacks 94d20af3a and 93bd6202f:
rebase onto main); `land-n` b86e68e60 (land-m at d8fb5aecd and the NaN box's 17 of
`worktree-wf_cc3b338f-0f7-2`); `nanbox-rest` (the follow-up writer, brief in session
scratch `nanbox-w/brief-rest.md`); `tests-time` (steps five to nine); `decoders-ada0`
099c77415 and a5f8's 8151718b2, held. watr `encode-locals-linear` c6459c7 (scratch clone
`w0-fix/limits/watr`) and subscript `nested-call-parse` 65ce463: not pushed, the owner's.
The landing check from here: `LEGS="wasi default inv3 opt0" sh land.sh <tree> <tag> <base> 8`,
and the touched test files on a fresh hosted compiler (`hosted-some.mjs`) before it.
A wall-time bound that fails inside a loaded check (test/perf.js, examples/bench.mjs) is
rerun alone before it is believed either way.

## Branches of the land-o landing (2026-11-19), tips before deletion

```
48b221b29 land-o                         the landing branch as its checks ran it: main (5f3865889) and 29 commits; the record's commit after it
e473d681a fix-len                        the length read by the closure, on main: landed as 1404dfd3f
6b49e4f3e worktree-wf_00b2d799-cc8-12    the input limits' 21 commits, before the rebase: landed as 62debf945 to ebb10c430
1a748c898 worktree-agent-ab0f34829902a23e5  the embedding lane's six, kept past land-m for the hash the handover had wrong
```

Waiting, each to review with the integrator's own probes before it lands:
`nanbox-rest` 13c8dd1de (26 commits on `land-n` b86e68e60, which is land-m at d8fb5aecd and
the NaN box's 17: the armed check `assertNumberBitsUnread` and what it named; rebase onto
main; it grows three*, webaudio and polytri at the optimizing levels, so time them first);
`tests-time` 99cfc1c3f (the test-time chain's nine steps, each written by one agent and
checked by another; scratch worktree `tests-wt`; the workflow's journal holds each report);
`decoders-ada0` 099c77415 and a5f8's 8151718b2, held. watr `encode-locals-linear` c6459c7
(scratch clone `w0-fix/limits/watr`) and subscript `nested-call-parse` 65ce463: not pushed,
the owner's. Two briefs written and not launched: session scratch `audio-c/brief-helpers.md`
and `audio-c/brief-facts.md`.

The limits follow-up, to brief: a bound on the nesting of what jz hands watr (the call
chain under WASI, the index chain of 1,000, the gate's ten rows that fail at the default
level); the hosted entry naming a walk's overflow; the cubic time of a member chain behind
an optional chain; test/hosted-costs.json timed again.

## Branches of the land-q landing (2026-11-19), tips before deletion

```
1644ad9c3 land-q                              the landing branch as its check ran it: main (9d56c891c) and 8 commits; the record's commit after it
dd37b29b4 worktree-agent-af522bdeb69710f9e    the audio helpers, six commits and two follow-ups on bd6def506: landed as 7d4967e76, 0fb2ac173, 655c9874b
f8ad60e53 worktree-agent-a9ec23575a85c3d81    the limits round two, five commits on 9d56c891c: landed as 5dd373663, e1aecffbc, 2c5a6c321, 513c85b8b, 1644ad9c3 (the branch goes on: the block fix)
```

Staged behind it, each reviewed with the integrator's own probes:
- `land-r` (c8504267d): land-q and the audio facts' eleven commits (names and fields decide nullish tests; a store proves its name an object, each part that may not run walked apart; two wrong answers of main fixed: a folded test as a call's one argument, a proof past a sibling closure's clear). 203 programs of mine and 35 more answer as Node on its tip. Its check is next.
- The NaN box (`nanbox-rest2`, bcb69549d, 47 commits): passes closret (0 of 448), the routes and the probe; back with its writer for the rebase onto land-r, the times on a quiet machine and two data-forms rises.
- The block fix (the limits writer, on f8ad60e53) and the tests' close-out: out.

Waiting on the owner: watr's release (the encoder fix c6459c7 and the seven commits of `limits-depth` in `limits-w/r2/watr`); subscript's `nested-call-parse`; whether probe branches may be pushed.

## Branches of the land-s landing (2026-11-19), tips before deletion

```
82b9008ea land-s                              the landing branch as its check ran it: main (dbf9beb10) and 11 commits; the record's commit after it
e77e5c278 worktree-agent-a9c66c8c6d26bba8c    the audio facts, twelve commits on 9d56c891c: landed as 33b5ef3dc to 82b9008ea (8d252c743 and e77e5c278 as one)
c8504267d land-r                              the same eleven on the landing before the record: superseded by land-s
```

Left standing, no writer at work (the owner stopped them on 2026-11-19):
- `nanbox-rest2` (bcb69549d, 47 commits on 9d56c891c): the NaN box. Passes closret (0 of 448), the routes and the probe. Owed: a rebase onto main (conflicts in module/number.js, src/summary/index.js, test/data-forms.json), the messages' stale hashes, times on a quiet machine, the two data-forms rises.
- `worktree-agent-a9ec23575a85c3d81` (f8ad60e53 and uncommitted work): the block fix by position (a bare block dropped whole where its first statement is no statement keyword's; `limits-w/review-2/cases-blocks2.mjs`).
- `worktree-agent-afab4ffb7d6879342`: the tests' close-out.

Waiting on the owner: `npm install` for jz's bumps (watr 5.13.8, subscript 10.8.6 with src/parse.js:461-467 deleted); the reference run; whether probe branches may be pushed.

## Branches of the land-t landing (2026-11-19), tips before deletion

```
fa11e4fa3 land-t                              the landing branch: main (8db0e890e) and the block fix; the record's commit after it
f8ad60e53 worktree-agent-a9ec23575a85c3d81    the limits round two (landed in land-q) and, uncommitted in its tree, the block fix: landed as fa11e4fa3
```

## Branches of the land-v landing (2026-11-19), tips before deletion

```
baa2ae55d fix-v                               the landing branch: main (6bc58eabd), the sole call's loop (66983ee46) and the label's early errors; the record's commit after it
```

## Branches of the land-x landing (2026-11-20), tips before deletion

```
2b73d089f bump-x      the landing branch: main (f0a5956e8), the two dependencies (56324e3e3) and the member gate; the record's commit after it
dca908186 bump-w      the first build of it, the method's node at its `{`: failed its check, superseded
2e0b2fb57 oo-w        on bump-x: the reserved-word method names and the array's `with` (1ca15361d), the bound class expressions (2e0b2fb57); not checked on the legs
0c430196a fix-v       the reserved-word commit as first written, on f0a5956e8: superseded by 1ca15361d
```

## Branches of the land-y landing (2026-11-20), tips before deletion

```
1d1a497a4 oo-w        the landing branch: main (41ea18ca2), the reserved-word method names, the bound class expressions, the renamer, the CommonJS linker; the record's commit after it
d378bd002 ctor-w      on oo-w: a constructor function that is only constructed folds to a class (uncommitted in its tree, unfinished)
```

## Branches of the land-z landing (2026-11-21), tips before deletion

```
7b0538909 land-z      the landing branch: main (e7fa2008f) and eight commits; the record's commit after it
913bb0735 ctor-w      on e25c3b4ad: the constructor-function fold and a constructor's return as first written (land-z's 75b271efa, 5b4cde057)
84ba1ae6c alias-w     on ctor-w's 4b002a1e6: the early reads, the second flattening, the linker's direct binding (land-z's 54083a3a5, 74f7cc1d9, 35c77c380)
cf8956215 grow-w      on 4b002a1e6: the transitive keeps and the descending counter (land-z's ac8db0ef5, 49d12e7bb), then the descent from the length (cf8956215): not landed, the next landing
```

## Branches of the land-aa landing (2026-11-21), tips before deletion

```
bcbec7004 land-aa     the landing branch: main (094bd1072), the descent from the length, the cursor's extent, the bench driver's `[why]` line; the record's commit after it
1b0a89c56 run-w       on land-aa: the store of a property through an array that may be missing, the lanes of a record that may be missing, the guarded element runs: checked next
cf8956215 grow-w      the descent as first committed (land-aa's 5c40977eb)
```

## Branches of the land-ab landing (2026-11-21), tips before deletion

```
194576713 vec-w       the landing branch: main (2b01e3aba), the store of a property through an array that may be missing, the lanes of a record that may be missing, the guarded element runs, the refused lift, a run that stores; the record's commit after it
411fc3cb0 (no ref)    the tree the check ran on: vec-w before the vector fix's message was rewritten
d44103f68 run-w       the first three commits; its check failed on WASI and armed level 3 (a run of reads alone)
          hull-w      on 411fc3cb0: a recursion's argument range, one commit marked not for landing, and the dispatcher's reachability uncommitted
```

## Branches of the land-ac landing (2026-11-22), tips before deletion

```
5a0100e84 land-ac     the landing branch: 14 commits on a107b46e0 (main 66812d093 and the held-out lane's two records); the record's commit after it
f4c0762f4 (no ref)    land-ac as its sixth check ran it and passed: before a body that never returns was kept a call (jessie 1.015 to 1.019 times main's time)
1ba0a244f (no ref)    land-ac as its fifth check ran it: the splice of bodies that throw without its rule for arrows (decode-qoa 130 MB)
2d1d22256 (no ref)    land-ac as its fourth check ran it: before the tuple return's fix and the destructuring tests' correction
a7aa01249 rng-w       the branch as first built and twice checked: the listing's commit that claimed a gain, the frame census's miscount
190d7bd83 acc-w       the accessor's fix as first committed (land-ac's fed47c0d8)
54e0f1275 hull-w      a recursion's argument range before it was split into land-ac's commits
          next-w      on the land-ac of the fourth check: a while that spells a for, the retired dispatchers and binders; the next landing, to be rebuilt on main
39d0962be bench-versions  on a107b46e0: the rivals' current releases pinned, each lane's versions in the bench page's tooltips; lands after this
```

State kept outside the repository: `/Users/div/projects/jz/.claude/worktrees/tools/` (the landing scripts under `own/`, the bench bytes of each landing `bh-*.jsonl`, the probes, `notes.md`). There too, for phase 12: `keep/arrow-rule.patch` (a local arrow's splice taking a body with a `throw`, a `break` or a `continue`, with its two tests), `own/mutant-arrow.sh`, and the analogs `probe/k-release-a.js` to `-f.js` with `probe/heap-growth.mjs`. The session's scratchpad was emptied by a cleanup on 2026-11-21 and holds nothing that is needed.

## Branches of the land-ae landing (2026-11-22), tips before deletion

```
9d5e7a75d land-ae     the landing branch: 4 commits on 0a9e1b801 (main c59c3a568 and the held-out lane's two records); the record's commit after it
d3a226f74 next-y      the six commits first built for this landing: the two of the rivals' releases, the while that spells a for, the retired dispatchers, the iteration's cut, the perf bars. Its check stopped at the listings (spellings 42 gaps to 82, the data forms' `@this` cells)
339744bec next-x      the while and the dispatchers on c59c3a568 (worktree next-x, its working files the cut and the perf bars as landed, and test/perf.js with the three assertions the while needs): where their rework starts
          key-w       on 9d5e7a75d, uncommitted in its worktree at this record: a key a store inserts is kept (the note `$__ink`, the census's `siteKeyed`); its message msg/key.txt, its mutations own/mutant-key.sh. The next landing
a8cbbf12f bench-v2    bench-versions' two commits on c59c3a568, the tooltip's one line added (landed as fb250ac96 and 793ee2a54)
39d0962be bench-versions  the agent's branch as it left it, on a107b46e0
c59c3a568 land-ac     the landing before
```

Under `/Users/div/projects/jz/.claude/worktrees/tools/` for what comes next: `probe/pass-bisect.mjs` (a program at a level with each pass off alone: which one makes a wrong answer), `probe/levels-of.mjs` (a program's `run(n)` at every level against Node), `probe/spell-abs.mjs` (the loop ops of each spelling of a corpus program, absolute), `probe/k-static*.js` and `probe/k-keyfresh-*.js` (the key's analogs), `probe/k-release-g.js` (the cut's), `keep/ad-listings/` (the two listings as the six commits moved them).

## Branches of the land-al landing (2026-11-22), tips before deletion

```
dd8ee9ca5 key-w       the landing branch: 3 commits on aa8b6ac86 (the fix 466757bbe, its listings a6dd030ef, the level 3 assertion dd8ee9ca5); the record's commit after it
7c758d0eb (no branch, an object the next collection may drop) the fix's first form, the kernel keeping the key and every keyed site asking it: its check stopped at the listings (the string-keyed counters' bar 66 ops and a call dearer)
d3a226f74 next-y      as in the record before: the while and the dispatchers, held at their listings
339744bec next-x      where their rework starts
aa8b6ac86 land-ae     the landing before
```

Under `/Users/div/projects/jz/.claude/worktrees/tools/` for what comes next: `own/mutant-key.sh` (the twelve mutations; `ONLY=Yn` runs one), `probe/key-mem.mjs` (the counting helper's memory at each level and whether the helper stays a function) and `probe/key-mem-wat.mjs` (the lines of its loop that touch the heap's top, the flag, the note or the compaction), `probe/loop-keys.mjs` (where a loop's check reads the note), `probe/k-static*.js` and `probe/k-keyfresh-*.js` (the analogs), `time-key2.out` and `time-key2b.out` (the timing against main).

## Branches of the land-aq landing (2026-11-23), tips before deletion

```
714676b57 land-aq     the landing branch: 8 commits on d0d5ae5b1; the record's commit after it
132508cee land-ap     the same tree, its seventh commit's message stating the spellings as 42 of 470 where the branch has 14: replayed as land-aq
0e0766e4e spell-w     the accumulator's bound, its listings, the atoms' path and the nest's test, on 9e7dd971b
098622809 forms-w     the object cells and the getter's fix, on d0d5ae5b1 (37f9f03e6's message calls static counts "each pass")
bd67ac5b0 release-1.0 1.0.4: three commits on the tag v1.0.3, pushed
9e7dd971b key-w       the landing before
d3a226f74 next-y      the while and the dispatchers, held at their listings
339744bec next-x      where their rework starts
```

Under `/Users/div/projects/jz/.claude/worktrees/tools/` for what comes next: `own/mutant-acc.sh`, `own/mutant-recv.sh` and `own/mutant-obj.sh` (the mutations; `ONLY=On` runs one of the last), `probe/call-time.mjs` (the object programs against Node), `probe/who-retypes.mjs` (who retypes a local after emit) and `probe/who-types.mjs`, `probe/guards-of.mjs` (the missing-receiver tests a function keeps), `probe/count-of.mjs` (a module's lines, bytes and matches, one tree a process), `probe/levels-of.mjs` (a kernel at every level against Node), the kernels `probe/k-list.js`, `k-over2.js`, `k-field.js`, `k-closed-a.js`, `k-held-a.js`, `k-held-b.js`, `k-big-a.js`, `k-big-b.js`, `k-big-c.js`, `k-list-guards.js`.

## Branches of the land-ar landing (2026-11-24), tips before deletion

```
8fd166479 land-ar     the landing branch: 9 commits on afd39f3c5; the record's commit after it
75439e610 obj-w       the same five changes as committed first, on 714676b57 (no changelog)
af975b1db land-aq     the landing before
bd67ac5b0 release-1.0 1.0.4, tagged v1.0.4
d3a226f74 next-y      the while and the dispatchers, held at their listings
339744bec next-x      where their rework starts
```

Under `/Users/div/projects/jz/.claude/worktrees/tools/` for what comes next: `own/mutant-obj.sh` (the twenty mutations; `ONLY=On` runs one), `own/obj-chain.sh` (the two test files on five legs, the narrowing's mutations, the listings, the bench bytes), `own/ar-legs.sh` (named test files on the five legs of any tree), `probe/nan-armed.mjs` (programs of a folded NaN, armed, against Node), `probe/alias-loads.mjs` (the alias test's loads by carrier), `probe/bytes-of.mjs` (a program's module bytes), `probe/call-time.mjs` (the object programs against Node), `probe/time-kernel.mjs` (one program's exports, one tree a process), `probe/form-src.mjs` (a data-forms program's source), `probe/guards-of.mjs` (the missing-receiver tests a function keeps), `probe/who-retypes.mjs` and `probe/who-types.mjs` (who gives a local its wasm type), the kernels `probe/k-list.js` (the hop still at 1.7 ns), `k-over2.js`, `k-field.js`, `k-closed-a.js`, `k-held-a.js` to `k-held-e.js`, `k-big-a.js` to `k-big-d.js`, `k-bool-a.js`, `k-truth-loops.js`, `k-rec-box.js`, and `k-getter-call.js` (the program main refuses).

## Branches of the land-at landing (2026-11-24), tips before deletion

```
d33938ce5 list-w      the landing branch: 2 commits on bf57cb248; the record's commit after it
fd5fbc2d7 arr-y       the array branch: 2 commits on bf57cb248 (a growing store's hand-back keeps its hop out of the loop), five legs passed, not landed
43c23852d arr-w       the same tree as arr-y under a message that misstated a count: to delete
0fb568364 land-ar     the landing before
```

Under `/Users/div/projects/jz/.claude/worktrees/tools/` for what comes next: the analog kernels `probe/k-shapes.js` (plain forms), `probe/k-shapes2.js` (five classes under one base) and `probe/k2-sieve.js`, `k2-permute.js`, `k2-queens.js`, `k2-towers.js`, `k2-storage.js` (one class under its base, the lane's shape); `probe/k-list2.js`, `k-list3.js` (walks, in allocation order and shuffled); `probe/chase-floor.mjs` (hand-written wasm walks), `probe/wat-variants.mjs` (hand edits of an emitted function, timed); `probe/loop-calls.mjs` (each innermost loop's hops, header loads and calls), `probe/fn-calls.mjs` (a function's calls), `probe/params.mjs` and `probe/sum-params.mjs` (parameters as the emitter and as the summary settled them), `probe/sum-field.mjs` (the summary's kind of a field), `probe/why.mjs` (the compiler's own `why`), `probe/agree-all.mjs` (every export against Node at each level), `probe/try.mjs` (programs from stdin against Node), `probe/mod-wat.mjs`, `probe/fn-wat.mjs`; `own/heldout-two.mjs` (two runs of the lane side by side), `own/mutant-getter.sh`, `own/mutant-hops.sh`, `own/ar-legs.sh` (named test files on the five legs).

## Branches of the land-aw landing (2026-11-24), tips before deletion

```
46bc590a4 land-aw     the landing branch: 5 commits on 9d2fb7882; the record's commit after it
52e68b85c aw-hop      (detached) the hop rule and its listing alone: what its bench bytes and its timing against main were taken on
484082b23 land-av     the first assembly, the hop rule in its first form: superseded
fd5fbc2d7 arr-y       the hop rule's first form, two commits on bf57cb248: superseded
31e838229 list-w      the landing before
```

Under `/Users/div/projects/jz/.claude/worktrees/tools/` for what comes next: `probe/tier-bisect.mjs` (each setting 'speed' and level 2 differ in, taken alone on one export), `probe/tier-order.mjs` (every export at level 2 and at 'speed'), `probe/opt-times.mjs` (one export under given optimize settings), `probe/run-one.mjs` (one export called many times, for `node --trace-wasm-inlining`), `probe/pad-variants.mjs` and `probe/asm.mjs` (hand-edited copies of a bench case's module; `bench/_lib/run-jz-host.mjs <wasm>` times one), `probe/case-funcs.mjs`, `probe/funcs-diff.mjs`, `probe/case-wat.mjs` (a bench case's functions, their bytes and their text), `probe/forms-delta.mjs` (two data-forms listings compared), `probe/hop-count.mjs`, `probe/loop-calls.mjs`, `own/time-k2.sh` (the one-class analogs against main), `own/mutant-hops.sh`; the timings `time-tiny.out` (the 44 cases, the splice at none against 16), `time-awhop.out` (the hop rule's cases against main), `keep/ta/` (threeanim's builds, their edited copies and V8's inlining traces).

## Branches of the land-ax landing (2026-11-24), tips before deletion

```
fbff92eb2 gather-w    the landing branch: 3 commits on a48dd5501; the record's commit after it
46bc590a4 land-aw     the landing before
frozen-w             (uncommitted at this record) the array a function reads before the init pushes end: summary/index.js `short`, query.js frozenLenOf, test/fixed-length.js
```

Under `/Users/div/projects/jz/.claude/worktrees/tools/` for what comes next: `probe/try.mjs <tree> <level>` (programs on stdin, separated by a line of `----`, each `f()` beside Node's), `probe/sum-index.mjs` (each indexed read of a function: the summary's kinds of receiver, key and read, whether it is a present read, its word range), `probe/form-src.mjs` (one of the data forms' programs written out), `probe/tier-order.mjs`, `own/mutant-passes.sh`, `own/mutant-frozen.sh`, `own/heldout-two.mjs` (two runs of the held-out record side by side, a program counted changed by either row's bytes); the held-out records `heldout-31e.json`, `heldout-bbe.json`; the early-read programs `keep/frozen/*.txt`, of which test/fixed-length.js on frozen-w holds every one that matters.

## Branches of the land-ay landing (2026-11-24), tips before deletion

```
e3b7b8f45 frozen-x    the landing branch: 2 commits on 6e1ea6df1; the record's commit after it
          frozen-w    (uncommitted, superseded) the fix's first form, on a48dd5501
c503b1845 gate-w      the next landing's base: da64bf084 the data forms' gate measures memory and holds 'speed' to level 2; c503b1845 the fetch test's limit
          rule-w      (uncommitted, on gate-w) a pass of a loop moves for a loop that counts its passes; waits for its timing
          built-w     (uncommitted, on gate-w) an object built by stores is its literal (jzify/bundler.js builtLiterals)
```

Left standing by the owner's silence, not by a ruling: the superseded worktrees and the held branches listed to the owner on 2026-11-24 (the NaN box `nanbox-rest2`; `next-x` and `next-y`; `tests-time` and `worktree-agent-afab4ffb7d6879342`; `decoders-ada0`; `worktree-agent-a4519a2dc39ff972e`; `worktree-agent-a5f89d0c0c9d7eb2f`). The ten worktrees whose tips main held are removed, with their sixteen branches.

Under `/Users/div/projects/jz/.claude/worktrees/tools/` for what comes next: `probe/frozen-len.mjs` and `probe/frozen-cases.mjs` (a program's frozen length; the test file's programs on another tree), `own/mutant-frozen.sh`, `own/mutant-passes2.sh`, `own/mutant-built.sh`, `keep/frozen/*.txt` (the early-read programs), `keep/pass-rule.patch`, `forms-gate-show.txt` (every cell of the gate: ops, calls, calls run, bytes a call), `heldout-526.json`.

## Branches of the land-az landing (2026-11-24), tips before deletion

```
72db55e2a rule-w      the branch the check ran on: seven commits on ca9b379a4, its fold's commit (0189c2a84) failing test/summary.js
af31a913d rule-x      the landing branch: the same seven with the fold's commit carrying its test (f278a6cf1); the record's commit after it
          len-w       (uncommitted, on 72db55e2a) the length an array is built to, for the solver's read rule (summary/index.js `steady`, `steadyOf`, `solve`)
```

Removed since the last record, their content on the landing branch: `gate-w`, `built-w`, `mem-w`, `pass-w`, `frozen-w`, `frozen-x`.

Under `/Users/div/projects/jz/.claude/worktrees/tools/` for what comes next: `probe/try.mjs` (programs from stdin against Node at a level), `probe/present.mjs` (which element reads the summary holds inside a length, per function), `probe/solves.mjs` (the summary's solves per bench case, on a tree patched to record them), `own/mutant-passes2.sh` and `own/mutant-built.sh`, `forms-gate-show.txt` and `forms-len-seq.txt` (every cell of the gate before and after the built length: ops, calls, calls run, bytes a call), `keep/pass-rule.patch`, `keep/built-fold.patch`.

A suite started beside a battery runs in one process unless `JZ_TEST_JOBS` is set (test/index.js splits over the idle cores): three hours where 25 minutes.

## Branches of the land-ba landing (2026-11-24), tips before deletion

```
b643be36b store-x     the landing branch: seven commits on 0b1020068; the record's commit after it
85ddb97de recv-x      its first four (the gate's kernel and the receiver rule), the base of len-x
75fe84a45 len-x       (work in progress, on recv-x, five commits) the built length for the solver's own read rule; the load CSE moving the first read's own node; the read that waits, with its test
          wait-w      (uncommitted, on store-x) the read that waits for its parameter's hull, alone, with its test by the seeded solve: the next landing
b3a4c945c rule-x      the landing before, kept as main's compiler for probes
```

`len-x` is to be replayed on main once its three are settled (the splice at a second direct site, quatmul's time, threecull's 'size' bytes); its finished commit's message is `msg/built-length.txt` under the tools directory, its changelog entry `msg/built-length-changelog.txt`.

Under `/Users/div/projects/jz/.claude/worktrees/tools/` for what comes next: `probe/entered.mjs` (the functions a steady call enters, by name), `probe/present.mjs` and `probe/case-present.mjs` (which element reads the summary holds inside a length: programs from stdin, or a bench case's function), `probe/case-top.mjs` (a bench case's functions after the plan), `probe/show-delta.mjs` (two `--show` listings of the gate, the cells that moved), `probe/heldout-runs.mjs` (the lane's last runs side by side), `probe/phases.mjs` (a compile's phase times), `probe/solves.mjs` (the summary's solves a bench case), `own/mutant-recv.sh`, `own/mutant-store.sh`, `own/mutant-steady.sh`, `keep/len.patch` and `keep/len/` (the built length's three files), `forms-recvx-show.txt` and `forms-lenx-show.txt`.

How a node that lost its verdict was traced: accessor traps on every slot of the path to the node, set after the final summary, print the stack of whatever replaces one (the scratchpad's trap.mjs; the idea is to keep).

## Branches of the land-bb landing (2026-11-25), tips before deletion

```
c4ba84a25 len-z2      the landing branch: six commits on f4afd4a63; the record's commit after it
fff2b47e6 len-z       (superseded) the branch the check ran on: len-z2 is its replay with test/splice.js corrected inside the two-site rule's commit
75fe84a45 len-x       (superseded) the built length's work in progress on the landing before: five commits, their content on len-z but for d26bd2f28's clearing of the reached set, which the waiting read replaced
```

Under `/Users/div/projects/jz/.claude/worktrees/tools/` for what comes next: `probe/mul-sites.mjs` (the calls of a method left in each named function after the plan, and the method's node count), `probe/case-wasm.mjs` and `probe/run-wasm.mjs` (a bench case's wasm written to a file; modules' `main` run in one process by rounds, under any V8 flag: `node --print-wasm-code` prints the machine code here), `own/mutant-steady.sh` (the built length's 33 mutations), `forms-main-f4a-show.txt` and `forms-leny-show.txt` (the gate's every cell before and after), `bh-leny-b3.jsonl` (the landing's bench bytes).

A figure to read before calling a bench case a tie: its bytes at the SIZE tier. threecull's time was 0.994 with 2,261 more bytes there, and the bytes were a kind that had got worse in every method of a class.

## Branches of the land-bc landing (2026-11-25), tips before deletion

```
8ad64526f miss-z      the landing branch: four commits on e06f39782; the record's commit after it
7f9ae40ca miss-y      (superseded) the same four before test/inline-tiny.js was corrected inside the second: the same source
2f4169c68 miss-x      (superseded) the same four on 814c38987, before the held-out lane's record moved main: the same source
          whole-w     on 2f4169c68, uncommitted in its worktree at this record: the named count (`new Array(N)`) and `covers` by the array's own length; held until the receiver's presence leaves the loop (the record above, "Found, not fixed")
```

Under `/Users/div/projects/jz/.claude/worktrees/tools/` for what comes next: `probe/gaps.mjs` (the data forms' listing tallied by family, form, holder, kernel or level: where the calls and the functions entered are), `probe/present.mjs` (each element read's verdict, in, hole or open, with the fixed and built lengths the query answers), `probe/kinds.mjs` (the kind of each read in a function), `probe/entered.mjs` (the functions a steady call enters, by name; it takes arguments and an init export), `probe/misskey-entered.mjs`, `probe/misskey-bytes.mjs` and `probe/misskey-src.mjs` (test/missing-key.js's sixteen programs under any tree), `probe/ast-module.mjs` (the module's statements as the plan left them), `own/mutant-misskey.sh` (the seven mutations of this landing's rules, and an eighth for the named count), `keep/fill/full/` (the named count's two files as they stood with this landing's), `forms-whole1-show.txt` (the listing with the named count and the wider `covers`: 575 gaps).

Two figures to read with care. A count of functions entered by a program with ONE reader flatters: a helper with a single site is spliced whatever it is. And the bench's bytes column is the size build's while the time is the speed build's (bench.mjs compileJzHost, compileJzSize).

## Branches of the land-bd landing (2026-11-25), tips before deletion

```
65a50e02f late-x      the landing branch: six commits on 14d88f53c; the record's commit after it
```

Under `/Users/div/projects/jz/.claude/worktrees/tools/` for what comes next: `own/mutant-unset.sh` with `own/mutate.py` (the sixteen mutations of this landing's four rules, by label: U the holder's presence, W the fill and the named count, F `Array.from`), `own/stage-late.py` and `own/apply-stage.sh` (a landing's stages cut out of one work tree's files), `probe/time-kernel.mjs` (a program's exports timed against Node's, with an init call and its arguments), `probe/form-src.mjs` (the source of one data-forms program), `probe/show-delta.mjs` and `probe/gaps.mjs` (two listings compared, one tallied), `forms-lateP4-show.txt` (this landing's listing, each cell's line).

Read the clock before a listing's ops where a loop is copied or unrolled: the holder's test taken out of an open-length array's loop read as fewer ops in one kernel and timed 7 to 29% slower in two others.

## Branches of the land-be landing (2026-11-25), tips before deletion

```
d6907fa3a own-z      the landing branch: five commits on 2f050eb7e; the record's commit after it
```

Under `/Users/div/projects/jz/.claude/worktrees/tools/` for what comes next: `own/mutant-ownlen.sh` (the four mutations of this landing's two rules; their text is `own/mutate.py`'s, by label B1 to B4), `probe/in/k/own-late.mjs` (the sum, the index sum and the gather bounded by the array's own length, in a holder a function assigns), `forms-ownbound-show.txt` (this landing's listing, each cell's line).

A mutation that widens a rule wants a program the widened rule really takes. "The length of any plain array is a bound" passed three programs that grew the bounding array before one was written that the scan versions: no call in the loop, the typed array the function's own, the growth through another name by a store at its end.

## Branches of the land-bf landing (2026-11-25), tips before deletion

```
110ad8edc open-q     the landing branch: six commits on 95a5ee4c5; the record's commit after it
466a2c343 isum-w     KEPT: the narrowing sum's four accumulators, one commit on e671ca31a, for the landing after this one
```

The same day 23 superseded worktrees were removed at the owner's word, their uncommitted changes saved as patches first; a branch was deleted only where every commit of it is on main by patch (seven), and every other branch stays as a ref. Worktrees left beside main: `nanbox-rest2`, `next-x` and `agent-a5f89d0c0c9d7eb2f` (held), `agent-afab4ffb7d6879342` (the test-time chain's unlanded steps), `v104` (release-1.0).

Under `/Users/div/projects/jz/.claude/worktrees/tools/` for what comes next: `own/mutant-open.sh` (this landing's twenty mutations, their text `own/mutate.py`'s by label), `own/stage-open.py` (a tested tree cut into the landing's commits, each stage a set of whole files, the last rebuilt from the one before it and compared), `probe/raw-time.mjs` (a kernel's export timed raw and through the wrapper), `probe/reset-run.mjs` (one instance, calls and resets in order), `probe/stale-ptr.mjs` (a module global's pointer and header words after the start: a capacity of -1 is a block that moved), `probe/in/a/` (the programs of this landing's findings), `forms-openq4-show.txt` (this landing's listing, each cell's line).

Three things this landing taught:

- A timing taken through the interop wrapper is a call's cost, not a kernel's: the wrapper adds 24 to 51 ns on a kernel of 256 elements, and by different amounts for different exports. Time the raw export beside it.
- A count of ops in a loop's round is no measure across an unroll: four accumulators read as 38 ops where 20 and run in two thirds of the time. Where a change unrolls, read the clock before the listing.
- A name-level fact and a node-level fact are both needed where the emitter rewrites the tree after the last summary (its unrolled loops are literal indices on fresh nodes), and each wants its own witness.

## Branches of the land-bg landing (2026-11-25), tips before deletion

```
710cd12db tests-w                              the landing branch: twenty-nine commits on f39304914; the record's commit after it
0b61334a3 worktree-agent-afab4ffb7d6879342     the test-time chain as its agents left it on 9d56c891c (2026-11-19): landed as the first twenty-four of tests-w
99cfc1c3f tests-time                           the chain's tree before its close-out, contained in the branch above
```

The commands this landing brings, for whoever lands next:

- `npm run test:quick` after every edit: the import lint, the file audit and 109 core files, 1,254 tests in under two minutes. It never replaces the legs.
- `npm run test:landing` is the landing check as one command, but its budgets are stale: run it once with `--record` on a quiet machine (about two hours at 8 jobs) before reading its verdict. Until then the integrator's script under the tools directory stands (`own/check-and-262.sh`).
- `funcWat(text, ...names)` throws where the module defines none of the names: a pin on a function a level may splice away names its caller too, or asks `hasFunc` first. On main before this landing it answered an empty text, and a test that kept it asserted nothing.
- CI's test workflow is cut in slices (`core (default) 1/3` and so on) with a `checks` job for the source checks: read a run by job, not by the four old names.

Under `/Users/div/projects/jz/.claude/worktrees/tools/`: `own/merge-imports.py` (a replay's import-only conflicts resolved by the union of both sides' names), `testsx-landing.out` (the chain's landing check, whole, on the replayed chain).

What this landing taught:

- Work parked "for review" is work not landed. The chain sat a week while main moved 186 commits; the replay cost an afternoon, most of it main's newer tests meeting the chain's stricter helper. Review within the day or say it is not going in.
- A bench byte that moves for a change with no compiler source is a finding, not noise: ten cases 2,445 bytes apart led to one file held as two modules under a linked path.

## Branches of the land-bh landing (2026-11-25), tips before deletion

```
e3048609b isum-x     the landing branch: five commits on 6218cda1c; the record's commit after it
```

For whoever lands next:

- Time a kernel raw and one export a process (the tools directory's `probe/raw-time.mjs`, one name a run). Through the host's wrapper a call costs 24 to 51 ns more, and a timing loop that has called other functions reads slower again.
- Run a mutant against its tests by name: `TST_GREP='<a part of each test's name>' node test/index.js <file>` takes seconds where the file takes minutes. A mutant that passes the named tests is then run against the file.
- The data forms' listing is by the round now: a cell's figure is the ops a call of the kernel runs over 256 elements, not the ops its loops hold.
- A float accumulator pays only in a loop the lanes take. Before typing a value as a float for the lanes' sake, time the forms the lanes refuse.

Under `/Users/div/projects/jz/.claude/worktrees/tools/`: `probe/lifts.mjs` (which reductions lift, by kind of array), `probe/isum-shapes.mjs` (shapes around the float accumulator answered as Node at three levels), `own/time-isum.sh`, `own/mutant-isum.sh`, `forms-run-base-show.txt` and `forms-isum3-show.txt` (the data forms' sweep on main and on this landing, by the round), `probe/show-delta.mjs` (the cells that moved between two sweeps).

What this landing taught:

- The first form of the rule was right by the count of ops and wrong by the clock in four forms. The gate's count is where to look, and a clock on each form the change touches is what decides.
- I named a cause for a hosted failure from reading one file, wrote the fix, and the fix changed nothing: the cause was not the one I read. A cause is named when the fix that follows from it works.

## Branches of the land-bi landing (2026-11-26), tips before deletion

```
41c4d3512 while-x    the landing branch: seven commits on bee5698de; the record's commit after it
084d533dd red-x      its first three commits before the replay onto the held-out lane's record (deleted)
```

For whoever lands next:

- `test/reduce-coverage.json` is the map of reductions: 23 ways of writing one over 5 kinds of array, V where the kernel is in lanes. A `.` at 'speed' is a way of writing a loop that runs an element a round where another runs two to eight. `node test/reduce-coverage.js --update` rewrites it; scripts/listings.mjs holds it with the other listings. A mark says in lanes, not faster: time what a mark gained.
- A lift is not a win until it is timed against its own loop. The ordered tier's lift of an Int32Array's sum was a V on main and ran 26% slower than the loop it replaced.
- The bench corpus moved by no byte in this landing or the one before it: it holds no reduction over a plain array, no `while` reduction, no sum taken from its accumulator. What a user writes over plain arrays is held by the gates alone (test/data-forms.js, test/reduce-coverage.js, test/spellings.js).
- What a loop's test proves of its counter until the counter's first write is kept by the emitter (src/compile/emit/i32-bounds.js `loopGuardHi`, `rangeHere`). It is a fact of one emission position: a decision about a whole body must not read it.
- The `while` loop is known to many readers in its own form (src/type/canonical-bounds.js, interval-proof.js, compile/loop-recurrence.js and others, 102 sites). Rewriting it as a `for` ahead of them costs more than it gives; so does lowering it as one at the emitter, which reads its plans by the body's node.

Under `/Users/div/projects/jz/.claude/worktrees/tools/`: `probe/lifts.mjs` and `scratch-forms.mjs` (which spellings of a reduction lift), `probe/in/a/red-forms.mjs`, `while-forms.mjs`, `i32-sums.mjs`, `callbacks.mjs`, `minmax.mjs`, `maxforms.mjs` (the timing inputs of this landing and of what it found), `own/mutant-red.sh` (24 mutations) and `own/mutant-while.sh` (7), `probe/vec-ir.mjs`, `probe/parse-show.mjs`.

What this landing taught:

- Three times the first idea was the larger one and the wrong one: a rewrite of the loop where one proof asked for the wrong range; a weight in the cost model where one tier took a body it had no work for; an extension of that tier where its lift already lost. Each time the timing or a gate said so within minutes. Measure the small form first.
- A soundness fact borrowed for a new question needs its limits read again. The loop test's bound was safe for the question it was kept for and unsafe for a read's bounds, in one shape: a nested loop that writes the name.

## Branches of the land-bj landing (2026-11-26), tips before deletion

```
fb7f0fa42 cond-x    the landing branch: eight commits on 6dbbf3226 (checked as ee332c1da on 6b961d6f3); the record's commit after it
61bed6601 cliff-x   its first three commits before the two after them were written (deleted)
1ac8d7795 meth-x    its first six (deleted)
```

For whoever lands next:

- The reductions' recognizer (src/optimize/vectorize/reduce.js `tryReduceReassoc`) reads a body as reductions and temps. Each statement is read in a copy: dead tees out, its own lane tees inlined, then the temps of the statements before it. A reduction's operand that reads a local the body writes refuses. `matchReduction` answers one reduction, `reducePart` builds its accumulators, `reduceWrapper` runs the parts in one strip loop under one skip.
- Change the recognizer's copy, never the function, to make two expressions one: the passes after the vectorizer read what it leaves (the ALAC decoder lost 13 specialized loop copies to an in-place dissolve).
- Time every bench case whose bytes move, paired against main. That is what found the 4%.
- The table's mark (test/reduce-coverage.js) is a vector load the kernel adds over the blank program. Any v128 op was the mark before, and read a scalar pseudo-minimum of two splats as lanes: the slowest cell of the table was marked in lanes.
- An array made by counted pushes that nothing resizes has its length for every reader (src/summary/query.js `steadyLenOf`); the array methods' loop now asks for it. A callback that resizes its receiver leaves it no such length.

Under `/Users/div/projects/jz/.claude/worktrees/tools/`: `own/mutant-cliff.sh` and `own/mutate.py` (the mutations by label, run by test name in seconds), `probe/in/a/minmax.mjs`, `maxforms.mjs`, `callbacks.mjs`, `reduce-kinds.mjs` (the timing inputs), `probe/funcs-diff.mjs` and `probe/case-funcs.mjs` (which functions of a bench case moved).

## Branches of the land-bk landing (2026-11-26), tips before deletion

```
cf9bca8a7 narrow-x   the landing branch: nine commits on c3f32d5b9 (checked as c7a23abc9 and, with the fix, 0c04c2f7f, on 8bbe10ce1); the record's commit after it
```

For whoever lands next:

- Run the generated suite whole before a push: `sh own/recheck-gen.sh <tree> <tag>` under the tools directory (13 minutes at 8 jobs, then the vectorizer's files under the sweep, the quick tier and the vector populations on a fresh hosted compiler). The landing check alone does not run it, and CI runs it after the push: land-bj put a wrong answer on main that way.
- A reduction's accumulators after the first read by a whole vector's offset (reduce.js `offsetLoads`). A lowering that reads less than a vector a round (the f32 widening's `load64_zero`) keeps one, whatever the reduction: ask how a reduction loads before giving it more.
- A row for a lift is a row per kind of array it can meet: a plain array, a Float64Array, a Float32Array, each integer width. The populations hold them all; a hand-written row holds what its author thought of.
- A plain array of integers holds floats, each a word exactly, and the emitter reads them as words: `(i32.trunc_sat_f64_s LOAD)` marked `wordOf` (src/ir/numeric.js `exactWord`). A pass that wants the cell reads the mark (reduce.js `exactOf`), which counts only while the node still truncates the operand it was made with; a node rebuilt child by child loses it unless the rebuild carries it (`rebuilt`).
- The reductions' recognizer reads a copy of each statement in three steps: dead tees out (`undead`), the statement's own lane tees and the earlier temps inlined, then the orders and word reads put in the lanes' terms (`readAs`). The function is never rewritten for the recognizer's sake.
- A sum that may not be reordered as a float may still be exact as an integer: i64x2 lanes and one merge, under a test on entry that the loop's own adds would have been exact (`reduceWrapper` `exactly`). The same shape would take a sum of squares of bytes or a conditional integer sum.
- A lift whose lanes start at a lane-width neutral must be skipped where no strip runs. The reductions of one loop share one skip.
- The table's count is not the goal: phase 14 asks for the sequence group's `calls` cells in test/data-forms.js. `node test/data-forms.js --show=seq/<form>` prints a form's cells with their calls by name.

Under `/Users/div/projects/jz/.claude/worktrees/tools/`: `own/mutant-cliff.sh` (the labels NW, WS, WM, WO, FO, FA, WX of this landing), `probe/in/a/words-ext256.mjs`, `words-two.mjs`, `narrow-max.mjs`, `i32-sums.mjs` (the timing inputs), `probe/wat-all.mjs`, `probe/steady-len.mjs`.

## Branches of the land-c1 landing (2026-11-26), tips before deletion

```
e5df7a639 land6-x  the landing branch: five commits on d513c718a; the record's commit after it
5c19e4688 land5-x  the same files as checked; its third commit's message gave an earlier build's bench figures
5c03d4ac6 land4-x  the third commit as rewritten (the census reads through a call)
97390319d land3-x  the five with the first commit corrected (a build must stay in its statements); its check failed a test of BigInts by the third commit's query rule
a1a8382b1 land2-x  the five as first assembled: its first commit let a build that can be left early count as whole
3f7b1ea03 land-x   the second commit as first written, whose check failed on three tests (the reserve ran at level 0)
06ffe5e40 late-x   the first commit as first written, whose check failed on two pins
```

For whoever lands next:

- A more exact kind is not free: the query's answer feeds every emitter path that asks what a value is, and one of them may be wrong for a kind it never met (a BigInt handed on by `pop` met a wrong `++`). A fact one consumer needs (the census, of which array a call hands on) is best asked where that consumer reads it; widen the query only where the emitter needs the kind too (`fill`: the map over it reads its receiver's base), and run `npm test` whole on it.
- A mutant run under one level misses a part held at another: `own/mutant-raw.sh` runs under the sweep (the element path over a call's result is the size tier's alone, and only in a program whose reads that tier takes out of line: test/numeric-arrays.js keeps such a program).
- A fact that says what a reader can meet (a binding "empty or whole", an array "built") is a claim about every way its writer can stop: a `return`, a `throw`, an operation that throws with no code run, a labelled `break`. Write a row for each before the fact is read by anything (test/fixed-length.js 'an array a module binding holds once…': the builds a throw, a return, a missing value's member, a BigInt and a labelled block leave). `bodyRunsCode` says what runs code, not what leaves; `staysIn` says what stays.
- Run `npm test` whole before a commit is called ready, not the files it touches and the quick tier: a pin of the limit a change lifts, or of what a level does, lives wherever its author put it (test/header-hoist.js, test/nullable-arrays.js, test/perf.js and test/minimal-output.js held five of this landing's, over two failed checks).
- A change of what the emitter writes for a program is a pass with a name in src/passes.js, read as `ctx.transform.optimize?.<name> === false`: level 0 is the reference every other level is compared with, and an unlisted read runs there (test/passes.js holds the registry, test/perf.js's helper counters what level 0 emits for a push).
- Answer the gate's own programs as Node before a commit that changes what the summary calls built: `node test/data-forms.js --show=seq/<form>` prints a form's cells, `probe/form-src.mjs <tree> seq/<form> <out>` under the tools directory writes its source. The fill's hazard (stores in place into an empty array) passed every test then written.
- In a test of the built length, read each array by a loop of its own. A shared reader's parameter joins the arrays' cells, and no one of them keeps a fixed or built length; a binding that may be empty has no built length by name (`builtOf` refuses it), so the rows read it through the test the emitter writes.
- A loop of three or four rounds is unrolled before the invariant hoist sees it: a row for `hoistLoopGuards` uses a count the caller gives or a long one. A `try` in the function keeps the test in its loop (a handler could read a local written ahead of it): put the `try` in a helper.
- The summary runs in rounds, and `bodyRunsCode` is conservative while kinds are unknown. A fact refused in an early round must not mark the array for the whole solve: record the doubt and read it once the solve has kinds (`lateRuns` in `steadyOf`).
- A build is by pushes or by fills as its first build statement is (`byFill`). The store that fills makes the length: it is never a store inside it, to the summary (`inside`) or to the emitter (`arrayFill`).
- A builder's room is the summary's count by the builder's name (`buildCapOf`), which exists only for a build the summary holds steady: an array another function pushes onto has none, and keeps its tests. A reserved block never moves: its pushes read the base where it is and write no binding back. A row for a reserve puts a second array right after the first: a store past a room writes over it.
- `hoistLoopGuards` moves a test only past what cannot be seen: a store, a call that is no reader of headers, a branch other than the loop's leading exits, or a local written where a handler could read it, each stops it. Its structural conditions that no program jz compiles reaches are held by written WAT in test/licm-loop-bounds.js.
- The gate's `ops` count a call as one op and an inline store as its own: a cell whose calls go may read more ops and run in less time (the copy by spread's init call at level 2: 81,920 ops where 67,656, 3,303 ns where 4,698). Time it before believing either.
- A class method's function in the WAT holds a private-use mark between class and method: find it by `text.split('\n  (func ').find(f => /^\$K\S*sum\s/.test(f))`.
- The paired bench ratio of a case run alone carries the lanes' own difference: time both trees in one lane (`JZ_BASE_ROOT=<tree> node bench/bench.mjs --targets=jz-base --cases=<case>`, several runs each).
- An array kept raw is read only by the emitter's own element paths, and the census that says so reads each use by the kind the QUERY answers for it (src/summary/query.js kindOfExpr), which derives a call's kind again. Where it names no cell and the solver does, a generic reader walks a raw array: `fill`, `at`, `pop`, `shift` were four such. A new reader or a new way to hand an array on needs a row with Numbers whose bits spell a box (test/numeric-arrays.js PAYLOADS: an array's pointer, the hole, undefined, the sign-set NaN x86 makes).
- A maker of raw arrays is a node the summary gives a cell and the emitter tags where the node is emitted (src/compile/emit/dispatch.js). What the maker stores may be canonical or as read. A `map` is one only of a receiver the query names an array, reached by no optional link.
- In a test: tst stops a test at its first failed assertion, so count failing rows by a probe (`probe/readers-rows.mjs <tree> <test tree>`), not by the test's output; a host instance carries a module binding's state from level to level, so make one a level; the tag's constant in a module's whole text proves nothing (a helper spells it, and level 2 pools it in a global): look in one export's text (`taggedIn`); a function's own array may be read by its offset alone and have no whole pointer to tag: keep one in a module binding.
- README's three counts of the data forms are marked figures. When test/data-forms.json moves, the listings step under the tools directory (`listings.sh`) rewrites them, and the tree is then dirty; test/data-forms.js fails on a stale one, and on any sequence cell listed short by a call.
- test/memory-cells.js names its gaps by rule (`GAPS`: a name, the cells it covers, a cause). A cell that becomes bounded fails until it is taken out of its name; `node test/memory-cells.js --show` prints every cell of the host (`JZ_TEST_HOST=wasi` for the other), `probe/mem-nocompact.mjs <tree>` the JS host's with the compaction off.

Under `/Users/div/projects/jz/.claude/worktrees/tools/`: `own/mutant-late.sh`, `own/mutant-room.sh` and `own/mutate-late.py` (the labels LB, FB, SC, LL, LG, LD and RM of this landing; `SUF` keeps a copy's files apart), `own/mutant-raw.sh` and `own/mutate-raw.py` (RW), `own/time-late.sh <tree> <form file> [first export]`, `own/room-chain.sh <tree>`, `own/recheck-gen.sh <tree> <tag>`, `probe/steady-len.mjs`, `probe/build-cap.mjs`, `probe/wat-func.py`, `probe/form-src.mjs`, `probe/pins-late.mjs`, `probe/in/late/*.mjs`, `probe/raw-why.mjs` and `probe/raw-made.mjs` (which arrays are raw, and why not), `probe/readers-rows.mjs`, `probe/mem-nocompact.mjs`, `probe/in/raw/*.mjs`.

## Branches of the land-c4 landing (2026-11-26), tips before deletion

```
2da1b028b land7-x  the landing branch: one commit on 07a26cf24; the record's commit after it
```

For whoever lands next:

- A build's array is made at its built length only where it keeps raw Numbers (`builtCount`): the literal, the pushes and the fill each ask the same predicate by the builder's name, so the three agree by construction. A push of such a build never reads the header: a count read off it mid-build would be the final one.
- The counter of a build's pushes is a local of the function that holds the literal and the pushes (`ctx.func.buildCounters`), set where the literal is emitted. Both are the summary's own conditions for a build: one function, one binding.
- The lanes the data forms' gate counts in an init call of the `new Array(n)` form are the hole fill's. A form listed as having lost its lanes there lost none over its values: no form has any.
- `npm test` whole, at rest, takes 15 minutes at 8 jobs: run it before the commit, then the check. This landing's check started with it known green.

Under `/Users/div/projects/jz/.claude/worktrees/tools/`: `own/mutant-len.sh` and `own/mutate-len.py` (BL), `own/pre-chain.sh <tree> <tag> <base hashes>` (listings, quick, sweep, bench bytes ahead of a commit), `probe/in/raw/boxed-made.mjs`.

## Branches of the land-c5 landing (2026-11-27), tips before deletion

```
9b9c9e608 land10-x the landing branch: four commits on 53c31632b; the record's commit after it (land9-x: the same four, built and checked there)
ddfb7a0f7 land8-x  the first build of the four, its keys commit giving one layout to literals of two sets of keys: eleven pins of the whole suite failed on it
07a26cf24 keys-x   where the changes were written, uncommitted (the tools directory's keep/keysA.patch, keep/keysB.patch, keep/soa-wip.patch)
```

For whoever lands next:

- A layout is a fact other passes read: its keys' order (the keys' observers), which keys it has (a read under a test of the object's kind, by a jump table or a packed carrier), which literals a slot took (a test of a tag). One layout for a group of literals (src/compile/plan/declare-unseen-keys.js) is taken where the group gains a key, or where its literals write the same keys in two orders. Giving one to literals of two sets of keys failed eleven pins: read test/optimizer-devirt.js, test/struct-inline.js and test/splice.js before trying it again.
- `npm test` whole runs before a branch is called ready, not the files a change touches and the quick tier: the eleven were in six files none of which the change named.
- An entry of a literal moves only by `speculative` (src/compile/plan/exit-tests.js): no effect, no throw. It is the one rule for "can run where the program would not have run it"; a new mover asks it, and a new kind of expression that qualifies is added there, with the loop's written-out form as its other reader.
- "The body runs none of the program's code" (src/summary/index.js `bodyRunsCode`, `builtinCall`) is what lets a store at a loop's counter stand inside the length the loop tested. A call counts as code unless it is listed, and what is listed must be true of every argument it can take: `Object.assign` runs setters of its target and getters of its sources, a typed array made of an array converts the array's elements. A row for each (test/array-holes.js) has a setter, a getter or a `valueOf` leave another, shorter array under the name.
- A stateful program needs an instance of Node's to the level it is compared at, as the tests' `oracle(src)` in the loop gives: my probe compared six levels against one instance and read the difference as jz's.
- ugrep prints several files' matches in no fixed order: a before and an after are read one file at a time.

Under `/Users/div/projects/jz/.claude/worktrees/tools/`: `own/mutant-keys.sh` and `own/mutate-keys.py` (KU), `own/mutant-assign.sh` and `own/mutate-assign.py` (BS, BT, BF), `own/split-b.py`, `own/cl-add.py`; probes `probe/agree.mjs <tree> <input.mjs> [levels]` (a program's calls beside Node's at each level), `probe/dyn-calls.mjs`, `probe/grow.mjs`, `probe/time-calls.mjs`, `probe/elem-kind.mjs`, `probe/host-getter.mjs`, `probe/bt-read.mjs`; inputs `probe/in/keys/*.mjs`.

## Branches of the land-c6 landing (2026-11-27), tips before deletion

```
760fe07fd land12-x  the landing branch: two commits on 2eecea5ba (addf77651, then the BigInt fix); the record's commit after it
f1ee211a3 land11-x  the same two on 842193038 (3dbf860ea, f1ee211a3): the WASI leg and level 0 ran on it
13aedfaa4 disp-x    the same two before the new test took its WASI guard (b95325001, 13aedfaa4): the check ran on it
```

For whoever lands next:

- Before guessing why a form is slow, read its kernel's text (`node probe/fn-wat.mjs <tree> <file> <level> <fn>` under the tools directory). The form with a key one lacks was listed for two landings as reading "by key": it read by a test of the layout all along, with dynamic arms behind the tests.
- `closedGuardsFor` (module/schema.js) is the one place that says a receiver is one of its listed layouts and nothing else. It trusts what an unguarded read of a slot all layouts agree on (`commonSlot`) and a tag answered by layout already trust: that the summary's list is whole. A new reader of that fact asks it there.
- The gate's `calls` count is of call sites in a kernel's loops, not of calls run; `run` is. A site behind a test that never passes counts.
- A new test file runs on the WASI host too before the check (`JZ_TEST_HOST=wasi node test/index.js <file>`): mine passed a host object, which that host has none of, and the check's WASI leg failed on it alone.
- After `git fetch`, fast-forward local main to origin/main first: the held-out lane's bot commits its record there while a check runs.

- A BigInt's carrier is asked of a receiver by all its layouts (module/schema.js `slotBigintBoxedIn`), not by a name's one: the per-name questions beside it (`slotBigintProvenAt`, `slotBigintRawAt`) still answer by one layout or a refinement's, and a new reader of a field through several layouts should check which it asks.

Under `/Users/div/projects/jz/.claude/worktrees/tools/`: `own/mutant-closed.sh` and `own/mutate-closed.py` (CL), `own/mutant-big.sh` and `own/mutate-big.py` (BJ), `probe/in/keys/big-join.mjs`, `big-join2.mjs`, `big-join3.mjs`, `big-test.mjs` (the BigInt field through several layouts).

## Branches of the land-c8 landing (2026-11-27), tips before deletion

```
cadff50b1 land13-x  the landing branch: two commits on 3efa36cb6 (5f5c5ba13, then the value's); the record's commit after it
41f906193 inc-x     the same two on fef45818a (c64fb8517, 41f906193): the check ran on it
```

For whoever lands next:

- A BigInt has two carriers, the raw bits and a box, and three parties say which a binding holds: the representation plan (`representationBindingWriteAction` and its kin), the emitter's flow record of the name (`valTypeOf`), and the mark a write leaves (`ctx.func.taggedLocals`). A write the plan leaves alone boxes; the flow then calls the name a BigInt, which most readers take for raw bits unless the mark says otherwise. A new reader or writer of a BigInt binding asks all three, as `readI64` does.
- When a wrong answer shows in one shape (a parameter, at one level), try the plainest shape of it before listing it: this one was wrong in a three-statement program at level 0.
- A probe of several small programs, each beside Node at each level (`probe/multi-agree.mjs <tree> <input with programs>` under the tools directory), finds a wrong answer's edges faster than one program with many exports: the exports of one program share the plan's decisions.

- The emitter's type of an expression (`valTypeOf`) is a claim about its carrier as much as its kind: a Number's type on a value that may be a box sends it through a Number's conversions. `VT['++']` now declines where the step emitter takes its generic step; an operator whose result may be a BigInt by the value it meets should decline the same way.

Under `/Users/div/projects/jz/.claude/worktrees/tools/`: `own/mutant-step.sh` and `own/mutate-step.py` (IS), `own/mutant-val.sh` and `own/mutate-val.py` (VS), `probe/multi-agree.mjs`, inputs `probe/in/keys/big-inc*.mjs`, `big-pre.mjs`, `big-val.mjs`, `big-step-test.mjs`.

## Branches of the land-c11 landing (2026-11-27), tips before deletion

```
4920d4cd3 land15-x  the landing branch: three commits on ec5241d6d (6942d2f75, b76f96251, then the copies'); the record's commit after it
ffabf0627 big2-x    a first cut of the first two (ea98fa22e, ffabf0627): wrong at level 0, never landed
```

For whoever lands next:

- A change of what an operator emits for a BigInt is probed over both kinds of operand before it is called verified: the ones the run decides (an array of Numbers and BigInts) and the ones typed a BigInt and held in a box (an array of BigInts alone, a Map of them). The suite had rows of neither; test/data.js has both now. My first cut passed the whole core suite and the sweep of levels, and was wrong at level 0 in a three-statement program.
- The emitter's type of an expression is a claim about its carrier (the land-c8 note). The type table now asks the emitter itself where the two could differ: `ctx.bridge.byRun(a, b)` and `ctx.bridge.joinsBigint(open, vt)` are the emitter's own tests (src/compile/emit/bigint.js), bound on the bridge in src/compile/emit.js. A new operator path that forks by the run goes through `numericByRun`, or the table and the emitter part again.
- The type table is asked before a body's plan exists: its locals are typed first (`inferLocals`), and the plan is solved over them. A query that reads the body's plan throws there (`activeBody`); `representationBodyBuilt(ctx)` says whether it is built. What the table answers before and after must agree for every expression a binding is typed from: an operand typed a BigInt settles the domain for that reason.
- One descent of `valTypeOf` a level. A test that asks an operand's type twice doubles the work at every level of a chain (`x + 1n + 1n + …`): `bigIntDomain(node, own)` and `joinsBigint(open, vt)` take the type the caller has.
- A program counts as one that may hold BigInts by a `typeof` or a `catch` alone (src/compile/program-facts/walk-facts.js `hasBigint`). A rule gated on `representationProgramHasBigint` reaches most programs: bound it by a kind the summary bounds, and read the bench corpus's bytes before believing it narrow.
- A part of a change is unheld only when the whole suite under the sweep of levels passes without it.
- The pre-commit chain and a bench lane are batteries: `pgrep -f pre-chain` before starting another. The bench lane's base lanes are slow (the stdlib cases' builds): `BT_MAIN=<a worktree at main's commit> sh own/bt-lane.sh <tree> <tag> <cases>`.
- A copy of a statement the emitter makes has no fact in the plan unless `representationCarryCopy` gives it one. A new emit-time copy (a loop version made while emitting) calls it; a copy that replaces a name by something of another emitter (a key by its string) carries nothing over the replaced name.

Under `/Users/div/projects/jz/.claude/worktrees/tools/`: `own/mutant-run.sh` and `own/mutate-run.py` (BR), `own/mutant-copy.sh` and `own/mutate-copy.py` (UR), `own/bt-lane.sh`, inputs `probe/in/keys/big-mixed.mjs`, `big-boxed.mjs`, `big-cmp.mjs`, `big-add.mjs`, `big-arg.mjs`, `big-host.mjs`, `big-loop.mjs`, `big-unroll.mjs`, `big-forin.mjs`, `big-join4.mjs`; `keep/byrun-ready-trial.patch`.

## Branches of the land-c12 landing (2026-11-28), tips before deletion

```
058c6a9a5 heat-x    the landing branch: the cells' commit cherry-picked onto 88aee585e (two records of the held-out
                    lane's bot moved main while the check ran); the record's commit after it. Before that the branch
                    stood at 591201186, the lane's main tree while the cells were timed, and held the trial of rotated
                    vector loops (no change measured; nothing committed)
52d365ac0 tuple-x   the commit as made and checked, on 591201186; b8b2282e0 after it, a first record naming that base,
                    not landed
```

## Branches of the land-c13 landing (2026-11-28), tips before deletion

```
094c67b6d heat-x    the commit as made and checked, on 25c947791 (the store that keeps no conversion; the arrays stored
                    into first); landed as 03b8edb18, its cherry-pick onto e75c6895d made on main itself
b8b2282e0 tuple-x   the landing before as first recorded (52d365ac0 and a record naming its old base); it now carries,
                    uncommitted, the trial of local lambdas (a declaration split a name, the pass to a fixpoint and
                    again after the literals are split)
```

## Branches and worktrees resolved (2026-11-28), tips before deletion

At the owner's word ("resolve all branches/worktrees"): every local branch but `main` and `release-1.0` is deleted and every worktree but the main checkout removed. Nothing is lost: all of them are in one bundle, `/Users/div/projects/jz/.claude/worktrees/tools/keep/branches-2026-11-28.bundle` (35 heads, every commit main does not hold; `git fetch <bundle> <branch>:<branch>` brings one back), and the uncommitted work of three worktrees is beside it as patches (`keep/next-x-wip.patch`, `keep/tuple-x-wip.patch`, `keep/lam-wip.patch` with `keep/lam-wip-local-lambdas.js`).

Each line: tip, branch, commits ahead of main, of them not on main by patch, the tip's subject.

```
190d7bd83 acc-w                                  1   0  Run a class's accessor under a name the layout has a slot for: a class that assigns to a name through `this` (
84ba1ae6c alias-w                                4   0  Bind what a linked module requires to the exporter's own binding: the linker gave a requirer a const of each e
43c23852d arr-w                                  2   2  Follow the hand-back through the store under a Number, through a copy an inner loop carries, and past a read's
fd5fbc2d7 arr-y                                  2   2  Follow the hand-back through the store under a Number, through a copy an inner loop carries, and past a read's
39d0962be bench-versions                         2   1  Name each lane's toolchain versions in the bench page's tooltips
dca908186 bump-w                                 2   2  Read a method only where a member stands: in an object literal's braces or a class body's. subscript reads a `
913bb0735 ctor-w                                 2   0  Give a constructor's `return` its meaning: the instance, or the Object it names (ECMA-262 10.2.2 [[Construct]]
099c77415 decoders-ada0                          1   1  Add the exact reduction's sums in lanes under relaxedFloat: each sum's f64x2 accumulator added once after the 
8ad8879c1 fix-w                                 10   4  WIP a hull is of integers; the store proof asks the length (not for landing as is)
cf8956215 grow-w                                 4   0  Hold a descent from below an array's length inside it: `for (let i = a.length - 1; i >= 0; i--) a[i] = …`, the
094c67b6d heat-x                                 1   0  Keep no conversion on a held element's store of a value the element already holds, and take the arrays a loop 
54e0f1275 hull-w                                 7   6  WIP a dispatcher's forwarding notes no argument, in place of the reach by spelled members (not for landing as 
466a2c343 isum-w                                 1   0  Give the narrowing sum four accumulators at the speed tier: an integer sum over a plain array's Numbers (`s +=
952758a2e lam-x                                  0   0  Correct two ranges in the land-c13 record: V8's time on blackhole in the three runs beside the one that tied w
34c43740b land-au                                4   3  Leave a helper of a few instructions to the engine's inliner: the speed tier spliced every function of at most
484082b23 land-av                                6   3  Enter the hop a growing store hands back and the helpers left to the engine in the changelog, under Unreleased
b86e68e60 land-n                                17  17  Lock the perf ratchet's gains on both hosts: an element store whose key or receiver is of open kind emits its 
ba56449e6 land-p                                43  43  Count the digit writer and a typed array's fill among the helpers that read a Number as one (debug.js NUMBER_H
f24162c9d loop-w                                12   6  WIP a while that spells a for (not for landing as is)
13c8dd1de nanbox-rest                           43  43  Count the digit writer and a typed array's fill among the helpers that read a Number as one (debug.js NUMBER_H
ab9c4665c nanbox-rest2                          48  48  Check a value bound for an array of raw Numbers where it is read, not by its mark (debug.js assertNumberBitsUn
a345504e5 next-w                                11  10  WIP the hull test's comment (not for landing as is)
339744bec next-x                                 2   2  Retire a class's dispatcher and binder where no access can call them: a member's dispatcher (one function a me
d3a226f74 next-y                                 4   2  Hold the spread and destructuring bars over the least of five calls: test/perf.js 'perf: spread + destructure'
bd67ac5b0 release-1.0                           17  13  Release 1.0.4: a string a running call made, stored as the key of an older object, is kept with the object
a7aa01249 rng-w                                  9   3  Rewrite the data forms' listing for the compiler as the commits before this one leave it (the recursion's rang
348f52aaf sum-w                                  2   0  WIP an integer element of a plain array is a leaf of the int32 ring (not for landing as is)
fd5fbc2d7 tiny-w                                 2   2  Follow the hand-back through the store under a Number, through a copy an inner loop carries, and past a read's
b8b2282e0 tuple-x                                2   1  Record the landing of a loop's typed elements held in locals: one commit on 591201186. With it: what the pass 
ba3bc11b5 why-w                                  6   2  WIP where a thrown error was raised (not for landing as is)
edac56627 worktree-agent-a1be0465fdf269fbe      14   2  Report every file of the stress form, the ones that answered first and the rest in one line after: a failed as
7306b6dec worktree-agent-a417d57c6f092b160      13   2  Read a covering loop the array split rewrote as covering
238aedd6e worktree-agent-a4519a2dc39ff972e       3   1  Test the bound of a counter whose last step lands past the word for want of that test, and hold the counter as
8151718b2 worktree-agent-a5f89d0c0c9d7eb2f       5   3  Sink loads read ahead of stores another base takes to where their values are read, on a copy that runs where t
27afe59ba worktree-agent-ada0cb75ccefb0bf6       8   3  Give the SIMD advisories only for a loop no copy of which lifted, with the lift's cause
9d2fa10a5 worktree-wf_cc3b338f-0f7-2            17  17  Lock the perf ratchet's gains on both hosts: an element store whose key or receiver is of open kind emits its 
```

Work these refs held that is on main in no form (by its commits' subjects), each restorable from the bundle:

- The NaN box (`nanbox-rest2` 48 commits; `nanbox-rest`, `land-n`, `land-p`, `worktree-wf_cc3b338f-0f7-2` its earlier cuts): a float read as the canonical NaN where it leaves typed storage, and an array of raw Numbers. Stopped by the owner on 2026-11-19 with a rebase owed (module/number.js, src/summary/index.js, test/data-forms.json); main has moved some 300 commits since. Not going in as it stands.
- Phase 12's dispatcher retirement and the `while` that spells a `for` (`next-x`, `next-y`, two commits on c59c3a568, with `keep/next-x-wip.patch`; `next-w` and `loop-w` their WIP): the plan's "dispatchers and binders no access can reach are retired". Where phase 12 picks up.
- The counter's bound test (`worktree-agent-a4519a2dc39ff972e`, one commit): never ruled on.
- The identity folds and the load sinking (`worktree-agent-a5f89d0c0c9d7eb2f`, three commits).
- The exact reduction's sums in lanes under relaxedFloat (`decoders-ada0`, one commit).
- A growing store's hand-back followed through a store under a Number (`arr-w`, `arr-y`, `tiny-w`, `land-au`, `land-av`: one commit past what landed as land-aw).
- WIP marked "not for landing as is": `fix-w`, `hull-w`, `sum-w`, `why-w`.
- This session's: `tuple-x` (the cells' commit as first made, landed as 058c6a9a5), `heat-x` (the refinement as made, landed as 03b8edb18), `lam-x` (no commit; the local lambdas' work in progress is `keep/lam-wip.patch`, held on the string loop's cost: the land-c13 record).

`release-1.0` stays (it is origin's); its worktree `v104` is removed.

## Branches of the land-c14 landing (2026-11-29)

```
fa3cf0fa8 str-a    the two commits as made and checked, on b59fa3bf6 (a sum of two integers of any magnitude; a string's
                   unit as its code); main after the landing but for the record. Deleted with its worktree.
          num-c    on fa3cf0fa8, uncommitted: the loop's cells over a stage loop read written out (biquad), a nest's index
                   names as words (a stencil's lanes under `for` loops), the remainder by one. To land next.
7ad024aed work-x   the cherry-pick of 2d0fe56b3 (a while that spells a for) on b59fa3bf6, with, uncommitted, a counter declared
                   among other names, the facts invalidated where a counter is adopted, and copies of the two above. Twelve
                   pins to re-aim before it lands.
```

## Branches of the land-c15 landing (2026-11-29)

```
6ef58e37a num-c    the four commits as made and checked, on 1f6d32e41 (a loop holding the registers' worth takes no load
                   out; a loop of a few literal trips read written out; a nest's index names as words; the remainder by
                   one); main after the landing but for the record. Deleted with its worktree.
          n2       on 6ef58e37a, uncommitted: a Number a loop carries through a remainder by a constant as a word (zero
                   tried before the word's end in the proof's widening; a typed array's element range; a word binding
                   typed again once the hulls are in; the unsigned remainder). To land next.
          work-x, while-b   removed. The `while` written as its `for` is in tools/keep/while-b-commit.patch and
                   while-b-full.patch; it waits for the versioning to read both spellings one way (the record's findings).
```

## Branches of the land-c16 landing (2026-11-29)

```
8a618e6e5 n2       the three commits as made and checked, on 92dbf91d4 (zero tried before the word's end in the proof's
                   widening; a Number carried through a remainder by a constant stored as a word; the silent cliff's gate
                   and its listing); main after the landing but for the record. Deleted with its worktree.
          n2m, cliff, n5, while-b   helper and trial trees of the day, removed: the mutants' copy, the gate's first tree,
                   the base-anchoring trial (the land-c15 record's finding), the `while` as its `for` (two patches kept
                   under tools/keep).
```
No branch but main and release-1.0 is left, and no worktree but the main checkout.

## Branches of the land-c17 landing (2026-11-29)

```
6f5c97b33 adv      the two commits as made and checked, on cd3654842 (the listing's calls each round told from the ones
                   under a test's arm; a counter at or past a Number compared as words); main after the landing but for
                   the record. Deleted with its worktree.
```
No branch but main and release-1.0 is left, and no worktree but the main checkout.

## Branches of the land-c18 landing (2026-11-30)

```
ba1bf1f69 cells2   the six commits as made and checked, on c68d66d96 (the cells a loop holds budgeted by the narrower
                   engine; the copies a loop calls found in one walk; a split binding's slot by its last access; bytes
                   joined into the wide read, and the walk of a bound byte's own value; `Math` brought in for a held
                   single float); main after the landing but for the record. Deleted with its worktree.
           rounds  in progress, not landed: on ba1bf1f69, uncommitted in its worktree
                   (/Users/div/projects/jz/.claude/worktrees/rounds). Three passes of the speed tier: an innermost
                   counted loop in rounds of four under one test (src/optimize/unroll-rounds.js); an array's length
                   word marked and read once for a loop that stores only Numbers (src/ir/mem-alias.js `markHeader`,
                   src/optimize/licm.js); two stores of Numbers into adjacent slots packed into one vector store
                   (src/optimize/pack-pairs.js). Each passes its tests and its mutations; none is timed across the
                   corpus, and the whole suite has not run on them.
```
No other branch but main and release-1.0 is left.

## Branches of the land-c19 landing (2026-11-30)

```
88dd9fa7f wrap     the one commit as made and checked, on 227193b0a (an index's constant kept out of the offset where the
                   index without it may be below zero); pushed as origin/probe/offsets for CI. Deleted with its worktree.
          ptrs     in progress, not landed: on 88dd9fa7f, uncommitted in its worktree
                   (/Users/div/projects/jz/.claude/worktrees/ptrs). The rounds of land-c18's `rounds` branch brought
                   over, with what that branch lacked: a round reads each array off a pointer of its own at the trip's
                   offset (src/optimize/unroll-rounds.js `pointersOf`), so an array of numbers is walked as a typed
                   array is and the data-form gate's listing does not grow (496 gaps where main has 500; the rounds
                   alone made it 552). With it the length word read once and the pairs of stores packed. The
                   `rounds` worktree is superseded by it.
          cliff3   as in the land-c18 record: one advisory, uncommitted, on ba1bf1f69.
```

## Branches of the land-c20 landing (2026-11-30)

```
d7b4b2671 ord      the five commits as made and checked, on e6670d33e (an array's length read once; adjacent Numbers
                   packed into a vector store; a loop in rounds of four reading its arrays off pointers; the landing
                   check scoped to a quarter of an hour; the rounds last of the tail's loop passes); pushed as
                   origin/probe/c20 for CI. `l20` (the first three) and `scope` (the fourth on them) are its
                   ancestors. All three deleted with their worktrees, and origin's probe branches with them.
          cliff3   as in the land-c18 record: one advisory, uncommitted, on ba1bf1f69.
```

Owed after it: the touched leg of the landing check split over processes (thirteen files took 7.4 minutes in one);
provenance's 3% on x64; aos (strided reads), polytri, levenshtein and fabrik against clang; biquad on the Xeon.

## Branches of the land-c21 landing (2026-11-30)

```
33afdc0f1 recs     the three commits as made and checked, on 03401bf63 (the touched files of the landing check a
                   process each; a record's pointer read through by the general map's gather; a shared slot's lists
                   written back in one pass); pushed as origin/probe/c21 for CI. Deleted with its worktree, and
                   origin's probe branch with it.
          cliff3   deleted with its worktree. Its one advisory (`deopt-add`, phase 15) is kept outside the
                   repository as a patch that applies to 03401bf63.
```

Owed after it: two lanes against scalars on Apple silicon (the map's cost and a loop's streams); the landing check's
CPU budgets under machine load; test262 over CI jobs; provenance's 3% on x64; entity, fabrik, levenshtein and polytri
against clang; biquad on the Xeon.

## Branches of the land-c22 landing (2026-12-01)

```
96aeb4e6e strm     the six commits as made and checked, on 52cadb424 (the counted test for the slot-sharing pass; a
                   counter's bound at its own loop's literals; a round's stores an array at a time and a strip of
                   lanes in rounds; main moves on the landing check; a cell that stands still; its listing).
          slotfix  its first commit, an ancestor. strmp: the pass alone, pushed three times as origin/probe/strm
                   for the x64 timing. strmm: a copy for the mutation runs. All deleted with their worktrees, and
                   origin's probe branch with them.
```

Owed after it: rounds for a counter stepped down (test/spellings.json, 39 rows where 13); spmv and matmul on the
EPYC 7763; the M4 timing of the 21 cases whose bytes changed after the lane; the landing check's CPU budgets under
load; a still cell beside two arrays (a pointer that does not move would let it be tested). Next by the owner's word
of 2026-11-30: a stdlib function optimized once a process, for the suites' time.

## Branches of the land-c23 landing (2026-12-01)

```
05226213c once     the commit as made and checked, on c8aba7c18 (a runtime function's result of the function stage
                   kept from compile to compile). Deleted with its worktree.
```

Owed after it: watr's per-function passes kept the same way (its fresh names a function's own first); rounds for a
counter stepped down (test/spellings.json at 39 rows); spmv and matmul on the EPYC 7763; the M4 timing of 21 cases.

## Branches of the land-c24 landing (2026-12-01)

```
20399d879 down     the two commits as made and checked, on 1b8207ee3 (a loop that counts down in rounds; its
                   changelog line). downp: the pass alone, pushed as origin/probe/down for the x64 timing.
                   downm: a copy for the mutation runs. All deleted with their worktrees, and origin's probe
                   branch with them.
```

Owed after it: `while (i-- > 0)`, 7 to 21 times the `for` over the same body (branch cdn); a gather in neither rounds
nor lanes; a map counting up that reads 0.25 or 0.17 ns an element from run to run on main; watr's kept runs handed a
store (branch kw, with watr's branch `kept`, the owner's to release); spmv and matmul on the EPYC 7763; the M4 timing
of 21 cases.

## Branches of the land-c25 landing (2026-12-01)

```
d5a7c7242 kw       the two commits as made and checked, on c2e398e54 (watr handed a store for its kept runs; the
                   figures as they stand). Pushed as origin/probe/kw for CI's self-compile. Deleted with its worktree.
watr: kept         four commits on watr's main 48cb00f, in the watr repository's worktree
                   /Users/div/projects/jz/.claude/worktrees/watr-kept, NOT pushed: 918e73a, 6419d0f, d06ca7c, 8736140.
                   The owner's to merge and release; then "watr" in package.json moves from 5.13.8.
```

Owed after it: watr's module passes made incremental (a quarter of a small compile); `while (i-- > 0)` (branch cd2);
a counter that counts down from a parameter (0.74 ns an element where 0.13 counting up); a gather in neither rounds
nor lanes; spmv and matmul on the EPYC 7763; the M4 timing of 21 cases.

## Branches of the land-c26 landing (2026-12-01)

```
bf182a7e1 cd2      the two commits as made and checked, on 6a4b44f63 (a loop whose test steps its counter down is
                   the counted `for`, such a test refines its counter; two edges held). As 0bc615074 on c2e398e54 the first was pushed as
                   origin/probe/cd2 for CI's self-compile. cdn: its first draft, never committed. cdnm: a copy
                   for the mutation runs. All deleted with their worktrees, and origin's probe branch with them.
```

Owed after it: a counter that counts down from a parameter (0.74 and 1.1 ns an element where 0.13 counting up);
two ring spellings at 0.83 and 1.76 where 0.69; a gather in neither rounds nor lanes; watr's branch `kept`, the
owner's to release, and its module passes; spmv and matmul on the EPYC 7763; the M4 timing of 21 cases.

## Branches of the land-c27 landing (2026-12-01)

```
3d294214f ws       the ten commits as made and checked, on 93d427e9e (a loop that counts down from a computed start
                   over a word; the alias battery's reverse row; the hull's bounds and tests; test/specialize.js; the
                   word starts a sweep after the integral copies; seven parts no test held; the sweep's name in the
                   phase table; a found counter's range past its loop; the spellings). Pushed three times as
                   origin/probe/ws: for the x64 timing, at 93b022011 for CI (red), at e97c1c762 for CI (green but
                   claims) and the x64 timing again. wsm: a copy for the mutation runs. Deleted with their
                   worktrees, and origin's probe branch with them.
ecad1db55 t262     three commits on 93d427e9e, NOT landed: CI's test262 language run in six arcs and a join, the fuzz in
                   five jobs, the core, generated and hosted suites in more jobs. Pushed as origin/probe/t262: its
                   first battery is the measure.
eq                 on 3d294214f, uncommitted: the loop fixpoint's tested points (a ring's cursor reset by an equality
                   a word in its ring) and the laps pass's reset form.
```

Owed after it: the hosted compiler timed on one machine (its CI slices ran 49 to 62 minutes on this landing's battery where 30 to 49); a word start inside an integral copy, unmeasured; a counter counting down to a bound that is a name, and `let i = n; while (i-- > 0)` of a parameter; a
`while` with its step in its body read as the `for` is; two ring spellings at 0.83 and 1.76 where 0.69; watr's branch
`kept`, the owner's to release, and its module passes; spmv and matmul on the EPYC 7763; the M4 timing of 21 cases.

## Branches of the land-c28 landing (2026-12-01)

```
107cb604d t262     the four commits as made and checked, on ff7667885 (CI's test262 language run in six arcs and a join,
                   the fuzz in five jobs, more slices of the core, generated and hosted suites, the battery's cost
                   stated). Pushed as origin/probe/t262 at ecad1db55 (on 93d427e9e) for its first battery. Deleted
                   with its worktree, and origin's probe branch with it.
eq                 on ff7667885, uncommitted, the next landing: the loop fixpoint's tested points (a cursor reset at a
                   constant stays in its ring), the laps pass's reset forms, a remainder below twice its constant
                   divisor as a test.
```

Owed after it: the hosted suite's build made once for its slices; the hosted compiler timed on one machine; watr's
branch `kept`, the owner's to release; a wrap of a carried step left a branch at 'speed' (a phase stepped by 37 runs
0.72 ns an element at 'speed' where 0.36 at level 2).

## Branches of the land-c29 landing (2026-12-01)

```
5de653ea8 eq       the six commits as made and checked, on e631737d8 (the loop fixpoint's tested points; the laps' ring
                   forms; a remainder below twice its constant divisor; five pins; five "stays" helpers that tested
                   nothing; what no cursor needed taken out). Pushed twice as origin/probe/eq, at 9f2199bcf (the x64
                   timing, CI) and at 5de653ea8 (CI). eqm1, eqm2, eqm3: copies for the mutation runs. Deleted with
                   their worktrees, and origin's probe branch with them.
wrap               on 5de653ea8, uncommitted, the next landing: a counter's wrap is a branch
                   (src/optimize/wrap-branches.js, a tail pass after the laps; test/wrap-branches.js).
```

Owed after it: the wrap's pass timed on a quiet machine, both orders against the rounds, and on x64 through the
bench cases it moves; `(x += c) CMP K` as a stepped test in the interval walk; the hosted suite's build made once
for its slices; the hosted compiler timed on one machine; watr's branch `kept`, the owner's to release; the two
parts of the tested points no test holds.

## Branches of the land-c30 landing (2026-12-01)

```
b6bc9abba kprobe   the five commits as made and checked, on 54a72e356 (the loop probe; a step compared in its own
                   test; a counter's wrap as a branch; the spellings listing; three pins and a clause out). Pushed
                   as origin/probe/loops/kp three times (9bd658f6e, 5c14f145f, b6bc9abba): the pushes are the loop
                   probe's runs. kpm: the copy for the mutation runs. wrap: the work in progress kprobe was built
                   from, superseded. Deleted with their worktrees, and origin's probe branch with them.
down               on b6bc9abba, three commits pushed as origin/probe/loops/dn, the next landing: a countdown to a bound that is no constant
                   (`for (let i = n - 1; i >= k; i--)`), one whose test steps its counter from a start no form makes
                   an integer (`let i = n; while (i-- > 0)`, `while (i--)`), a `while` over words that steps at its
                   end as its `for` in place (src/compile/plan/counted-loops.js wordStart, downTest), and a bulk
                   move to an end one off a local under a test that the end fits (src/optimize/vectorize/memcpy.js,
                   scaffold.js `fits`); bench/_loops/down.mjs for the probe.
```

Owed after it: the countdown landing; an integral copy's counter one below the words kept a word (its `for` runs an
i64 counter and no lanes, where the same loop of a function's parameters is in lanes); a loop counting up to a word
inclusive (`i <= m`, m a word: a counter past the word, no lift); a copy whose index is the counter less a local
(`b[i - lo] = a[i - lo]`: lanes, no bulk move); a shifted test from a start that is no constant; the hosted suite's
build made once for its slices; the hosted compiler timed on one machine; watr's branch `kept`, the owner's to
release, and `ifset` declining a counter's wrap there.

## Branches of the land-c31 landing (2026-12-01)

```
c3667852b down     the commits as made and checked, on 4a3f70b29 (the countdown sweep; the bulk move to an end one off
                   a local; what taking the parts out showed; an integer start under the loop's own first test;
                   three cases; a listing; two core tests CI found red and a false cause of mine; the quick tier's
                   new file). Pushed as origin/probe/loops/dn at each stage: the pushes are the loop probe's runs
                   and the branch's batteries. dnm1, dnm2, dnm3: copies for the mutation runs. Deleted with their
                   worktrees, and origin's probe branch with them.
ci2                on 4a3f70b29, three commits pushed as origin/probe/ci2, the next landing: CI's self-compiled
                   compiler built once a run and handed to the jobs that test on it (test/bootstrap.mjs --build,
                   JZ_BOOTSTRAP_KERNEL), the recursive check in a job of its own, the hosted suite in ten slices
                   weighed by CI's own times (test/hosted-costs.json).
```

The rule this landing adds for the integrator: a change to a plan sweep runs the whole core suite (`npm test`)
before its branch is pushed. The landing check passed a tree that failed two core tests.

Owed after it: ci2; the bench's levenshtein (three tests of a sum's wide side a cell, where a proof that an integer
array's elements stay small, or the sums carried in 64 bits to a store that wraps, would have none); counting up to
a word inclusive (`i <= m`); a copy whose index is the counter less a local; a shifted test from a start that is no
constant; fabrik, threescene, entity, mapint and polytri against their wasm rivals (run 46701043293); the hosted
compiler timed on one machine; watr's branch `kept`, the owner's to release, and `ifset` declining a counter's wrap
there.

## Branches of the land-c32 landing (2026-12-01)

```
de8310192 ci2      the four commits as made and checked, on 724f619da (the recursive check in a job of its own and ten
                   slices; the hosted files weighed by CI's own times; one build a run, handed on; the figures in
                   the workflow). Pushed as origin/probe/ci2 three times: the pushes are the workflow's own runs.
                   Deleted with its worktree, and origin's probe branch with it.
```

Owed after it: main's battery read whole with this workflow (its wall, and AGENTS.md's line of it); a population file
of the hosted suite run in parts; then what land-c31 owes.

## Branches of the land-c33 landing (2026-12-02)

```
cbd4767ea lev      the commits as made and checked, on 866c0e72d (a name declared with no value; the carry before the
                   copies and the pairs after; the seeds; the loop probe's rows; the changelog).
                   Pushed as origin/probe/lev (the battery and two bench-probe runs) and origin/probe/loops/lev (the
                   loop probe). Deleted with its worktree and the three copies its mutants ran in, and origin's
                   two probe branches with it.
```

Owed after it, in this order: the select conversion on a chain a round hands the next (both tiers are wrong for one
kind of row: the record's first "found, not fixed"), which is also the default level's levenshtein; a cold loop
left out of the tail's rounds, with its bytes; the M4's three rows; a sum of a name a later sum writes. The owner's
three answers are still owed to me (watr `kept`; the default level; c29's rule).

## Branches of the land-c34 landing (2026-12-02)

```
bdc679407 sel      the three commits as made and checked, on 9d32a3d36 (the probe's rows fresh each pass; a phase's
                   wrap as a branch; a test of the innermost loop and the changelog). Pushed as origin/probe/sel
                   (the battery, two bench-probe runs, a loop-probe run by hand against 866c0e72d). Deleted with
                   its worktree, and origin's probe branch with it.
          l2       one line over sel (the default level's one-armed select), never committed: measured and put to
                   the owner in the record. Deleted with its worktree.
```

watr: `kept` merged into watr's main by the owner's word (8736140, four ahead of origin/main, not pushed); its
worktree under jz's tools and the branch are gone. jz's worktrees link /Users/div/projects/jz/node_modules/watr.

Owed after it, by the owner's word of the same day ("continue with architecture generic optimization and memory work
that you outlined"): the memory cells first (40 of 85 keep every pass on the JS host), then the silent cliffs'
advisories, then the reference run; the owner's answer on the default level's select; a cold loop left out of the
tail's rounds; a sum of a name a later sum writes.

## Branches of the land-c35 landing (2026-12-02)

```
ee5bc6209 mem      one commit on d72a09f69: the size tier's `arenaReach` on, the memory gate's gaps, README's line, the
                   changelog. Pushed as origin/probe/mem (the battery). Deleted with its worktree, and origin's probe
                   branch with it.
```

Owed after it: the two arrows that stay closures (the record's last section says where it stands: start at why the loop's
compaction reclaims nothing once the outer loop takes a site); WASI's compaction (15 cells at levels 2, 3 and 'speed'); the
silent cliffs' advisories; the reference run. The owner's answer on the default level's select is owed to me; watr's main is
four commits ahead of its origin, unpushed and unreleased.

## Branches of the land-c36 landing (2026-12-02)

```
87e80de3d clo      one commit on the land-c35 head: a loop's calls of closures count as its allocations, and a closure
                   in a local is a compaction root. Pushed as origin/probe/clo (the battery, two bench-probe runs
                   against ee5bc6209). Deleted with its worktree, and origin's probe branch with it.
```

Owed after it: loop compaction under WASI (scratch tree wsi: the change is two lines, its check the WASI leg and the
compaction's stress tests); then the silent cliffs' advisories and the reference run. The owner's answer on the default
level's select is owed to me; watr's main is four commits ahead of its origin, unpushed and unreleased.

## Branches of the land-c37 landing (2026-12-02)

```
489dcfc2c wsi      six commits on the land-c36 head: the WASI words as one table (41c29912a), init before a
                   listed export (fe1af9798), Date.now whole (f8b7d6546), their tests (5fea704c0), loop
                   compaction under WASI (cecb11518), the WASI ratchet's baseline (489dcfc2c). Pushed as
                   origin/probe/wsi (the battery; a bench.yml probe of nine cases under wasmtime 51).
                   Deleted with its worktree, and origin's probe branch with it.
```

Owed after it: a gate that reads every lane of jz's answer (the standalone lanes' failed rows stood unread in the weekly
dataset), and wasmtime on the test workflow's runners; then the silent cliffs' advisories and the reference run. The
owner's answers owed to me: the default level's select; `typeof globalThis` under WASI. watr's main is four commits
ahead of its origin, unpushed and unreleased.

## Branches of the land-c38 landing (2026-12-02)

```
a993594c3 lanes    four commits on the land-c37 head: a standalone lane's answer in the gates (886817b9c), the WASI
                   leg without wasmtime where its download fails (ae247424e), the size tier against AssemblyScript's
                   bytes in the landing check (6aa28ea78), arraydowngrade's band at 5.6 by the owner's ruling
                   (a993594c3). Pushed as origin/probe/lanes (the battery). Deleted with its worktree and the probe.
```

Owed after it: the export boundary (branch par: the carriers, the crossing of four to eight numbers, the bodies an
argument's kind types, the pure exports handed out as they are), then the owner's rulings of 2026-12-02 (the one-armed
select at the default level, `typeof globalThis` under WASI, the README's sentence on which host compacts at a call's
return), then the silent cliffs' advisories and the reference run. watr's main is pushed (8736140) and unreleased.

## Branches of the land-c39 landing (2026-12-02)

```
40832f3c0 blk      nine commits on par's head and a merge of main: the size tier names no export handed out as it
                   is (938bfa959), text by what an element is used for (b30ee54d8), a block export's arrays through
                   buffers the host keeps (27adaede4), the new lines inside what the compiler compiles of itself
                   (60a786d05), tests asked of the levels that make a copy (29148570b), the loop ratchet's baseline
                   (5350f0a71), level 0 names no export (16bca66c2), main merged in (f967bf2cd), a count asked under
                   Node's compiler alone (4a2aa38f0), an empty array through no view (40832f3c0). Pushed as
                   origin/probe/blk (the battery). Deleted with its worktree and the probe.
ed614ebc3 par      six commits on the land-c38 head: the carriers (f1bb4420e), four to eight numbers (4209c5aeb,
                   82c9ea2fb), a body typed for the argument's kind (3a8378b56), a pure export handed out as it is
                   (34265392c), the rule widened and the codec as fields (ed614ebc3). Inside blk; its own suite read
                   two tests red, righted by 938bfa959. Deleted with its worktree.
```

Owed after it: the level off's local slots (branch flat, cc045a407 on 40832f3c0: `optimize: false` shares slots as levels 1 and up
do, the limits gate's `||` chain 10,414 MB to 364, each row's process held to 2,048 MB), an export the module also calls (branch xin, 733a2fef7 on 4a2aa38f0: the module's calls to a copy of its own, the
textbook fib(30) in 3.05 ms where Node's takes 4.89; four tests of the suite still red on it), the owner's rulings of 2026-12-02
(branch rul, uncommitted on 34265392c: the one-armed select at the default level, `typeof globalThis` under WASI,
the README's sentence on which host compacts at a call's return), then what this landing found open: a module
variable has no range (the ring's index), a result that may be no number crosses as a BigInt, a plain host array
is marshalled an element at a time, an index buffer has no body of its kind. Then the silent cliffs' advisories and
the reference run. `node scripts/call-probe.mjs --base=<dir>` times the boundary.

## Branches of the land-c40 landing (2026-12-03)

```
578cd8c96 flat     two commits on the land-c39 head: the level off shares local slots (873c0bb43), among the compiler's
                   temporaries alone (578cd8c96). Pushed as origin/probe/flat (the battery). Deleted with its worktree
                   and the probe.
```

Owed after it: a ring's index (branch ring, 29a3fa528 on the land-c39 head: an assignment bounded whatever its binding held
widens the binding's hull, `w = (w + 1) & 255` and `w = (w + 1) % n`; the ring write's call 11 ns to 2; the wraps written
as a test, `w++; if (w >= n) w = 0`, are not proven by it), the owner's rulings of 2026-12-02 (branch rul, bb56ffa25: four
commits; the select at the default level waits on the x64 timing of the cases whose bytes it moves), an export the module
also calls (branch xin, 733a2fef7 on 4a2aa38f0: four tests red), then what land-c39 found open.

## Branches of the land-c41 landing (2026-12-03)

```
1fa3d14e3 ring     eight commits on the land-c40 head: a binding's hull widened by an assignment bounded whatever the
                   binding held (0646c2c6d and its tests 3fea5efe4, 9d2bd50d2, b262c7ab1), the engine's read of a module
                   binding's hull (cd2b10df6), the body facts' reading of a widened hull (17a17deae), the changelog
                   (71e29fa1d, 1fa3d14e3). Pushed as origin/probe/ring (the battery). Deleted with its worktree and the
                   probe.
```

Owed after it: the owner's rulings of 2026-12-02 (branch rul: the select at the default level with its corpus A/B, 0.988 by
geomean over 104 cases on the M4; `typeof globalThis` under WASI; the README's sentence; the listings it moves committed),
an export the module also calls (branch xin, 733a2fef7 on 4a2aa38f0: four tests red), then what this landing and land-c39
found open: a module binding's invariant at the points other code observes it (the wraps written as a test, state loaded
into a local and stored back), an index that is a Math call (msg/clamp-index-wip.patch in the integrator's tools), a loop
version for parameters that hold integers, a plain host array marshalled an element at a time, an index buffer's kind, a
result that may be no number. Then the silent cliffs' advisories and the reference run.

## Branches of the land-c42 landing (2026-12-03)

```
89af87ada rul      eight commits on the land-c41 head: the select at the default level (1a4932fa0), typeof of a JS
                   host's global under WASI (115855725), the README's sentence (17ad2e49c), the bench's comment on
                   stdlib-dists (05206e8cc), the changelog (7d2a1d317, 291579011), a test brought to the ruled answer
                   (2658dc629), the listings the select moves (89af87ada). Pushed as origin/probe/rul (the battery).
                   Deleted with its worktree and the probe.
```

Owed after it: an export the module also calls (branch xin, 733a2fef7 on 4a2aa38f0: four tests red; rebase first), then
what land-c41 and land-c39 found open, in the order of their worth to a kernel with state: a module binding's invariant at
the points other code observes it; an index that is a Math call; a loop version for parameters that hold integers; a
plain host array marshalled an element at a time; an index buffer's kind; a result that may be no number. Then the silent
cliffs' advisories and the reference run.

## Branches of the land-c43 landing (2026-12-03)

```
034b4557c tv       twenty-four commits on the land-c42 head, two branches in one: xin (a98664dfb, fifteen: an export
                   the module also calls is the host's function and the module calls a copy, at every level; a count
                   handed an integer of no word; an element read that is a statement; tests) and tv on it (seven: the
                   boundary refuses two views that overlap in one buffer where the export stores into one; a
                   Float32Array's fill with a word, from branch f32) and two pins brought to the split at every
                   level. Pushed three times as a probe (c93252aa3 as probe/xin, 1c7d64ea9 and a9c7d6248 as
                   probe/tv). Deleted with their worktrees and the probes.
```

Owed after it: `inv` (a module's number within the ends its writes prove, a local where its function runs nothing
else; rebase first, it wants the fill's fix under it). Then, in the order of their worth: the arrays a program builds
at run time (`polytri` and `fabrik` trail C's and Rust's wasm on the M4 too); a Float32Array's fill with a float; an
index that is a Math call; a loop version for parameters that hold integers; a plain host array marshalled an element
at a time; an index buffer's kind; a result that may be no number. Then the silent cliffs' advisories and the
reference run.

## Branches of the land-c44 landing (2026-12-03)

```
61f983523 inv     ten commits on the land-c43 head: a module's number within the ends its writes prove
                   (type/interval-proof.js flowRanges, plan/scope.js), a local where its function runs nothing else
                   (plan/module-scalars.js) made after the inliners, the ends asked before them and after; the tests and the pins
                   they moved.
                   Pushed as origin/probe/inv (the battery). Deleted with its worktree and the probe.
```

Owed after it, in the order of their worth: a library's exported functions over plain arrays (pmath's polygon
functions as one module, exported as written, run 3 to 5 times slower than with the `export` taken off, 12.9 us where
3.6 and 99 where 20 on the M4, before the split as after it: the split copies none of them, and where it does the
helpers they call still take the host's "anything"; the way out is the typed contract for an array indexed by more
than a counter); the arrays a program builds at run time (`polytri`'s hot functions call
the generic store and forward a pointer at every access: 1.68 of C's wasm on the M4, 2.3 on the bench's x64 runner;
`fabrik`, `mapobj`, `mapint`, `threescene` trail there too, with no exception to hold them); a module binding's hull at
the points other code observes it (a step with a call between it and its wrap); a Float32Array's fill with a float; an
index that is a Math call; a loop version for parameters that hold integers; a plain host array marshalled an element
at a time; an index buffer's kind; a result that may be no number. Then the silent cliffs' advisories and the
reference run.

## Branches of the land-c45 landing (2026-12-04)

```
9a7fefcc1 kinds   seven commits on the land-c44 head: the host's world apart from the module's
                   (narrow/param-abi.js splitHostWorld, ahead of the inliners; func-exports.js isProgramExport),
                   a copy's one-parameter closure with a node of its own (variant.js ownClosures), the tests
                   and the pins they moved.
                   Pushed as origin/probe/kinds (the battery). Deleted with its worktree and the probe.
```

Owed after it, in the order of their worth: the host's world being numbers (the typed contract for an array whose
elements the program reads as numbers wherever they flow, proved by the summary's demand: pmath's decompose is still
twice the program with no export, by a scratch array of the module's that the host's world writes; it widens which
exports refuse a non-array, so the rule goes to the owner first); the arrays a program builds at run time
(`polytri` 2.36 of C's wasm on the bench's x64 runner, `mapobj` 1.44, `fabrik` 1.24, `threescene` 1.14, with no
exception to hold them); a module binding's hull at the points other code observes it; a Float32Array's fill with a
float; an index that is a Math call; a loop version for parameters that hold integers (the perf-fuzz's mixed
class, 4.37 at its worst seed on x64); a plain host array marshalled an element at a time; an index buffer's kind;
a result that may be no number. Then the silent cliffs' advisories and the reference run.

## Branches of the land-c46 landing (2026-12-04)

```
abbebadb4 plain   four commits on the land-c45 head: a plain array at a typed lane staged through the buffer the
                   host keeps (interop.js staged), the call probe's plain cases, the README's boundary rule.
                   Pushed as origin/probe/plain (the battery). Deleted with its worktree and the probe.
```

Owed after it: as after land-c45, less the plain host array's crossing at a typed lane. First the owner's ruling on
the host's arrays being numbers (asked in the report of 2026-12-04): the host's direct calls of pmath's polygon
functions are 4 to 8 times Node's (scratchpad poly6.mjs: triangulating a comb 11.8 us where 2.6, decomposing a gear
10.3 where 1.3), and neither landing changes them.

## Branches of the land-c47 landing (2026-12-04)

```
b1a920b55 rule    eight commits on the land-c46 head (the first, 57169c0f6, cut as `reset` and landed with the rest):
                   the seeded solve's reset; the owner's ruling of 2026-12-04 (an array a function computes with holds
                   numbers, a non-number element refused by name: param-numeric.js `strict`, the summary's `computed`
                   and `asked`, interop `numbers`); the contract ahead of the inliners (`typeHostEntries`); a root the
                   host's world calls copied for it where the copy tells something; `splitArrayKinds`, a copy of a
                   function for each kind of array its callers hand it. Pushed as origin/probe/rule (the battery).
                   Deleted with its worktrees (rule, rule-m, reset) and the probe.
c747a67a5 grow    two commits on rule's second commit, NOT LANDED, kept: a plain array a typed slot's body stores past
                   the length of runs a body that takes it as it comes (`:Array`, `g` of jz:i64exp, interop
                   kindDispatch's `grown`). To be put on main after this landing; its conflicts are in param-abi.js's
                   marking loop and param-numeric.js's store handler.
```

Owed after it, in order: the growth fix (`grow`: `fill([], 4)` leaves the host's array empty on v1.0.4 and main); then
what the host's direct calls of a library still cost (an `Array+` output through the general path, a result of arrays
decoded array by array); then polytri's own loop, which is phase 12's "an index no range bounds": the elements of an
index array held to their range under a flag bit, and one test against the length where a loop uses them. The phases
12 to 16 and 11 stand as the plan has them: none was closed by this landing.

## Branches of the land-c48 landing (2026-12-05)

```
5102de815 grow    fourteen commits on the land-c47 head, landed as two (936b3fb3b, b37fea2cd: branch c48, the same tree): a plain array an export only writes grows, by the host (param-numeric.js
                   `grows`/`bounds`/`seen`, `g` of jz:i64exp, interop.js kindDispatch `regrow`); the kinds' split in one
                   call ahead of the inliners; forms for the landing before's untested parts. The branch's history holds
                   three designs taken back (a body that takes the array as it comes, `:Array`; that body made ahead of
                   the inliners with the kinds' split for a variant's calls; a refusal by name of an array read too):
                   the record says why each went. Pushed as origin/probe/grow (the battery). Its worktrees (grow,
                   grow-m, c48) and the probe are deleted; the branch is KEPT, local, for the three designs' code.
```

Owed after it, in order: polytri's time by parts (tools `probe/wat-parts.mjs`, variants in the scratchpad's polyparts/, to be
timed on a quiet machine with `probe/pair-wasm.mjs`), then the rule each part asks for: the repeated read of an index
array's element across two spliced helpers, the presence of an array's elements where it is built by a literal and
pushes alone, the bounds test of a counter-indexed read hoisted to the loop's entry. Then the phases 12 to 16 and 11
as the plan has them: none was closed by this landing.

## Branches of the land-c49 landing (2026-12-05)

```
4b33e9bef c49     two commits on the land-c48 head: the guard of a loop's copy takes the floor of a hull that ends at a
                   fraction (control-flow.js `hullFits`), found by typing the index array of the bench's triangulation.
                   Pushed as origin/probe/c49 (the battery). Deleted with its worktree and the probe.
```

Tools made for polytri, kept: `probe/wat-parts.mjs` (a module's text with one kind of test taken out, or its tests
turned into branches, each variant a wasm), `probe/wat-dyn.mjs` and `probe/dyn-run.mjs` (the instructions each
function runs), `probe/pair-wasm.mjs` (two modules timed in paired rounds), `probe/k-crash-int32-fraction*.js` (the
crash's programs). `node --print-wasm-code --print-wasm-code-function-index=<n>` prints V8's machine code for a
function; a function's index is its place among `(func` in the text, imports first.

## Branches of the land-c50 landing (2026-12-05)

```
db4e1c41d lazy    eight commits on the land-c49 head: the tail pass `shortAnds` (an `and` whose second half grew float
                   tests runs it where the first holds), held to the program's functions; src/optimize/op-sets.js, the
                   op sets fifteen passes' copies of which are gone; the landing check's `touched-wasi` leg. Pushed as
                   origin/probe/lazy twice (the battery, red at the first head on WASI; the x64 timing,
                   bench-probe 47481895589). Deleted with its worktree and the probe.
```

Tools made for phase 12's analogs, kept under the tools directory: `probe/k2-richards.js` (the scheduler, with the
diagnostic variants `-bool`, `-own`, `-ownbool`, `-switch`) and `probe/k2-havlak.js` (not yet the lane's shape);
`probe/helper-calls.mjs` (a program's calls of the runtime by function), `probe/kernel-values.mjs` (its answers beside
Node's), `probe/kernel-wat.mjs` (named functions' text, indented), `probe/prof-kernel.mjs` with `probe/prof-sum.mjs`
(V8's profile by the module's function names), `probe/dyn-kernel.mjs` (the wasm instructions a call runs by function;
`--ops=$fn --per=n` the opcodes one function runs a turn, through `probe/wat-ops.mjs`), `probe/pass-time.mjs` (an
export's time with each switch of a level flipped alone), `own/mutate-shortands.py` (the pass's 21 mutants).
`probe/time-kernel.mjs`, `prof-kernel.mjs` and `dyn-kernel.mjs` take a level or the optimize settings as JSON.

## Branches of the land-c51 landing (2026-12-05)

```
36849dbbe put      the store's barriers as one call (`__esc_put`), the reset log's last field, the fold of a put of a
                   Number, the loop set `bench/_loops/toint.mjs`. Pushed as origin/probe/put (the battery, and the x64
                   timing bench-probe 47499758972). Deleted with its worktree and the probe.
5f54fd535 settled  the inline form of the same questions (pass `settledStores`), withdrawn on its x64 reading
                   (bench-probe 47496113023: watr 1.034 and jessie 1.041 times main's time). Never on main. Deleted.
0aaf0fab7 int32    the loop set and a probe commit turning the speed tier's ToInt32 guard on at level 2
                   (loop-probe 47488910277). The set landed through `put`; the probe commit did not. Deleted.
976f13799 barrier  the first work on the inline form, carried into `settled` as one patch. Deleted.
```

Tools kept under the tools directory: `own/mutate-put.py` (the helper form's 15 mutants), `own/mutate-barrier.py`
(the inline form's, for the record), `own/pair-moved.sh` (every case of a switch scan timed in paired rounds),
`own/switch-bytes-each.sh` (now skips the self-compile case), `probe/k-keycount.js` (two keyed count cells of the data
forms as kernels). `probe/wat-dyn.mjs` says in its head that it overcounts a function that returns early.

## Branches of the land-c52 landing (2026-12-05)

```
30c06d908 speed    the default as the speed tier's code with JavaScript's floats; the tests' pins of level 2 by name;
                   the hosted compiler's plain leg at level 2; polytri an open exception; the owner's rulings in the
                   plan's decisions; the split pass linear in a list's length; a touched file on the legs that own
                   it. Pushed as origin/probe/loops/speed (the battery, five heads; the x64 loop timing, loop-probe
                   47528306711). Deleted with its worktree and the probe.
5102de815 grow     the three designs of a plain array's growth that land-c48 took back; kept until the owner ruled
                   (2026-12-05: the documented drop stands). Deleted, local only.
bd67ac5b0 release-1.0   the 1.0.x line, its tip the tag v1.0.4. NOT deleted: the harness refused a remote branch's
                   deletion; `git push origin --delete release-1.0` and `git branch -D release-1.0` are the owner's.
```

## Branches of the land-c53 landing (2026-12-05)

```
862d7d224 fam      a method call through a set of shapes joins its callee into a family (summary/index.js); a call of
                   up to 32 known closure bodies is tests of the callee's index and direct calls (the pass
                   callClosureFamilies, wat/assemble/closure-table.js), a constant table's call left to the table
                   dispatch; bench/_loops/family.mjs; test/closure-families.js. Pushed as origin/probe/loops/fam (the
                   battery, three heads; the x64 timing, loop-probe 47561246057 and bench-probe 47563352457). Deleted
                   with its worktree and the probe.
bd67ac5b0 release-1.0   as the landing before left it: the owner's to delete.
```

## Branches of the land-c54 landing (2026-12-05)

```
d0be681d7 site     a member call through several construction sites hands each site's closure that site's own
                   receiver and fields (summary/index.js receiverArgs); test/receiver-args.js. Pushed as
                   origin/probe/loops/site (the battery, one head). Deleted with its worktree and the probe.
bd67ac5b0 release-1.0   as before: the owner's to delete.
```

## Branches of the land-c55 landing (2026-12-06)

```
951b712aa news     wrong answers on main: a store through a receiver the summary cannot name reaches every object
                   it may (a member's receiver is the sites the summary lost; Object.assign and Object.defineProperty
                   onto such a target; a descriptor's nullish value; a member read as a value): summary/index.js
                   familyOf, storeThrough; test/unnamed-receivers.js. Pushed as origin/probe/loops/news (the battery,
                   two heads; bench-probe 47592625297). Deleted with its worktree and the probe.
          (kept)   tools/keep/news-first-cut.patch: a `new` a construction site by its own call, the rule after this.
bd67ac5b0 release-1.0   as before: the owner's to delete.
```

## Branches of the land-c56 landing (2026-12-06)

```
7cebc517c sites    a `new` is a construction site by its own call (summary/index.js factoryContextFor: a class's
                   factory walked at each call of it, in that call's context); a value held to the missing ones
                   alone sums as a number or a missing value does (emit/arithmetic.js numberOrMissing);
                   test/construction-sites.js; the listing of silent cliffs. Pushed as origin/probe/loops/sites
                   (the battery, two heads; bench-probe 47613543119; loop-probe 47613518567). Deleted with its
                   worktree and the probe.
          (kept)   tools/probe/loop-count.mjs (each loop's rounds in one call, by counters in the module's text),
                   three-code.mjs and three-time.mjs (a gate kernel's machine code and its time by a tree),
                   wat-loops.mjs (two builds' loops side by side).
```

## Branches of the land-c57 landing (2026-12-06)

```
3b5b8baca present  an element read in bounds is asked nothing where its array holds no missing value: the read
                   marked (module/array.js presentHit, summary/query.js arrayPresentElemsOfExpr), the tests of a
                   local that holds it dropped in a specialized loop's copy (optimize/specialize.js missingOf);
                   test/present-elements.js. Pushed as origin/probe/loops/present (the battery; bench-probe
                   47626942509). Deleted with its worktree and the probe.
          (kept)   tools/probe/loops-hash.mjs (which loop-probe kernels a change moves), mod-loops.mjs and
                   loop-count.mjs (each loop's rounds in a call), undef-tests.mjs, func-wat.mjs, graph-wat.mjs.
```

## Branches of the land-c58 landing (2026-12-06)

```
6f2a20199 piles    a store through a field that holds an array or nothing is the known array's store behind its
                   missing test (compile/emit-assign.js arrayWherePresent); a pointer store asks whether its
                   value is younger than its receiver in line at the speed tiers, where the summary names the
                   receiver's kind (compile/emit/dispatch.js whereNew, holderFlag); test/store-where-present.js.
                   Pushed as origin/probe/loops/piles (the battery; bench-probe 47636487113). Deleted with its
                   worktree and the probe.
          (kept)   tools/probe/call-count.mjs (each function's runs in a call, by counters at the entries),
                   func-list.mjs, member-kinds.mjs (the summary's kind of a field where it is read).
```

## Branches of the land-c59 landing (2026-12-06)

```
4ff3d790a frames   a read through a receiver that is an array wherever it is present is the known array's
                   (module/array.js provenArray, presentTemps); a field of numbers, strings, Booleans and the
                   missing values steps as a number (compile/emit/incdec.js noBigintStep);
                   test/store-where-present.js.
029696e4b frames   the holes of `new Array(n)` are one runtime function's (module/array.js `__arr_holes`), a
                   literal count's up to eight written out; test/array-holes.js.
0e372bc4d frames   the two listings they move (test/data-forms.json, test/silent-cliffs.json).
a1657468b frames   the function stays a function at its one site (optimize/watr-tail.js OUT_OF_LINE); the
                   boundary test reads a runtime function's lost parameter out of the other program's sites
                   and runs level 2 beside the default (test/call-boundary.js).
                   Pushed as origin/probe/loops/frames (two batteries; bench-probes 47658161565, 47660774340,
                   47674876256). Deleted with its worktree and the probe.
ad4fe2c3f holes    the hole fill's first cut, taken into `frames` by a cherry-pick. Deleted with its worktree.
          (kept)   tools/own/bisect-time.py (the first commit of a range past a time, a worktree a commit),
                   analogs.sh (the held-out set's analogs against Node); tools/probe/num (fannkuch and spectral
                   norm analogs), boundary-shape.mjs and boundary-heads.mjs (the boundary test's two programs:
                   which functions differ, which runtime functions' parameters do), call-count.mjs,
                   loop-count.mjs, mod-loops.mjs, loops-hash.mjs.
```

## Branches of the land-c60 landing (2026-12-06)

```
d33349292 grow     a loop's copy leaves where a store would grow a plain array or a Number key names a property
                   (the emitter's `slowElse`, compile/emit-assign.js storeArrayPayload, module/array.js
                   arrayPropertyLoad; optimize/specialize.js `taken`), and the forwarding chase is no call that
                   writes (`quiet`); test/plain-array-copies.js.
239419b70 grow     a plain array's read counts toward a copy only where its element is a Number's, the arm
                   that grows or reads a property for nothing by itself (optimize/specialize.js `chases`);
                   the listings and the ratchet's slice row; the rotate pin read on the loop a round runs in.
                   Pushed as origin/probe/loops/grow (two batteries, the first red; bench-probes 47687000966,
                   47703259789; loop-probe 47687001018). Deleted with its worktree and the probe.
          (kept)   tools/own/mutate-grow.py and mutants-grow.sh (the six mutants); tools/probe/case-funcs.mjs
                   (a bench case's module at a tree, the functions that differ between two), wat-pad.mjs
                   (a module assembled with nops ahead of a function: V8's inlining budget apart from the
                   code), wasm-turns.sh (two builds of a case in turn), ratchet-seeds.mjs and ratchet-loops.mjs (the ratchet's count a seed, the loops
                   each of its calls enters).
```

## Branches of the land-c61 landing (2026-12-07)

```
c6b328838 ahead    the array the built-in constructor makes, and a binding declared from a name that holds one,
                   are storage of the running call (compile/analyze/frame-effects.js isLiteral, freshOf); a
                   store whose key is of any kind names its receiver (compile/emit-assign.js);
                   test/frame-effects.js, test/reset-population.js.
67effc748 ahead    a run of element accesses takes an index that computes, named once ahead of its guard
                   (compile/plan/element-runs.js computed); a loop's copy leaves where the guard fails
                   (compile/emit/control-flow.js, optimize/specialize.js); test/element-runs.js.
44813963a ahead    an index made of the counters of the loops around alone stays out of a run (element-runs.js
                   stepped, counted).
                   Pushed as origin/probe/loops/ahead at 02c70ec1c, the same trees before the lane's two
                   records (the battery; bench-probe 47767143089). Deleted with its worktree and the probe.
f6038cbe9 alone    NOT landed here: a mark's leave only where the copy leaves already (optimize/specialize.js
                   byMark), the fix of land-c60's sieve regression; lands next, rebased onto this.
          (kept)   tools/probe/k-firstgt.js, k-stores3.js.
```

## Branches of the land-c62 landing (2026-12-07)

```
ac3cf37ca alone    a mark's leave only where the copy leaves already (optimize/specialize.js byMark, alone): the
                   fix of land-c60's sieve regression; test/plain-array-copies.js.
76b12a517 alone    every leave counted, so a copy is alone only where its leaves are all at marked arms (`ways`);
                   the listing of dynamic calls in loops it moves.
                   Pushed as origin/probe/loops/alone (two batteries; bench-probe 47777285821). Deleted with its
                   worktree and the probe.
          (kept)   tools/probe/k2-sieve.js was the analog; nothing new kept.
```

## Branches of the land-c63 landing (2026-12-08)

```
cbab84898 lift     a function a function declares and only calls is a module function, its captures leading
                   arguments (prepare/lift-called.js; front.js, prepare/handlers.js); test/lift-called.js; eleven
                   tests that pinned a closure's mechanics hold their closure as a value.
546d7913f lift     a frame that returns what it holds or files what it builds restores on no call
                   (compile/analyze/frame-effects.js early, lateKeeps; a Map's get makes nothing);
                   test/frame-effects.js.
95545612f lift     README: a function that captures nothing that varies is one value; test/layout-kinds.js.
130fecdd8 lift     the listings of data forms and of dynamic calls in loops.
2204b7f1c lift     what stays a closure: a capture the compiler resolves by its binding, a constant written where
                   it is read, a function the local splice takes (lift-called.js value, consts, spliced).
2aac227bb lift     a host BigInt's tag through a module function called by name
                   (compile/representation-plan/provenance.js paramNeedsHostTag); test/inference.js.
243f40aae lift     an array's parameter written with a pointer is a pointer still
                   (optimize/vectorize/alias.js arrayPointers); test/simd.js.
                   Pushed as origin/probe/loops/lift (the battery) and, with the analog cases, as
                   origin/probe/loops/liftp (bench-probe). Deleted with their worktrees.
          lens     HELD, local: 2663449a7 on 403f948dd. An array's length beside its hop where a loop writes no
                   header (optimize/forward-hops.js still, lengthOf), the guard pass run again after the hops
                   and reading a wide integer's index as its wide sum (optimize/guards.js), a marked arm's test
                   a guard (optimize/specialize.js), rotation past the guards ahead (optimize/rotate-loops.js).
                   6% on one fannkuch spelling on the lane's processor and level elsewhere. Lands once the
                   outer loop's copy keeps its integers (branch c64's integer-read rule is that).
          c64      NEXT, local, on this landing's head: the populations of phase 13 and the wrong answers they
                   found (pop), the advisory of a loop that calls the runtime each round (cliffs, phase 15), a
                   cell handed to a local read as an integer (ints, phase 12).
          (kept)   tools/lane (the analog lane: mk.mjs, read.mjs, wat.mjs, ir-at.mjs, sizes.json, awfy/, clbg/);
                   tools/pop/dev.mjs, method-grid.mjs, bare-owners.mjs; branch `analogs` (main and the analog
                   cases as bench cases: a base for an A/B on one machine, pushed when one is wanted).
```

## Branches of the land-c64 landing (2026-12-08)

```
9e106afde c64      a tag asked of a box alone (layout.js ptrTagWat, module/core.js __ptr_type, module/function.js,
                   optimize/rules.js ptr-type); `?.` of a class's method (module/core.js readHoistedProp);
                   test/box-tags.js, test/class-members.js.
e7b9e0879 c64      test/exit-population.js, test/member-population.js.
aedf9c0b0 c64      a load read twice at one place is one read (compile/cse-load.js); test/array-load-cse.js.
1bf9410e3 c64      test/key-population.js.
a1eb4cef2 c64      the seven wrong answers of 2026-11-21 as cells (the two populations extended).
5e3d25bd3 c64      `.match(string)` with no match is null (module/string.js); test/regex.js.
a620d2548 c64      test/strings.js: the row that held the Number 0.
d7294f51d c64      `deopt-loop` (compile/plan/advise.js adviseDynamicLoops, compiler.js); test/_silent.js,
                   test/silent-cliffs.js and its listing, test/data-forms.js, test/warnings.js; README, CONTRIBUTING.
e109f5232 c64      what a loop asks, by the helper's first letters.
d4c637973 c64      a cell handed to a local leaves the copy where it is no word (optimize/specialize.js present,
                   words; optimize/int-range.js the bit compare); test/specialize.js.
5f0fe74f2 c64      any read handed to a local as a number (asWord), weighed by what it narrows.
35740464a c64      the listings: the size ratchet's totals, one data form.
c5680f7ac c64      the integer read refined: no word test of a read handed to a local whose bits the region
                   takes (a record, a copy of one), none of a read the intervals hold for an integer, and a
                   local counts as narrowed by it only where the number itself reaches that local
                   (optimize/specialize.js boxed, integral, numbersOf).
28e537514 c64      the word tests the plan asks nothing of put back before the copies are weighed, and one asked
                   only of a number the copy truncates (polytri's 15%).
                   Pushed as origin/probe/loops/c64 (the battery) and, with the analog cases, as
                   origin/probe/loops/c64p (bench-probe). Deleted with their worktrees.
          lens     HELD, local: 2663449a7 on 403f948dd (see land-c63). The integer-read rule is what it waited
                   for: to rebase and time again.
          (kept)   tools/lane; tools/pop (dev.mjs, method-grid.mjs and its level-0 output, bare-owners.mjs);
                   tools/set2/set2.json (the second held-out set's manifest entry, not registered yet);
                   branch `analogs` (main and the analog cases as bench cases).
```

## Branches of the land-c65 landing (2026-12-08)

```
94bce4b14 c65      a function the local splice certainly leaves is lifted (prepare/lift-called.js direct;
                   compile/plan/inline.js hoistableLambdaBody); test/lift-called.js.
3e9328235 c65      a string local's decoding is left to no closure's body (compile/emit/dispatch.js emitDecl);
                   test/unit-codes.js.
f3669e384 c65      the heap's top stays exported where a module built `alloc: false` imports a host operation
                   (compile/index.js); test/feature-gating.js.
a91acf1d5 c65      a closure's body fills its string locals' decoding too (abi/string.js fillStringDecls,
                   compile/closure-emit.js, compile/emit-func.js); the gate of the commit before it removed.
                   Pushed as origin/probe/loops/c65 (the battery and the timing). Deleted with its worktree.
195d9577e main     the second held-out set registered (bench/heldout/manifest.json clbg-2), 92a7adbe3 its
                   sizes and the one program marked not measured; 888acf7df the lane's record of its contact.
          lens     HELD, local: 2663449a7 on 403f948dd (see land-c63).
          (kept)   tools/lane (now with fa1..fa4 and fb1..fb4, the fasta analogs); tools/pop; tools/set2
                   (set2.json, apply.py: the registration as it was applied); branch `analogs`.
```

## Branches of the land-c66 landing (2026-12-08)

```
522dbc913 c66      a builtin's static function called through call or apply is its own call
                   (prepare/handlers.js foldFnCallApply, receiverless); test/closures.js.
                   Pushed as origin/probe/loops/applies (the battery). Deleted with its worktree.
9a78f3008 main     the lane's record of the tuned contact of both sets (run 48025299268).
          mem      local, on 9a78f3008: class functions reached through the functions that use their
                   members (compile/program-index.js, compile/emit/class-dispatch.js, member-uses.js).
          lens     HELD, local: 2663449a7 on 403f948dd (see land-c63).
          (kept)   tools/lane; tools/pop; tools/set2; branch `analogs`.
```

## Branches of the land-c67 landing (2026-12-08)

```
5bb6c671a c67      plan/alias.js keeps a node's position; test/warnings.js.
84e26488c c67      a class's functions reached through the functions that use their members
                   (compile/program-index.js, compile/emit/class-dispatch.js, member-uses.js);
                   test/frame-effects.js, test/warnings.js.
d88d0169e c67      a test of two signed words bounds each by the other's end (compile/flow-types.js);
                   test/int-narrow.js.
61bc355f4 c67      test/forward-hops.js, test/store-where-present.js: two pins restated.
7c5d980de c67      test/frame-effects.js: the derived class's objects built.
2efa575e7 c67      test/silent-cliffs.json rewritten.
                   Pushed as origin/probe/loops/c67 (the battery) and, on the analog cases, as
                   origin/probe/loops/c67t (the timing). Both deleted with their worktrees.
          analogs  local and origin/probe/loops/analogs: b36d3cec6 on f1903bb20 (the analog cases as
                   bench cases, the base of an A/B). Rebase before the next one.
          lens     HELD, local: 2663449a7 on 403f948dd (see land-c63).
          (kept)   tools/lane; tools/pop; tools/set2.
```

## Branches of the land-c68 landing (2026-12-08)

```
60a9b35f2 c68      a store to an element writes no name (compile/analyze/frame-effects.js patternNames);
                   test/frame-effects.js.
          c68      src/compiler.js askerOf: an unresolved reference names the function it stands in;
                   test/errors.js. Pushed as origin/probe/loops/c68d (the battery). Deleted with its
                   worktree.
          back     local, on b2bf4cc63: the builder, then land-c67's reach taken back
                   (compile/program-index.js roots by classRootNames again) and its listing. Lands
                   if the next contact does not show why the json program asks for what is not reached.
          analogs  local and origin/probe/loops/analogs: 1aaabb562 on 07aeb55fe. Rebase before an A/B.
          lens     HELD, local: 2663449a7 on 403f948dd (see land-c63).
          (kept)   tools/lane (now with awfy/json.js); tools/pop; tools/set2.
```

## Branches of the land-c69 landing (2026-12-08)

```
dcf29d6d1 c69      a descriptor's fields read as stored (module/object.js, module/core.js __stored_prop);
                   the armed fault of a dispatcher asked for and not reached (compile/emit/class-dispatch.js);
                   test/class-members.js.
          c69      test/frame-effects.js: the operation named among those the emitter alone writes.
                   Pushed as origin/probe/loops/c69 (the battery). Deleted with its worktree.
          back     deleted: the take-back of land-c67's reach, not needed.
          analogs  local and origin/probe/loops/analogs: 1aaabb562 on 07aeb55fe. Rebase before an A/B.
          lens     HELD, local: 2663449a7 on 403f948dd (see land-c63).
          (kept)   tools/lane (with awfy/json.js); tools/pop; tools/set2.
```

## Branches of the land-c70 landing (2026-12-09)

```
f6c19fc6f c70      the interval proof: a typed length's cap, a name's conjuncts met where the test writes.
6718d04fa c70      emit: a key's remainder of words; belowDivisorRem (emit/shared.js, either width), sumOfNames.
47d731c57 c70      plan/integral-loops.js: a ring's cursor a word of the copy (remainsNaN, ringOf, the arm's bindings);
                   test/integral-loops.js RINGS.
2ef312a59 c70      jzify/rename.js usesThis, renameThis; a module's own `this`.
a3ccd8ff6 c70      a member of a module's `this` stays refused.
3dde18e82 c70      bench/_loops/ringlen.mjs.
be7fea83f c70      test/test262.js: S12.2_A9 in the ledger.
3b910b2da c70      `this` as a target stays refused (test262's four early errors).
                   Pushed as origin/probe/loops/c70 (the battery, the loop probe, the bench probe). Deleted with its worktree.
          flip     local, one commit on the c70 head: plan/element-runs.js `lifted` (a run's guard ahead of its counted
                   loop) and its tests. Core, level 0, self, landing and x64 NOT run. The next landing.
          analogs  local and origin/probe/loops/analogs: 1aaabb562 on 07aeb55fe. Rebase before an A/B.
          lens     HELD, local: 2663449a7 on 403f948dd (see land-c63).
          (kept)   tools/lane; tools/pop; tools/set2.
```

## Branches of the land-c71 landing (2026-12-09)

```
d8dac6bb8 c71      plan/element-runs.js `lifted`: a run's guard ahead of its counted loop; test/element-runs.js.
f21d7caa9 c71      an index in a name of the round; bench/_loops/flip.mjs.
8ffdd0694 c71      two copies of the loop, the ends an index can reach (`slope`).
                   Pushed as origin/probe/loops/c71. Deleted with its worktree `flip`.
          dyn      local, one commit on the c70 record's head: optimize/arena-rewind.js `loopFlag` (a growth's move of
                   dynamic properties no reason against a loop's iterations) and its test. The next landing.
          analogs  local and origin/probe/loops/analogs: 1aaabb562 on 07aeb55fe. Rebase before an A/B.
          lens     HELD, local: 2663449a7 on 403f948dd (see land-c63).
```

## Branches of the land-c72 landing (2026-12-09)

```
4a5466764 c72      optimize/arena-rewind.js `loopFlag`; test/frame-effects.js.
                   Pushed as origin/probe/loops/c72. Deleted with its worktree `dyn`.
          fthis    local, one commit on the land-c71 head: jzify/rename.js `receiverless` (the `this` of a function no call hands
                   a receiver), jzify/transform.js (a named function called inside its parentheses), test/objects.js.
                   The next landing.
          analogs  local and origin/probe/loops/analogs: 1aaabb562 on 07aeb55fe. Rebase before an A/B.
          lens     HELD, local: 2663449a7 on 403f948dd (see land-c63).
```

## Branches of the land-c73 landing (2026-12-09)

```
e71ce3166 c73b     src/parse.js `declared` (a declaration ends at its body), src/early-errors.js (empty parentheses),
f0bf3a2ea          test/parser-bugs.js; jzify/rename.js `receiverless`, jzify/transform.js, test/objects.js, test/test262.js;
af28c8fa0          test/test262-builtins.js and the README (`arguments` is an array).
                   The first two pushed as origin/probe/loops/c73. Deleted with its worktree.
          c74      local, two commits on f0bf3a2ea, the next landing: a compaction site roots the cell of a binding closures
                   share (compile/active-function.js, optimize/loop-compact.js; the bench's `jz` case trapped for it and runs
                   with it), and a logged stub keeps its forward to another below the floor (module/core/compact.js
                   `__gc_update`; a callee pushing onto its caller's array in two loops answered wrong at 100,000 elements).
                   A third fault of optimize/forward-checked.js compiled by jz under the stress form is open.
          analogs  local and origin/probe/loops/analogs: 1aaabb562 on 07aeb55fe. Rebase before an A/B.
          lens     HELD, local: 2663449a7 on 403f948dd (see land-c63).
```

## Branches of the land-c74 landing (2026-12-09)

```
20a246cad c74      compile/active-function.js, optimize/loop-compact.js, wat/assemble/stdlib-pull.js (a site roots a cell);
879a659d7          module/core/compact.js `__gc_update` (a logged stub's chain), test/compact.js, test/compact-stress.js;
2da459f13          the listings. Pushed as origin/probe/loops/c74. Deleted with its worktree.
          c75      local and origin/probe/loops/c75, two commits on the land-c74 branch before its rebase: a site reads the
                   escape log (emit/control-flow.js `logScope`, module/core/reach.js `__log_open`, compact.js `__gc_begin`,
                   analyze/frame-effects.js `logLoops`/`callsUnnamed`). Its battery is red (nine jobs) and forty cases of
                   the corpus grow 0.5 to 3.3 KB: in work, not to land as it stands. Rebase on main before anything.
          analogs  local and origin/probe/loops/analogs: 1aaabb562 on 07aeb55fe. Rebase before an A/B.
          lens     HELD, local: 2663449a7 on 403f948dd (see land-c63).
```

## Branches of the land-c77 landing (2026-12-10)

```
eb8ca0e17 c77      src/evaluation-effects.js, src/optimize/op-sets.js and the 27 files that read them; plan/lanes.js
                   `effectFree`; test/lanes.js. Pushed as origin/probe/loops/c77. Deleted with its worktree.
          c75      local and origin/probe/loops/c75: a site reads the escape log. Held for five dynamic cases' time on
                   x64; an agent has the cause (declined walks) and is writing the lazy scope. Lands with or without
                   the last of the cost, by the owner's word.
          c76      local and origin/probe/loops/c76, two commits on main: the presence split of
                   compile/narrow/specialize.js (a copy of a function for the sites a loop runs with present Numbers).
          s2       worktree only (detached on c77, uncommitted): one description of a WAT loop's counter, an agent's.
          analogs  local and origin/probe/loops/analogs: 1aaabb562 on 07aeb55fe. Rebase before an A/B.
          lens     HELD, local: 2663449a7 on 403f948dd (see land-c63).
```

## Branches of the land-c76 landing (2026-12-10)

```
08ee5e31c c76      compile/narrow/specialize.js (the presence split), narrow/results.js, narrow/index.js
bd4f28e7b          `seedVariantParamKinds`, plan/index.js, variant.js; test/inference.js. Pushed as origin/probe/loops/c76.
                   Deleted with its worktree.
          c75l     local and origin/probe/loops/c75: the escape log read by a site, four commits rebased on the land-c77
                   head; lands next as it stands, five dynamic cases slower. The agent's three patches (a, b, lazy) follow.
          c78      local and origin/probe/loops/c78: one description of a WAT loop's counter.
          m1       worktree only (uncommitted): scripts/work.mjs, bench/work.json, the work measure.
          analogs  local and origin/probe/loops/analogs: 1aaabb562 on 07aeb55fe. Rebase before an A/B.
          lens     HELD, local: 2663449a7 on 403f948dd (see land-c63).
```

## Branches of the land-c75 landing (2026-12-09)

```
466f4d4b9 c75l     module/core/compact.js `__gc_begin(floor, log)`, `__gc_log_fwd`, `__gc_log_lay`; module/core/reach.js
ba149360a          `__log_open`, `__log_close`; emit/control-flow.js `logScope`; analyze/frame-effects.js `logLoops`,
471751079          `stableNames`, `callsUnnamed`; optimize/arena-rewind.js `logReader`; test/compact.js,
d769a93a6          test/iteration-release.js; the listing. Pushed as origin/probe/loops/c75. Deleted with its worktree.
          c79      local and origin/probe/loops/c79, on this landing: optimize/arena-rewind.js's three classifications
                   (a table probe's globals, an upsert's result, censused functions). The next landing.
          c80      local and origin/probe/loops/c80, on c79: a full log no longer declines a site (`$__root_lost`).
          c75      worktree of an agent (uncommitted on the unrebased head): the lazy scope, the third patch.
          c78      local and origin/probe/loops/c78: one description of a WAT loop's counter.
          m1, v1   worktrees only (uncommitted): scripts/work.mjs (executed operators a case and target), and the
                   memory method's generated population, an agent's.
          analogs  local and origin/probe/loops/analogs: 1aaabb562 on 07aeb55fe. Rebase before an A/B.
          lens     HELD, local: 2663449a7 on 403f948dd (see land-c63).
```

## Branches of the land-c80 landing (2026-12-10)

```
93ad3d9fd c80      optimize/arena-rewind.js (a probe's globals, an upsert's result, censused functions), test/compact.js;
595e0efec          module/core/reach.js `$__root_lost`, module/core/compact.js `__gc_begin`, emit/control-flow.js,
                   test/compact.js. Pushed as origin/probe/loops/c80. Deleted with its worktree.
          c78      local and origin/probe/loops/c78: one description of a WAT loop's counter. The next landing.
          m1, v1   worktrees only (uncommitted): scripts/work.mjs (executed operators a case and target, a tool for
                   causes); the memory method's generated population, an agent's.
          analogs  local and origin/probe/loops/analogs: 1aaabb562 on 07aeb55fe. Rebase before an A/B.
          lens     HELD, local: 2663449a7 on 403f948dd (see land-c63).
```

## Branches of the land-c78 landing (2026-12-10)

```
023d3d9b4 c78      optimize/vectorize/addr-model.js (`stepOf`, `readTest`, `readLoop`), optimize/address.js `wordOf`, and
                   the nine passes that read them. Pushed as origin/probe/loops/c78. Deleted with its worktree.
          m1, v1   worktrees only (uncommitted): scripts/work.mjs (executed operators a case and target, a tool for
                   causes); test/memory-population.js and, in work, an effects population, an agent's.
          analogs  local and origin/probe/loops/analogs: 1aaabb562 on 07aeb55fe. Rebase before an A/B.
          lens     HELD, local: 2663449a7 on 403f948dd (see land-c63).
```

## Branches of the land-c81 landing (2026-12-10)

```
01a65b894 c81      scripts/work.mjs; .gitignore (bench/work.json). Pushed as origin/probe/loops/c81. Deleted with its worktree.
          v1       worktree only (uncommitted, an agent's): test/memory-population.js, test/effects-population.js, a fix of
                   a delete's receiver (emit/dispatch.js), and in work the order of a numeric operator's conversions.
          analogs  local and origin/probe/loops/analogs: 1aaabb562 on 07aeb55fe. Rebase before an A/B.
          lens     HELD, local: 2663449a7 on 403f948dd (see land-c63).
```

## Branches of the land-c83 landing (2026-12-10)

```
1f90042f1 c83b     compile/analyze-scans.js `multiCall`, emit/dispatch.js `emitDecl`; test/multi-return.js.
                   Pushed as origin/probe/loops/c83b. Deleted with its worktree.
          c82      local and origin/probe/loops/c82, three commits: a delete's receiver (emit/dispatch.js), the operands'
                   conversion order (emit/dispatch.js `stagedOperands`), the memory and effects populations. HELD: the
                   self-compile gate is red on it (the compiler compiled by itself emits another module); an agent is
                   finding which construct of the new emitter code.
          p12      worktree only (an agent's): experiments for the x64 loop probe on tokenizer, entity, threescene, sosfilter.
          analogs  local and origin/probe/loops/analogs: 1aaabb562 on 07aeb55fe. Rebase before an A/B.
          lens     HELD, local: 2663449a7 on 403f948dd (see land-c63).
```

## Branches of the land-c82 landing (2026-12-10)

```
16dfd97c2 c82      compile/emit/dispatch.js `receiverNode`, `evaluatedFirst`, `stagedOperands`, `afterOperands`,
                   emit/assignment.js; test/memory-population.js, test/effects-population.js, test/_suites.js,
                   test/index.js, test/compact-stress.js, test/frame-effects.js, test/audit-regressions.js.
                   Pushed as origin/probe/loops/c82. Deleted with its worktree.
          s3       worktree only (an agent's), on 08030f0c5: the proposal's step S3, one WAT interval engine
                   (optimize/int-range.js the engine; word-ranges.js and flow-range.js to go). Uncommitted.
          slp      worktree only (an agent's), on 16dfd97c2: optimize/pack-pairs.js, a lane left alone takes the
                   operator's identity (entity's cause, measured on x64). Uncommitted.
          lp2      local and origin/probe/loops/lp2, PROBE ONLY, never lands: loop sets and hand-edited WAT pairs
                   for tokenizer, entity and sosfilter, V8's machine code printed (bench/_loops, loop-probe.yml).
          p12      worktree only (an agent's scratch): the sets' sources and tools (the tools directory, p12).
          analogs  local and origin/probe/loops/analogs: 1aaabb562 on 07aeb55fe. Rebase before an A/B.
          lens     HELD, local: 2663449a7 on 403f948dd (see land-c63).
```

## Branches of the land-c84 landing (2026-12-10)

```
694edada0 slp      optimize/pack-pairs.js `padded`, `localsOf`, `commit`; test/pack-pairs.js.
                   Pushed as origin/probe/loops/slp. Deleted with its worktree.
          id1      local, one commit on 0b5814905, the next landing: optimize/rules.js mul-one, mul-one-left, div-one
                   (a product or a quotient by one is the value); test/rules.js.
          s3       worktree only (an agent's), on 08030f0c5: the proposal's step S3, one WAT interval engine
                   (word-ranges.js and flow-range.js deleted, their clients on int-range.js). Uncommitted, second round.
          ab1      local and origin/probe/ablate/ab1, PROBE ONLY: scripts/ablate.mjs, each named pass off over the
                   corpus's bytes, and over a case's time.
          lp2      local and origin/probe/loops/lp2, PROBE ONLY: loop sets and hand-edited WAT pairs.
          p12      worktree only (an agent's scratch): the pairs' sources and tools (the tools directory, p12).
          analogs  local and origin/probe/loops/analogs: 1aaabb562 on 07aeb55fe. Rebase before an A/B.
          lens     HELD, local: 2663449a7 on 403f948dd (see land-c63).
```

## Branches of the land-c85 landing (2026-12-10)

```
21177ab64 id1      optimize/rules.js `mul-one`, `mul-one-left`, `div-one`, `ONES`; optimize/int-narrow.js
                   `foldWrappedWords(module, late)`; optimize/watr-tail.js; test/rules.js. Two commits.
                   Pushed as origin/probe/loops/id1. Deleted with its worktree.
          bt1/pk1  local and origin/probe/loops/bt1, five commits, the next landing: two wrong answers of main (a
                   `br_table`'s intervals shared by its labels; `~~y` over a uint32 word), two refusals of the day's
                   landings (nan-canon's fold of a set from the stack; pack-pairs' lookup of a local stepped in place),
                   test/ranges-population.js.
          s3       local and origin/probe/loops/s3, on bt1: the proposal's step S3, one WAT interval engine.
```

## Branches of the land-c86 landing (2026-12-10)

```
edecf5f2c pk1      optimize/int-range.js `exitTo`; compile/emit/bitwise.js; optimize/nan-canon.js; optimize/pack-pairs.js
                   `padded`; test/ranges-population.js and the tests of each. Five commits.
                   Pushed (before a rebase over land-c85) as origin/probe/loops/bt1. Deleted with its worktrees.
          s3       local and origin/probe/loops/s3: the proposal's step S3, one WAT interval engine (word-ranges.js and
                   flow-range.js deleted). Timed on x64, reviewed; to rebase, check and land.
          ab1      local and origin/probe/ablate/ab1, PROBE ONLY: scripts/ablate.mjs (bytes and time of each pass off).
          lp2      local and origin/probe/loops/lp2, PROBE ONLY: loop sets and hand-edited WAT pairs.
          dbl, t83, p12   worktrees only (agents' scratch).
          analogs  local and origin/probe/loops/analogs: 1aaabb562 on 07aeb55fe. Rebase before an A/B.
          lens     HELD, local: 2663449a7 on 403f948dd (see land-c63).
```

## Branches of the land-c87 landing (2026-12-10)

```
0ac8d360f fx  optimize/vectorize/prefilter.js `untee`, test/prefilter.js; optimize/wide-accumulator.js,
                   test/wide-accumulator.js. Three commits. Pushed as origin/probe/loops/fx. Deleted with its worktree.
          s3       local and origin/probe/loops/s3, five commits on bf2f6c691: the proposal's step S3, one WAT interval
                   engine. HELD: CI's recursive self-check runs out of memory on it; an agent on the engine's memory.
          ab1      local and origin/probe/ablate/ab1, PROBE ONLY: scripts/ablate.mjs (bytes and time of each pass off);
                   the speed tier's 35 flags being timed.
          lp2      local and origin/probe/loops/lp2, PROBE ONLY: loop sets and hand-edited WAT pairs.
          fx1, fx2, dbl, t83, p12   worktrees only (agents' scratch).
          analogs  local and origin/probe/loops/analogs: 1aaabb562 on 07aeb55fe. Rebase before an A/B.
          lens     HELD, local: 2663449a7 on 403f948dd (see land-c63).
```

## Branches of the land-c88 landing (2026-12-10)

```
d7731893c fz2  type/loop-unroll.js `laneKernel`, static.js, type.js, test/optimizer-unroll.js; optimize/licm.js `moves`,
                   test/forward-hops.js; compile/loop-cells.js, test/loop-cells.js; the listings.
                   Pushed as origin/probe/loops/fz2. Deleted with its worktree.
          fy2      worktree and branch, one commit on bfe05e12f: the accumulator rule widened to uncounted loops
                   (optimize/wide-accumulator.js). NOT landed: four core pins fail on it.
          s3       local and origin/probe/loops/s3: the proposal's step S3, one WAT interval engine. HELD on a watr
                   release (branch hoist-set-order of the watr repository, three fixes, not pushed).
          ab1      local and origin/probe/ablate/ab1, PROBE ONLY: scripts/ablate.mjs.
          lp2      local and origin/probe/loops/lp2, PROBE ONLY: loop sets and hand-edited WAT pairs.
          fy1, rf1, dbl, p12, wfjz   worktrees only (agents' scratch).
          analogs  local and origin/probe/loops/analogs: 1aaabb562 on 07aeb55fe. Rebase before an A/B.
          lens     HELD, local: 2663449a7 on 403f948dd (see land-c63).
```

## Branches of the land-c89 landing (2026-12-10)

```
1f648349c acc2 optimize/wide-accumulator.js; test/wide-accumulator.js, test/data.js. Pushed as origin/probe/loops/acc2.
                   Deleted with its worktree (rot1).
          fy2      worktree and branch: the first widening of the rule, superseded. To delete.
          s3       local and origin/probe/loops/s3: the step S3, one WAT interval engine. HELD on a watr release
                   (branch hoist-set-order of the watr repository, three fixes, not pushed).
          ab1      local and origin/probe/ablate/ab1, PROBE ONLY: scripts/ablate.mjs.
          lp2      local and origin/probe/loops/lp2, PROBE ONLY: loop sets and hand-edited WAT pairs.
          dbl, p12, wfjz   worktrees only (agents' scratch).
          analogs  local and origin/probe/loops/analogs: 1aaabb562 on 07aeb55fe. Rebase before an A/B.
          lens     HELD, local: 2663449a7 on 403f948dd (see land-c63).
```

## Branches of the land-c90 landing (2026-12-10)

```
3947e09a7 wa1  module/object.js; test/function-props.js. Pushed as origin/probe/loops/wa1. Deleted with its worktree.
          qoa1     worktree, branch and origin/probe/loops/qoa1: decode-qoa's bound across a loop (optimize/int-range.js),
                   HELD on its compile time; an agent reworking it.
          s3       local and origin/probe/loops/s3: the step S3, one WAT interval engine. HELD on a watr release
                   (branch hoist-set-order of the watr repository, three fixes, not pushed).
          ab1      local and origin/probe/ablate/ab1, PROBE ONLY: scripts/ablate.mjs.
          lp2      local and origin/probe/loops/lp2, PROBE ONLY: loop sets and hand-edited WAT pairs.
          dbl, p12, wfjz   worktrees only (agents' scratch).
          analogs  local and origin/probe/loops/analogs: 1aaabb562 on 07aeb55fe. Rebase before an A/B.
          lens     HELD, local: 2663449a7 on 403f948dd (see land-c63).
```

## Branches of the land-c91 landing (2026-12-10)

```
520b68788 tier1    scripts/bench-bytes.mjs `tiersApart`, test/test-infrastructure.js, AGENTS.md, CONTRIBUTING.md.
                   Local only. Deleted with its worktree.
          qoa1     worktree, branch and origin/probe/loops/qoa1: decode-qoa's bound across a loop (optimize/int-range.js),
                   HELD on its compile time; an agent reworking it.
          s3       local and origin/probe/loops/s3: the step S3, one WAT interval engine. HELD on a watr release.
```

## Branches of the land-c92 landing (2026-12-11)

```
703265635 qoa1     optimize/int-range.js (a read's reaching computation, the integral copy's test, the select read-back),
                   optimize/guard-defs.js `latest`, test/int-narrow.js. Pushed as origin/probe/loops/qoa1.
                   Deleted with its worktree.
          lc1      local, one commit on 7e4832dae: optimize/lead-chains.js counts what a link needs along values;
                   sosfilter's stage loop is rewritten again. Its x64 timing is not run.
          del1     local, two commits on 7e4832dae: optimize/licm.js cseScalarLoad and its whitelist taken out,
                   three names no switch reads off the pass list (test/passes.js holds the converse).
          s3       local and origin/probe/loops/s3: the step S3, one WAT interval engine. HELD on watr 5.13.9,
                   cut locally in the watr repository (7a76c6d, tag v5.13.9), not pushed, not published.
```

## Branches of the land-c93 landing (2026-12-11)

```
4c3dabfb9 lc1      optimize/lead-chains.js `uses`; test/optimizer-schedule.js. Pushed as origin/probe/loops/lc1.
79d1ed893 del2     optimize/licm.js cseScalarLoad, analyze/ptr-eligibility.js cseSafeLoadBases, their plumbing: deleted.
c1a46fba0 del2     src/passes.js: three names nothing read; test/passes.js, the converse of the registry's rule.
ac1dfa246 del2     test/bench.js WASM_TODO sosfilter. Pushed as origin/probe/loops/c93. Deleted with their worktrees.
          s3       local, rebased on the land-c92 head (044d0717d; one hunk of int-range.js met land-c92's, both kept):
                   the step S3, one WAT interval engine. Its focused files pass against the fixed watr. HELD on
                   watr 5.13.9: cut locally in the watr repository (7a76c6d, tag v5.13.9), not pushed, not published.
```

## Branches of the land-c94 landing (2026-12-11)

```
43ab193ff fold2    optimize/wrap-branches.js foldOf, indexesOf; bench/_loops/fold.mjs; test/wrap-branches.js.
                   Pushed as origin/probe/loops/fold2. Deleted with its worktree.
          bh1      local and origin/probe/loops/bh1, one commit on fold2: the pairing reads the exact live-out scan and
                   the strip gate takes a fixed element of a pointer as that pointer's array; blackhole pairs again.
                   An agent's; its x64 timing and its battery are running.
          pg1      local, PROBE ONLY: scripts/ablate-pages.mjs and its workflow, each flag off over a page's frame.
          s3       local, rebased on the land-c92 head: the step S3, one WAT interval engine. Its core suite and four
                   populations pass against the fixed watr. HELD on watr 5.13.9, cut locally in the watr repository
                   (7a76c6d, tag v5.13.9), not pushed, not published.
```

## Branches of the land-c95 landing (2026-12-11)

```
30dd1048e bh1      vectorize/alias.js pointerAt and addressFacts' pre; vectorize/index.js: the pairing reads liveAfter;
                   test/simd.js. Pushed as origin/probe/loops/bh1. Deleted with its worktree.
          pg1      local, PROBE ONLY: scripts/ablate-pages.mjs and its workflow.
          s3       local, rebased on the land-c92 head: the step S3. HELD on watr 5.13.9 (cut locally, not pushed).
```

## Branches of the land-c96 landing (2026-12-11)

```
7273e6dda pin1     package.json and package-lock.json to watr 5.13.9. Pushed as origin/probe/loops/pin1. Deleted with its worktree.
          s3       local, rebased on the land-c95 head with the pin on top (origin/probe/loops/s3): the step S3.
          ln1      local: bench/pixel.mjs and the pair map (an agent's, under review).
          pr1      local: bench/_loops/promote.mjs (a filter's state in arrays against in locals).
```

## Branches of the land-c97 landing (2026-12-11)

```
5291a71bf s3       optimize/int-range.js the one engine; word-ranges.js and flow-range.js deleted; bench/_loops/toint.mjs.
                   Pushed as origin/probe/loops/s3 (2a44091b6 before the last rebase). Deleted with its worktree.
          pm1      local, on the land-c96 head: bench/pixel.mjs and the gather map generalized (origin/probe/loops/pm1).
          pr1      local: bench/_loops/promote.mjs; an agent on a loop's fixed state kept in locals.
```

## Branches of the land-c98 landing (2026-12-11)

```
4752fd70b pm1      bench/pixel.mjs; vectorize/gather-map.js generalized, lift.js laneWords, addr-model.js affineAddr's
                   low word; vectorize/pack-raw.js; the lift's packing gate. Pushed as origin/probe/loops/pm1.
                   Deleted with its worktree, and ln1 (the agent's tree) and pmx (the hand variants, PROBE ONLY).
          pr1      local, on the land-c97 head: optimize/keep-locations.js (an agent's, under review; origin/probe/loops/pr1).
```

## Branches of the land-c99 landing (2026-12-11)

```
b4dbde1e2 pr1      optimize/keep-locations.js, address.js wordOf64, plan/literals.js, fp-registers.js CARRIED_*,
                   bench/_loops/promote.mjs, test/optimizer-keep.js. Pushed as origin/probe/loops/pr1. Deleted with its worktree.
          pr2      PROBE ONLY (origin/probe/x/pr2): the second figure at eight. Deleted.
          sub-of   a worktree of subscript, branch of-source (dff23a1 on 10.8.7): a for-of head's source. LOCAL, the owner's to push.
```

## Branches of the land-c100 landing (2026-12-12)

```
ff6474dca sp1      package.json and package-lock.json to subscript 10.8.8; test/iteration.js. Pushed as origin/probe/loops/sp1.
                   Deleted with its worktree.
73f86b3c4 kb1      local, SHELVED: keep-locations with a pointer test and a second copy (see the record). Not to land.
          bt1      local (origin/probe/x/bt1): bench/_loops/bits.mjs; an agent on the emitter's alias marks.
```

## Branches of the land-c101 landing (2026-12-12)

```
9acdd8cd7 tc1      module/typedarray.js, src/std/typed.js, plan/guard-views.js, the declarator's `declInit`,
                   test/typed-ctors.js; PENDING_CASES and bench/README.md. Pushed as origin/probe/x/tc1.
                   Deleted with its worktree.
00e7a65fa s4       S4's first part, an agent's, rebased on tc1: one address model (optimize/address.js).
                   Reviewed; pushed as origin/probe/x/s4. Next.
f7eb24ffc c102     `new T(buffer)` off the grid a RangeError; a guard's least index a refinement of the fast
                   arm (stdlib-ddot's offsets). Pushed as origin/probe/x/c102. After s4.
          s4b      local: S4's second part, forwarding and guard facts as uses of numbering.js (an agent's,
                   on s4).
          c103     local: a constant shifted is a constant (an element at a constant index reads at an
                   offset), and a load under a cast after watr is the integer load.
```

## Branches of the land-s4a landing (2026-12-12)

```
5e08713a5 s4       S4's first part, an agent's: optimize/address.js index, difference, byCounter, resolve,
                   roots; the vectorizer's, licm's and the window readers deleted or reading it.
                   Pushed as origin/probe/x/s4. Deleted with its worktree.
0492d7376 c102     `new T(buffer)` off the grid a RangeError; a guard's least index a refinement of the fast
                   arm (stdlib-ddot's offsets); a view's errors codes again. Pushed (f7eb24ffc) as
                   origin/probe/x/c102. Next.
dc18f113e c103     a constant shifted is a constant (an element at a constant index reads at an offset), and
                   a load under a cast after watr is the integer load. Pushed as origin/probe/x/c103.
          s4b      local: S4's second part, forwarding and guard facts as uses of numbering.js (an agent's).
```

## Branches of the land-c102 landing (2026-12-12)

```
be332a133 c102     `new T(buffer)` off the grid a RangeError; a guard's least index a refinement of the fast
                   arm (stdlib-ddot's offsets); a view's errors codes again. Pushed as origin/probe/x/c102
                   (before the fix) and origin/probe/x/c102b. Deleted with its worktree.
e9eb761b3 c103     a constant shifted is a constant (an element at a constant index reads at an offset), and
                   a load under a cast after watr is the integer load; int-narrow's one-base check at the
                   speed tier. On c102's head. Pushed as origin/probe/x/c103 and origin/probe/x/c103b. Next.
          s4b      local, on main: S4's second part, store forwarding a use of numbering.js's walk
                   (forward-store.js deleted), an agent's three commits; forward-checked.js not begun.
```

## Branches of the land-c103 landing (2026-12-12)

```
35d360b3b c103     a constant shifted is a constant (an element at a constant index reads at an offset), a
                   load under a cast after watr the integer load; int-narrow's one-base check at the speed
                   tier. Pushed as origin/probe/x/c103 and origin/probe/x/c103b. Deleted with its worktree.
          s4b      local, on f5b6bcd81: S4's second part, store forwarding a use of numbering.js's walk
                   (forward-store.js deleted), an agent's three commits and the integrator's three. Next.
          s4c      local, on s4b's head: S4's third part, load reuse a reader of the walk's memory
                   section; an agent's, at work.
```

## Branches of the land-c104 landing (2026-12-13)

```
46bb79d6b c104     loop-cells counts a vector store as its lanes; the pairs pinned in address-offsets.
                   Local only. Deleted with its worktree.
          s4b      local, on ef0584efa: S4's second part, store forwarding a use of numbering.js's walk,
                   its listing rewritten and its landing check run; to rebase on this head. Next.
          s4c      local, on s4b's head before its rebase (`396cf9a0a`): S4's third part, load reuse a
                   reader of the walk's memory section; an agent's, at work.
```

## Branches of the land-s4b landing (2026-12-13)

```
68415e06f s4b      store forwarding a use of numbering.js's walk (forward-store.js deleted), to-int32's
                   question liveness, a region's definitions a chain of links, the silent-cliffs listing.
                   Pushed as origin/probe/x/s4b and origin/probe/x/s4b2, both deleted with its worktree.
          s4c      local, on s4b's head before its rebase (`396cf9a0a`): S4's third part, load reuse a
                   reader of the walk's memory section; an agent's, at work.
```

## Branches of the land-s4c landing (2026-12-13)

```
de5a78480 s4c      load reuse a reader of numbering.js's memory (one table of slots), the locals a node writes
                   one walk (ir/control.js localsWritten). Pushed as origin/probe/x/s4c. Deleted with its
                   worktree.
          s4d      local, on s4c's head before its rebase (`546f5db21`): S4's fourth part, guard facts in the
                   walk and forward-checked.js its client; an agent's, at work.
```

## Branches of the land-errcodes landing (2026-12-13)

```
ab511a16e errcodes every constant runtime error a code (ir/sentinels.js throwCodeIR), the catch decoder's arms
                   kept to the codes a surviving function raises (link/throw-runtime.js pruneCatchArms).
                   Pushed as origin/probe/x/errcodes. Deleted with its worktree.
          s4d      local, rebased on `4062d36c5` (`308d2360e`): S4's fourth part, guard facts in the walk
                   (numbering.js CHECKED) and forward-checked.js deleted; handed back by its agent, in review.
```

## Branches of the land-s4d landing (2026-12-13)

```
d83b60e28 s4d      guard facts in the walk (numbering.js CHECKED), forward-checked.js deleted, its word
                   comparison in tested-choices.js; the data-form listing. Pushed as origin/probe/x/s4d.
                   Deleted with its worktree.
```

Next: the motion of loads (forward-hops.js, licm.js's loads) as clients of the walk, S4's last part; then S5.

## Branches of the land-s4e landing (2026-12-13)

```
4ccbe1fe6 s4e      the walk's memory across a loop (numbering.js loopWrites, the head), licm on its model,
                   the offset snapshot's fix; the examples timed from their bytes (bench-pages.mjs, from
                   the branch pages). Pushed as origin/probe/x/s4e. Deleted with its worktree, and pages.
```

Next: S5, one versioning driver with one budget, its first part the plan's loop copies under one driver;
forward-hops.js stays S4's open item.

## Branches of the land-s5a landing (2026-12-13)

```
b72bcedbb s5a      one driver for the plan's loop versions (compile/plan/versions.js), its providers
                   unswitch-loops, reciprocal-loops, the unit walks, loop-divmod and kind-split; the
                   scalar-chain pair leaves a cold loop alone. Pushed as origin/probe/x/s5a. Deleted
                   with its worktree.
```

Next: phase 11's numerics by general mechanisms (the audio decoders against the JavaScript engines
first, then threescene against rust-wasm); S5's second part after: the integral copies a provider,
`BARE` traced to its cause, the providers' answers composed for a loop.

## Branches of the land-fa1 landing (2026-12-13)

```
7dc55880e fa2      a Number's own addition and string conversion (NaN payloads normalized where a
                   Number enters the runtime), a compound update's receiver the summary's alias, a
                   reference beside a pure Math call kept by name, a sum beside a heap value a
                   string, a getter's name no slot's, the loop reader's copied step. fa1's commits
                   but `missingOf` (one test a compound update), which waits for the tail's order.
                   Pushed as origin/probe/x/fa2. Deleted with its worktree, and fa1 with its own.
a6e07df54 n1       the decoders against the JavaScript engines, an agent's, handed back on
                   eaf435df9 and not yet landed: element shapes, the canon rule, still loads past
                   a thrower, the census's receivers, a literal a module loop runs fresh each
                   round (a wrong answer of main). Its x64 timing, compile time and landing check
                   are the integrator's, next.
```

Next: n1's landing; then the tail's order (slot sharing and the conversions' lowering after the
passes that read values), with which `missingOf` comes back; the bench gate under an hour; ulam,
lenia and the floatbeat Celesta Dreams against V8 on x64.

## Branches of the land-n1 landing (2026-12-13)

```
b4445d30b n1       the decoders' table reads (element shapes, the canon rule, still loads past a
                   thrower, the census's receivers), a literal a module loop or callback runs
                   fresh each round, an arrow run in place reading a module block's binding and a
                   capture written while it runs. An agent's six commits and the integrator's
                   four. Pushed as origin/probe/x/n1. Deleted with its worktree after the landing.
          nan1     an agent's, from n1's head, running (brief T/msg/brief-nan1.md): a NaN read from
                   raw storage never reads as a box. Hand-back to S/nan1/handback.txt.
```

Next: nan1's hand-back, the integrator's own programs against it, its landing. Then the bench
gate under an hour (T/msg/brief-gate.md); the two wrong answers of T/adv/ident.js (a fresh
record's identity, a module the engine rejects at size); the tail's order (S8, not ruled) with
which `missingOf` comes back.

What is left of the decoders (the n1 agent's ranked list, by its counts of executed operations):
decode-alac's `dynDecomp`, 40% of the case, a record field (`st.p`) read and written each round
and kept in no local across the loop; alac's `unpcBlock$spec`, 55%, per-row overhead of 43 and 40
operations against 59 a four taps; decode-dsd's four remaining bounds tests a first-stage round,
13% (a length known by a captured name: `x & (len - 1)`, `i < n` against `Array.from({ length: n })`);
decode-tta's exponent-test ToInt32s, 12% of `decodeFrame` (a closure's f64 result, `++`/`--` on a
census field never bounded, a typed array of constants read in the census).

The integrator's adversarial harness is T/adv/ (`node adv.mjs <group.mjs> <tree>...`, a fresh host
module a level; groups g-shapes.mjs and g-rest.mjs): run it on a branch that touches the summary's
element facts, nan-canon, still-loads or the lift.

## Branches of the land-id1 landing (2026-12-13)

```
367c833be id1      a record literal a function, a loop or a callback runs again is a new record
                   (module/object.js: static where runsOnce()), a store into a binding held as its
                   fields' locals lowers no flag (dispatch.js holderFlag), and the allocation test
                   that counted on the segment. Pushed as origin/probe/x/id1. Deleted with its
                   worktree after the landing.
          vac1     on main, uncommitted: test/multi-return.js "results of a tuple call that go
                   unread, two side by side, keep their places". Its worktree's node_modules/watr
                   links the watr worktree below. WAITS on watr 5.13.10 on npm: then package.json
                   and the lock (integrity from `npm view watr@5.13.10 dist.integrity
                   --prefer-online`), frame-effects' flat-store test widened to size and speed,
                   the corpus's bytes over the pin, the landing check.
9c5c65d   watr     branch vacuum-flat-drop of /Users/div/projects/watr, worktree
                   /Users/div/projects/jz/.claude/worktrees/watr-vac: vacuum keeps a drop that
                   follows a node popping its operand. For the owner to merge and publish.
5323534cd nan1     an agent's eight commits, rebased on main: a NaN read from raw storage never
                   reads as a box (the canon at the join: a read that may miss, an element handed
                   on, the runtime readers, a speed build's inline read). Pushed as
                   origin/probe/x/nan1; its x64 timings 49168116044, 49168118831, 49168121592.
```

Next: nan1's timings read, its core on the rebased head, listings, bytes, the landing check, its
landing. Then vac1 when watr is published; the bench gate under an hour (T/msg/brief-gate.md); the
tail's order (S8, not ruled).

T/adv gained g-tuple.mjs (a call's results, each subset read) and g-nan2.mjs (NaNs spelling each
box through iteration, spread, patterns, keys, joins, the host boundary, arithmetic carried into a
generic slot): run g-tuple on a change to tuple returns or to watr, g-nan2 with g-rest on a change
to a typed read, a numeric array or nan-canon.

## Branches of the land-nan1 landing (2026-12-13)

```
cda3cfb36 nan1     a NaN out of raw storage is the one NaN where it meets another kind: the canon
                   at the join (a read that may miss, an element handed on, the runtime readers, a
                   speed build's inline read), nan-canon's rule for the cost. An agent's eight
                   commits. Pushed as origin/probe/x/nan1. Deleted with its worktree after the
                   landing.
          vac1     as the land-id1 record has it: waits on watr 5.13.10.
9c5c65d   watr     branch vacuum-flat-drop, for the owner to merge and publish.
```

Next: the adversarial groups as generated populations (branch pop1 on this landing: nan-bits,
identity, element-receivers, row-shapes; the tuple group with vac1). N2, three.js's scene kernel
against rust-wasm and c-wasm, no exception covers it (T/msg/brief-n2.md). vac1 when watr is
published. The bench gate under an hour (T/msg/brief-gate.md). The canon on the escaping arm (the
helper's canon and the inline one in webaudio's ticks). The tail's order (S8, not ruled).

## Branches of the land-pop1 landing (2026-12-14)

```
3902fea2c pop1     the adversarial programs as five populations of the generated suite (nan-bits,
                   identity, element-receivers, row-shapes, accessor-reach) and the defects they
                   met: a cell that holds nothing as a receiver, a returned literal's elision, a
                   read that may miss taken for its array's kind, a for-in over a null source that
                   is no name, a literal's accessor through a receiver of no one shape. The
                   integrator's ten commits. Pushed as origin/probe/x/pop1. Deleted with its
                   worktree after the landing.
15f012829 n2       an agent's two commits on 28e8b5a84 (a load read by several statements read
                   ahead of the first past stores a literal index keeps apart; a bit-field test
                   bounds its counter), read whole and judged sound by the integrator, not yet
                   rebased, hashed or timed by the integrator. origin/probe/x/n2.
          vac1     as the land-id1 record has it: waits on watr 5.13.10.
9c5c65d   watr     branch vacuum-flat-drop, for the owner to merge and publish.
```

Next: N2 (rebase on this landing, the integrator's hash, core, x64 timing of threescene and
threecull against the base and against rust-wasm and c-wasm, the landing check). vac1 and the tuple
population when watr is published. The bench gate under an hour (T/msg/brief-gate.md). Then, by
what this landing left: an arm the summary holds dead is not emitted, and what follows a throw is
cut; a spread and a rest of a value of two shapes with an accessor; for-in's null as its key
list's own rule. The canon on the escaping arm. The tail's order (S8, not ruled).

## Branches of the land-n2 landing (2026-12-14)

```
de08be191 n2       a load read by several statements is read just ahead of the first, past stores a
                   literal element index keeps apart; a test of a counter's bit field bounds the
                   counter on each arm. An agent's two commits. Pushed as origin/probe/x/n2.
                   Deleted with its worktree after the landing.
          n3       an agent's, on this landing (brief T/msg/brief-n3.md): stdlib-gamma, stdlib-pow
                   and fabrik against c-wasm and rust-wasm on x64 (1.17, 1.13 and 1.10 to 1.14 on
                   the Xeon 8573C at 62aaf700a).
          vac1     as the land-id1 record has it: waits on watr 5.13.10.
9c5c65d   watr     branch vacuum-flat-drop, for the owner to merge and publish.
```

Next: n3's hand-back. The wasm class on x64 as the weekly dataset and two probes read it at
62aaf700a: polytri (an open exception), mapobj, mapint and dict against c-wasm and zig-wasm (the
hash maps), threescene on two Xeons (object layout bytes), stdlib-gamma, stdlib-pow, fabrik (n3).
Then what land-pop1 left: an arm the summary holds dead is not emitted, and what follows a throw
is cut; a spread and a rest of a value of two shapes with an accessor; for-in's null as its key
list's own rule; README's "No holes". vac1 and the tuple population when watr is published. The
bench gate under an hour (T/msg/brief-gate.md). The tail's order (S8, not ruled).

## Branches of the land-spr1 landing (2026-12-14)

```
805adf7b4 spr1     a spread's copy of an instance, or of a value one layout of which has an accessor
                   or a hidden slot, is a plain object of what the source enumerates. The
                   integrator's one commit. Pushed as origin/probe/x/spr1. Deleted with its
                   worktree after the landing.
          n3       an agent's, on land-pop1 (brief T/msg/brief-n3.md): stdlib-gamma, stdlib-pow and
                   fabrik against c-wasm and rust-wasm on x64. Not handed back when this was written.
          vac1     as the land-id1 record has it: waits on watr 5.13.10.
9c5c65d   watr     branch vacuum-flat-drop, for the owner to merge and publish.
```

Next: n3's hand-back. The wasm class on x64 as land-n2's record lists it: polytri (an open
exception), mapobj, mapint and dict against c-wasm and zig-wasm (the hash maps), threescene on two
Xeons (object layout bytes), stdlib-gamma, stdlib-pow, fabrik (n3). Then what land-pop1 left: an arm
the summary holds dead is not emitted, and what follows a throw is cut; for-in's null as its key
list's own rule; README's "No holes". vac1 and the tuple population when watr is published. The
bench gate under an hour (T/msg/brief-gate.md). The tail's order (S8, not ruled).

## Branches of the land-n3 landing (2026-12-14)

```
735ae2538 n3       an agent's five commits (brief T/msg/brief-n3.md): a presence copy for a site fed by
                   its own result, a boolean for a conditional the inliner moves out of a test, a static
                   address for a module array of Numbers only indexed. Pushed as origin/probe/x/n3.
                   Deleted with its worktree after the landing.
          mrg1     the integrator's, on main: a literal that merges a source of a lost layout, and the
                   own-key fold on a literal with a spread. Probes at 70 of 70 and 56 of 56; not landed.
          vac1     as the land-id1 record has it: waits on watr 5.13.10.
9c5c65d   watr     branch vacuum-flat-drop, for the owner to merge and publish.
```

Next: mrg1. Then one agent on the decoders against the JITs (brief T/msg/brief-n4.md: decode-tta at
1.235 of V8 and decode-alac at 1.29 of JSC on an EPYC 9V45). The join of an int and a boolean (every
level, S/boolj/d1.js) wants the kind made honest, a change across the numeric operators: an agent's
brief after that. Then the wasm class on x64: fabrik (1.10 to 1.24 of c-wasm), mapobj, mapint and dict
(the hash maps), polytri (an open exception). A reference run is owed for 1.1.0: `claims` and the
Porffor evidence are red on their age in every battery.

## Branches of the land-mrg1 landing (2026-12-14)

```
d16c1a387 mrg1     the integrator's three commits: one statement of a spread literal's source layouts,
                   no layout from prepare for a spread of a name, the own-key fold. Deleted with its
                   worktree after the landing.
          n4       an agent's, on land-n3 (brief T/msg/brief-n4.md): decode-tta and decode-alac against
                   v8, bun and jsc on x64. Not handed back when this was written.
          vac1     as the land-id1 record has it: waits on watr 5.13.10.
9c5c65d   watr     branch vacuum-flat-drop, for the owner to merge and publish.
```

Next: n4's hand-back. Then one agent on the join of an int and a boolean (brief T/msg/brief-b1.md).
Then the wasm class on x64: fabrik (1.10 to 1.24 of c-wasm), mapobj, mapint and dict (the hash
maps), polytri (an open exception). A reference run is owed for 1.1.0: `claims` and the Porffor
evidence are red on their age in every battery.

## Branches of the land-ns1 landing (2026-12-14)

```
ac45e0ce8 ns1      the integrator's two commits: a member a computed read hands out has its address
                   taken and the store of a member nothing reaches is dropped; a store through a
                   literal's setter declares no data slot. Deleted with its worktree after the landing.
          g1       the integrator's one commit, to land next: a class called through a value is walked
                   under the join of its calls (summary/index.js `valueCallee`). On `66edd261c` its
                   quick tier passed, 1,342 of 1,342, and no build moved, 0 of 278; the whole core and
                   the landing check are owed on the rebased head.
          n4       an agent's, on land-n3 (brief T/msg/brief-n4.md): decode-tta and decode-alac against
                   v8, bun and jsc on x64. Not handed back when this was written.
          vac1     as the land-id1 record has it: waits on watr 5.13.10.
9c5c65d   watr     branch vacuum-flat-drop, for the owner to merge and publish.
```

Next: g1, then n4's hand-back. Then one agent on the join of an int and a boolean (brief
T/msg/brief-b1.md). Then the wasm class on x64: fabrik (1.10 to 1.24 of c-wasm), mapobj, mapint and
dict (the hash maps), polytri (an open exception). A reference run is owed for 1.1.0: `claims` and
the Porffor evidence are red on their age in every battery.

The sweep that found these runs whole modules against Node at seven levels: T/adv/num/weach.mjs
(every export of one module), T/adv/mod/mrun.mjs (a `main.js` with its sibling modules), T/adv/each.mjs
(each export a module of its own, which hides a defect that needs two callers in one module).

## Branches of the land-n4 landing (2026-12-14)

```
b80591eb3 n4b      the landed head: the n4 agent's eight commits (a helper splices into the closures beside
                   it, a record of lambdas only called through is the lambdas, a while test's call lifts,
                   a sign from a bit keeps its bound) over the integrator's two (a class called through a
                   value is walked under the join of its calls; an accessor a class in a function installs
                   is the instance's own). Deleted with its worktree, as g1 and n4 and their probe branches.
          vac1     as the land-id1 record has it: waits on watr 5.13.10.
9c5c65d   watr     branch vacuum-flat-drop, for the owner to merge and publish.
```

Next: branch `ns2`, the integrator's (a function a bundled module holds as a value has its address
taken; `repeat` tests its count; a typed array of a length no array has is a RangeError), then one
agent on the join of an int and a boolean (brief T/msg/brief-b1.md). Then decode-alac's
integer state (the cursor stepped beside a loop's counter, a cursor in a record field, a mean kept
by a shift recurrence: the n4 hand-back's ranked list, S/n4x/handback.md), then the wasm class on
x64: fabrik (1.10 to 1.24 of c-wasm), mapobj, mapint and dict (the hash maps), polytri (an open
exception). A reference run is owed for 1.1.0: `claims` and the Porffor evidence are red on their
age in every battery, and decode-tta stays in `CLAIM_UNMET` until one shows it ahead.

The class sweep's harnesses are in T/adv: g1/exp.mjs (a class through a value), mod/p2 and mod/p3
(a plugin registry, a plugin graph of processors) under mod/mrun.mjs, acc/h1.js to h9.js (accessors of a
class in a function) under num/weach.mjs.

## Branches of the land-ns2 landing (2026-12-14)

```
522c0589b ns2      the landed head: a function a bundled module holds as a value has its address taken; a
                   count, a length and a radix are tested before they are words (RangeErrors where a length
                   of -2, a trap or wrong digits stood); Math.log2 of a power of two is its exponent; six
                   tests that pinned the trap restated. Deleted with its worktree and its probe branch.
1b42b6128 nf1      next: eight commits on the landed head. The integrator's four (a Number method on a NaN of
                   unknown kind; toString(radix) after V8's algorithm; parseFloat's Infinity and -0; an invalid
                   date's toISOString and toUTCString) and the nh1 agent's four, cherry-picked (a module's scope
                   holds its own bindings alone; a module's key is spelled `@math`; the program's own Math in
                   constant folding; the program's own function named as a builtin). Briefs T/msg/brief-nh1.md,
                   brief-nh2.md. Focused files pass (227 tests); the whole core, the hash, the landing check
                   and test:self are not run on it yet.
          nh1      the agent's branch on `5fefbfeff`, its four commits now on nf1: delete after nf1 lands.
          vac1     as the land-id1 record has it: waits on watr 5.13.10.
9c5c65d   watr     branch vacuum-flat-drop, for the owner to merge and publish.
```

Next, in order: land `nf1`. Then one agent on the base link (a derived class's link to its base
is an edge between two property tables, not a taken address: T/adv/mod/r2 and r2s are the kernels,
28,349 bytes and 99 functions at level 2 where 20,623 and 66 are sound for a hierarchy nothing holds
as a value; write the brief from the land-ns2 record). Then the join of an int and a boolean
(T/msg/brief-b1.md), decode-alac's integer state (S/n4x/handback.md), the wasm class on x64 (fabrik,
mapobj, mapint, dict, polytri). A reference run is owed for 1.1.0.

Not decided, the nh1 agent's last finding: a builtin's callee in the prepared tree is its bare name,
and the entry module's top-level functions keep theirs, so a dependency's `parseFloat(s)` calls the
entry's own `const parseFloat` (on main too), and an own `function Number` answers null at levels 0
and 1. Either a builtin's callee gets a spelling no program function has (as a module's key now has),
or the entry's functions named as a builtin are mangled as a sub-module's are.

The harnesses added in T/adv: mod/sigs.mjs (two trees' functions for one program), mod/cnt.mjs
(functions and bytes at seven levels), mod/wat1.mjs, advs.mjs (a bench case's advisories), num/dt1.js
(an invalid date), num/ec1.js (what a catch reads off a coded error), hy/k1.js (objects named as
modules), dsp/delay1.js (a delay line alone).

## Branches of the land-nf1 landing (2026-12-14)

```
a45c628a6 nf1      the landed head: ten commits. A Number method on a NaN of unknown kind; toString(radix)
                   after V8's algorithm; parseFloat's Infinity and -0; an invalid date's toISOString and
                   toUTCString; a module's scope holds its own bindings alone; a module's key is spelled
                   `@math`; the program's own Math in constant folding; the program's own function named as
                   a builtin; a name read ahead of its declaration keeps its storage; the sweeps of names in
                   test/builtin-names.js, outside the quick tier. Deleted with its
                   worktree and its probe branch, and nh1 (the agent's four, on nf1) with it.
          bl1      one agent's branch on `0939558b7` (`e94737a31`, `d3fda6be9`), brief T/msg/brief-bl1.md: a
                   derived class's link to its base is an edge between two property tables, read by every
                   census, and takes no address. Its report: r2 and r2s 18 functions and 5,371 bytes at
                   level 2 (99 and 28,349), 3,182 bytes at size (19,323); its kernels T/adv/mod/bl1, bl1s,
                   bl1x, bx1, bl1r. The diff read in part; nothing of it rerun by the integrator.
5f96b9afa nf2      on nf1's ninth commit: toExponential() at a power of two. The brief T/msg/brief-nf2.md
                   (a string read as a number is the nearest double) is written and not launched.
          vac1     as the land-id1 record has it: waits on watr 5.13.10.
9c5c65d   watr     branch vacuum-flat-drop, for the owner to merge and publish.
```

Next, in order: verify `bl1` (the rest of the diff; whether `linkedResolve` ever answers false,
since no kernel of the agent's needs it; T/adv/mod/cnt.mjs on r2 and r2s; its soundness kernels;
each test with its fix out; the hash against the landed builds; the whole core; the landing check;
test:self; an x64 probe of the cases whose speed bytes move) and land it. One agent on
T/msg/brief-nf2.md meanwhile (rebase `nf2` onto main first). Then the builtin callee's spelling
against the entry's function names (below), the join of an int and a boolean (T/msg/brief-b1.md),
decode-alac's integer state (S/n4x/handback.md), the wasm class on x64 (fabrik, mapobj, mapint,
dict, polytri). The reference run is owed for 1.1.0, and it is what turns the bench gate green:
its one failing assertion on main is the committed Porffor evidence (alpha 13 where CI pins 25).

The rule this landing added to the integrator's: the corpus hash and the whole core run on a
branch as soon as its commits exist, an agent's included, before any of them is called good. The
hash found six bench cases refused on a head where every focused test and probe passed.

Not decided: a builtin's callee in the prepared tree is its bare name, and the entry module's
top-level functions keep theirs, so a dependency's `parseFloat(s)` calls the entry's own
`const parseFloat` (on main too), and an own `function Number` answers null at levels 0 and 1.
Either a builtin's callee gets a spelling no program function has (as a module's key now has), or
the entry's functions named as a builtin are mangled as a sub-module's are.

Not written: the scan ahead of a block's declarations (`preRegisterBuiltinAliases`) and the
declaration itself (`prepDecl`) each decide which names are aliases. One decision read by both
would remove the class of the regression; today a disagreement is sound and costs a global.

The harnesses added in T/adv: hy/tr2.mjs (aliases read ahead of their declarations, against Node),
hy/own.mjs (the program's own Math and parseFloat at seven levels), hy/names/sweep.sh (the agent's
44 programs over the module names), num/fmtsweep.mjs (a number's text forms and the texts read
back, over random doubles), num/half.mjs (exact halves between doubles written out), num/expn.mjs
(toExponential() at every power of two).

## Branches of the land-nf3 landing (2026-12-14)

```
7d5c56079 nf3      the landed head: eight commits. A derived class's link to its base as an edge between two
                   tables (two, an agent's); a compound assignment through a derived class (the
                   integrator's); toExponential() at a power of two; a decimal of 19 digits or fewer as
                   the nearest double with no fallback, and Number and parseInt in one integer kernel;
                   a README line; a run of the examples' timing has five minutes; the loop-count
                   listing. Deleted with its worktree, and bl1 with it.
6cb277fb9 nf2-exact  kept for the owner: every string exact at any length (a comparison in big integers
                   for a decimal past 19 digits, a big-integer tail for an integer past 64 bits). It
                   costs each program that converts a string about 860 bytes at the size tier; the landed
                   kernel is within one ulp there, under the owner's rule on ulps. Not landed.
5e22b358e rt1      on `7e21e4e07`: an agent's two commits (brief T/msg/brief-rt1.md: a test a loop's own
                   steps decide is a branch, optimize/wrap-branches.js by a property) and the
                   integrator's third (a pattern of bits is the data's: the agent's head turned a
                   mixer's coin into branches, six to nine times the selects' time). Pushed as
                   probe/x/rt1; its x64 runs were not read when this was written: loop-probe
                   49389241599 (steps, ring, fold) and 49389305867 (the other sets), bench-probe
                   49389247476 (the 39 cases whose speed bytes moved on the agent's head),
                   examples-perf 49389243274, test 49389243326, self-compile 49389243121.
                   Owed before it lands: those rows read; the whole core and the hash on
                   `5e22b358e`; its level-2 bytes (the pass is on at level 2).
5883a3a96 gs1      on nf3's head before the rebase: a module's globals in the order of their use past
                   128 (optimize/order-globals.js, a tail step at every level). stdlib-special 13,074
                   bytes smaller at speed and 10,879 at level 2, threegeom 608 and 177, jessie 283
                   and 307. Quick tier 1,346 of 1,346. Owed: the hash against S/del/nf3.txt, the whole
                   core, the hosted compiler's bytes, the landing check.
          vac1     as the land-id1 record has it: waits on watr 5.13.10.
9c5c65d   watr     branch vacuum-flat-drop, for the owner to merge and publish.
```

Next, in order: read `rt1`'s x64 rows and land it or cut it back to what they bear (the largest
numeric gap known: 2.5 to 3.8 times behind V8 on a phase, a triangle and a bounce); `gs1`; the
agent for a function held as a value (T/msg/brief-hv1.md, written); a float chosen by data in the
vector registers (`selectBits` is the slow form on arm64: T/adv/rec/mix.mjs `flip`, 9.9 ms at
`'speed'` and 3.0 at level 2); a word a loop carries that enters as a parameter (mix.mjs `pi`,
1.4 times behind Node; decode-alac's class); the number reader slower at `'speed'` than at level 2
(T/adv/num/ptime.mjs). Then the list of the land-nf1 record: the builtin callee's spelling, the
join of an int and a boolean (T/msg/brief-b1.md), the wasm class on x64. The reference run is
owed for 1.1.0.

For the owner to rule: the landed number reader is within one ulp past 19 digits where V8 is
exact at any length, for 860 bytes a program (branch `nf2-exact` has the exact one).

The rule this landing sharpened: the corpus hash runs on an agent's commit before a follow-up is
asked on top of it. Here the follow-up was built on a commit the hash then questioned.

The harnesses added in T/adv: mod/bl2.js, bl3.js, bl4.js (hierarchies, store forms through a
derived class, a derived class whose table stays; run with num/nrun-fresh.mjs), num/decsweep.mjs
(random decimals and exact halves in every binade, long strings counted apart), num/pisweep.mjs
(parseInt at every radix against Number(BigInt)), num/long.mjs (random decimals of 20 to 40
digits), num/bytes.mjs (the four string-to-number programs' bytes), rec/rec.mjs and knob.mjs
(recurrences with a rare conditional update against Node, and with the select switches off),
rec/w.mjs and v.mjs (a function held as a value), rec/mix.mjs (a counter through a mixer deciding a
flip, a count, a value; a Weyl generator's Monte Carlo), num/ptime.mjs (the time of reading number
text, by level, against Node). S/del/probesum.py reads a bench-probe log into one line a case.

## Branches of the land-4 landing (2026-12-15)

```
6d1c39793 land4    the landed head: nineteen commits, four pieces, two fixes and the landing check's budgets. rt1 (a test a loop's own steps
                   decide is a branch; an agent's two commits and the integrator's two), gs1 (a
                   module's globals in the order of their use past 128), cw1 (a word a loop carries
                   from an entry of any kind in an integer register, and the copy kept for a carried
                   conversion alone), sb1 (a float remainder a loop writes back to a name its dividend
                   adds as two compares; integers from 2^53 to 2^64 through the integer remainder;
                   bench/choice.mjs; bench/_loops/phase.mjs), hc1 (one argument a rewrite makes a
                   sequence is one argument; an expression body that declares is a block). The five
                   branches and their worktrees are deleted, and probe/x/rt1, probe/x/sb1, probe/x/land4,
                   probe/x/hv1 on origin.
73e869250 hv1      on `eb8e26ca8`, an agent's five commits (brief T/msg/brief-hv1.md): a function held as
                   a value keeps its direct calls and its typed parameters (func-exports.js `isOpen`,
                   narrow/param-abi.js `splitHostWorld` rooted at held functions too). NOT verified by
                   the integrator. The agent's own figures: held against not held 1.04 to 1.13 at level
                   2 where main is 11.5 times; core 8,246 pass; test:self 89 pass; the corpus hash 8
                   of 278 moved, all at the speed tier and five of them larger (watr 20,938 bytes,
                   webaudio 25,499, jessie 5,377, stdlib-dists 6,356, threecull 378), level 2 larger
                   too (webaudio 25,402, watr 12,349). Owed before it lands: a rebase, the hash, each
                   test with its part out, the whole core, the eight cases timed on x64, and a
                   judgment of what the bytes buy.
6cb277fb9 nf2-exact  kept for the owner, as the land-nf3 record has it.
          vac1     waits on watr 5.13.10.
9c5c65d   watr     branch vacuum-flat-drop, for the owner to merge and publish.
```

Next, in order: `hv1`, verified or cut back; the bench gate under an hour (T/msg/brief-gate.md:
main's bench run 49391544504 at `eb8e26ca8` was still running two and three quarter hours after its
push) and then the reference run, owed for 1.1.0; the wrap through a temporary and a slot, and `%=` beside
`= … %` (one lowering); a sum under a modulus as words (the plan's copy and the optimizer's are
two mechanisms for one thing); a seed that is no word; the number reader slower at `'speed'` than
at level 2. Then the list of the land-nf1 record: the builtin callee's spelling, the join of an
int and a boolean (T/msg/brief-b1.md), the wasm class on x64.

For the owner to rule, unchanged: the number reader within one ulp past 19 digits (branch
`nf2-exact` has the exact one, 860 bytes a program); whether every program keeps `_clear()`'s
undo log.

The rules this landing sharpened. A tree is not edited while a hash or a battery runs on it: the
integrator edited `sb1` under its hash and the hash was thrown away. A rewrite that reaches every
program is timed on what it should leave alone before it is called a gain: the wrap's first rule
fired on each element of the data and doubled a loop it had no business in. A bonus in a
threshold is tested against the suite's "no copy here" tests before the stack is assembled: the
first form of the carried word's bonus was red on three of them in the stack's core. And a
miscompile found in passing is traced to its class before it is fixed: the held call's bare
sequence was one of three producers of the same wrong answer, two of them older than the first.
And a listing step's result is read where it is written: the integrator read the tree's state
before the listings had run, took it for clean, and ran the whole core, the landing check and the
self-compile gate on a head whose fix had cost a held call its splice, which the data-forms
listing had said an hour earlier.

The harnesses added: T/adv/rec/word.mjs (carried words against Node), dsp.mjs (DSP kernels against
Node, with the wraps), wloop.mjs, corpus.mjs (programs whose loop listings moved, timed);
S/sb1/remfuzz.mjs (992,264 remainders against Node), seq.mjs, seq2.mjs, strcall.mjs, strcall2.mjs
(a sequence as a call's one argument, from each rewrite that makes one), seq3.mjs and seq4.mjs (a
destructuring assignment as a value); S/cw1/u.mjs (7,200 cells of carried words at every level).
The scratch directory does not outlive the session: the probes worth keeping are the test's rows.

## Branches of the land-5 landing (2026-12-15)

```
c38e7b74a hv1      the landed head: nine commits on `2f7ef6aa1`. A function held as a value is called by
                   name as a copy typed by those calls (func-exports.js `isOpen`, narrow/param-abi.js
                   `splitHostWorld`: `held`, `toldAt`, `valued`, `pass`), nothing else copied on its
                   account; one name test for what the summary answers at a call. The branch and its
                   worktree are deleted after the landing.
f7ea341ce ch2      on `2f7ef6aa1`, the integrator's two commits: bench/choice.mjs's three carried rows
                   (a hold of slow decay, an envelope follower, a delta modulator) and
                   optimize/select-bits.js keeping the float select on a loop's carried path, with its
                   test (fails with the rule out). optimizer-schedule, rules and reduce-coverage pass.
                   Owed: the corpus hash, the cases whose speed bytes move timed on x64, the M4's
                   rows for the header of choice.mjs on a quiet machine, the checks. The base of the
                   next numerics work (T/msg/brief-nx1.md). probe/x/ch2 on origin.
9120f7077 gate     on `2f7ef6aa1`, an agent's four commits, in progress (brief T/msg/brief-gate.md): the
                   push bench gate as parts (bench/shards.mjs `gatePlan`, test/bench.js `BENCH_PART`,
                   bench.yml), the landing check's over-budget leg run again on the base's tree
                   (`ae5b3a292`), two documentation commits. First probe 49458761796: the rest part 13
                   minutes, two case parts 15 minutes each, the others unread. probe/x/gate on origin.
6cb277fb9 nf2-exact  kept for the owner, as the land-nf3 record has it.
          vac1     waits on watr 5.13.10.
9c5c65d   watr     branch vacuum-flat-drop, for the owner to merge and publish.
```

Next, in order: the gate agent's hand-back, verified and landed; the numerics brief (T/msg/brief-nx1.md)
on `ch2`: the speed tier never behind level 2, no DSP loop behind Node; then the reference run's red
claims, numerics first: stdlib-ddot at JavaScript's floats 1.266 of rust-wasm, spmv 1.190 of
c-wasm-fast, hwb 1.10 of rust-wasm, crc32 1.148 of V8; then dict 1.35, immutable 1.115, decode-alac
against bun, webaudio against jsc, watr and jessie past their bands. Then the land-4 record's list.

For the owner to rule: the w2c2 lane translates no case since the number formatter returns several
values from its helpers; retire the lane and its smoke, or give the helpers one result each (two
stores and two loads a number printed). The self-compile case in the push gate: built at the size
tier and not timed there (82 minutes of one job), its timing the reference run's. Unchanged: the
number reader within one ulp past 19 digits (`nf2-exact`); whether every program keeps `_clear()`'s
undo log; every lane's median in whole microseconds, where four cases run under 100 µs a sample.

The rules this landing sharpened. An agent that waits on CI hands back each time it wakes: tell it
at launch to wait once and report once. A bench kernel's regime is part of its claim: choice.mjs's
carried rows drew a test that held a third of the time, and "the bits win on x64" was read off
them for a peak hold whose test rarely holds. A check a chain of `&&` runs is a
check the first failure removes: five of the gate's were gone for four weeks behind one known red.
A landing check's CPU budget is read with the load beside it: another session's bench doubled one
leg, and the leg alone, on the head and then on main, is the answer the budget asks for.

The harnesses added: T/adv/rec/bisect.mjs (each speed-tier switch off alone, a dsp.mjs kernel's
time against the tier whole); T/adv/choice2.mjs (choice.mjs with the carried rows, as on `ch2`).

## Branches of the land-6 landing (2026-12-15)

```
2e1d77a07 l6       the landed head: eleven commits on `8dd389e2f`, none under `src/`. The push bench gate as
                   parts (bench/shards.mjs `gatePlan`, test/bench.js `BENCH_PART`, bench.yml), a landing
                   leg over its budget run again on its base's tree (scripts/test-tasks.mjs `runOnTree`,
                   scripts/battery.mjs `againOnBase`), the base's bench hashes a leg of their own
                   (`bench-base`), bench-probe's `machines` and `cpu` and its base lane, bench/choice.mjs's
                   carried rows and their table. The branch and its worktree are deleted after the landing.
38831e664 cs1      on `74889aa08`: optimize/select-bits.js keeps the float select of a choice whose value
                   comes back to its own operands by the next round, followed in the order the round runs
                   (`carried`), with two tests (the second fails on the rule by names: ten hand-written
                   rounds). 38 of the 48 builds the rule by names moved still move, 22 bench cases at speed
                   by 3 to 12 bytes: the stdlib's power by squaring and its remainder by subtraction, a
                   ray march's distance. noise is main's bytes again. 20 of the 22 are byte for byte the
                   builds timed on AMD in 49470608570 and 49470611750. Head over main since: decode-wav
                   0.993, upfirdn 1.001, noise 1.000 on an EPYC 9V74 (49481656073); the first eleven of
                   the 22 on a Xeon 6975P-C 0.980 to 1.013 (49481648235: async 1.013, a98rgb 0.980, the
                   rest within 0.7%). Owed: the other eleven on Intel (49482492007, asked), then the hash
                   whole and the checks. It lands as one commit.
          dx       experiments on dict, nothing lands: the speed preset with `skipLatches`,
                   `leadGathers`, `searchLoops` out by turns, bench/dictp1..4 (the kernel shifted by one
                   to five stores), bench/dictr (other keys each pass), and bench-probe's `code` input,
                   which keeps `node --perf-prof` dumps of a case's head and base modules in the artifact
                   (T/adv/jitcode.mjs reads one). Whether `code` lands with a reader in the repo is open.
                   Deleted with probe/x/dx and probe/x/dxb once dict is ruled.
d67a7d2bd ps1      partial sums in the rounds of four: measured and dropped (the record). Kept until the
                   numerics agent hands back, then deleted with probe/x/ps1.
82d3afc38 ch2      superseded by l6 and cs1; the numerics agent's branch `nx2` stands on it, so its
                   commits are picked onto main without `edcbfa26e`. Deleted with probe/x/ch2 after.
          nx2      the numerics agent's (Opus 5.5, brief T/msg/brief-nx2.md, five hours from 05:45Z): a
                   sum of gathered terms in lanes, then the speed tier never behind level 2 and no DSP
                   loop behind Node.
          gate, pb1, pb2   redundant after this landing: deleted with probe/x/gate and probe/x/pb2.
6cb277fb9 nf2-exact  kept for the owner, as the land-nf3 record has it.
          vac1     waits on watr 5.13.10.
9c5c65d   watr     branch vacuum-flat-drop, for the owner to merge and publish.
```

Next, in order: the carried choice (`cs1`) timed and landed; the numerics agent's hand-back verified
(each test fails without its rule, the hash, x64 probes with spmv on a Xeon 6975P-C against
c-wasm-fast's 1.21) and landed; then Phase 11's open cases by cause: stdlib-ddot's paired products,
hwb, immutable, crc32, decode-alac against bun, webaudio against jsc, watr against jsc; then Phase 12's and Phase 15's open parts, S5's
composition driver, S6, S4's forward-hops.js, and the land-4 record's list.

For the owner to rule. Whether a case that leads on one processor family and trails on another with
the same module takes an exception entry as `vm` did (stdlib-ddot at JavaScript's floats and hwb
against rust-wasm, immutable against c-wasm, crc32 against V8),
or stays red until its cause is named in the machine code: README and AGENTS.md call `vm` the one
named exception. dict, whose Intel gap is its sixty passes over the same 8,192 keys (the record): the
case draws other keys each pass in every port, or takes an entry as `vm` did. The w2c2 lane translates no case: retire the lane and its smoke, or give the number
formatter's helpers one result each. The self-compile case is built and not timed in the push gate.
Unchanged: the number reader within one ulp past 19 digits (`nf2-exact`); whether every program keeps
`_clear()`'s undo log; watr's `vacuum-flat-drop` to merge and publish; S7 and S8.

The rules this landing sharpened. A rule that reads the optimizer's output by its names reads the
names the optimizer left: after local coalescing one name is several values, and a rule about a
value's path follows the writes in the order they run. A change that passes the whole core is not
timed: the first carried rule passed 8,257 tests and ran one case at 1.95 times, found by timing every
case whose bytes moved before landing. A hash run in a worktree without `node_modules` resolves the
main checkout's packages and fails the cases with relative imports (16 `ERR` lines): `mk-nm.sh`
first. A probe is asked of the processor the claim is about: `-f machines=5 -f cpu='Xeon'`, and
eight machines where five gave none. A leg's budget is recorded in the state the leg is run in: a
budget written with a warm cache reads red on the first check of every new base. A case that walks
the same data in the same order every pass times the predictor's memory with the code: before a
layout is blamed, the case is run on data that changes.

The harnesses added: T/adv/hash/ (hashall.mjs, par.sh: the corpus hash in four processes, six minutes;
bdiff.mjs; probesum.py: a probe's log as each case's head over base; hosts.mjs: a dataset's processor
by case and jz's time over each lane's; land4d.txt: main's 278 builds); T/adv/casewat2.mjs (a bench
case's text at speed after watr); T/adv/casevar.mjs (a bench case's module at an optimize setting),
T/adv/abwasm.mjs (modules run in turn, medians and the ratio to the first), T/adv/jitcode.mjs (a
`node --perf-prof` dump's wasm code listed or disassembled through llvm-objdump);
T/adv/hash/probetimes.py and probe-get.sh (a probe run's logs as each runner's processor, lane medians
and paired ratios).

## Branches of the land-7 landing (2026-12-15)

```
          cr1      the landed commit: optimize/select-bits.js `carried` and its tests, one commit on the
                   land-6 record. The branch and its worktree are deleted after the landing, with cs1,
                   ch2 (once the numerics agent's commits are picked) and probe/x/cs1, probe/x/ch2.
2532c6b32 pp1      on `61733e174`, pushed as probe/x/pp1: optimize/pack-pairs.js `packOperands`, a tail
                   step after the rounds under the switch `packPairs`: the operands of a sum written out
                   over adjacent Numbers are the lanes of one vector (`lanes`), exact. In a loop only
                   where no store of the loop is of the slots' kind of memory. test/pack-pairs.js (two
                   tests), bench/_loops/terms.mjs. Measured, the pass against main:
                     stdlib-ddot at JavaScript's floats against rust-wasm: 0.84 on three EPYC 9V45
                     (49491798889; it stood at 1.26), 0.74 on three Xeon 6975P-C, 0.73 on a Xeon 8573C,
                     0.78 on an EPYC 9V74, 0.71 on three EPYC 7763 (49491044691); 0.83 of its own time
                     on the M4.
                     loop-probe terms (49491413493, 49491417449, 49491422290, 49492857358 to
                     49492873176), this over main: a dot product by fives 0.67 (EPYC 9V45), 0.82
                     (9V74), 0.85 to 0.89 (7763), 0.88 (Xeon 8573C), 0.82 (M4); quotients by pairs
                     0.63 to 0.77 on AMD, 0.87 on the Xeon, 1.07 on the M4; a weighed sum of products
                     and products of three within 1.5% everywhere.
                     The loop rule (branch pp1x, the rule out, against pp1: 49492251052 to
                     49492262564): a recurrence read as one vector runs 1.32 to 1.35 times its time on
                     three Xeons and 1.22 on an EPYC 9V74; each pair's sum stored into a third array
                     would gain 4 to 10% with it out (the rule tells kinds of memory apart, not
                     buffers: `roots` of optimize/address.js would).
                   The corpus hash: 1 of 278 builds moves (example waves at speed, +347 bytes; its
                   time on the M4 is main's, 5.95 against 5.93 ms), and at JavaScript's floats
                   (T/adv/hash/exact-keys.txt, 173 builds the 278 do not hold) 2 of 173 (stdlib-ddot
                   +54, waves +347). Owed before it lands: the whole core, the landing check,
                   test:self on the new main. CI's test, self-compile and test262 run on probe/x/pp1.
          pp1x     the experiment above; deleted with probe/x/pp1x once pp1 lands.
cccc22536 dx       experiments on dict: bench/dictr and its C, Rust, Zig ports beside the earlier
                   variants. Deleted with probe/x/dx and probe/x/dxb once dict is ruled.
          nx2      the numerics agent's (Opus 5.5, brief T/msg/brief-nx2.md, until about 10:45Z): six
                   commits at the last look, unread.
d67a7d2bd ps1, 82d3afc38 ch2, gate, pb1, pb2, l6   to delete; nf2-exact, vac1, watr vacuum-flat-drop as before.
```

Next, in order: pp1's hash, timing and checks, then its landing; the numerics agent's hand-back
verified and landed; then hwb, immutable and crc32 by the method dict's cause was found with (a
switch out at a time on the processor that trails, then the data changed); decode-alac against bun,
webaudio and watr against jsc; Phase 12's and Phase 15's open parts, S5's composition driver, S6,
S4's forward-hops.js.

For the owner to rule, added: dict fills its keys again before every pass, in every port (bench/dictr
on branch `dx` is that case, one checksum in jz, C, Rust and Zig; jz then leads or ties on every
processor measured), or it takes an entry as `vm` did. Unchanged: the entries for hwb, immutable and
crc32, the w2c2 lane, the self-compile case untimed in the push gate, `nf2-exact`, `_clear()`'s undo
log, watr's `vacuum-flat-drop`, S7 and S8.

The rules this landing sharpened. A difference read in two modules' text is not the cause until a
build with that difference alone is timed: ddot's pairs were read from rustc's module, then built and
timed (0.67 to 0.89 of main on five processors) before the cause was written down. A rule kept for a
stall is timed on the processor that stalls: the recurrence ran the same on an M4 either way and 1.35
times on a Xeon. A probe kernel must be one the rule decides: the first recurrence kernel hoisted its
weights and paired under neither build. The default level is the speed tier at JavaScript's floats
(`resolveOptimize(true)`), so loop-probe's "default" column is the exact lane. Math.sin differs from
V8's in the last bit (README's 50 ulp): a differential test's data comes from exact arithmetic.

## Branches of the land-8 landing (2026-12-15)

```
          pp1      the landed commits: optimize/pack-pairs.js `packOperands`, test/pack-pairs.js,
                   test/optimizer-licm.js's selector, bench/_loops/terms.mjs, the step's name in
                   scripts/phase-marks.js, test/data-forms.json. Deleted after the landing with
                   pp1x, probe/x/pp1 and probe/x/pp1x.
          l9       on this record, the next landing: fifteen commits, the numerics agent's nine and
                   hw1's five picked in that order, and a test's correction. Run on it so far: the
                   test files its rules touch (264 pass, 17,459 assertions) and test/simd.js (321
                   pass). Owed: the corpus hash, each moved case timed on x64 against main, the
                   whole core, the landing check (its listings leg rewrites test/data-forms.json:
                   commit the listing, then land), test:self.

                   The numerics agent's nine (Opus 5.5; branch nx2 `0812ac46e`, brief
                   T/msg/brief-nx2.md, hand-back T/msg/handback-nx2.md; each test fails with its
                   rule out, by the agent's check):
                     a float sum whose term reads at an index the data gives (`s += v[k] * x[col[k]]`,
                       a record's `a[i * 12]`) runs in lanes at the speed tier: vectorize/reduce.js
                       `gatherOf`, `checkedOf`, each lane loaded by `v128.load64_zero` and
                       `load64_lane`, a checked read's indexes tested a pass at a time, the loop as
                       written from the pass where one misses;
                     a `for` counter tested at a literal offset (`i + 3 < n`) or stepped by more than
                       one counts in an int32 copy (plan/integral-loops.js);
                     an offset test against an integer bound the walk holds within 2^52 tests the
                       counter (plan/counted-loops.js `offsetTest`: `i + lag < m`, `m = n >> 6`);
                     a remainder a round declares and hands to the carried name
                       (`const next = (ph + inc) % 1; ph = next`) is the wrap its write is
                       (emit/shared.js `wrapsOf`, `handedTo`);
                     an update of an integer element at a key with no effect (`h[(x[i] * 32) | 0]++`)
                       reads, steps and stores the word under one guard (module/typedarray.js); by the
                       integrator against Node: 7 kinds of element, 13 steps (fractions, a NaN, 2^31,
                       an infinity), 4 levels, 1,092 of 1,092 agree;
                     bench/_loops/blocks.mjs, nine DSP block loops; test/warnings.js's stride case.
                   Its measurements (the agent's; its base `82d3afc38` carries the choice rule in
                   the form before main's): spmv against clang -O3 -ffast-math's wasm 0.912 on a
                   Xeon 6975P-C (49475446741; the base 1.19) and 0.874 to 0.876 on an EPYC 7763
                   (49475740531); on the M4 a tie or 6% behind in unpaired runs. This over its base:
                   spmv 0.766 (Xeon 6975P-C, 49485610277) and 0.85 to 0.89 (three EPYC,
                   49485606408), decode-dsd 0.80 to 0.87; loop-probe blocks (49493904975,
                   49494540787, 49494545193, 49483458542): modTemp 0.11 to 0.14, autocorr 0.44 to
                   0.50, histo 0.84 to 0.96, complexMul 1.007 to 1.042 (its loop the base's but for
                   the locals' names: not explained), the rest within 2%. On the M4 against Node at
                   level 2, before and after: magnitude 0.94 and 0.71, histo 1.08 and 0.83, modTemp
                   1.17 and 0.17, normalize 1.06 and 0.90, autocorr 1.13 and 0.96, reverse 1.26 and
                   1.15. Bench cases whose bytes move by its landing check: 10 of 105.

                   hw1's five (`7fb44f67d`; probe/x/hw1 holds `cfc03a9e6`):
                     optimize/select-bits.js `laneExtremes`, a tail step ahead of the optimizer's
                       local sharing: a lane select between the operands of its own order test is
                       their pseudo-minimum or -maximum;
                     a lane select with an arm of zeros is the other arm under its mask, the zero a
                       literal or a local that holds nothing else, copies followed (`zeroLocals`);
                     a lane maximum against +0 is the pseudo-maximum's magnitude
                       (vectorize/lift.js `zeroMaxOperand`);
                     optimize/relaxed-extremes.js: a lane minimum or maximum its round's test does not
                       cover is `or(pmin(a, b), pmin(b, a))`, the maximum the two pseudo-maxima's `or`
                       less their `xor`, in the copy for an engine whose own are not IEEE's, and a
                       round takes no test that costs more than it saves (`pays`, `shorten`);
                     bench/_loops/extremes.mjs, ten kernels.
                   Measured on x64, hw1 over main, at the default and at the speed tier (loop-probe
                   extremes 49510016585 EPYC 9V45, 49510021838 EPYC 9V74, 49510027405 Xeon 6973P-C):
                   a rectifier 0.34 to 0.40; a clip between literals 0.52 to 0.60; the larger of two
                   by Math.max 0.63 to 0.65 and 0.43 to 0.47; the range of three channels by
                   Math.min and Math.max 0.98 to 1.00 and 0.54 to 0.57; the range by comparisons
                   0.43 to 0.57; a value held between two 0.68 to 0.76; the root of a magnitude
                   0.94 to 0.97. hwb (bench-probe 49510011550, eight runners), jz over rust-wasm:
                   0.955 to 1.056, a tie by the 8% band on every processor measured; over main 0.93
                   to 0.97 on six and 1.04 and 1.06 on a Xeon 6975P-C and a 6973P-C.

                   One float store of the two branches' two: a Float64Array's or a Float32Array's
                   store takes its value without a canonical-NaN step of either kind (module/
                   typedarray.js `rawFloat`: the step of a minimum, a maximum, a root or a negation,
                   ir/sentinels.js `uncanonIR`, which module/math.js's own copy became, and the step
                   of a read handed on, `numberOfCanonIR`); both tests stay (test/nan-payload.js,
                   test/optimizer-nan-canon.js).
          hw1, nx2 the sources of l9, with probe/x/hw1 and probe/x/nx2: deleted once it lands.
04115d2bd hd1      on `7251e40e3`, pushed as probe/x/hd1: compile/cse-load.js `pureHeads` reads on past
                   an operator that converts nothing and into a declaration's later names. NOT to
                   land: immutable's round goes from 7 field loads, 2 selects and 2 branches to 5
                   loads, 4 selects and 1 branch, and runs 1.09 to 1.23 times main's time on eight
                   x64 runners (49502344934) and 1.06 on the M4. A field held in a local turns its
                   ternary into a select, and where the test is rarely true (a bounce) the predicted
                   branch wins. The same run reads main's immutable against c-wasm: 1.12 on the EPYC
                   9V74, 1.115 on the 7763, 0.94 to 0.955 on the 9V45, 0.76 on the Xeons.
cccc22536 dx       as before (dict's experiments, for the owner's ruling).
d67a7d2bd ps1, 82d3afc38 ch2, cr1, cs1, gate, pb1, pb2, l6   to delete; nf2-exact, vac1, watr vacuum-flat-drop as before.
```

Next, in order: l9's hash, timing and checks, then its landing; the default level's lane extremes
(below); crc32 and spmv on the M4 by the method dict's cause was found with; decode-alac against bun,
webaudio and watr against jsc; Phase 12's and Phase 15's open parts, S5's composition driver, S6,
S4's forward-hops.js.

What hwb's reading says. rustc and clang build hwb's minimum and maximum of three channels as
pseudo-extremes with no check: their ports write comparisons, "no value is ever NaN". jz builds
`Math.min` and `Math.max` as JavaScript defines them, exact at every level. On the ports' own spelling
(bench/hwbp, a probe that never lands) jz leads rust-wasm on every processor measured; hwb itself is
within 5.6% of it on all of them.

Found by the two branches and not built. (1) The default level has no relaxed SIMD, so no engine test:
a lane `Math.min` of two values that are no literals keeps f64x2.min there (seven instructions on
x64). The sign of the NaN a division of zeros mints tells x64 from arm64 without relaxed SIMD: the
default level could run the same two copies and take the pseudo-operator forms. (2) A limiter whose
bounds are loop-invariant values (`Math.min(Math.max(x[i], lo), hi)`): one test of the bounds ahead of
the loop (no NaN, no zero) would make it the two pseudo-operators a clip between literals is. (3) A
running peak at the default keeps f64x2.max. (4) The numerics agent's: histo at the speed tier is 1.25
of level 2 on the M4 (ToInt32's guarded add form against the select form, which costs x64 5 to 58%);
reverse at level 2 is 1.15 of Node on the M4 (a pair of counters `i < j` runs as i64 with a clamp and a
check each access: relational bounds would free it); autocorr's lanes stand behind a guard on the
walk's hull of the bound, so the scalar copy runs at a block's length; a strided output loop's text
doubles at the speed tier under the int32 copy (midside 1,107 lines to 2,179); the "one typed array
per field" advice (plan/advise.js) may have no shape left that reaches it for a float sum.

For the owner to rule, unchanged: dict's keys, the entries for immutable and crc32 (hwb needs none on
this evidence), the w2c2 lane, the self-compile case untimed in the push gate, `nf2-exact`,
`_clear()`'s undo log, watr's `vacuum-flat-drop`, S7 and S8.

The rules this landing sharpened. A test that finds its subject by an operator's name finds nothing
once a pass widens the operator: the licm test read `f64.mul` and reported "fields read: none". A
rule placed late in the tail sees what the optimizer left (a local shared by two values, an arm that
reads what the other writes, a constant moved to a local and copied): a rule on the text the source
wrote goes ahead of the sharing, one on a constant follows the copies. A check run on a tree that is
being edited is no check of either state. A test that compares a sum's last bits names every level
that reorders it, level 3 with the speed tier: the default leg runs neither, the sweep of the touched
files both. Two branches that meet the same cost write the same rule twice: the float store came
from both in one night, found when the second was picked.

## Branches of the land-9 landing (2026-12-16)

```
          l9       the landed commits (.work/architecture.md, the land-9 record). Deleted after the
                   landing with hw1, nx2, pp1, pp1x, ch2, bs9 and probe/x/l9.
          de1      on this record, the next landing: two commits.
                     optimize/relaxed-extremes.js `relaxExtremes(ast, relaxed)`: without relaxed SIMD
                       a round's lane minima and maxima are exact by the pseudo-operators where the
                       processor's default NaN is negative (x64), the test the sign of the NaN a
                       division of zeros mints; the pass runs at the default level too
                       (pass-table.js `+relaxExtremes`);
                     a lane minimum or maximum against a bound the loop never writes is one
                       pseudo-operator and the bound's mend, set once ahead of the loop (`boundsOf`):
                       a limiter five instructions a lane pair for eight.
                   Measured (loop-probe 49525760059, 49525763686 on an EPYC 7763, 49525768661 on a
                   Xeon 6973P-C, over l9 `41b03f7c4`), the default level: `Math.max` of two 0.67 to
                   0.70, the range of three channels by `Math.min` and `Math.max` 0.49 to 0.52, a
                   limiter 0.30 to 0.31, a running peak 0.54 to 0.69; the speed tier: a limiter 0.60
                   to 0.62, the rest 0.97 to 1.03. On the M4 against l9 (eleven rounds, quiet): within the noise of
                   the rows it does not touch (0.97 to 1.08), `Math.max` 0.97, the range by min and
                   max 1.00, the limiter 0.98. Its battery on probe/x/de1 at `010d49fa3`: red only on
                   `claims` and classes.js's 'cr0' (main's, since repaired). Its bytes against l9's head
                   (rebased onto it, `221bcf886`; T/adv/hash default-keys.txt, the default level, new):
                   at the default hsl +974, hwb +1,088, chladni +540, domain-color +1,094, waves +1,987
                   (each loop with an extreme is two copies); at the speed tier chladni +32 and
                   domain-color +43 (the bounds' mends); nothing else of 451 builds moves.
                   Owed: rebase onto main after this landing, the listings, the landing check,
                   test:self, its probe battery read.
          nx3      the numerics agent's next brief (T/msg/brief-nx3.md; Opus 5.5): a counter tested
                   at an offset that is a name (`i + lag < m`), two counters that meet (a reverse),
                   a lane arm behind a guard on its bound's hull (autocorr). Its first run died on
                   an API error with rule 1 uncommitted in the worktree; resumed 2026-12-16 03:55Z
                   with the rules below. Its hand-back: T/msg/handback-nx3.md.
          hd1      NOT to land (`04115d2bd`): cse-load.js `pureHeads` reading past a no-op operator
                   makes immutable 1.09 to 1.23 times slower on x64 (49502344934).
          dx       kept until ruled (`cccc22536`).
          bs9      a scratch tree at `e21fad608`, the commit the gathered read's fault was found on.
```

### Rules sharpened by this landing

- **A branch that changes what the compiler emits is pushed as a probe and its battery read before it lands** (`git push -f origin <b>:probe/x/<b>`, the bench gate cancelled, `test` and `self-compile` left to run). The landing check and the default leg of the core hold neither level 3 plain, WASI, the hosted suite nor the generated populations: land-8 passed both with a compile that did not end, and l9's first chain passed both with a wrong sum at level 3.
- **A rule that lifts a read is run against Node over a crossed population before it is believed**, element kinds and accumulator widths among the axes: T/adv/fz/gfz.mjs (gathered sums), T/adv/fz/cfz.mjs (counters at an offset or a step: 2,160 builds, 967,680 calls, none wrong), T/adv/fz/rfz.mjs (a phase through a remainder: 480 builds, 312,000 calls, none wrong). A test in the tree pins the form and a sample.
- **A search over pairs of subtrees remembers the pairs.** `pack` without a memo was 8^depth; time a new recursive walk on a chain of 200 operators (T/adv/fz/pk.mjs `<tree> <depth>`).
- **The listings step writes the docs' figures** (scripts/listings.mjs runs scripts/bench-readme.mjs): a rewritten listing and its count in README land in one commit, and the landing check's listings leg refuses a stale figure.
- **A local run on a swapping machine is no verdict.** With another session's suite beside it (load 200, swap full) the quick tier timed out three processes at 302 s on a tree CI passed. `uptime` and `sysctl -n vm.swapusage` before a chain.
- A hang is reduced with a counter that throws, never with a wall-clock limit: under load an 8 s limit named a program that compiles in 3 s.

### Two sessions on one main

The tsn session landed `82647a7a5` and `f08a3dc46` between land-8 and this landing, and five more after it (`4c015aba3` to `6741d749c`, on loop counters, closures and an interpreter's loop) at the owner's word not to wait; l9 was rebased onto them, one line of test/offset-bound.js reconciled (both guards' forms accepted). It asks before deleting a probe branch and names the reds that are not its own; the same is owed back. Deleted on origin with the integrator's word: probe/x/pp1, pp1x, ch2, hw1, nx2, dxb. probe/ablate/ab1, probe/loops/lp2 and probe/loops/analogs are neither session's: the owner's to rule.

## Branches of the land-10 landing (2026-12-17)

```
          nx3      the landed commits (.work/architecture.md, the land-10 record): de1's two, the strips'
                   end, the agent's three. Deleted after the landing with de1, l9, bs9, pp1, pp1x, hw1, nx2,
                   ch2, cs1, cr1, l6, ps1, gate, pb1, pb2 and probe/x/l9, probe/x/de1, probe/x/nx3.
          hd1      NOT to land (`04115d2bd`): cse-load.js `pureHeads` past a no-op operator makes immutable
                   1.09 to 1.23 times slower on x64 (49502344934).
          dx       kept until ruled (`cccc22536`).
```

### Rules sharpened by this landing

- **A population written for a new rule is run on the base too.** nfz.mjs found 14 wrong builds on nx3 and 14 on main alike: the rule was clear, and the fault was main's (the strips' end). Run on the branch alone, the 14 would have been charged to the rule.
- **A test that hands a plain object to an export runs its rows on the JS host alone**: a plain object crosses no WASI host's boundary and its fields read undefined there (`olen({ length: 2.5 })`, core (wasi) 2/4 on nx3's probe). Arrays, strings and typed arrays cross.
- **Squash a branch's fix into the commit it fixes by plumbing** where an interactive rebase is not to hand: each commit's tree with the file rewritten (`GIT_INDEX_FILE`, `read-tree`, `update-index --cacheinfo`, `write-tree`), `commit-tree` with the same message, `update-ref` last, then `git add` of the file (scratchpad nx3c/fold.py).

### Two sessions on one main

The tsn session's `acd67751c` repaired main's hosted 4/10 (the hosted compiler's interval solves release their walks at its checkpoint); this landing waited for it, as said. Told of the strips' end before the landing, as it touches every lift of a loop the canonical scaffold refuses.

## Branches of the land-11 landing (2026-12-18)

```
          nx4      the landed commits (.work/architecture.md, the land-11 record). Deleted after the landing
                   with probe/x/nx4; b3 and b4, the detached bases it was measured against, removed.
          hd1      NOT to land (`04115d2bd`), unchanged.
          dx       kept until ruled (`cccc22536`).
```

### Rules sharpened by this landing

- **A guard's pin runs over the tightest array the guard must pass, with the checked arm a trap** (`optimize.checkedTrap`): land-10's rule passed its pins over arrays longer than the window and answered right while the lanes never ran. A test that compares answers alone cannot see a guard that always fails.
- **A rule that moves a guard is run against the lifted count of a population, not its answers alone**: sfz.mjs answered right on the first version of this landing while 176 of its builds lost their lanes; its count of lifted builds, read beside the base's, showed it.

### Two sessions on one main

The tsn session was told of land-10's regression when it was found and kept the autocorrelation's tight array in mind until this landing. The reference run's claims list names seven pending cases to promote, five of them its own (alloc, nbodyaos, closures, mapfilter, strfind): told after this landing.

## Branches of the hc1 landing (2026-12-18)

```
          hc1      the landed commit (.work/architecture.md, the hc1 record). Deleted after the landing
                   with probe/x/hc1 once its bench probes are read; b5, the detached base, kept for them.
          hd1      NOT to land (`04115d2bd`), unchanged.
          dx       kept until ruled (`cccc22536`).
```

### Rules sharpened by this landing

- **The examples are timed before a codegen change that moves their bytes lands, paired and more than once**: the hash showed 32 pages moved and the bench cases neutral; two regressions (lorenz 1.08×, lenia 1.13×) showed only in the pages' timing.
- **A copy built again keeps what the first build was granted**: a rebuild that can be refused drops a copy the base kept; a revert made against a plan is final for every later rebuild.
- **A test a JIT would take is placed only where its integer is asked for, and taken back where the plan holds none**: the cost of a test is a multiply each time it runs; the plan, taken again, is the judge, as it is of the word tests.

### Two sessions on one main

The tsn session said specialize.js and int-range.js are this session's and asked for two checks: the hosted memory of extra integer plans (measured, above) and walkRanges' result kept plain data (`tested`, the walk's own map, is not returned). Told after this landing.

## Branches of the qs landing (2026-12-18)

```
          qs       the landed commit. Deleted after the landing.
          hc1, b5  removable: hc1's probes read.
          dl0      the cursor agent's tree (uncommitted, not landed).
```

### Rules sharpened by this landing

- **A brief cites the repro, not the bench, when they differ**: the hc1 record's QOA line named a seven-line pair; the agent was told the bench store was dynamic, which it was not.

## Branches of the rv landing (2026-12-18)

```
          rv       the landed commit. Deleted after the landing with probe/x/rv.
          lim      e36f2a99b, landed. Deleted.
          rb       C (c643976dc) and A (46ab8d585) stacked, NOT to land as they stand; probe/x/wa, probe/x/wa1.
          dl0      A alone (df8929cc0), probe/x/cur; listings moved uncommitted (perf-ratchet nest, silent-cliffs dsd).
          base0    detached base for local A/B timing.
```

### Rules sharpened by this landing

- **A change to a summary query runs the generated limits test before it lands** (`npm test -- limits` on the default leg and at levels 0 and 3): the landing check holds no generated file, and the qs landing's second kind query of a key made nested reads exponential.
- **An agent's touched files are not the core**: A's and C's touched files passed four legs; CI's core failed seven files on the stack.

## Branches of the cw landing (2026-12-18)

```
          a4       the landed commits (nr's rule, A, the test, the listings). Deleted after the landing with probe/x/a4.
          nr       the rule alone (56629cd45). Deleted.
          a2, a3   A over main; A with the rule (scratch). Deleted.
          rb       C (c643976dc) with A, dropped: kept for its commit, not to land.
          dl0      A's first tree (df8929cc0). Deleted.
          m0       detached main for A/B work. Kept while it serves.
```

### Rules sharpened by this landing

- **The landing check's base is `origin/main`, named** (`npm run test:landing -- --base=origin/main`): the shared checkout's local `main` stood at an old record commit, and a check against it read 44 cases moved and five cases new.
- **A regression the bench shows on one x64 model is traced to its instruction before it is called noise**: A's 1.025× on decode-alac was one comparison per sample (an f64 counter truncated against a word), found by diffing the hot copy's loop text, not by timing again.

## Branches of the pa landing (2026-12-19)

```
          fk       the landed commits (the agent's two, the present receivers); main's tree for the next A/B, then deleted. probe/x/fk1 and probe/x/fk2 deleted at the landing.
          pa0      detached at 31b05c476, the agent's commits alone, for A/B work. Deleted.
          pts      threescene's layout probes (probe/x/ts1): variant modules under probe-ts/, the bench sources of the variants untracked. Kept until the owner rules on threescene.
```

### Rules sharpened by this landing

- **A case that moves on x64 while its hot loop's text is the base's is read by counting passes**: a counter before each copy of the loop (T/own/count-passes.mjs `<tree> <case.wat> <line>...`: a global incremented ahead of each listed WAT line, `main` run once) names the copy that runs; quicksort's changed copies ran no pass, and its 1.4% was the engine's code for the function. Diffing the copy that runs comes before calling a move the change's or the engine's.
- **A fact stamped on a binding follows every local that holds the binding** (ir/control.js `shareFacts`): a loop copy's own local or a global's local copy that does not take the facts loses every rule that reads them, in the copies where the hot loop runs.

## Branches of the st landing (2026-12-19)

```
          st       the landed commits (tests, comparisons as values, the listings). Deleted after the landing with probe/x/st1.
          st2      the comparison fold's scratch tree, its changes moved into st. Deleted.
```

### Rules sharpened by this landing

- **A fact keyed by a test's text is keyed after the test's own writes**: a part that reads a local the test writes saw another value; the key of such a part is nothing (optimize/settled-tests.js `peek`, its `skip`), not the text read after the write.
- **Every map a walk carries is put back at a labelled block's end**: a new kind of fact added to the walk's state is added to `copy`, `killName`, `meet` and the block's `adopt` together, or it leaks past a branch.
- **A fold that makes a constant inside an and, an or or an eqz settles the operator too**: a leaf folded alone leaves `(i32.and (i32.const 1) …)`, which the size tier's outliner then keeps as a shape of its own.

## Branches of the ix landing (2026-12-19)

```
          ix       the landed commit. Deleted after the landing with probe/x/ix1.
```

### Rules sharpened by this landing

- **A shortcut that reads a name's raw bits as a Number holds only for a name whose kind is Number**: null, false, true and a string are NaN boxes that convert to integers (`null + 1` is 1, `'3' - 1` is 2); a test of the box is no test of the value.

## Branches of the eq landing (2026-12-19)

```
          eq       the agent's two commits, rebased on the ix commit. Deleted after the landing with probe/x/eq1.
```

### Rules sharpened by this landing

- **A walk under `x !== e` is exact only where each round steps the cursor at most once**: a unit step on every write is not enough; two a round jump the end, and the loop as written runs on past it (counted-loops.js `roundSteps`).
- **A copy that moves a loop's leading exit past the loop holds only where no `break` follows a step in a round**: a break after the step leaves with the cursor at the end and the exit unrun, which the copy's test past the loop would run.

## Branches of the ri landing (2026-12-19)

```
          ri       the integrator's fix, rebased on 673c30a99. Deleted after the landing.
```

### Rules sharpened by this landing

- **An element's address is valid while its array does not move**: any reference into inline cells (a cursor today; receivers, parameters and module-level carriers in the object-inlining work) must not be live across a push onto an array of its schema, or a call that may push onto one.

## Branches of the wa landing (2026-12-19)

```
          wa       the agent's commit, rebased on 95c9471c7. Deleted after the landing with probe/x/wa1.
          wa0      its base (3b918c844, detached). Removed after the landing.
```

### Rules sharpened by this landing

- **A receiver known to be an ARRAY resolves through its forward word alone** wherever it is read at an f64 stride: the generic `__ptr_offset` asks what the kind already says.

## Branches of the oi landing (2026-12-19)

```
          oi       the agent's three commits rebased on 17b66a4c7, the integrator's pin fix. Delete after the battery with probe/x/oi.
          oi0      its base (95c9471c7, detached). Remove after the battery.
```

### Rules sharpened by this landing

- **A reference into inline cells is any value the walk follows**: a parameter is decided by every use the program makes of it, program-wide, and a value the walk cannot follow poisons its schema.

## Branches of the im landing (2026-12-19)

```
          im       the seven commits, pushed to main as they stand. Delete after the battery with probe/x/im, probe/x/hd2, probe/x/f1-nest, probe/x/hd-fold.
          hd2      the stack but its last commit. Remove after the battery.
          f1       the stack's first three commits. Remove after the battery.
          hd       an earlier form of the head tests (`ef86df5c6`), superseded. Remove after the battery.
          wa       the comparison sinks, uncommitted on `ba8491b1e`: parked (about 0.6% on the M4). Keep until it is taken up or dropped.
```

### Rules sharpened by this landing

- **A loop's entry is named where its statements are emitted**: a `while` reads the declaration before it as a `for` reads its head, so no fold waits for a constant a later pass propagates.
- **A store through a cursor that read the element is untested** where nothing between can shrink the array or move the index: presence proved once is presence at the store.

## Branches of the wb landing (2026-12-20)

```
          wb       the two commits, pushed to main as they stand. Removed with probe/x/wb and the worktrees wb and wb0.
```

## Branches of the pe landing (2026-12-20)

```
          pe       the four commits, pushed to main as they stand. Removed with probe/x/pe and the worktrees pe, wb and wb0.
          sv       the next step, on pe: a test where a number steps, for a number the loop indexes by (stackvm's stack pointer). Unlanded.
```

## Branches of the ix landing (2026-12-20)

```
          ix       the one commit, pushed to main as it stands (the pe handover names it `sv`, the worktree it was started in). Removed with probe/x/ix and the worktrees sv, lt, pe, wb and wb0.
```

## Branches of the st landing (2026-12-20)

```
          st2      the four commits, pushed to main as they stand. Removed with st, ie, gw, cs and mg (the same stack's earlier forms and parts), and with probe/x/st and probe/x/gw.
```

## Branches of the sb landing (2026-12-20)

```
          sb3      the one commit (796b96910), pushed to main as it stands. Removed with sb and sb2 (its earlier forms) and probe/x/sb.
```

## Branches of the hl landing (2026-12-20)

```
          dbg      the two commits (8db2506d0, 64ebf6769), pushed to main as they stand. Removed.
```

## Branches of the sq landing (2026-12-21)

```
          sq       the eight commits (ROT, NORM, LIST, EMIT, CNT, the resum loop set, WAIT, LAPS), pushed to main as they stand. Removed, with sp, stl, sf, sfr, nr and rm.
          lv       a lane arm that calls runs only where a lane takes it (vectorize/lift.js, test/cond-vectorize.js), and the phase set's kernels. On the five commits; to rebase. Not landed.
          rm2      the wrap's one form for a remainder written back, on lv. Not landed.
```

## Branches of the lv landing (2026-12-21)

```
          lv       the two commits, pushed to main as they stand. Removed.
          rm2      the wrap's one form for a remainder written back, on main after lv. Not landed.
```

## Branches of the rm2 landing (2026-12-21)

```
          rm2      the one commit, pushed to main as it stands. Removed.
```

## Branches of the wg landing (2026-12-21)

```
          wg       the four commits, pushed to main as they stand. Removed, with ws, wd, we and wf before it.
```

## Branches of the rc landing (2026-12-21)

```
          rc       the three commits, pushed to main as they stand. Removed, with probe/x/rc.
```

## Branches of the sw landing (2026-12-21)

```
          sw       the four commits and the record, pushed to main as they stand. Removed, with probe/x/sw.
          wg       the reference tree of the wg landing. Removed.
```

## Branches of the sl landing (2026-12-22)

```
          sp       the commit and the record, pushed to main as they stand. Removed, with probe/x/sp.
          spx      the flag bisect's throwaway tree (pseudo-levels in the loop probe). Removed, with probe/x/spx.
```

## Branches of the wc landing (2026-12-22)

```
          wa       one truncation for an integral key: read on x64 (no gain, two losses), taken back, never landed. Removed.
          wb       the late entry's first five forms. Superseded by wc. Removed, with probe/x/wk.
          wc       the thirteen commits and the record, pushed to main as they stand. Removed, with probe/x/wb.
          wo       a tree of the form before the last, for one count. Removed.
          wd       the record's commit made again: I had marked it `[skip ci]`, which would have kept main's battery from the push. Pushed to main. Removed.
          wm       a tree of main at 26b4b0bbf for baselines. Removed.
```

## Branches of the pt landing (2026-12-23)

```
          ps       the two rules' first commit: its message counted 33 kernel functions for 31. Superseded by pt. Removed.
          pt       the commit made again (d7f2e19b2, the tree every check ran on). Superseded by pu. Removed, with probe/x/pt.
          pu       pt rebased over the lane's record (d68591e64) and the record, pushed to main as they stand. Removed.
          pb       a tree of main at 2eb92e9f3 for baselines. Kept while branch bh is measured against it.
          bh       open: a prototype of branch hints on the runtime's arms behind an environment switch (never to land as it is); the pt record says what it measured.
```

## Branches of the sel landing (2026-12-23)

Every unmerged head of the lane is in tools/own/branches-2026-12-23.bundle (15 heads, verified); what lay uncommitted in the worktrees bt1, pts, rb, vac1 and p12 is in tools/own/branches-2026-12-23/.

```
          sel, sel2, sel3   the stack's earlier builds (a shape test, then a second, then a comment). Superseded by sel4. Removed.
          sel4     the five commits and the record, pushed to main as they stand.
          a4, ab1, dbl, eq, hd1, hv1, kb1, lc1, lp2, lw1, nf2-exact, pg1, pts, rb, vac1   landed, superseded or declined in the records above. Removed, with the worktrees m0, p12 and wfjz and the probes hd1 and ts1.
          fw       open: a record's field that holds words is read as its low word. On this stack, measured on x64, next to land.
          mk       open, on fw: a location a loop stores in captured variables or a plain array lives in a local. Next to land with it.
          tu       open, on mk: a test of an object's tag narrows its layouts in the solver and the emitter.
          bt1      superseded by mk: goes when mk lands.
          lens     open: an array's length beside its forwarding hop, 6% on one spelling of one kernel. Measured again or dropped.
          analogs  open: nineteen programs of the held-out classes, phase 15's corpus.
          dx       open: dict on other keys, until its exception is entered.
          bh, pb   open: the loop probe's V8 lane and Node version are to land, the rest is a prototype.
```

## Branches of the tn landing (2026-12-23)

```
          tn       the twenty-nine commits and the record, pushed to main as they stand. Removed.
          fw, mk, tu   the stack's three parts, contained in tn. Removed, with the probes fw, mk and tu.
          bt1      superseded by mk. Removed.
          ld       a temporary workflow that ran the landing check on CI, a leg a job (landing-probe.yml: about twenty minutes, and no load on the machine at hand). Removed, with the probes ld and ld2.
          analogs  the analogs on an older main, superseded by an2. Removed.
          sel4, ex   main's tree and the stack's at c19cccf78, for comparisons. Removed.
          fc       open, on tn: the names a merge of equal functions confused, a function that runs once at the module's level, a module's loops in functions, a rest longer than a closure call's slots.
          nx       open, on tn: settled tests as a use of the one numbering (S4f).
          an2      open: twenty-two programs of the held-out classes on tn, phase 15's corpus and phase 12's ledger (its x64 figures are in the tn record).
          lens     open: an array's length beside its forwarding hop, 6% on one spelling of one kernel. Measured again or dropped.
          dx       open: dict on other keys, until its exception is entered.
          bh, pb   open: the loop probe's V8 lane and Node version are to land, the rest is a prototype.
```

## Branches of the cv landing (2026-12-23)

```
          cv       the seven commits and the record, pushed to main as they stand. Removed, with the probes land/cv and land/cv2.
          fc       open, on cv: a function that runs once written where it is called, a module's loops in functions, a block's names its own, and what CI's battery on it found.
          nx       open, on tn: settled tests as a use of the one numbering (S4f).
          an2, lens, dx, bh, pb   open, as the tn landing left them.
          watr     vacuum-flat-drop holds two fixes now (9c5c65d, ae7f34c), unpublished.
```

## Branches of the fd landing (2026-12-24)

```
          fd       the fifty-one commits and the record, pushed to main as they stand. Removed, with the probes land/fd and land/fc.
          fc       the same work on cv, superseded by fd. Removed.
          cv, lv   main's trees at 73da7dedc and e2d10c23a, for comparisons. Removed.
          bl       open, on fd: Blood's lanes and ten ports, next to land; then two rules for recursion.
          lo       open, on fd: no optional link and no logical assignment past prepare, a comma expression as an argument, a function's own members, a boolean parameter's carrier. Next to land after bl's lanes.
          lc       superseded by lo. Goes when lo stands.
          sod      open, on fd: 64-bit integers kept as two 32-bit halves (libsodium).
          dq       open, on tn: a loop that stores one constant is a fill wherever its bytes are one.
          nx       open, on tn: settled tests as a use of the one numbering (S4f).
          an2, lens, dx, bh, pb   open, as the cv landing left them.
          subscript's heads   landed: subscript 10.8.10, pinned by sub1010 (2026-12-28).
```

## Branches of the l5 landing (2026-12-24)

```
          l5       the eight commits and the record, pushed to main as they stand. Removed, with the probe land/l5.
          rw       any word names a member, contained in l5. Removed.
          fd, mn   main's trees at e4143ce3b and 8c483470a, for comparisons. Removed.
          bl       open: two rules for recursion (a small self-recursive function spliced into its own calls, a last self-call under an operator a loop).
          sod      open: the interval walk's labelled blocks, then 64-bit integers kept as two 32-bit halves (libsodium).
          lo       open, on l5: no optional link and no logical assignment past prepare, a comma expression as an argument, a function's own members, a boolean parameter's carrier. Next to land.
          nx2      open, on lo: settled tests as a use of the one numbering (S4f), a loop that stores one constant a fill. Supersedes nx and dq, removed.
          an2, lens, dx, bh, pb, subscript's heads   open, as the fd landing left them.
```

## Branches of the lo landing (2026-12-24)

```
          lo4      the twenty-six commits and the record, pushed to main as they stand. Removed, with the probe land/lo.
          lo, lo2  the same work before its cut and its rebase on #122 and #123. Removed.
          l5       main's tree at 622fde6bb, for comparisons. Removed.
          wn       open, on lo4: one form for a loop that steps a name, one guard ahead of a loop of several counters over plain arrays, rounds for a loop that stops where its pointer meets the end (phases 2 and 12). Next to land, with nx2 and p15.
          nx2      open: settled tests as a use of the one numbering (S4f), a memory test. To be rebased on this landing.
          p15      open, on nx2: each call of the runtime inside a loop told by its own line; the listing of silent sites written by it.
          p12      open, on nx2: a census of whole slots, superseded once the summary carries whole numbers. Nothing of it to land.
          bl       open: the two rules for recursion, finished; their x64 figures wait for the owner's word on a push.
          sod      open: libsodium. Factories joined across modules, names held as words where every read converts them, folded calls; then 64-bit integers kept as two halves.
          probe/x/fills   the loop probe's choice of processor and its fills set, to go in with wn; the search of four slots by hand, not to land.
          an2, lens, dx, bh, pb, subscript's heads   open, as the fd landing left them.
```

## Branches of the flt landing (2026-12-25)

```
          flt      the twenty-two commits and the record. Goes when main's battery on it has ended.
          lo4      main's tree at 608770359, for comparisons. Goes with flt.
          pin      open, on flt: watr 5.13.10, and src/optimize/vacuum.js, which stood in for two of its fixes, deleted. Next to land.
          nx3      open, on pin: one form for a loop that steps a name, one guard ahead of a loop of several counters over plain arrays, rounds for a loop that stops where its pointer meets the end, settled tests as a use of the one numbering (S4f), each call of the runtime told by its own line, a store on a function nothing reaches. Supersedes wn, nx2, p15 and p12, which go once it is checked.
          r1       open, on nx3: a recursion's parameters are words by the summary's own hulls; the second proof of the same in the narrowing goes.
          bl       open: the two rules for recursion, finished; their x64 figures wait for the owner's word on a push. Rebased on nx3 before it lands.
          sod      open: libsodium. Factories joined across modules, names held as words where every read converts them, folded calls, missing words; then 64-bit integers kept as two halves.
          probe/x/fills   the loop probe's choice of processor and its fills set, to go in with nx3; the search of four slots by hand, not to land.
          watr     vacuum-flat-drop is main there, published as 5.13.10. Removed.
          an2, lens, dx, bh, pb, subscript's heads   open, as the fd landing left them.
```


## Branches of the pin landing (2026-12-26)

```
          pin      the eight commits and the record. Goes when main's battery on it has ended.
          flt      main's code before it, for comparisons. Goes with pin.
          lo4      gone from use: the commit before flt. Can be removed.
          hd       landed 28 December 2026 (record in architecture.md): a BigInt's carrier, own members, one fork a call, and the faults 29 to 99 it met. hd-keep, hdm-pre-rebase, hdm-pre-s6, hdm-wips and hd-work go when main's battery on it has ended.
          nx3      open, on hd once that stands: one form for a loop that steps a name, one guard ahead of a loop of several counters over plain arrays, rounds for a loop that stops where its pointer meets the end, settled tests as a use of the one numbering (S4f), each call of the runtime told at its own line, a store on a function nothing reaches dropped, one copy of an IR node with its marks. wn, nx2, p15 and p12 go once it is checked.
          r1       open, on nx3: a recursion's parameters are words by the summary's own hulls; the second proof of the same in the narrowing goes.
          bl       open: the two rules for recursion, finished; their x64 figures wait for the owner's word on a push. Rebased on nx3 before it lands.
          sod      open: libsodium, finished by its session; rebased on nx3 once that is checked, then read and landed in parts, the 64-bit halves by themselves.
          probe/x/fills   the loop probe's choice of processor and its fills set, to go in with nx3; the search of four slots by hand, not to land.
          watr     vacuum-flat-drop is main there. The flt block says "Removed": it was not, and goes now.
          an2, lens, dx, bh, pb, subscript's heads   open, as the fd landing left them.
```

## Branches of the dead landing (2026-12-29)

```
          order, dead   the thirteen commits and the record. Go when main's battery on them has ended.
          fields   open, on dead: one stack in place of nx3, r1 and bl. The loop work (phases 1 and 2), settled tests in the one numbering (S4f), the recursion rules and a recursion's words, object reads, frames that give nothing back. Next to land, after a full battery and its x64 figures.
          loops    the stack before the object rules, contained in fields. Can be removed.
          hd, hd-keep, hdm-*   landed with hd. Can be removed.
          sod      open: libsodium. Read as far as the 64-bit halves; rebased on fields once that is checked.
          an2, lens, dx, bh, pb   open, as the pin landing left them. subscript's heads: landed as 10.8.10.
```

## Branches of the fields landing (2026-12-29)

```
          fields   the sixty-eight commits and the record. Goes when main's battery on them has ended, with loops, r1, nx3, bl and p15d, which went into it, and the fields-pre* names.
          empty    landed ahead of it. Can be removed.
          watr11, ring, arms   next, each to land on its own: watr 5.13.11; the bindings split ahead of the inliner; a branch over known layouts emitted once.
          order, dead   landed. Can be removed.
          sod      open: libsodium. Its 64-bit halves are read; to be rebased on main and landed in pieces.
          an2, lens, dx, bh, pb   open, as the dead landing left them.
```

## Branches of the ctor landing (2026-12-29)

```
          watr11, ring, arms   landed, and main's battery on them read. Can be removed.
          ctor     the commit and the records of both landings.
          quiet    landed after it: a loop that allocates only on its way to a throw keeps no books of its memory.
          same     landed after quiet: an equality with one side a Number, null or undefined is decided where it stands.
          acc      landed after same: an accessor and a static block are functions to every pass that asks; a name declared for a function or a builtin is that one.
          scopes   landed after acc: what a function that is lowered anew declares, takes or catches is its own.
          opened   landed after scopes: a program compiled with its prototypes as objects is told so (advisory `open-model`).
          costs    landed with scopes: CI's slices time the test files, scripts/suite-costs.mjs writes the table they are cut by.
          proto    landed after opened: a prototype handed on as a value is the object it is; a name of one and a descriptor written out are folded.
          tier     landed after proto: the quick tier chosen anew by CI's times, the cost table of two runs, the script that writes it cured.
          names    landed after nests: a function's local is its own over all the modules of a program.
          run-keys landed after names: what the language calls by itself is found under a key only the run knows; dotprod and poly do every pass; Node 26 in CI.
          parser   landed after run-keys: the language is read by a grammar of jz's own over subscript's expression core, pinned at 10.9.3.
          lists    landed after the loop bounds of the other lane: a constant is what nobody changes, kept by its binding; a name's layout is the summary's to say.
          core10   landed after rows: subscript 10.10.0; a landing check that tells a bench case whose own source moved.
          hooks    landed after words: one walk says what stands assigned before every read; four silent faults.
          members  landed after hooks: a class and the classes behind it make one object; private names of a class its own; a literal's member by its slot. Left: 142, 143.
          keyed    landed after members: a class's member under a key of the run is the one its name gives; what a delete takes. Left: 185, 188, 189.
          bools    landed after keyed: a Boolean copied from a name that later holds a number is the Boolean (195).
          solver   landed after bools and the stack of the other lane: a round of the summary walks the scopes whose facts moved, and a layout met by the walks no longer begins the solve again.
          places   landed after solver: each node a program is lowered to stands at one place (212, silent); `instanceof` asks its operand once (213, 215); a label over a for-of beside an iterator (214).
          mapped   landed after places, by the owner's word: a list made by `map` is read as it was made (156). bench/callback takes 2.44 times its operators for it.
          walks, packer, threads, do-while   the other lane's stack, landed between bools and solver: whole-body questions asked in one walk, a large program's functions over threads, a name as a binding for each of its values.
          boundary landed after mapped, the other lane's: S6, S8 and phase 15 closed, and each pass's fact in the table. Left of S7: branch work/one-rule, a rule both hold in watr alone; it waits for watr 5.13.14.
          random   open, on main: what random programs beside Node found (196, 197, 199 to 211), most of it where a Boolean and a Number are one value's two kinds.
          sod      open, on main: the libsodium work, thirteen commits: words, pairs of words, calls that fold, functions that run once.
          seek, conj   open: the searches as one walk; the one form of a loop's test. Each to land on its own.
          S6, S7, S8 and the rest of phase 15 are the other lane's since 1 January 2027 (branch `work/superword`); it asks before S4 and before a moved array.
          tell     dropped: src/optimize/quiet-receivers.js of the other lane is the same rule, further along.
          fields, empty, order, dead   landed. Can be removed.
          sod, an2, lens, dx, bh, pb   open, as the fields landing left them.
```
