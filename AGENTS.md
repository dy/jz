# AGENTS.md

Operational guide for AI agents working in this repo. Architecture, code layout, and
conventions live in [CONTRIBUTING.md](CONTRIBUTING.md) — read it first. This file is
only the things that bite automated edits.

## Performance claims (the bar every change is held to)

These are the product's promises. They are CI-gated (`test/bench.js`), not aspirations:

1. **Fastest wasm.** On every bench case, jz's wasm is the fastest among wasm producers —
   ahead of `clang→wasm`, `rustc→wasm`, `tinygo→wasm`, AssemblyScript, `nish→wasm`, `blood→wasm`,
   `ftlc→wasm`, `bloodjs→wasm`. Native C (`clang -O3`) is the only target allowed to be faster per-case within its documented
   parity band. Porffor's `porf native` (its 2026 rewrite emits no wasm) is a hard floor:
   jz may not be slower or larger on any comparable case and must lead on both geomeans
   (committed evidence).
   A case where another *wasm* target wins is a bug to fix, tracked as `todo` in the gate
   until jz takes the lead — never silently accepted (`vm`, whose same code leads or trails
   by CPU, is the one named exception below). A case within 8% of the best rival is a
   tie (`WASM_BAND_TOL` in `bench/claims.mjs`, the owner's ruling of 2026-11-17): it
   passes the gate, which prints it as a target, and is never called a lead.
2. **Faster than V8-family JITs, everywhere; faster than bun/JSC, almost everywhere.**
   jz beats V8-family engines (Node, Deno) on every case but those it does not lead yet:
   `watr` and the `jz` self-compile: no band holds them, they are named as unmet
   (`CLAIM_UNMET` in `bench/claims.mjs`) and tracked as todo in the gate. It beats
   bun/JSC too, except two classes held to named bands: the tight-integer-loop class
   (`vm`, `dict`, `crc32`), where JSC's adaptive JIT out-executes an AOT wasm module on
   code already shown optimal; and the dynamic programs (`watr`, `jessie`, the `jz`
   self-compile), where the JIT speculates on what each site has seen and jz's wasm
   carries only what it proves. The second class is open work, not a proven limit.

The exceptions are one table, `CLAIM_EXCEPTIONS` in `bench/claims.mjs`: case, claim
class, band, a one-line measured cause and an evidence pointer. An entry is earned by
measurement only: the same code shown optimal against that class, or the same machine
code leading on some CPUs and trailing on others (`vm` against the wasm class: 0.75× on
Zen 4, 0.76× on the M4, 1.07× on Zen 3, 1.10× on Zen 5). Any other gap stays red until
fixed, unless the owner accepts it for a release: such an entry is marked `open`, names
its cause and stays a target (today the dynamic programs against bun/JSC, `polytri` and `dict` against the
wasm class, `webaudio`'s peak RSS against V8 under the class `rss`, and `arraydowngrade`'s bytes
against AssemblyScript's closed-world port under the class `size`). The gate (`test/bench-claims.js`) holds an
excepted case to its band instead of leadership and fails past it: every exception is a
tripwire, not a claim, removed the commit jz leads on every runner.

Evidence comes from `bench.yml`'s manual reference run (`gh workflow run bench.yml
-f reference=true`): every lane of every case, the corpus sharded by case across CI
jobs so each case runs whole on one machine (`bench/shards.mjs`), the claim lanes in
paired rounds; it commits `bench/results.json` only when the claims gate passes. The
weekly run refreshes `bench/results-ci.json` the same way. By hand, the lean protocol
(`node bench/bench.mjs --contenders --paired=6 --json=…`) measures jz against the
nearest rivals of each claim class per case. A lane is timed after its engine's tiers
settle, and the first pass is recorded beside it.

What this implies for HOW we optimize:

- **General techniques, never per-bench tweaks.** The other wasm producers win where they
  win because they have *general* passes (loop autovectorization, SLP, alias-based load
  CSE). To match them, each jz optimization must eradicate a whole CLASS of cases — phrase
  the fix as "any program shaped like X," prove it on a minimal kernel, and pin that kernel
  (not the bench). If a fix only helps one named bench, it's the wrong fix.
- **The compiler reasons; the source gives no hints.** jz must infer integer-ness, ranges,
  shapes and aliasing on its own. Do NOT make a kernel faster by editing its source (adding
  `|0`, splitting arrays, hoisting by hand). If a var needs a `|0` to narrow, the inference
  is too weak — fix the inference. Bench sources are fixed inputs, identical across targets.

## Verify before claiming done

- `npm run test:quick`: after every edit, the import lint, the file audit and 112 cheap core files (`QUICK`, test/_suites.js): under 2 minutes at 6 jobs on a quiet machine, 4.5 at load 50. A process past 5 minutes fails as a hang.
  Each of the 18 faults it was chosen by (10 passes off, 6 bugs by hand, a plan sweep the phase table does not name, a plan sweep's copy of a loop it has no use for; `FAULTS`, test/_mutations.js) fails a file it holds (`node scripts/quick-faults.mjs`, a run of the tier a fault), on the default leg only: it never replaces `npm test` and the legs below.
- `npm run test:landing`: the landing check, what a change lands on, a quarter of an hour, a leg at a time over the cores less two: the listings rewritten first (a tree they move is not checked), lint, the file audit, the quick tier at the default level and at level 3 armed, the test files the change touches under the sweep of levels and under WASI (`node test/index.js --touched=<ref>`), and the bench corpus's bytes against the base's, each case run once at the size tier, at level 2 and at the speed tier to one checksum, and the operators its speed build executes held within a tenth of the base build's (counted through wabt, `scripts/work.mjs`; not where it is missing); `-- --base=<ref>` names the base (main). Each leg prints its wall and CPU seconds, a table follows, and it is red on a failing leg or a leg past a quarter and ten seconds over the CPU seconds recorded at the same `JZ_TEST_JOBS` (`test/native-costs.json` `landing`, which `-- --record` writes from a run whose every leg passed; the touched files and the base's bench hashes, a leg of their own, have no budget); a leg past it runs again on the base's tree and is held to that run in place of the record, CPU seconds moving with the machine's load. The quarter of an hour is the owner's target (2026-11-30): printed beside the longest legs, never red. CI runs it too, a leg a job (`.github/workflows/landing.yml`), on a branch pushed as `probe/land/…`: for a machine that cannot spend the quarter of an hour. Each leg with a budget runs beside the base's tree there (`-- --leg=<name>,… --beside`).
  The battery is CI's, on every push: the core on its four legs, the generated suite, integration, the fuzz, test262, the self-hosted build and suite, the examples' timing, about 800 job-minutes and a little over half an hour of wall (its longest job a slice of the generated suite). A change lands on the landing check: main moves, and the battery runs on that push. Read it when it ends (`claims` apart, which reads the reference dataset): a red battery is put right, or the change taken back, before anything else lands. A timing claimed for x64 is measured before the landing, on a pushed branch (`bench-probe.yml` for the bench's cases; `loop-probe.yml` for the small loops under `bench/_loops`, a spelling of a loop that moves no case: `node scripts/loop-probe.mjs --base=<dir>` by hand), whose own battery may be cancelled. `npm test` replaces neither.
- `npm test` — core suite (in-process compiler), without hidden bootstrap builds
  or generated population sweeps. Run it before reporting any change. It splits the
  files over the idle cores, each process a contiguous run of them (`test/index.js`)
  weighed by each file's CPU seconds on the leg (`test/native-costs.json`, which
  `--costs` refreshes, or `node scripts/suite-costs.mjs <run> <run>…` from CI's runs, and an
  ordinary run never writes), the runs' boundaries moved
  by the commit (the header's `JZ_TEST_SEED=<n>` repeats them);
  `JZ_TEST_JOBS=N` or `--jobs=N` sets the count. `JZ_TEST_JOBS=1` is the one-process
  run, CI's weekly `one-process` workflow, where the state a file leaves behind meets
  every later file. Focus with `npm test -- dyn-keys strings` (named files run in one
  process); inspect ownership with `node test/index.js --suite=all --list`.
  `--slice=<i>/<n>` runs arc i of n of the leg's files by their recorded seconds, as each of CI's core and generated jobs does.
- `npm run test:matrix` — the core's matrix (the default, level 0, level 3, WASI), a leg at a time, each
  split the same way, level 3 plain; CI, on every branch, and the battery run level 3 armed
  (`JZ_DEBUG_INVARIANTS=1`) in its place: the same bytes, the compiler's own checks besides.
  Do not launch overlapping batteries.
- `npm run test:extended` — integration matrix plus generated correctness/WAT/
  codegen populations on native and WASI. These checks moved out of core, not out
  of CI. `test:integration` / `test:generated` run just the current leg.
- Off a terminal, the suites print only failures and the totals; `TST_MUTE=0`
  prints every test and assertion (the last name shown is the one that hangs).
- `npm run test:bootstrap -- --full` — one fresh ordinary build shared across
  round-trip, O0/O2/O3 parity/oracles, checkpoint tests, the hosted suite and
  recursive compilation. The checkpoint overlay still has its own build.
  No stale `dist/` reuse. CI builds the compiler once (`--build=<dir>`) and hands it to two jobs
  (the parts but the recursive check; that check alone, `--recursive-only`) and a matrix of
  `--hosted=<i>/<n>` slices (`JZ_BOOTSTRAP_KERNEL`, taken from the same state of the tree alone), each file of the hosted suite in a process of its own;
  a new file is planned at its dearest file's cost until `test/hosted-costs.json`
  times it. `test:battery -- fast` excludes bootstrap; the full
  battery runs it alone after native checks. Subprocess logs are disk-backed.
- `npm run test:self` — standalone self-compile gate: builds a fresh compiler in a temporary
  directory and round-trips real
  programs through the wasm-hosted compiler. Codegen changes can break the bootstrap;
  so does compiler source outside the self-compilable subset: hosted, an index into a
  Number reads it as a pointer (a walker asks `Array.isArray` before indexing a child),
  a bitwise operation or `Math.imul` on a number past 2^63 reads it as -1 (a count or
  an operand read off the source goes through `int32`, summary/num-range.js, first;
  the hosted suite of `test:bootstrap -- --full` and the `self-compile` workflow
  are where it shows, never the native legs),
  a record keyed by names the config also has, and closures collected from one list
  into another, each cost the hosted compiler bytes and time the native legs do not
  show either (src/optimize/pass-table.js, its header: measure a hosted build's
  bytes before and after a change of that kind),
  and nothing is freed within a compile but a summary solve's arena, which its phase
  checkpoint releases (a walker shares what it can, a chain of links
  rather than a copy per node).
  The build has 20 minutes; on a loaded machine `JZ_SELF_BUILD_TIMEOUT=3600000` gives it
  an hour (a `SIGTERM` build exit is the limit, not a failure).
- `npm run test:262` / `test:262:builtins` — conformance subset.
- `npm run test:three` — three.js's math layer (the `three` devDependency, unmodified):
  every module compiles, `test/three/api.js` and `test/three/kernels.js` answer what
  Node answers, the kernels' V8 ratios print (V8 timing each kernel in a process of its
  own), a bar at `LEAD` (1.2×) for the kernels
  jz leads by it (`PINNED`) and at parity for every kernel under `JZ_THREE_PIN=1`, and
  the three.js bench cases (`bench/three*`) answer what Node answers. A group
  jz gets wrong is listed in `KNOWN` there with its cause; the gate fails when it
  starts to agree.

A test that **passes standalone but fails in the full suite** is almost always a
**compile-state leak** — global mutable state that isn't reset between `compile()`
calls (see [src/ctx.js](src/ctx.js)). Reproduce cold (`node -e "import…compile(src)"`)
vs warm (after other compiles) before assuming a logic bug. A split run that fails at
one seed and passes at another is the same class: the header's `JZ_TEST_SEED` repeats
the failing runs, on the parent commit too.

## Never hand-edit generated artifacts

These are compiler/build output — edit the source, then regenerate:

| Artifact | Regenerate with | Source |
|---|---|---|
| `examples/**/*.wasm` | `npm run build:examples` | the example's `*.js` |
| `examples/thumbs/*.webp` | `node examples/gen-thumb.mjs <name>` | the example |
| `dist/jz.js`, `dist/cli.cjs`, `dist/interop.js` | `npm run build` | `index.js` / `src/cli.js` / `instantiate.js` + `src/` |
| `assets/sprae.js` | `npm run build` | the `sprae` package (web asset for the landing, not compiler dist) |
| `assets/grid-current.wasm` | `npm run build` | `assets/grid-current.js` (the landing's header animation) |
| `bench/bench.svg`, `bench/results.json` | `npm run bench` | the bench corpus |

These build outputs are **gitignored, not committed** (see below). You never commit
`.wasm`/`dist` — just make sure they still *build*: CI runs `build:examples` as a
smoke test and `test:self` for the bundle. Edit source, not output.

## Build artifacts & deploy (no artifacts in git)

`dist/` and example `.wasm` are **gitignored build output**:

- **Local dev** — `npm install` runs `prepare` → `build:web`, which builds the
  JavaScript `dist/` assets (all the repl needs), not the self compiler. Use
  `npm run build` explicitly when you need `dist/jz.wasm`. For examples, run `npm run build:examples` once. The repl/examples
  import these by relative path, so they must exist *on disk* — they do after a build,
  they're just untracked. A fresh clone needs a build before they run locally; nothing
  is served "from master."
- **Deploy** — `pages.yml` builds `dist/` + example wasm and uploads them alongside
  the tracked files as the Pages artifact. Pages Source = **GitHub Actions** (not a
  branch); URL https://jz.js.org/ (dy.github.io/jz redirects there).
  It installs without root lifecycle scripts, builds browser assets with
  `scripts/build-dist.mjs --js-only`, and gates the gallery plus REPL/hero smoke.
  The guide's code blocks are highlighted by `assets/highlight.js`, the tracked
  tokenizer the REPL shares (nothing built); its copyable examples are also tested
  before deployment.
  Full-suite, self-compile and benchmark failures belong to their separate gates;
  they do not block static site updates. Example compilation still must succeed.
- **npm** — `prepare` builds the JavaScript `dist/` before pack, so the published tarball ships
  `dist/jz.js` + `dist/cli.cjs` + `dist/interop.js` (in `package.json` "files"). `dist/jz.wasm` is the
  self-compile artifact — never served, never published.

`bench/results.json` (+ the geomean `bench/bench.svg`) *is* committed — measured
data the `bench` workflow refreshes. `bench/web/` is **not** (each case's wasm, and
the bundled JS of a case with a module graph): like `dist/` and the example wasm,
it's build output that `pages.yml` rebuilds from source at deploy
(`node bench/bench.mjs --emit-web`) and serves from the Pages artifact.

## Git

- Stage specific files by name. Never `git add -A` / `git add .`.
- Don't `push`/`pull` unless asked. Don't run repo-wide `checkout`/`reset`/`stash`/`clean`.
- Build artifacts (`dist/`, example `.wasm`) are gitignored — never commit them; CI
  and `prepare` build them. Commit source only.

## Semantics check

Valid jz is valid JS — run the same source under Node and diff results to catch
miscompiles, minding the [documented divergences](docs/reference.md#differences-from-javascript) (f64 numbers,
no GC, etc.). `--wat` (or `compile(src, { wat: true })`) shows emitted WAT;
grep `v128` to confirm vectorization, `__dyn_get`/`__ext_call` for dynamic fallbacks.
