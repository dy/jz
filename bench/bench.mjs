#!/usr/bin/env node
import { NATIVE_ARENA_SHIM, NATIVE_ARENA_RE } from '../scripts/native-arena.js'
import { sysroot, toolchain as nativeToolchain, wasm2native } from '../scripts/native/compile.mjs'
import { compileJzAt, compileJzSelf, compileJzWasi, stubAdapters, watrModuleSources } from './_lib/compile.js'
import { GRAPH_CASES, HOST_ADAPTERS, OWN_GRAPH, graphSources } from './_lib/graph.js'
import { execFileSync, spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { cpus, homedir, tmpdir } from 'node:os'
import { basename, delimiter, dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import { compile } from '../index.js'
import { resolveModuleGraph } from '../src/resolve.js'
import EVENTS from '../src/std/events.js'
import { completeBenchSvgRun, renderBenchSvg, SVG_TARGETS, svgRows } from '../scripts/bench-svg.mjs'
import { writeWasm } from '../scripts/portable.mjs'
import { classifyBenchmarkChecksum, NO_WEB, pairedUs, TARGET_VERSIONS, timedBenchmarkRow, WEB_BUNDLED } from '../assets/headline.js'
import { contenders, LANE_CMDS, LANE_FLAGS } from './claims.mjs'
import { machineState } from './machine-state.mjs'
import { releaseBytes } from './_lib/release-bytes.js'
import { FIRST_MS, SETTLE_MS, settleSource } from './_lib/passes.js'
import { NISH_BIN, wasiSysroot, wasmLd } from './_lib/nish.js'
import { BLOOD_BIN, bloodCc, bloodPackage, bloodWasmLd } from './_lib/blood.js'
import { BLOODJS_BIN, aotModule, aotPackage, bloodjsIdentity } from './_lib/bloodjs.js'
import { FTLC_BIN, FTLC_WASM_BIN } from './_lib/ftlc.js'

const BENCH_DIR = dirname(fileURLToPath(import.meta.url))
const ROOT = join(BENCH_DIR, '..')
const LIB = join(BENCH_DIR, '_lib')
const BUILD = process.env.JZ_BENCH_BUILD_DIR || join(tmpdir(), 'jz-bench')
const WEB_DIR = process.env.JZ_BENCH_WEB_DIR || join(BENCH_DIR, 'web')
// The cases measured: bench/<id>/<id>.js, or another directory of that shape (the
// held-out lane's generated drivers, scripts/heldout.mjs, beside a copy of _lib/benchlib.js).
const CASES_DIR = process.env.JZ_BENCH_CASES_DIR ? resolve(process.env.JZ_BENCH_CASES_DIR) : BENCH_DIR
// jz-w2c finds wasm2c, its runtime and headers, and SIMDe (wasm2c lowers v128
// through <simde/wasm/simd128.h>) as scripts/native/compile.mjs does: WABT_DIR,
// WABT_W2C_DIR, WABT_INCLUDE_DIR, SIMDE_DIR, else PATH and install prefixes.
let nativeTools
const w2cTools = () => nativeTools ??= nativeToolchain()
// A/B baseline: the compiler of another checkout, measured beside this tree's
// on one machine. Paired rounds alternate `jz` and `jz-base`, so their ratio is
// the change's own effect whatever CPU the runner drew.
// Its builds run in a process of their own (_lib/build-jz.mjs): two compilers in
// one process share their dependencies' module state, and both parse wrong.
const JZ_BASE_ROOT = process.env.JZ_BASE_ROOT ? resolve(process.env.JZ_BASE_ROOT) : null
// The base builds its own copy of the case: a module-graph case resolves its
// benchlib (the host patch the base's _lib/compile.js keys by its own path) and
// its dependencies from the case file, which this tree's copy took from here.
const baseCasePath = c => join(JZ_BASE_ROOT, relative(ROOT, c.js))
const buildBase = (c, level, path) => execFileSync(process.execPath, [join(LIB, 'build-jz.mjs'), JZ_BASE_ROOT, c.id, baseCasePath(c), level, path], { stdio: 'pipe' })
const gitHead = cwd => { try { return execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd, encoding: 'utf8' }).trim() } catch { return null } }
// Native-speed profile. Guard-page mmap makes the hoisted memory base stable
// across memory.grow and preserves OOB trapping after the postprocessor removes
// inline bounds checks. The unchecked stack-depth counter is WABT's documented
// nonconforming speed switch; jz's generated call graph is statically bounded.
const W2C_CFLAGS = [
  '-O3', process.arch === 'arm64' ? '-mcpu=native' : '-march=native', '-flto', '-fomit-frame-pointer', '-ffp-contract=off',
  '-DWASM_RT_MEMCHECK_GUARD_PAGES', '-DWASM_RT_USE_MMAP=1',
  '-DWASM_RT_NONCONFORMING_UNCHECKED_STACK_EXHAUSTION=1',
]
// w2c2 (turbolent/w2c2) — the SECOND wasm→C translator (audit-#12 step 2: a
// twin lane, same .wasm input, different translator+cc, so a native-lane
// number is corroborated by two independent codegens instead of resting on
// wasm2c alone). No package-manager formula exists (checked: no brew formula
// under this name); built from source into a sibling checkout, same
// committed-absolute-path convention as WABT_W2C_DIR (`cmake -B build &&
// cmake --build build` — no sudo, ~15s, single static binary at
// w2c2/build/w2c2). Structurally NARROWER than wasm2c: w2c2 implements only
// Core Wasm 1.0 + threads/bulk-memory/sign-ext/nontrapping-float — no SIMD
// proposal at all (confirmed empirically, not just from its feature list: it
// hard-fails "unsupported opcode unknown (0xFD)" on vectorized cases). It also
// rejects multi-value function results. These remain recorded build failures.
const W2C2_DIR = process.env.W2C2_DIR || '/Users/div/projects/w2c2/w2c2'
const W2C2_BIN = process.env.W2C2_BIN || join(W2C2_DIR, 'build', 'w2c2')
// Shared zig timing/print helper (the zig sibling of _lib/bench.h). zig 0.16
// forbids `@import` outside the root file's directory, so the .zig cases reach it
// as a named module via `--dep bench -Mbench=…` rather than a relative path.
const ZIG_LIB = join(LIB, 'bench.zig')
const zigModuleArgs = src => ['--dep', 'bench', `-Mroot=${src}`, `-Mbench=${ZIG_LIB}`]
// Shared MoonBit timing/checksum helper, compiled into each case's `src` package.
const MOONBIT_LIB = join(LIB, 'bench.mbt')
const BUN_BIN = process.env.BUN_BIN || 'bun'
const DENO_BIN = process.env.DENO_BIN || 'deno'
const SHERMES_BIN = process.env.SHERMES_BIN || 'shermes'
// scriptc (vercel-labs): TS/JS → native AOT (TypeScript-checker typing + LLVM,
// no embedded engine). npm: `npm i -g scriptc@0.4.14`.
const SCRIPTC_BIN = process.env.SCRIPTC_BIN || 'scriptc'
// JS engines shipped inside wasm, fenced references beside Javy: QuickJS-NG's
// WASI build (the release's qjs-wasi.wasm, a file), and the component builders
// componentize-qjs (QuickJS) and `jco componentize` (ComponentizeJS:
// StarlingMonkey, SpiderMonkey), whose components wasmtime runs.
const QJS_WASI = process.env.QJS_WASI || ''
const CQJS_BIN = process.env.CQJS_BIN || 'componentize-qjs'
const JCO_BIN = process.env.JCO_BIN || 'jco'
const WASMTIME_BIN = process.env.WASMTIME_BIN || 'wasmtime'
// js2wasm (loopdive/js2): JS → WasmGC AOT. npm: `@loopdive/js2`.
const JS2WASM_BIN = process.env.JS2WASM_BIN || 'js2wasm'
const TSLANG_BIN = process.env.TSLANG_BIN || 'tslang'
const PERRY_BIN = process.env.PERRY_BIN || 'perry'
// tsn (typenoon/tsn): a static TypeScript subset → native AOT, the Rust port of
// the TypeScript 7 checker in front, C or its own Forge backend behind. Its
// installer unpacks a release under ~/.tsn and puts the launcher in ~/.local/bin
// (`curl -fsSL https://tsn.build/install.sh | TSN_VERSION=v0.5.1 sh`).
const TSN_BIN = process.env.TSN_BIN || 'tsn'
// Tov (richiemcilroy/Tov): TypeScript-shaped language → C → native. Its
// installer (`curl -fsSL https://tov.sh/install.sh | sh`) builds from a git
// checkout at TOV_DIR (default ~/.tov/src); `tov version` alone names no commit.
const TOV_BIN = process.env.TOV_BIN || 'tov'
const TOV_DIR = process.env.TOV_DIR || join(homedir(), '.tov/src')
// Goose (aardappel/goose): a systems language with no heap, compiled to one C
// file that `goose build` hands to the C compiler it finds. The release archive
// unpacks to goose-<tag>-<platform>/ (https://github.com/aardappel/goose/releases).
const GOOSE_BIN = process.env.GOOSE_BIN || 'goose'
// Bend 2 (bendlang/bend): a typed, pure, affine language with proofs that
// `bend <file> -o <bin>` compiles to one C file and builds with clang. The
// release archive unpacks to bend/bin/bend (https://github.com/bendlang/bend/releases).
const BEND_BIN = process.env.BEND_BIN || 'bend'
// nish (amritk/nish): a static subset of TypeScript compiled to LLVM IR, linked by
// clang (NISH_BIN, _lib/nish.js). Its `--link` finds scripts/build.sh and runtime/
// from the directory it was invoked by: the lanes call it by its resolved path,
// never by a bare name.
// Blood (anomalyco/blood): a systems language with ownership and effects, compiled to
// LLVM IR that clang builds (BLOOD_BIN, _lib/blood.js). The release archive unpacks to
// blood beside its std-store/ (https://github.com/anomalyco/blood/releases).
// BloodJS (bona-sh/bloodjs): a JavaScript interpreter, and `--aot`, a compiler of numeric
// modules to Blood source that Blood builds (BLOODJS_BIN, _lib/bloodjs.js).
// FTLC (rysana-os/ftlc): a C compiler with its own code generators, one executable for
// this machine and one for WebAssembly (FTLC_BIN, FTLC_WASM_BIN, _lib/ftlc.js).
const GRAALJS_BIN = process.env.GRAALJS_BIN || 'graaljs'
const SPIDERMONKEY_BIN = process.env.SPIDERMONKEY_BIN || ''
const JSC_BIN = process.env.JSC_BIN || ''
// Porffor: the release binary its installer puts under ~/.local/bin
// (`curl -fsSL https://porffor.dev/install.sh | sh`, the install the author
// asks for; CI pins alpha 25, test/_porffor-floor.js), else a git checkout of the
// same line, else PATH; npm's 0.61.x is the frozen pre-rewrite engine. Same
// committed-absolute-path pattern as WABT_W2C_DIR; override via PORF_BIN.
const PORF_RELEASE = join(process.env.PORFFOR_INSTALL || join(homedir(), '.local/bin'), 'porf')
const PORF_GIT = '/Users/div/projects/porffor/porf'
const PORF_BIN = process.env.PORF_BIN || (existsSync(PORF_RELEASE) ? PORF_RELEASE : existsSync(PORF_GIT) ? PORF_GIT : 'porf')
// Porffor's 2026 rewrite (git main) replaced the CLI: no `run` subcommand,
// no --allocator-chunks (the new allocator sizes itself). Probe the version once and pick
// the invocation shape, so both the npm release (0.61.x) and a git checkout work.
// The rewrite stamps itself "pre-alpha N" and, since 2026-08, "alpha N" — the
// npm 0.61.x line prints a bare version number, so (pre-)alpha is the discriminator.
let _porfNew = null
const porfIsNew = () => {
  if (_porfNew === null) _porfNew = /\b(pre-)?alpha\b/.test(versionText(PORF_BIN))
  return _porfNew
}

mkdirSync(BUILD, { recursive: true })

const CASE_NAMES = {
  'stdlib-special': 'stdlib special functions',
  'stdlib-dists': 'stdlib distributions',
  'stdlib-exp': 'stdlib exp', 'stdlib-gamma': 'stdlib gamma', 'stdlib-erf': 'stdlib erf', 'stdlib-pow': 'stdlib pow', 'stdlib-ddot': 'stdlib ddot',
  biquad: 'biquad filter cascade',
  sosfilter: 'SOS cascade, library idiom',
  movavg: 'moving average, library idiom',
  upfirdn: 'rational resampler, library idiom',
  pcmconvert: 'PCM format conversion',
  'decode-wav': '@audio/decode-wav, 16-bit stereo', 'decode-qoa': '@audio/decode-qoa', 'decode-tta': '@audio/decode-tta, 16-bit stereo',
  'decode-alac': 'ALAC decoder of @audio/decode-aac, 16-bit stereo', 'decode-dsd': '@audio/decode-dsd, DSD64 to 88.2 kHz',
  munsell: 'xyY to Munsell, library kernel',
  hsl: 'rgb to HSL, library kernel', hwb: 'rgb to HWB, library kernel', jzazbz: 'rgb to Jzazbz, library kernel',
  jzczhz: 'rgb to JzCzhz, library kernel', cam16: 'rgb to CAM16, library kernel', hct: 'rgb to HCT, library kernel',
  a98rgb: 'rgb to Adobe RGB, library kernel', ipt: 'rgb to IPT, library kernel',
  mat4: 'mat4 multiply',
  poly: 'polymorphic reduce',
  bitwise: 'bitwise mix',
  tokenizer: 'tokenizer scan',
  callback: 'callback map',
  aos: 'AoS to SoA',
  entity: 'in-place entity field updates',
  mandelbrot: 'mandelbrot escape',
  json: 'JSON parse+walk (single literal source)',
  stringify: 'JSON.stringify of nested records (NDJSON + pretty)',
  jsontransform: 'JSON parse, reshape, stringify (API round trip)',
  jsonroundtrip: 'JSON.parse + JSON.stringify of a 1 MB document',
  sort: 'in-place heapsort',
  crc32: 'CRC-32 table hash',
  matmul: 'matrix multiply (A·Bᵀ)',
  heat: '2-D heat diffusion (5-point stencil)',
  conv2d: 'int8 conv2d layer (NN inference)',
  qoi: 'QOI image codec (encode + decode)',
  hash: 'MurmurHash3 (x86 32-bit)',
  lz: 'LZSS compress + inflate',
  base64: 'Base64 encode + decode',
  wav: 'WAV PCM-16 encode',
  raytrace: 'sphere ray tracer (closest-hit + Lambert)',
  noise: 'Perlin fBm noise field',
  radixsort: 'LSD radix sort (u32 keys)',
  levenshtein: 'Levenshtein edit-distance DP',
  nqueens: 'N-Queens bitmask backtracking',
  dict: 'open-addressing hash table',
  sieve: 'Sieve of Eratosthenes',
  vm: 'bytecode interpreter dispatch',
  spmv: 'sparse matrix×vector (CSR)',
  dispatch: 'function-table dispatch',
  shapes: 'polymorphic shape scan',
  strbuild: 'per-record string formatting',
  wordcount: 'word-frequency map (string keys)',
  mapstr: 'request-log sessions (string-keyed Map)',
  mapint: 'sparse-id graph search (integer-keyed Map)',
  mapobj: 'module-graph plan + deep copy (object-keyed Map)',
  setops: 'near-duplicate documents (Set algebra)',
  immutable: 'immutable-update particle step',
  arraynumeric: 'numeric array push + in-place increments',
  arraydowngrade: 'numeric array downgraded by an object and a string',
  stackvm: 'stack VM over plain arrays',
  alloc: 'short-lived record batches',
  quicksort: 'iterative quicksort of a plain array',
  csvparse: 'CSV scan by charCodeAt',
  nbodyaos: 'n-body over an array of records',
  closures: 'closure calls through arrays',
  mapfilter: 'array methods over records',
  strfind: 'substring search and slices',
  spectral: 'spectral norm, entries computed by a call',
  treesum: 'recursive sums over a tree of class nodes',
  async: 'async request handlers (await + Promise.all)',
  colorconv: 'sRGB → Oklab batch',
  colorlch: 'sRGB → OkLCh (fused)',
  colorlog: 'ARRI LogC4 → XYZ',
  colorpq: 'sRGB → JzAzBz (PQ)',
  watr: 'watr WAT compiler',
  jessie: 'jessie parser',
  jz: 'jz JS compiler (self-compile)',
  webaudio: 'Web Audio graph render (web-audio-api engine)',
  polytri: 'polygon triangulation + decomposition (pmndrs/math)',
  worley: 'Worley noise field (pmndrs/math)',
  fabrik: 'FABRIK inverse kinematics (pmndrs/math)',
  quatmul: 'quaternion product + inverse (pmndrs/math)',
  threescene: 'scene graph matrix update (three.js)',
  threeanim: 'animation slerp of bone rotations (three.js)',
  threecull: 'frustum culling + raycast (three.js)',
  threegeom: 'buffer geometry transform, bounds, normals (three.js)',
}

const HOST_STUB = join(BENCH_DIR, '_lib', 'host-stub.js')
// The bench page plays every case but the self-compile (NO_WEB, assets/headline.js):
// bench/web/ holds each one's wasm and, for a case with a module graph (WEB_BUNDLED),
// its JavaScript bundled to one module (emitWebWasm).
// Non-jz cases get the 1-page wasm default — plenty for a bench kernel's own
// data. The `jz` CASE (self-compile: jz compiling itself) is its own path
// entirely — see compileJzSelfIsolated / bench/_lib/compile-jz-self.mjs below,
// which sets its own (much larger) memory and never calls this.
const caseMemory = () => ({})
// Cases whose module catches — jz lowers try/catch to standardized wasm EH
// (try_table + a tag section). V8/JSC run it; wasmtime 25's loader rejects the
// tag section, and w2c2 translates no EH. Gate those targets to a skip: a
// missing toolchain capability, not a case failure. Probe wasmtime's feature
// list (`-W help`) so a wasmtime upgrade re-enables the row by itself. wasm2c
// translates try_table and the tag (scripts/native/compile.mjs passes
// --enable-exceptions to a WABT that takes it, 1.0.42 enables it by default,
// and links wasm-rt-exceptions-impl.c), so jz-w2c runs these cases; it leaves
// out only jz, whose graph the CLI shell-out cannot build (no node_modules
// resolution for self.js's bare `watr` imports). A module that throws and never
// catches carries the tag too (a98rgb, cam16, hct, hsl, hwb, ipt, jzazbz,
// jzczhz, munsell and worley's in 2026-10): such a row fails, not skips, on a
// wasmtime or w2c2 without EH. webaudio catches in its render loop
// (OfflineAudioContext `_continueRendering`): wasmtime 25 rejected it with
// "exceptions proposal not enabled". async catches in its handlers, and the
// promise runtime's `then` reactions catch what a callback throws.
const NEEDS_EH = new Set(['jessie', 'jz', 'watr', 'webaudio', 'async'])
// The cases no standalone (`--host wasi`) build holds, each lane's row a skip and no failure: jz's own
// graph, which the CLI shell-out runs out of heap building (bench/results-ci.json of 2026-11-30), and
// stdlib-dists, whose bundled library needs a global object: where the host has none it builds, since
// `typeof globalThis` answers 'undefined' there, and throws the library's own "unexpected error.
// Unable to resolve global object." at start.
const NO_STANDALONE = new Set(['jz', 'stdlib-dists'])
const wasmtimeHasEH = (() => {
  let v
  return () => v ??= /\bexceptions\b/.test(spawnSync(WASMTIME_BIN, ['run', '-W', 'help'], { encoding: 'utf8' }).stdout || '')
})()
// optimize `exceptions: false` (src/compile/index.js pruneUnusedThrowRuntime): an
// opt-in build variant for jz-w2c2 (and jz-w2c, before it took wasm2c's EH) that lowers every surviving internal
// `throw` to `unreachable` even when source has a bare `throw` with no
// reachable `try`/`catch` — the common shape that otherwise keeps NEEDS_EH's
// cases pinned to a live-but-unreachable exceptions tag. It is a strict
// generalization of the ALWAYS-ON no-user-throws trap lowering, gated by the
// SAME hasCatch() IR scan (src/compile/index.js): it unconditionally refuses
// to fire the instant a real `try_table`/`catch`/`catch_all` is reachable
// ANYWHERE (including a bare `try { } finally { }` with no catch clause at
// all — jz's own finally-cleanup codegen still needs one internally), so it
// can never silently turn a genuinely-caught throw into a trap; worst case it
// simply no-ops, same as today.
//
// Verified per NEEDS_EH case (bench task, live measurement — not derived from
// source alone, since a case can be catch-clause-free in JS yet still need
// the tag via a try/finally, as jessie does):
//   watr   — UNSAFE since the iterator runtime's for-of pull catches to close
//            the iterator (`jz_iter$__it_pull` under a `try_table (catch
//            $__jz_err)`): watr 5.11's graph has no `try` of its own, yet its
//            for-of loops keep 63 try_tables under the flag (2026-10: wasm2c without EH,
//            "invalid section code: 13" on every reference run). Gated until
//            that close lowers without a catch.
//   jessie — UNSAFE, stays gated. subscript's switch-statement PARSE feature
//            (feature/switch.js, reachable from `parse`) wraps its body in a
//            bare `try { … } finally { inSwitch-- }` (zero `catch` clauses —
//            invisible to a source grep for "catch") to keep the `inSwitch`
//            depth counter consistent across a parse-error unwind. jz's own
//            `finally` codegen needs an internal try_table/catch(-rethrow) to
//            run that cleanup on the exceptional path, so hasCatch() correctly
//            refuses to prune it — confirmed live (JZ_DEBUG_EH probe on
//            src/compile/index.js during development). A genuine EH-to-branch
//            lowering (Emscripten-style setjmp/longjmp, or a result-code ABI
//            threaded through every call in a try) would be needed to cover
//            this case; that is a real compilation strategy, scoped here as a
//            design note, NOT implemented (bench/README documents the scope).
//   jz     — UNSAFE, stays gated, for two independent reasons: (1) the
//            self-compiled compiler's OWN source has genuine try/catch used as
//            live fallback logic in its hot path (src/kind.js's
//            `try { JSON.parse(src) } catch { return null }`, plus
//            src/compile/{narrow,emit,flow-types,analyze}.js and
//            src/prepare/pre-eval.js) — hasCatch() correctly refuses to touch
//            it, and unlike jessie's dead-on-this-corpus try/finally, these
//            are exercised by ordinary (non-error) compiler control flow on
//            *some* inputs, just not the 3 fixed bench programs (V8 Inspector
//            exception-pause probe: 0 throws across all 3 on the real bench
//            path — but that is corpus-specific, not a structural guarantee,
//            so it is not trusted as a green light here); (2) independently,
//            jz-w2c's plain-CLI shell-out (compileJzW2c, below) cannot even
//            reach codegen for this case today — it needs bare-specifier resolution for
//            self.js's bare `watr`/`watr/print` imports, and even then hits an
//            unrelated `--host wasi` incompatibility (a `WebAssembly.*`
//            reference inside the self-compile graph needs an env import `js`
//            host provides). That gap is the same one Part 3 of this task
//            documents for the `jz`×`jz` row; revisit both together.
const EH_ABORT_VARIANT = new Set()

const has = cmd => cmd.includes('/') ? existsSync(cmd) : spawnSync('which', [cmd], { stdio: 'ignore' }).status === 0
const versionText = cmd => {
  try {
    const r = spawnSync(cmd, ['--version'], { encoding: 'utf8' })
    return `${r.stdout || ''}${r.stderr || ''}`
  } catch {
    return ''
  }
}
const whichPath = cmd => realpathSync(cmd.includes('/') ? cmd : execFileSync('which', [cmd], { encoding: 'utf8' }).trim())
// The version of npm package `pkg` installed beside the CLI `cmd` (its
// node_modules or an enclosing one): componentize-qjs prints none, and jco's
// own number does not name the ComponentizeJS engine it builds with.
const npmVersion = (cmd, pkg) => {
  try {
    let dir = whichPath(cmd)
    while (dir !== dirname(dir)) {
      dir = dirname(dir)
      const p = join(dir, dir.endsWith('/node_modules') ? '' : 'node_modules', pkg, 'package.json')
      if (existsSync(p)) return JSON.parse(readFileSync(p, 'utf8')).version
    }
  } catch {}
  return null
}
// Porffor identity for evidence metadata and the prep cache. A release binary
// names its commit in its version text (`alpha 19 (0c135ce 2026-10-21)`), which
// identifies the artifact. Alpha 3's checkout `porf --version` still prints
// alpha 1, so clean checkouts use git HEAD. Dirty checkouts, and a PATH entry
// with no commit in its version, are labeled and bypass persistent caching.
let _porfIdentity
let _porfCheckoutDirty = false
const porfIdentity = () => {
  if (_porfIdentity !== undefined) return _porfIdentity
  const version = versionText(PORF_BIN).trim().split('\n')[0] || null
  if (version && PORF_BIN === PORF_RELEASE && /\([0-9a-f]{7,} \d{4}-\d{2}-\d{2}\)/.test(version)) return (_porfIdentity = version)
  if (!version || !PORF_BIN.includes('/')) {
    // Version text alone is not an artifact identity. A PATH entry can change
    // between runs without changing that string, so never reuse its binary.
    _porfCheckoutDirty = true
    return (_porfIdentity = version)
  }
  try {
    const git = args => execFileSync('git', ['-C', dirname(PORF_BIN), ...args],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
    const head = git(['rev-parse', '--short', 'HEAD'])
    _porfCheckoutDirty = !!git(['status', '--porcelain'])
    let tag = null
    try { tag = git(['describe', '--tags', '--exact-match', 'HEAD']) } catch { tag = null }
    const release = tag ? tag.replaceAll('-', ' ') : version
    return (_porfIdentity = `${release} [git ${head}${_porfCheckoutDirty ? ' dirty' : ''}${tag && version !== release ? `; cli ${version}` : ''}]`)
  } catch {
    // A path-backed compiler with no readable Git identity can change without
    // changing its version text. Rebuild instead of trusting a persistent stamp.
    _porfCheckoutDirty = true
    return (_porfIdentity = version)
  }
}
// Tov identity: its version text plus the installer checkout's commit, the
// only thing that tells one day's 0.0.1 from the next.
const tovIdentity = () => {
  const version = versionText(TOV_BIN).trim().split('\n')[0] || null
  try {
    const head = execFileSync('git', ['-C', TOV_DIR, 'log', '-1', '--format=%h %cs'],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
    return `${version} [git ${head}]`
  } catch { return version }
}
// Goose identity: `goose version` names the release and its runtime's hash from
// v2026.4 (`goose v2026.4 (runtime <hash>)`); before, only the hash (`goose runtime
// <hash>`), so the release tag comes from the directory the archive unpacks to. The
// C compiler is the one `goose toolchain` reports, which compiles every build.
let _gooseIdentity
const gooseIdentity = () => _gooseIdentity ??= (() => {
  const out = args => spawnSync(GOOSE_BIN, args, { encoding: 'utf8', env: gooseEnv }).stdout || ''
  const version = out(['version']).trim().split('\n')[0]
  if (!version) return null
  const cc = out(['toolchain']).match(/C compiler:\s*([^,\n]+)/)?.[1].trim()
  if (/^goose v/.test(version)) return [version, cc && `C compiler ${cc}`].filter(Boolean).join(', ')
  const runtime = version.replace(/^goose /, '')
  let release = null
  try { release = basename(dirname(whichPath(GOOSE_BIN))).match(/^goose-(v[^-]+)-/)?.[1] ?? null } catch {}
  return [release && `goose ${release}`, runtime, cc && `C compiler ${cc}`].filter(Boolean).join(', ')
})()
// Bend identity: `bend version` names the release. Its build hands the emitted C
// to the first clang 14 or newer among $CC, clang and the newest clang-N on PATH
// (cc_find in its compiler), so the run records that compiler by the same rule.
let _bendIdentity
const bendIdentity = () => _bendIdentity ??= (() => {
  const version = spawnSync(BEND_BIN, ['version'], { encoding: 'utf8' }).stdout?.trim().split('\n')[0]
  if (!version) return null
  const listed = dir => { try { return readdirSync(dir) } catch { return [] } }
  const numbered = [...new Set((process.env.PATH || '').split(delimiter).flatMap(listed).filter(f => /^clang-\d+$/.test(f)))]
    .sort((a, b) => b.slice(6) - a.slice(6))
  const cc = [...new Set([process.env.CC, 'clang', ...numbered].filter(Boolean))]
    .map(c => spawnSync(c, ['--version'], { encoding: 'utf8', env: sdkEnv }).stdout?.match(/^(Apple )?(?:\w+ )?clang version (\d+)[^\s]*/m))
    .find(m => m && +m[2] >= 14)
  return [version, cc && `C compiler ${cc[1] || ''}clang ${cc[0].split(' ').pop()}`].filter(Boolean).join(', ')
})()
// tsn identity: `tsn --version` names the release. Its release build hands the C
// it emits to $CC, else clang, on macOS and to gcc on Linux (c_compiler in its
// driver), so the run records that compiler by the same rule.
let _tsnIdentity
const tsnIdentity = () => _tsnIdentity ??= (() => {
  const version = versionText(TSN_BIN).trim().split('\n')[0]
  if (!version) return null
  const cc = process.platform === 'darwin' ? process.env.CC?.trim() || 'clang' : 'gcc'
  const ccVersion = spawnSync(cc, ['--version'], { encoding: 'utf8', env: sdkEnv }).stdout?.trim().split('\n')[0]
  return [version, ccVersion && `C compiler ${ccVersion}`].filter(Boolean).join(', ')
})()
// nish identity: `nish --version` names the release. Its `--link` hands the IR and
// its runtime's C to $CC, else clang (scripts/build.sh), so the run records that
// compiler by the same rule.
let _nishIdentity
const nishIdentity = () => _nishIdentity ??= (() => {
  const version = spawnSync(whichPath(NISH_BIN), ['--version'], { encoding: 'utf8', env: nishEnv }).stdout?.trim().split('\n')[0]
  if (!version) return null
  const ccVersion = spawnSync(process.env.CC?.trim() || 'clang', ['--version'], { encoding: 'utf8', env: sdkEnv }).stdout?.trim().split('\n')[0]
  return [version, ccVersion && `C compiler ${ccVersion}`].filter(Boolean).join(', ')
})()
// nish's wasm build links its runtime against wasi-libc with the wasm-ld clang names
// (scripts/build.sh): the sysroot it finds and that linker join the native identity.
// wasi-sdk's sysroot names its release only in its directory's name.
let _nishWasmIdentity
const nishWasmIdentity = () => _nishWasmIdentity ??= (() => {
  const native = nishIdentity(), sysroot = wasiSysroot(), ld = wasmLd()
  if (!native || !sysroot || !ld) return null
  const ldVersion = spawnSync(ld, ['--version'], { encoding: 'utf8' }).stdout?.trim().split('\n')[0]
  return [native, ldVersion && `wasm-ld ${ldVersion}`, `WASI sysroot ${basename(realpathSync(sysroot))}`].filter(Boolean).join(', ')
})()
// Blood identity: `blood --version` names the release, its commit and its standard
// library; the lanes name the clang that builds its IR (_lib/blood.js), and the wasm
// lane the wasm-ld.
let _bloodIdentity, _bloodWasmIdentity
const bloodIdentity = () => _bloodIdentity ??= (() => {
  const version = spawnSync(BLOOD_BIN, ['--version'], { encoding: 'utf8', env: bloodEnv() }).stdout?.trim().split('\n')[0]
  const cc = bloodCc()
  if (!version || !cc) return null
  const ccVersion = spawnSync(cc, ['--version'], { encoding: 'utf8', env: sdkEnv }).stdout?.trim().split('\n')[0]
  return [version, ccVersion && `C compiler ${ccVersion}`].filter(Boolean).join(', ')
})()
const bloodWasmIdentity = () => _bloodWasmIdentity ??= (() => {
  const native = bloodIdentity(), ld = bloodWasmLd()
  if (!native || !ld) return null
  const ldVersion = spawnSync(ld, ['--version'], { encoding: 'utf8' }).stdout?.trim().split('\n')[0]
  return [native, ldVersion && `wasm-ld ${ldVersion}`].filter(Boolean).join(', ')
})()
// BloodJS's ahead-of-time lanes: `bloodjs` (_lib/bloodjs.js) and the Blood that builds
// what it writes.
const bothIdentities = (a, b) => a && b && `${a}, ${b}`
const bloodjsAotIdentity = () => bothIdentities(bloodjsIdentity(), bloodIdentity())
const bloodjsAotWasmIdentity = () => bothIdentities(bloodjsIdentity(), bloodWasmIdentity())
// FTLC names its release and the target its code is for.
const ftlcIdentity = () => toolIdentity(FTLC_BIN, '--version')
const ftlcWasmIdentity = () => toolIdentity(FTLC_WASM_BIN, '--version')
// The compilers behind the rust, zig, go and tinygo lanes and their wasm twins
// (c-wasm is `zig cc`, the clang that zig release bundles; `zig cc --version`
// would name it and leaves an empty a.o where it runs): what each says it is,
// recorded in the evidence and in the prep stamp, so a toolchain upgrade
// rebuilds its lanes.
const _toolIdentity = new Map()
const toolIdentity = (cmd, ...args) => {
  const key = [cmd, ...args].join(' ')
  if (!_toolIdentity.has(key)) {
    let out = null
    try { out = has(cmd) ? spawnSync(cmd, args, { encoding: 'utf8' }).stdout?.trim().split('\n')[0] || null : null } catch {}
    _toolIdentity.set(key, out)
  }
  return _toolIdentity.get(key)
}
const rustIdentity = () => toolIdentity('rustc', '--version')
const zigIdentity = () => toolIdentity('zig', 'version')
const goIdentity = () => toolIdentity('go', 'version')
const tinygoIdentity = () => toolIdentity('tinygo', 'version')
const canRun = cmd => {
  try { return spawnSync(cmd, ['--help'], { stdio: 'ignore' }).status === 0 }
  catch { return false }
}
const firstAvailable = cmds => cmds.find(cmd => has(cmd)) || ''
const spiderMonkeyBin = () => {
  if (SPIDERMONKEY_BIN) return SPIDERMONKEY_BIN
  return firstAvailable(['spidermonkey', 'sm', 'js128', 'js115', 'js102', 'js'])
}
const graalJsBin = () => {
  if (has(GRAALJS_BIN)) return GRAALJS_BIN
  if (has('js') && /graal/i.test(versionText('js'))) return 'js'
  return ''
}
// Safari's engine: the standalone `jsc` shell (same JavaScriptCore as WebKit/Safari).
// Installed via `jsvu --engines=javascriptcore` (→ ~/.jsvu/bin/jsc); set JSC_BIN to override.
const jscBin = () => JSC_BIN || firstAvailable(['jsc', join(process.env.HOME || '', '.jsvu/bin/jsc')])
// The WebKit build of a jsvu JavaScriptCore (the jsc shell prints none): a pinned
// install is named for it (`jsvu javascriptcore@<build>` → jsc-<build>, as CI
// installs it), the latest is recorded in jsvu's status file.
const jscBuild = () => {
  const bin = jscBin()
  try { if (!bin || !whichPath(bin).includes('/.jsvu/')) return null } catch { return null }
  const pinned = basename(bin).match(/^jsc-(\d+)$/)?.[1]
  if (pinned) return pinned
  try { return JSON.parse(readFileSync(join(homedir(), '.jsvu', 'status.json'), 'utf8')).javascriptcore ?? null } catch { return null }
}
const build = (...p) => join(BUILD, ...p)
const caseBuild = c => build(c.id)

const discoverCases = () => readdirSync(CASES_DIR, { withFileTypes: true })
  .filter(d => d.isDirectory() && !d.name.startsWith('_') && existsSync(join(CASES_DIR, d.name, `${d.name}.js`)))
  .map(d => {
    const dir = join(CASES_DIR, d.name)
    return {
      id: d.name,
      name: CASE_NAMES[d.name] || d.name,
      dir,
      js: join(dir, `${d.name}.js`),
      c: existsSync(join(dir, `${d.name}.c`)) ? join(dir, `${d.name}.c`) : null,
      rs: existsSync(join(dir, `${d.name}.rs`)) ? join(dir, `${d.name}.rs`) : null,
      go: existsSync(join(dir, `${d.name}.go`)) ? join(dir, `${d.name}.go`) : null,
      zig: existsSync(join(dir, `${d.name}.zig`)) ? join(dir, `${d.name}.zig`) : null,
      mbt: existsSync(join(dir, `${d.name}.mbt`)) ? join(dir, `${d.name}.mbt`) : null,
      as: existsSync(join(dir, `${d.name}.as.ts`)) ? join(dir, `${d.name}.as.ts`) : null,
      tov: existsSync(join(dir, `${d.name}.tov`)) ? join(dir, `${d.name}.tov`) : null,
      goose: existsSync(join(dir, `${d.name}.goose`)) ? join(dir, `${d.name}.goose`) : null,
      bend: existsSync(join(dir, `${d.name}.bend`)) ? join(dir, `${d.name}.bend`) : null,
      nish: existsSync(join(dir, `${d.name}.nish.ts`)) ? join(dir, `${d.name}.nish.ts`) : null,
      blood: existsSync(join(dir, `${d.name}.blood`)) ? join(dir, `${d.name}.blood`) : null,
      npy: existsSync(join(dir, `${d.name}.npy.py`)) ? join(dir, `${d.name}.npy.py`) : null,
      wat: existsSync(join(dir, `${d.name}.wat`)) ? join(dir, `${d.name}.wat`) : null,
      watRun: existsSync(join(dir, 'run-wat.mjs')) ? join(dir, 'run-wat.mjs') : null,
      flat: existsSync(join(dir, `${d.name}-flat.js`)) ? join(dir, `${d.name}-flat.js`) : null,
    }
  })
  .sort((a, b) => Object.keys(CASE_NAMES).indexOf(a.id) - Object.keys(CASE_NAMES).indexOf(b.id))

// One line a pass (_lib/passes.js): the last pass is the one counted, the first is kept
// beside it as `firstUs`, every pass's checksum is returned for the caller to hold, and
// `ruled` is the count the pass rule printed after its last pass (null where none ran).
const parseLine = stdout => {
  const lines = [...stdout.matchAll(/median_us=(\d+)\s+checksum=(-?\d+)\s+samples=(\d+)\s+stages=(\d+)\s+runs=(\d+)/g)]
  if (!lines.length) return null
  const m = lines.at(-1), ruled = [...stdout.matchAll(/^passes=(\d+)$/gm)].at(-1)
  return { medianUs: +m[1], checksum: (+m[2]) >>> 0, samples: +m[3], stages: +m[4], runs: +m[5],
    firstUs: +lines[0][1], passes: lines.length, checksums: lines.map(l => (+l[2]) >>> 0), ruled: ruled ? +ruled[1] : null }
}

// Peak memory per run: unbounded invocations are wrapped in /usr/bin/time
// (BSD `-l` on darwin reports maxrss in BYTES, GNU `-v` on linux in KB), parsed
// off stderr — the child's stdout metric line is untouched and the wrapper adds
// no measurable overhead (it just reads the child's rusage). The number is peak
// RSS of the WHOLE process — engine + module + marshaling — i.e. what running
// the case actually costs, the same footprint a deploy sees. No wrapper on the
// host (CI images without GNU time) → memKb stays null and the page shows no
// memory for those rows.
const TIME_ARGS = process.platform === 'darwin' ? ['-l'] : ['-v']
// Restricted hosts can expose time(1) but deny its resource queries. Probe
// the wrapper itself before letting its failure invalidate a correct program.
const TIME_BIN = existsSync('/usr/bin/time') && spawnSync('/usr/bin/time',
  [...TIME_ARGS, process.execPath, '-e', ''], { stdio: 'ignore' }).status === 0 ? '/usr/bin/time' : null
// Every run is bounded. A lane whose binary runs away (Porffor's native movavg
// ran past an hour) must cost one bounded failure, not the reference job's
// six hours. Under time(1), which forwards no signal, coreutils' timeout sits
// between time and the program and kills the program itself; spawnSync's own
// limit, a little later, is the backstop where no timeout(1) exists.
const RUN_LIMIT_S = Math.max(1, +(process.env.JZ_BENCH_RUN_LIMIT_S || 300))
const TIMEOUT_BIN = ['timeout', 'gtimeout'].find(t => spawnSync(t, ['1', process.execPath, '-e', ''], { stdio: 'ignore' }).status === 0) ?? null
// (without timeout(1) the backstop kills time(1), and a runaway program outlives it)
if (TIME_BIN && !TIMEOUT_BIN) console.warn(`[bench] no timeout(1): a run past ${RUN_LIMIT_S}s is reported failed but its process is left running (install coreutils)`)
const parseMaxRss = stderr => {
  let m = stderr.match(/(\d+)\s+maximum resident set size/)         // BSD (darwin): bytes
  if (m) return Math.round(+m[1] / 1024)
  m = stderr.match(/Maximum resident set size \(kbytes\): (\d+)/)   // GNU (linux): KB
  return m ? +m[1] : null
}
const positiveTiming = row => row?.medianUs > 0 && Number.isFinite(row.medianUs)

const runProc = (argv, opts = {}) => {
  // time(1) does not forward timeout signals. Kill bounded lanes directly,
  // even when the executable handles or ignores SIGTERM.
  const timed = TIME_BIN && !opts.timeout
  const limited = timed && TIMEOUT_BIN ? [TIMEOUT_BIN, '-s', 'KILL', String(RUN_LIMIT_S), ...argv] : argv
  const wrapped = timed ? [TIME_BIN, ...TIME_ARGS, ...limited] : argv
  const timeout = opts.timeout ?? (RUN_LIMIT_S + 30) * 1000
  const start = performance.now(), kills = oomKills()
  const r = spawnSync(wrapped[0], wrapped.slice(1), {
    cwd: BENCH_DIR,
    encoding: 'utf8',
    timeout, killSignal: 'SIGKILL',
    // a short pass repeats hundreds of times, one line each
    maxBuffer: 1 << 26,
    ...(opts.env && { env: opts.env }),
  })
  if (r.error?.code === 'ETIMEDOUT') return { error: `timeout after ${timeout}ms`, timedOut: true }
  // timeout(1) kills with SIGKILL: the program's status reads 137 through time(1).
  // So does a kill from outside, the kernel's OOM killer's: told apart by the clock.
  if (timed && TIMEOUT_BIN && r.status === 137) return (performance.now() - start) / 1000 >= RUN_LIMIT_S
    ? { error: `timeout after ${RUN_LIMIT_S}s`, timedOut: true }
    : { error: killedText((performance.now() - start) / 1000, kills) }
  if (r.signal === 'SIGKILL') return { error: killedText((performance.now() - start) / 1000, kills) }
  if (r.status !== 0) return { error: `exit ${r.status}: ${(r.stderr || r.stdout || r.signal || '').trim().slice(0, 240)}` }
  const parsed = parseLine(r.stdout)
  if (!parsed) return { error: `unparseable stdout: ${(r.stdout || r.stderr || '').trim().slice(0, 240)}` }
  parsed.memKb = timed && r.stderr ? parseMaxRss(r.stderr) : null
  return parsed
}

// Linux counts each process its OOM killer takes from a cgroup (cgroup v2
// memory.events `oom_kill`, the groups below included). A SIGKILL during which
// the bench's own group's count rose is out of memory, named with the group's
// limit if it has one; with no count to read (macOS, cgroup v1) it stays a question.
const MEM_CGROUP = (() => {
  try {
    const dir = join('/sys/fs/cgroup', readFileSync('/proc/self/cgroup', 'utf8').match(/^0::(\/\S*)$/m)[1])
    return existsSync(join(dir, 'memory.events')) ? dir : null
  } catch { return null }
})()
const oomKills = () => {
  try { return +readFileSync(join(MEM_CGROUP, 'memory.events'), 'utf8').match(/^oom_kill (\d+)$/m)[1] } catch { return null }
}
const killedText = (s, kills) => {
  if (kills == null) return `killed by SIGKILL after ${Math.round(s)}s, before any limit (out of memory?)`
  if (!(oomKills() > kills)) return `killed by SIGKILL after ${Math.round(s)}s, before any limit`
  let max = NaN
  try { max = +readFileSync(join(MEM_CGROUP, 'memory.max'), 'utf8') } catch {}
  return `out of memory: killed by the kernel after ${Math.round(s)}s${max > 0 ? ` at the ${(max / 2 ** 30).toFixed(1)} GiB limit` : ''}`
}
// A compiler of the case's own JavaScript scales with it: the self-compile case's
// bundle is 6.9 MB, twelve times the next largest. Bound such a build in time and
// end its whole process group, so the compiler's own children (cc, ld, LLVM) cannot
// outlive the limit as Node's timeout, which kills the direct child only, lets them.
// A kill is a failed row with its cause; the case's other lanes still run.
const BUILD_LIMIT_S = Math.max(1, +(process.env.JZ_BENCH_BUILD_LIMIT_S || 600))
const boundedBuild = (cmd, args, opts = {}, limitS = BUILD_LIMIT_S) => {
  const start = performance.now(), kills = oomKills()
  try {
    return TIMEOUT_BIN
      ? execFileSync(TIMEOUT_BIN, ['-s', 'KILL', String(limitS), cmd, ...args], { stdio: 'pipe', ...opts, timeout: (limitS + 30) * 1000, killSignal: 'SIGKILL' })
      : execFileSync(cmd, args, { stdio: 'pipe', ...opts, timeout: limitS * 1000, killSignal: 'SIGKILL' })
  } catch (e) {
    const s = (performance.now() - start) / 1000
    if (e.code === 'ETIMEDOUT') throw Error(`build exceeded ${limitS}s`)
    if (e.signal === 'SIGKILL' || e.status === 137) throw Error(s >= limitS ? `build exceeded ${limitS}s` : killedText(s, kills))
    // A compiler's own failure names the compiler: the wrapper's command line
    // (`timeout -s KILL 120 …`) reads like a time limit that was never reached.
    if (TIMEOUT_BIN) e.message = e.message.replace(`Command failed: ${TIMEOUT_BIN} -s KILL ${limitS} `, 'Command failed: ')
    throw e
  }
}

// In paired mode, each (target, case) builds ONCE — the warm round runs prep,
// counted rounds re-execute the built artifact only (rebuild churn between
// timed runs is exactly the machine-load asymmetry paired measurement exists
// to remove). Keyed set filled by tryRun, cleared per case by the paired loop.
const pairedBuilt = new Set()
let PAIRED_REUSE = false
// --paired's warm round, which records nothing: no memory reading
let PAIRED_WARM = false
// Persistent cross-run prep cache: a rival toolchain rebuild (rustc/zig/asc/go,
// seconds each) is pure waste when neither case source nor the shared harness has
// changed. Keyed on the max mtime of the case source, this file and bench/_lib,
// plus a target identity where needed, vs a per-(target,case) stamp written after
// successful prep. (The harness input matters: otherwise changing writeFlat or
// benchlib silently reuses an old binary.) jz* rows are NEVER cached (the compiler
// under development changes constantly; its compiles are cheap).
// JZ_BENCH_REBUILD=1 forces every prep.
const BENCH_HARNESS_MTIME = Math.max(
  statSync(fileURLToPath(import.meta.url)).mtimeMs,
  ...readdirSync(LIB).map(name => statSync(join(LIB, name))).filter(st => st.isFile()).map(st => st.mtimeMs),
)
const _srcMtimeMemo = new Map()
const maxSrcMtime = (c) => {
  let m = _srcMtimeMemo.get(c.id)
  if (m == null) {
    m = 0
    for (const f of readdirSync(c.dir)) {
      const st = statSync(join(c.dir, f))
      if (st.isFile() && st.mtimeMs > m) m = st.mtimeMs
    }
    _srcMtimeMemo.set(c.id, m)
  }
  return m
}
// Peak RSS stays what one pass of the case costs: time(1) reads a whole process, so a
// run of more than one pass takes it from a process of the first pass alone beside it
// (JZ_BENCH_PASSES=first, or the lane's `firstArgv`), each counted run its own: --paired
// keeps its cross-round median of each pair's mean, and its warm round measures none.
const firstPassOpts = o => ({ ...o, env: { ...process.env, JZ_BENCH_PASSES: 'first' } })
// The lanes whose pass is another call of the module's main, where a wasm lane's is a
// fresh instance.
const CALL_PASSES = new Set(['v8', 'deno', 'bun', 'jsc', 'spidermonkey', 'graaljs'])
// Whether a case's main answers otherwise on its next call (fabrik advances a step, five
// cases a seed), so that each call computes another workload: a property of the source,
// read off two calls under Node's interpreter (`--jitless`, where no tier can answer
// wrong), once a case and only where a lane's passes disagreed. On such a case a lane of
// CALL_PASSES runs its first pass alone, its row `settled: false`; anywhere else passes
// that disagree fail the lane, whatever its engine.
const statefulCases = new Map()
const carriesState = c => {
  if (!statefulCases.has(c.id)) {
    const r = passCheck(runProc([process.execPath, '--jitless', join(LIB, 'run-v8.mjs'), c.js],
      { env: { ...process.env, JZ_BENCH_PASSES: '2' } }), true)
    // (a check that failed answers neither way: the lane fails by that reason)
    statefulCases.set(c.id, r.error ? { error: r.error } : r.passes === 2 && r.checksums[0] !== r.checksums[1])
  }
  return statefulCases.get(c.id)
}
// The lanes a JavaScript or wasm engine runs, each by the pass rule, which prints its
// count after the last pass. The native binaries, Wasmtime's ahead-of-time code and
// CPython run one pass and print one line.
const RULE_LANES = new Set([...CALL_PASSES, 'jz', 'jz-exact', 'jz-base', 'as', 'wat', 'c-wasm', 'c-wasm-fast',
  'rust-wasm', 'go-wasm', 'zig-wasm', 'tinygo', 'nish-wasm', 'blood-wasm', 'ftlc-wasm', 'bloodjs-aot-wasm', 'moonbit', 'jawsm', 'javy', 'js2wasm', 'qjs-wasi'])
// A run by the rule printed as many results as its count; a run of one pass, one. A
// pass whose line went missing, or a process that ended before the rule did, fails
// here: one line alone would read as a first pass of FIRST_MS or more.
const passCheck = (r, rule) => r.error ? r
  : rule ? r.ruled === r.passes ? r : { error: r.ruled == null
    ? `the pass rule printed no count after ${r.passes} result${r.passes === 1 ? '' : 's'}: the process ended before the rule did`
    : `the pass rule ran ${r.ruled} passes, ${r.passes} printed a result` }
  : r.passes === 1 && (r.ruled ?? 1) === 1 ? r : { error: `a run of one pass printed ${r.passes} results` }
const tryRun = (id, c, prep, argv, opts = {}) => {
  try {
    mkdirSync(caseBuild(c), { recursive: true })
    const { cacheInputMtime = 0, firstArgv = argv, ...runOpts } = opts
    const key = `${id}:${c.id}`
    if (prep && !(PAIRED_REUSE && pairedBuilt.has(key))) {
      const stamp = join(caseBuild(c), `.prep-${id}`)
      const identity = { 'porf-native': porfIdentity, goose: gooseIdentity, bend: bendIdentity, nish: nishIdentity, 'nish-wasm': nishWasmIdentity,
        blood: bloodIdentity, 'blood-wasm': bloodWasmIdentity, 'bloodjs-aot': bloodjsAotIdentity, 'bloodjs-aot-wasm': bloodjsAotWasmIdentity,
        ftlc: ftlcIdentity, 'ftlc-wasm': ftlcWasmIdentity,
        rust: rustIdentity, 'rust-wasm': rustIdentity, zig: zigIdentity, 'zig-wasm': zigIdentity, 'c-wasm': zigIdentity, 'c-wasm-fast': zigIdentity,
        go: goIdentity, 'go-wasm': goIdentity, tinygo: tinygoIdentity }[id]?.() || ''
      const cacheable = !process.env.JZ_BENCH_REBUILD && !id.startsWith('jz') &&
        !['perry', 'scriptc', 'tslang', 'tsn', 'tov'].includes(id) &&
        !(id === 'porf-native' && _porfCheckoutDirty)
      const artifact = targets[id]?.bin?.(c)
      let fresh = false
      try {
        fresh = cacheable && existsSync(stamp) && (!artifact || existsSync(artifact)) &&
          statSync(stamp).mtimeMs > Math.max(maxSrcMtime(c), BENCH_HARNESS_MTIME, cacheInputMtime) &&
          readFileSync(stamp, 'utf8') === (identity || '')
      } catch { fresh = false }
      if (!fresh) {
        try {
          // A successful exit without output must not reuse an older artifact.
          rmSync(stamp, { force: true })
          if (artifact) rmSync(artifact, { force: true })
          prep()
          if (artifact && !existsSync(artifact)) throw new Error(`compiler did not produce ${artifact}`)
        } catch (e) { return { id, error: e.message, buildFailed: true } }
        if (cacheable) writeFileSync(stamp, identity || '')
      }
      pairedBuilt.add(key)
    }
    const failed = r => ({ id, error: r.error, ...(r.timedOut && { timedOut: true }) })
    const firstRun = () => passCheck(runProc(firstArgv, firstPassOpts(runOpts)), false)
    const calls = CALL_PASSES.has(id), unsettled = () => calls && statefulCases.get(c.id) === true
    let parsed = unsettled() ? firstRun() : passCheck(runProc(argv, runOpts), RULE_LANES.has(id) && !FIRST_PASS_ONLY)
    if (parsed.error) return failed(parsed)
    // every pass answers what the first answered, unless a call of main computes another workload
    if (parsed.checksums.some(cs => cs !== parsed.checksums[0])) {
      // (a short pass repeats hundreds of times: the first three checksums name it)
      const all = [...new Set(parsed.checksums)]
      const seen = all.slice(0, 3).join(', ') + (all.length > 3 ? ` and ${all.length - 3} more` : '')
      if (!calls) return { id, error: `pass checksums differ: ${seen}` }
      const state = carriesState(c)
      if (state !== true) return { id, error: `pass checksums differ: ${seen}, ${state ? `and two calls of the source's main under Node's interpreter failed: ${state.error}` : `where two calls of the source's main answer alike under Node's interpreter`}` }
      // (stderr: a `[run]` line is open on stdout)
      console.warn(`[passes] ${key}: main answers ${seen} on successive calls, as its source does under Node's interpreter; the lane runs its first pass alone`)
      parsed = firstRun()
      if (parsed.error) return failed(parsed)
    }
    if (parsed.passes > 1 && parsed.memKb != null) {
      const once = PAIRED_WARM ? null : firstRun()
      parsed.memKb = once && !once.error && once.checksum === parsed.checksum ? once.memKb : null
      if (once && parsed.memKb == null) console.warn(`[bench] ${key} memory unmeasured: the first pass alone ${once.error ?? `answered cs=${once.checksum}`}`)
    }
    const { ruled, ...row } = parsed
    return { id, ...row, ...(unsettled() && { settled: false }) }
  } catch (e) {
    return { id, error: e.message }
  }
}

const wasmPath = c => join(caseBuild(c), `${c.id}.wasm`)
const jzHostWasmPath = c => join(caseBuild(c), `${c.id}-host.wasm`)
// Size column reads a dedicated -Os build: the `jz` row reports its SMALLEST
// wasm (the size-tier compile) alongside its FASTEST time (the speed-tier host
// build that `run` measures) — each axis shows jz's best profile, mirroring how
// a real deployment picks -Os for footprint-critical and speed for hot paths.
const jzSizeWasmPath = c => join(caseBuild(c), `${c.id}-size.wasm`)
// The exact lane's build: the speed build at JavaScript's float results (LANE_FLAGS['jz-exact']).
const jzExactWasmPath = c => join(caseBuild(c), `${c.id}-exact.wasm`)
// What a jz lane's case throws (bench/_lib/why-jz.mjs): one line, null where the diagnosis itself fails.
const whyJz = (c, tid) => {
  const r = spawnSync(process.execPath, [join(LIB, 'why-jz.mjs'), c.id, c.js, JSON.stringify(LANE_FLAGS[tid])], { encoding: 'utf8', timeout: 120000 })
  return (r.stdout || '').trim().split('\n').pop() || null
}
const jzBaseWasmPath = c => join(caseBuild(c), `${c.id}-base-host.wasm`)
const jzBaseSizeWasmPath = c => join(caseBuild(c), `${c.id}-base-size.wasm`)
const flatPath = c => join(caseBuild(c), `${c.id}-flat.js`)
const settleFlatPath = c => join(caseBuild(c), `${c.id}-settle-flat.js`)
const porfFlatPath = c => join(caseBuild(c), `${c.id}-porf-flat.js`)
const nativeFlatPath = c => join(caseBuild(c), `${c.id}-native-flat.js`)
const componentFlatPath = c => join(caseBuild(c), `${c.id}-component-flat.js`)
const perryBinPath = c => join(caseBuild(c), `${c.id}-perry`)
const shermesBinPath = c => join(caseBuild(c), `${c.id}-shermes`)
const porfNatPath = c => join(caseBuild(c), `${c.id}-porfnat`)
// The Hermes libraries a shermes executable loads, resolved as its loader does:
// ldd's paths on Linux; on macOS its @rpath names against its LC_RPATH entries.
const hermesLibs = bin => {
  const out = args => execFileSync(process.platform === 'darwin' ? 'otool' : 'ldd', [...args, bin], { encoding: 'utf8' })
  if (process.platform !== 'darwin') return [...out([]).matchAll(/=>\s*(\S*hermes\S*)/g)].map(m => m[1])
  const rpaths = [...out(['-l']).matchAll(/cmd LC_RPATH\s+cmdsize \d+\s+path (\S+)/g)].map(m => m[1])
  return [...out(['-L']).matchAll(/@rpath\/(\S*hermes\S*)/g)].map(m => rpaths.map(r => join(r, m[1])).find(existsSync))
}
const scriptcBinPath = c => join(caseBuild(c), `${c.id}-scriptc`)
const tslangBinPath = c => join(caseBuild(c), `${c.id}-tslang`)
const tsnBinPath = c => join(caseBuild(c), `${c.id}-tsn`)
const tovBinPath = c => join(caseBuild(c), `${c.id}-tov`)
const gooseBinPath = c => join(caseBuild(c), `${c.id}-goose`)
const bendBinPath = c => join(caseBuild(c), `${c.id}-bend`)
const nishBinPath = c => join(caseBuild(c), `${c.id}-nish`)
const nishWasmPath = c => join(caseBuild(c), `${c.id}.nish.wasm`)
const bloodBinPath = c => join(caseBuild(c), `${c.id}-blood`)
const bloodWasmPath = c => join(caseBuild(c), `${c.id}.blood.wasm`)
const bloodjsAotBinPath = c => join(caseBuild(c), `${c.id}-bloodjs-aot`)
const bloodjsAotWasmPath = c => join(caseBuild(c), `${c.id}.bloodjs-aot.wasm`)
const ftlcBinPath = c => join(caseBuild(c), `${c.id}-ftlc`)
const ftlcWasmPath = c => join(caseBuild(c), `${c.id}.ftlc.wasm`)
const rustPath = c => join(caseBuild(c), `${c.id}-rust`)
const goPath = c => join(caseBuild(c), `${c.id}-go`)
const zigPath = c => join(caseBuild(c), `${c.id}-zig`)
const asWasmPath = c => join(caseBuild(c), `${c.id}.as.wasm`)
// AS size column reads its -Osize build (asc's own size tier), the fair mirror
// of jz's -Os size column — each compiler's smallest vs each compiler's fastest.
const asSizeWasmPath = c => join(caseBuild(c), `${c.id}.as.size.wasm`)
// Rival sources compiled to wasm32-wasi (run in node's V8 — same engine as jz):
const rustWasmPath = c => join(caseBuild(c), `${c.id}.rust.wasm`)
const goWasmPath = c => join(caseBuild(c), `${c.id}.go.wasm`)
const zigWasmPath = c => join(caseBuild(c), `${c.id}.zig.wasm`)
const cWasmPath = c => join(caseBuild(c), `${c.id}.c.wasm`)
const cWasmFastPath = c => join(caseBuild(c), `${c.id}.c-fast.wasm`)

const compileJz = c => {
  // `jz-wasmtime` / `jz-w2c` consume the wasm standalone — no JS host. Lower
  // `console.log` / `performance.now` to WASI Preview 1 so the module's
  // imports are all satisfiable by wasmtime / wasm-rt without per-target shims.
  // `-O3` (= the `speed` preset compileJzHost uses for the V8 target): without it the CLI
  // defaulted to level 2, silently under-compiling the standalone targets — no reduceUnroll /
  // rotateLoops / inlineFns / relaxedFloat / relaxedSimd. That cost up to 3.5× on Cranelift (dotprod 760→215µs,
  // hashjoin 11.8k→6.5k, lz 27k→15k), so the wasmtime/w2c rows under-represented jz vs every rival.
  //
  // This build KEEPS tail calls on — wasmtime/wasmer/deno all ship the proposal
  // (src/session.js TARGET_PROFILES.wasi: noTailCall false). jz-w2c/jz-w2c2 do
  // NOT read this wasm — see compileJzW2c below, which they use instead.
  if (OWN_GRAPH.has(c.id)) return writeFileSync(wasmPath(c), compileJzWasi(c, 'speed'))
  execFileSync('node', [join(ROOT, 'cli.js'), c.js, '--host', 'wasi', '-O3', '-o', wasmPath(c)], { cwd: BENCH_DIR, stdio: 'pipe' })
}

// wasm2c/w2c2 both lower `return_call` (opcode 0x12) incorrectly when combined
// with multi-value results — verified live (audit-#12): wasm2c hard-fails
// ("unexpected opcode: 0x12") on any case whose self/mutual-recursive calls get
// jz's tail-call rewrite (tcoTailRewrite, src/ir.js), e.g. nqueens. The
// TargetProfile 'native' (src/session.js) already names this exact defect and
// carries noTailCall — scripts/native/gen-watr-wasm.mjs uses '--host native' to
// get it. That full profile also flips envImports/wasiShims/commandEntry, which
// would break the `wasi_snapshot_preview1.*` import shape the native WASI shim
// (scripts/native/wasi.c) and w2c2Host below serve. Instead
// this reuses the wasi profile's WASI-lowered imports and adds ONLY the
// noTailCall policy via the documented additive `--no-tail-call` flag (index.js
// opts.noTailCall) — same shape as compileJz, ordinary `call` in tail position.
// A DIFFERENT wasm file than compileJz's: jz-wasmtime keeps tail calls (its
// consumer supports them fine), so the two lanes must not share one build.
//
// Filename is alnum-only ('nt' = no-tail-call, no separator): w2c2 derives its
// generated C identifier prefix from this basename (sans extension). Older
// w2c2 strips non-alnum outright; current w2c2 adds length prefixes and
// escapes, and its host reads the generated header to select the matching ABI.
// wasm2c gets a fixed module name instead (`-n jz`, scripts/native/compile.mjs).
// And relaxed SIMD off: WABT 1.0.39's wasm2c reads none of it, and 1.0.41's no f64x2.relaxed_min
// ("unexpected opcode: 0xfd 0x8f 0x2"), which a round's lane extremes take
// (src/optimize/relaxed-extremes.js).
const w2cWasmPath = c => join(caseBuild(c), `${c.id}nt.wasm`)
const compileJzW2c = c => {
  const optimize = { level: 'speed', tailCall: false, relaxedSimd: false, ...(EH_ABORT_VARIANT.has(c.id) ? { exceptions: false } : {}) }
  if (OWN_GRAPH.has(c.id)) return writeFileSync(w2cWasmPath(c), compileJzWasi(c, optimize))
  execFileSync('node', [join(ROOT, 'cli.js'), c.js, '--host', 'wasi', '-O', JSON.stringify(optimize), '-o', w2cWasmPath(c)], { cwd: BENCH_DIR, stdio: 'pipe' })
}


const compileJzHost = (c, path = jzHostWasmPath(c)) => {
  // All benches compile at level 'speed' — full watr inlining + L3 cap/hash
  // tuning. If any pass at this level produces wrong checksums or crashes,
  // that's an optimizer bug to be fixed, not a reason to back off. This is the
  // build `run` times; the size column reads compileJzSize's -Os build instead.
  const wasm = compileJzAt(c, { ...LANE_FLAGS.jz, ...(process.env.JZ_SIMD ? { vectorizeLaneLocal: true } : {}) })
  writeFileSync(path, wasm)
}

// -Os build for the size column — jz's smallest wasm for this case (no unroll /
// inline body-duplication the speed tier trades bytes for). Same source, same
// host imports, same memory; only the optimize tier differs.
const compileJzSize = (c, path = jzSizeWasmPath(c)) => {
  writeFileSync(path, compileJzAt(c, LANE_FLAGS['jz-size']))
}

// Isolate the compiler graph; a failed build must not abort other benchmark rows.
const compileJzSelfIsolated = c => compileJzSelf(jzHostWasmPath(c), jzSizeWasmPath(c))

const flatInputs = new Set()
const BENCHLIB_IMPORT = /import\s+\{[^}]+\}\s+from\s+['"]\.\.\/_lib\/benchlib\.js['"]\s*\n?/g
// A module graph as one file, with no loader to find its parts.
const bundleGraph = (c, contents, options) => esbuildSync().buildSync({
  stdin: { contents, resolveDir: dirname(c.js), loader: 'js' },
  bundle: true, write: false, ...options, platform: 'neutral',
  mainFields: ['module', 'main'], conditions: ['import'],
  alias: Object.fromEntries((HOST_ADAPTERS[c.id] ?? []).map(name => [name, HOST_STUB])),
  logLevel: 'silent',
}).outputFiles[0].text
// A module as a script: `export let main = …`, or `export { run as main }` as the bundled
// stdlib cases end (whose library may declare a `main` of its own), with the name the
// entry is called by.
const takeMain = src => {
  const named = /\bexport\s*\{\s*(\w+)(?:\s+as\s+main)?\s*\}/.exec(src)
  return named ? [src.replace(named[0], ''), named[1]] : [src.replace(/\bexport let main\b/, 'const main'), 'main']
}
// deferMain: the entry is stored as __benchGlobal.__jzMain, not called, for the
// component builders, which run top-level code at build time (Wizer snapshots).
// settle: the entry runs by the pass rule (_lib/passes.js), for a JS engine's shell.
const writeFlat = (c, { nativePerformance = false, nativeGlobals = false, deferMain = false, settle = false } = {}) => {
  const path = deferMain ? componentFlatPath(c) : nativeGlobals ? nativeFlatPath(c) : nativePerformance ? porfFlatPath(c)
    : settle ? settleFlatPath(c) : flatPath(c)
  // (the `;`: the rule's expression opens with `(`, which a case's last line would call)
  const call = entry => deferMain ? `__benchGlobal.__jzMain = ${entry}` : settle ? `;${settleSource(entry)}` : `${entry}()`
  if (flatInputs.has(path)) return path
  mkdirSync(caseBuild(c), { recursive: true })
  let out = `const __benchGlobal = typeof globalThis !== 'undefined' ? globalThis : this
// Ambient shell globals, declared so TS-checked AOT hosts (scriptc) resolve the
// bare names: a no-initializer top-level var never overwrites an existing
// global (JSC's preciseTime, SpiderMonkey's print survive), and hosts that
// define none read undefined instead of erroring at the typeof probes below.
var print, preciseTime, dateNow
// console stays a property store (unlike the var-bound shims below): AOT hosts
// (scriptc) ship console natively so this branch never runs there, and a var
// binding would shadow their builtin with an untyped alias behind dynamic fences.
if (typeof __benchGlobal.console === 'undefined' && typeof print === 'function') __benchGlobal.console = { log: print }
`
  // Porffor already provides a high-resolution `performance`. Its alpha-3
  // global-var lowering writes `undefined` into the existing global property
  // before evaluating `var performance = globalThis.performance`, selecting
  // this shim's Date.now fallback and quantizing sub-ms rows to 0/1000 µs.
  // Omit the shell-only shim for that target; benchmark source is unchanged.
  if (!nativePerformance) out += `// Timer: JSC's shell exposes high-res preciseTime() (seconds) but a Spectre-clamped
// performance.now (~0.2ms) — too coarse for µs kernels; prefer preciseTime where present
// (JSC, SpiderMonkey). Else the engine's own performance.now, else dateNow / Date.now.
// Shims install as top-level var bindings, never globalThis property stores:
// AOT hosts (scriptc) seal globalThis against expando writes (reads are fine),
// and in shells a top-level var IS the same global binding.
var performance = __benchGlobal.performance
if (typeof preciseTime === 'function') performance = { now: () => preciseTime() * 1000 }
else if (!performance) performance = { now: typeof dateNow === 'function' ? () => dateNow() : () => Date.now() }
`
  // Shell engines (jsc) ship no Web encoding APIs; the compiler-class cases
  // (jz/watr) encode strings to UTF-8 bytes. Full UTF-8, not ASCII-only.
  // Emitted only when the program references the names: dead weight for the
  // kernels, and the class-into-untyped-var shape sits outside scriptc's
  // static tier — a kernel must not fail an AOT host over a shim it never calls.
  const textCodecShim = `var TextEncoder = __benchGlobal.TextEncoder, TextDecoder = __benchGlobal.TextDecoder
if (typeof TextEncoder === 'undefined') {
  TextEncoder = class {
    encode(s) {
      const b = []
      for (let i = 0; i < s.length; i++) {
        let c = s.codePointAt(i)
        if (c > 0xFFFF) i++
        if (c < 0x80) b.push(c)
        else if (c < 0x800) b.push(0xC0 | c >> 6, 0x80 | c & 63)
        else if (c < 0x10000) b.push(0xE0 | c >> 12, 0x80 | c >> 6 & 63, 0x80 | c & 63)
        else b.push(0xF0 | c >> 18, 0x80 | c >> 12 & 63, 0x80 | c >> 6 & 63, 0x80 | c & 63)
      }
      return new Uint8Array(b)
    }
  }
  TextDecoder = class {
    decode(u) {
      u = u instanceof Uint8Array ? u : new Uint8Array(u.buffer || u, u.byteOffset || 0, u.byteLength ?? undefined)
      let s = '', i = 0
      while (i < u.length) {
        const b0 = u[i++]
        const c = b0 < 0x80 ? b0
          : b0 < 0xE0 ? (b0 & 31) << 6 | u[i++] & 63
          : b0 < 0xF0 ? (b0 & 15) << 12 | (u[i++] & 63) << 6 | u[i++] & 63
          : ((b0 & 7) << 18 | (u[i++] & 63) << 12 | (u[i++] & 63) << 6 | u[i++] & 63)
        s += String.fromCodePoint(c)
      }
      return s
    }
  }
}
`
  // Shell engines (jsc) ship no DOM events either; a library built on EventTarget
  // (webaudio's contexts and nodes) gets jz's own (src/std/events.js, the classes
  // the jz row compiles), only where the host has none and the program names one.
  const eventShim = `var Event = __benchGlobal.Event, CustomEvent = __benchGlobal.CustomEvent, EventTarget = __benchGlobal.EventTarget
if (typeof EventTarget === 'undefined') ({ Event, CustomEvent, EventTarget } = (() => {${EVENTS.replace(/\bexport class\b/g, 'class')}return { Event, CustomEvent, EventTarget }
})())
`
  let body = ''
  const raw = readFileSync(c.js, 'utf8')
  const src = raw.replace(BENCHLIB_IMPORT, '')
  if (/^\s*import\b/m.test(src)) {
    // Real module graph (jessie → subscript, watr → watr, jz → the compiler):
    // shell engines (jsc/SpiderMonkey) have no loader, so bundle to a single
    // IIFE with esbuild — a virtual entry imports the case's main and calls it.
    // The bundle carries the benchlib helpers the case imports, once.
    // The IIFE opens with `(`: without the `;`, a shim ending in an expression
    // (`… = (mark, out) => out`) would call that expression with the IIFE.
    body += ';' + bundleGraph(c, `import { main } from ${JSON.stringify(c.js)}\n${call('main')}\n`, { format: 'iife' })
  } else {
    // A single file: the benchlib helpers it imports go ahead of it.
    if (src !== raw) body += readFileSync(join(LIB, 'benchlib.js'), 'utf8').replace(/\bexport let\b/g, 'const') + '\n'
    const [script, entry] = takeMain(src)
    body += `${script}\n${call(entry)}\n`
  }
  // Native compilers with their own Web globals need no shell polyfills.
  const heapShim = NATIVE_ARENA_RE.test(body) ? NATIVE_ARENA_SHIM : ''
  const contents = (nativeGlobals ? '' : out + (/\bText(?:En|De)coder\b/.test(body) ? textCodecShim : '') +
    (/\b(?:Custom)?Event(?:Target)?\b/.test(body) ? eventShim : '')) + heapShim + body
  if (!existsSync(path) || readFileSync(path, 'utf8') !== contents) writeFileSync(path, contents)
  flatInputs.add(path)
  return path
}
// The module `bloodjs --aot` compiles (_lib/bloodjs.js): the case's source, a module
// graph bundled to one file, with its `main` as the module's one system. BloodJS reads a
// name such as `τ` as the library wrote it, not as the escape esbuild makes of it.
const writeAotModule = c => {
  const src = readFileSync(c.js, 'utf8').replace(BENCHLIB_IMPORT, '')
  const contents = aotModule(...takeMain(/^\s*import\b/m.test(src) ? bundleGraph(c, src, { format: 'esm', charset: 'utf8' }) : src))
  mkdirSync(caseBuild(c), { recursive: true })
  const path = join(caseBuild(c), `${c.id}-aot.js`)
  if (!existsSync(path) || readFileSync(path, 'utf8') !== contents) writeFileSync(path, contents)
  return path
}
// settle: a JS engine's shell runs the script that repeats main by the pass rule, and
// the plain script for its first pass alone (the old protocol, the memory reading).
const runFlat = (id, c, argv, prep = null, { timeout, env, settle = false, ...options } = {}) => {
  const src = writeFlat(c, options)
  const run = settle && !FIRST_PASS_ONLY ? writeFlat(c, { ...options, settle }) : src
  return tryRun(id, c, prep ? () => prep(src) : null, argv(run),
    { ...(prep ? { cacheInputMtime: statSync(src).mtimeMs } : {}), ...(timeout && { timeout }), ...(env && { env }), firstArgv: argv(src) })
}
// BloodJS's ahead-of-time lanes: the case's module to Blood source, then `blood build`
// with `flags` on the package of it. A build of each is bounded, as every compiler's of
// the case's own JavaScript.
const runAot = (id, c, argv, flags, env = {}) => tryRun(id, c, () => {
  const dir = join(caseBuild(c), id), aot = `${dir}.blood`
  boundedBuild(whichPath(BLOODJS_BIN), ['--aot', writeAotModule(c), '-o', aot], { cwd: caseBuild(c), env: rivalEnv }, 120)
  boundedBuild(whichPath(BLOOD_BIN), ['build', ...flags], { cwd: aotPackage(dir, aot, id.endsWith('-wasm')), env: { ...bloodEnv(), ...env } }, 120)
}, argv())
// esbuild is a devDependency used only by the flat-file writer for module-graph
// cases — loaded lazily so plain corpus runs never touch it.
let _esbuild
const esbuildSync = () => _esbuild ||= createRequire(import.meta.url)('esbuild')

// w2c2 (turbolent/w2c2) twin of the wasm2c WASI shim (scripts/native/wasi.c)
// for the two imports a bench case uses (fd_write for console.log,
// clock_time_get for performance.now), on a different runtime API: no
// wasm-rt.h module struct, as w2c2 links host imports as plain
// C functions, using legacy or length-prefixed names from its header. Every
// trap (OOB, div-by-zero, unreachable, …) funnels through one required
// `trap(Trap)` — w2c2's own test harness (futex/test.c) aborts there; this
// host does the same instead of silently returning.
const w2c2Host = (hFile, header) => {
  const mod = header.match(/\btypedef struct (\w+)Instance\b/)?.[1]
  if (!mod) throw Error('unrecognized w2c2 instance declaration')
  const modern = header.includes(`${mod}Export6_memory(`)
  const instance = modern ? 'wasmModuleInstance*' : 'void*'
  const memory = modern ? `${mod}Export6_memory` : `${mod}_memory`
  const main = modern ? `${mod}Export4_main` : `${mod}_main`
  const fdWrite = modern ? 'i22_wasiX5FsnapshotX5Fpreview18_fdX5Fwrite' : 'wasi_snapshot_preview1__fd_write'
  const clockTime = modern ? 'i22_wasiX5FsnapshotX5Fpreview114_clockX5FtimeX5Fget' : 'wasi_snapshot_preview1__clock_time_get'
  return `#include <stdint.h>
#include <stdio.h>
#include <string.h>
#include <time.h>
#include "w2c2_base.h"
#include "${hFile}"

U32 ${fdWrite}(${instance} inst, U32 fd, U32 iovs_ptr, U32 iovs_len, U32 nwritten_ptr) {
  uint8_t* mem = (uint8_t*)${memory}((${mod}Instance*)inst)->data;
  U32 total = 0;
  for (U32 i = 0; i < iovs_len; i++) {
    U32 buf_ptr, buf_len;
    memcpy(&buf_ptr, mem + iovs_ptr + i * 8, 4);
    memcpy(&buf_len, mem + iovs_ptr + i * 8 + 4, 4);
    if (fd == 1) fwrite(mem + buf_ptr, 1, buf_len, stdout);
    total += buf_len;
  }
  memcpy(mem + nwritten_ptr, &total, 4);
  return 0;
}

U32 ${clockTime}(${instance} inst, U32 clock_id, U64 precision, U32 time_ptr) {
  (void)clock_id; (void)precision;
  uint8_t* mem = (uint8_t*)${memory}((${mod}Instance*)inst)->data;
  struct timespec ts;
  clock_gettime(CLOCK_MONOTONIC, &ts);
  uint64_t ns = (uint64_t)ts.tv_sec * 1000000000ull + (uint64_t)ts.tv_nsec;
  memcpy(mem + time_ptr, &ns, 8);
  return 0;
}

void trap(Trap t) {
  fprintf(stderr, "w2c2 trap: %s\\n", trapDescription(t));
  abort();
}

int main(void) {
  ${mod}Instance inst;
  ${mod}Instantiate(&inst, NULL);
  ${main}(&inst);
  ${mod}FreeInstance(&inst);
  return 0;
}
`
}

const watWasmPath = c => join(caseBuild(c), `${c.id}-wat.wasm`)
const jawsmWasmPath = c => join(caseBuild(c), `${c.id}-jawsm.wasm`)
const javyWasmPath = c => join(caseBuild(c), `${c.id}.javy.wasm`)
// A component lane's program: the deferred-entry flat script, the entry exported
// as wasi:cli/run (the world in _lib/bench.wit), `host` ahead of both.
const COMPONENT_WIT = join(LIB, 'bench.wit')
const componentPath = (c, id) => join(caseBuild(c), `${c.id}-${id}.wasm`)
const componentSource = (c, id, flat, host = '') => {
  const path = join(caseBuild(c), `${c.id}-${id}.js`)
  writeFileSync(path, host + readFileSync(flat, 'utf8') +
    'const __jzRun = { run() { __benchGlobal.__jzMain() } }\nexport { __jzRun as run }\n')
  return path
}
const tinygoWasmPath = c => join(caseBuild(c), `${c.id}.tinygo.wasm`)
const moonbitProjDir = c => join(caseBuild(c), 'mbt')
const moonbitWasmPath = c => join(moonbitProjDir(c), '_b', 'wasm', 'release', 'build', 'src', 'src.wasm')
const w2cBinPath = c => join(caseBuild(c), `${c.id}-w2c`)
const w2c2BinPath = c => join(caseBuild(c), `${c.id}-w2c2`)
const natBinPath = c => join(caseBuild(c), `${c.id}-nat`)
const natgccBinPath = c => join(caseBuild(c), `${c.id}-natgcc`)

// macOS clang/gcc from the Command Line Tools can carry a default sysroot
// pointing at an SDK that no longer exists (a stale MacOSX<ver>.sdk after an
// Xcode bump), so <stdio.h> isn't found and EVERY .c silently fails to compile —
// which is exactly why `nat` quietly drops out of a local bench run. Resolve a
// real SDK via xcrun (fallback: the CLT unversioned symlink) and pass -isysroot.
const macSysrootArgs = sysroot()
// The same fix for compilers that drive a C compiler with no flag passthrough
// (scriptc's bare `clang`, the `cc` path shermes recorded at its build): SDKROOT
// pins the real SDK, and CLANG_NO_DEFAULT_CONFIG drops Homebrew LLVM's baked
// config, whose stale -isysroot (a nonexistent CLT MacOSX<ver>.sdk) overrides
// SDKROOT. A user-set SDKROOT passes through untouched.
const sdkEnv = macSysrootArgs.length && !process.env.SDKROOT
  ? { ...process.env, SDKROOT: macSysrootArgs[1], CLANG_NO_DEFAULT_CONFIG: '1' }
  : process.env
// tsn keeps its executables by content fingerprint, and the C of a failed build,
// under TSN_CACHE_DIR: the bench build directory, not ~/.cache/tsn. Its CLI
// reports each build to its authors unless told not to (src/telemetry.rs).
const tsnEnv = { ...sdkEnv, TSN_NO_TELEMETRY: '1', TSN_CACHE_DIR: process.env.TSN_CACHE_DIR || build('tsn-cache') }
// goose build keeps its intermediates (the runtime object per C compiler, each
// program's C) under GOOSE_HOME: the bench build directory unless the user set one.
const gooseEnv = { ...sdkEnv, GOOSE_HOME: process.env.GOOSE_HOME || build('goose-home') }
// A compile on a terminal asks GitHub for a newer nish release once a day unless told
// not to (its INSTALL.md); a bench run asks nothing of the network.
const nishEnv = { ...sdkEnv, NISH_NO_UPDATE_CHECK: '1' }
// blood keeps compiled objects, its state and a log of its calls under the home
// directory: the bench build directory here, the log off. A package may pin a compiler
// release, which `blood` then downloads: the lanes run the one they name.
const bloodEnv = () => ({ ...sdkEnv, HOME: build('blood-home'), XDG_CACHE_HOME: join(build('blood-home'), '.cache'),
  XDG_STATE_HOME: join(build('blood-home'), '.local', 'state'), BLOOD_CALLS: 'off', BLOOD_TOOLCHAIN: 'local', BLOOD_TOOLCHAIN_AUTO: '0',
  ...(bloodCc() && { BLOOD_CC: bloodCc() }), ...(bloodWasmLd() && { BLOOD_WASM_LD: bloodWasmLd() }) })
// BloodJS and FTLC keep nothing outside what they are asked to write; an object cache
// asked for in the user's settings (FTLC_CACHE) would sit under the home directory: the
// bench build directory here.
const rivalEnv = { ...sdkEnv, HOME: build('rival-home') }

const targets = {
  nat: {
    name: 'native C (clang -O3)',
    available: c => !!c.c && has('clang'),
    bin: natBinPath,
    run: c => tryRun('nat', c, () => {
      // native-tuned, symmetric with rustc -C target-cpu=native (arm64 clang rejects -march=native)
      execFileSync('clang', ['-O3', process.arch === 'arm64' ? '-mcpu=native' : '-march=native', '-ffp-contract=off', ...macSysrootArgs, '-o', natBinPath(c), c.c, '-lm'], { cwd: BENCH_DIR, stdio: 'pipe' })
      try { execFileSync('strip', [natBinPath(c)], { cwd: BENCH_DIR, stdio: 'pipe' }) } catch {}
    }, [natBinPath(c)]),
  },
  natgcc: {
    name: 'native C (gcc -O3)',
    available: c => !!c.c && has('gcc') && spawnSync('gcc', ['--version'], { encoding: 'utf8' }).stdout.includes('gcc'),
    bin: natgccBinPath,
    run: c => tryRun('natgcc', c, () => {
      execFileSync('gcc', ['-O3', '-ffp-contract=off', ...macSysrootArgs, '-o', natgccBinPath(c), c.c, '-lm'], { cwd: BENCH_DIR, stdio: 'pipe' })
      try { execFileSync('strip', [natgccBinPath(c)], { cwd: BENCH_DIR, stdio: 'pipe' }) } catch {}
    }, [natgccBinPath(c)]),
  },
  rust: {
    name: 'Rust (rustc -O)',
    available: c => !!c.rs && has('rustc'),
    bin: rustPath,
    run: c => tryRun('rust', c, () => {
      execFileSync('rustc', ['-C', 'opt-level=3', '-C', 'target-cpu=native', '-C', 'link-arg=-s', '-o', rustPath(c), c.rs], { cwd: BENCH_DIR, stdio: 'pipe' })
    }, [rustPath(c)]),
  },
  go: {
    name: 'Go (gc)',
    available: c => !!c.go && has('go'),
    bin: goPath,
    run: c => tryRun('go', c, () => {
      const goCache = build('go-cache')
      mkdirSync(goCache, { recursive: true })
      execFileSync('go', ['build', '-ldflags=-s -w', '-o', goPath(c), c.go], {
        cwd: BENCH_DIR,
        stdio: 'pipe',
        env: { ...process.env, GOCACHE: goCache },
      })
    }, [goPath(c)]),
  },
  zig: {
    name: 'Zig (ReleaseFast)',
    available: c => !!c.zig && has('zig'),
    bin: zigPath,
    run: c => tryRun('zig', c, () => {
      const zigCache = build('zig-cache')
      const zigGlobalCache = build('zig-global-cache')
      mkdirSync(zigCache, { recursive: true })
      mkdirSync(zigGlobalCache, { recursive: true })
      // -lc: _lib/bench.zig times and prints through libc natively. Zig 0.16 links
      // it only on request, except on macOS, where libSystem is always linked.
      execFileSync('zig', ['build-exe', '-O', 'ReleaseFast', '-lc', '-femit-bin=' + zigPath(c), '--cache-dir', zigCache, '--global-cache-dir', zigGlobalCache, ...zigModuleArgs(c.zig)], { cwd: BENCH_DIR, stdio: 'pipe' })
    }, [zigPath(c)]),
  },
  numpy: {
    name: 'Python (NumPy)',
    available: c => !!c.npy && has('python3') && spawnSync('python3', ['-c', 'import numpy'], { stdio: 'ignore' }).status === 0,
    bin: c => c.npy,
    run: c => tryRun('numpy', c, null, ['python3', c.npy]),
  },
  wat: {
    name: 'hand-WAT → V8 wasm',
    available: c => !!c.watRun && has('node') && has('wat2wasm'),
    bin: c => existsSync(watWasmPath(c)) ? watWasmPath(c) : (c.wat || null),
    run: c => tryRun('wat', c, null, ['node', c.watRun]),
  },
  v8: {
    name: 'V8 (node)',
    available: () => has('node'),
    bin: c => c.js,
    run: c => tryRun('v8', c, null, ['node', join(LIB, 'run-v8.mjs'), c.js]),
  },
  deno: {
    name: 'V8 (deno)',
    available: () => has(DENO_BIN),
    bin: c => c.js,
    run: c => tryRun('deno', c, null, [DENO_BIN, 'run', '--allow-read', '--allow-env', join(LIB, 'run-v8.mjs'), c.js]),
  },
  bun: {
    name: 'JavaScriptCore (bun)',
    available: () => has(BUN_BIN),
    bin: c => c.js,
    run: c => tryRun('bun', c, null, [BUN_BIN, join(LIB, 'run-v8.mjs'), c.js]),
  },
  // Safari's engine — the standalone JavaScriptCore shell. Runs the flat source like
  // SpiderMonkey/GraalJS (no ES modules / Node APIs); writeFlat shims print + preciseTime.
  jsc: {
    name: 'JavaScriptCore (jsc)',
    available: () => !!jscBin(),
    bin: flatPath,
    run: c => runFlat('jsc', c, src => [jscBin(), src], null, { settle: true }),
  },
  spidermonkey: {
    name: 'SpiderMonkey shell',
    available: () => !!spiderMonkeyBin(),
    bin: flatPath,
    run: c => runFlat('spidermonkey', c, src => [spiderMonkeyBin(), src], null, { settle: true }),
  },
  // Static Hermes: AOT JS → native via C, linked with the Hermes VM and GC.
  // scripts/install-shermes.mjs builds it from facebook/hermes; point
  // SHERMES_BIN at it. Untyped JS compiles too (stays dynamic, still AOT).
  // The executable links the VM as a shared library (shermes links it
  // statically only on macOS): the size column adds the VM's libraries.
  shermes: {
    name: 'Static Hermes (shermes -O → native)',
    available: () => has(SHERMES_BIN),
    bin: shermesBinPath,
    linked: c => hermesLibs(shermesBinPath(c)),
    run: c => runFlat('shermes', c, () => [shermesBinPath(c)], src => {
      boundedBuild(SHERMES_BIN, ['-O', src, '-o', shermesBinPath(c)], { cwd: BENCH_DIR, env: sdkEnv })
    }),
  },
  // The ONE Porffor lane: `porf native` AOT-compiles JS through its C backend
  // and links a standalone binary (cc/clang -O3) — the rewrite's shipping
  // artifact, native-band sibling of shermes. (The engine-style `porf <file>`
  // run mode measures its in-process compiler alongside the workload and ships
  // nothing, so it isn't showcased.) Rewrite CLI only — the alpha (2026-08)
  // dropped the positional output for `-o`.
  'porf-native': {
    name: 'Porffor → native (porf native)',
    available: () => has(PORF_BIN) && porfIsNew(),
    bin: porfNatPath,
    run: c => runFlat('porf-native', c, () => [porfNatPath(c)], src => {
      boundedBuild(PORF_BIN, ['native', src, '-o', porfNatPath(c)], { cwd: BENCH_DIR })
    }, { nativePerformance: true }),
  },
  // scriptc (vercel-labs): TS/JS AOT via the TypeScript checker + LLVM, the
  // native-band sibling of shermes/porf-native, with no embedded engine. Types
  // come from the checker alone, so the corpus's unannotated parameters are
  // `any`: 0.4.6 compiles them to its dynamic tier, native code that checks
  // types at run time (0.1.7's static build rejected them; 0.3 dropped the
  // embedded engine that --dynamic once added). The row measures that path on
  // the unchanged JS; nothing is annotated.
  scriptc: {
    name: 'scriptc → native (static)',
    available: () => has(SCRIPTC_BIN),
    bin: scriptcBinPath,
    run: c => runFlat('scriptc', c, () => [scriptcBinPath(c)], src => {
      boundedBuild(SCRIPTC_BIN, ['build', src, '-o', scriptcBinPath(c)], { cwd: caseBuild(c), env: sdkEnv }, 120)
    }, { nativeGlobals: true, timeout: 60_000 }),
  },
  tslang: {
    name: 'TypeScriptCompiler → native (LLVM/MLIR)',
    available: () => has(TSLANG_BIN) && has('clang'),
    bin: tslangBinPath,
    run: c => runFlat('tslang', c, () => [tslangBinPath(c)], src => {
      const ts = join(caseBuild(c), `${c.id}-tslang.ts`)
      const clock = join(caseBuild(c), 'tslang-clock.o')
      // tslang has no performance global. Bind only the host clock; no kernel
      // annotations, inferred-width hints, or replacement array implementations.
      writeFileSync(ts, 'declare function jz_bench_now(): number;\nconst performance = { now: () => jz_bench_now() };\n' + readFileSync(src, 'utf8'))
      boundedBuild('clang', ['-O2', '-fPIC', ...macSysrootArgs, '-c', join(LIB, 'tslang-clock.c'), '-o', clock], { cwd: caseBuild(c) }, 120)
      boundedBuild(TSLANG_BIN, ['--emit=exe', '--opt', '--opt_level=3', '--relocation-model=pic', `--obj=${clock}`, ts, '-o', tslangBinPath(c)], { cwd: caseBuild(c) }, 120)
    }, { nativeGlobals: true, timeout: 60_000 }),
  },
  perry: {
    name: 'Perry → native (LLVM)',
    available: () => has(PERRY_BIN),
    bin: perryBinPath,
    run: c => runFlat('perry', c, () => [perryBinPath(c)], src => {
      boundedBuild(PERRY_BIN, ['compile', src, '-o', perryBinPath(c), '--fp-contract', 'off', '--cache-dir', join(BUILD, 'perry-cache')], {
        cwd: caseBuild(c), env: { ...process.env, PERRY_NO_UPDATE_CHECK: '1', PERRY_UPDATE_MODE: 'off' },
      }, 120)
    }, { nativeGlobals: true, timeout: 60_000 }),
  },
  // tsn (typenoon/tsn): TS/JS AOT through the TypeScript checker, the native-band
  // sibling of scriptc and Perry, with a linked runtime and a generational GC and
  // no embedded engine. `--release` is its C backend, the whole program's C built
  // by the system C compiler at -O2 -ffp-contract=off (tools/v2-rtpgo-cc.sh): the
  // build its own speed figures use. The default backend, Forge, is the one for
  // fast builds. The row measures the unchanged JS; nothing is annotated.
  tsn: {
    name: 'tsn → native (C)',
    available: () => has(TSN_BIN),
    bin: tsnBinPath,
    run: c => runFlat('tsn', c, () => [tsnBinPath(c)], src => {
      boundedBuild(TSN_BIN, ['build', '--release', src, '-o', tsnBinPath(c)], { cwd: caseBuild(c), env: tsnEnv }, 120)
    }, { nativeGlobals: true, timeout: 60_000 }),
  },
  // Tov is a ported language, like Rust/Go/AssemblyScript, not a JS host: it
  // rejects the unchanged corpus outright (untyped parameters, no typed arrays,
  // no Math.imul; every case fails in benchlib.js before its kernel). Cases
  // with a `<case>.tov` port (shared _lib/bench.tov) build at Tov's default:
  // -O3, checked integer overflow.
  tov: {
    name: 'Tov → native (C)',
    available: c => !!c.tov && has(TOV_BIN),
    bin: tovBinPath,
    run: c => tryRun('tov', c, () => {
      execFileSync(TOV_BIN, ['build', c.tov, '-o', tovBinPath(c)], {
        cwd: BENCH_DIR, stdio: 'pipe', timeout: 120_000, killSignal: 'SIGKILL',
      })
    }, [tovBinPath(c)]),
  },
  // Goose is a ported language like Tov: cases with a `<case>.goose` port
  // (shared _lib/bench.goose) build at its release defaults: `goose build`
  // inlines at -O2 and compiles the C it emits with the C compiler it finds, at
  // -O2. The prep cache is keyed by gooseIdentity.
  goose: {
    name: 'Goose → native (C)',
    available: c => !!c.goose && has(GOOSE_BIN),
    bin: gooseBinPath,
    run: c => tryRun('goose', c, () => {
      execFileSync(GOOSE_BIN, ['build', c.goose, '-o', gooseBinPath(c)], {
        cwd: BENCH_DIR, stdio: 'pipe', env: gooseEnv, timeout: 120_000, killSignal: 'SIGKILL',
      })
    }, [gooseBinPath(c)]),
  },
  // Bend is a ported language like Goose: cases with a `<case>.bend` port
  // (shared _lib/bench.bend) build at its release default, `bend <case>.bend -o
  // <bin>`, which checks the file and compiles the C it emits at clang -O3. The
  // binary runs on one core with no GPU: `+RTS --threads 1 --gpu off`, the flags
  // of Bend's own SEQ-CPU column. The prep cache is keyed by bendIdentity.
  bend: {
    name: 'Bend → native (C)',
    available: c => !!c.bend && has(BEND_BIN),
    bin: bendBinPath,
    run: c => tryRun('bend', c, () => {
      execFileSync(BEND_BIN, [c.bend, '-o', bendBinPath(c)], {
        cwd: BENCH_DIR, stdio: 'pipe', env: sdkEnv, timeout: 120_000, killSignal: 'SIGKILL',
      })
    }, [bendBinPath(c), '+RTS', '--threads', '1', '--gpu', 'off', '-RTS']),
  },
  // nish is a ported language like Goose: it rejects the unchanged corpus (every
  // parameter needs a type). Cases with a `<case>.nish.ts` port (shared
  // _lib/bench.nish.ts) build with the flags of nish's own benchmark runner
  // (bench/run.mjs and bench/compiler.mjs in its repository): `--profile speed`,
  // clang -O3 with LTO, and `--allow-panics`, which keeps a check where the
  // compiler cannot prove an index in range or a signed sum in i32 instead of
  // refusing the program. The prep cache is keyed by nishIdentity.
  nish: {
    name: 'nish → native (LLVM)',
    available: c => !!c.nish && has(NISH_BIN),
    bin: nishBinPath,
    run: c => tryRun('nish', c, () => {
      execFileSync(whichPath(NISH_BIN), [c.nish, '--allow-panics', '--link', nishBinPath(c), '--profile', 'speed'], {
        cwd: BENCH_DIR, stdio: 'pipe', env: nishEnv, timeout: 120_000, killSignal: 'SIGKILL',
      })
    }, [nishBinPath(c)]),
  },
  // nish's wasm: the same port compiled for wasm32-wasi, its runtime's C linked against
  // wasi-libc, run in node's V8 like the other rivals' wasm. `--link --profile wasi`
  // builds at scripts/build.sh's wasm default, -Oz without LTO; build.sh's own
  // `--opt speed` (-O2 with LTO) and `--cpu simd128` are its fastest wasm, which the
  // CLI does not pass, so the lane emits the IR for the target and links it as `--link`
  // does (build.sh <case IR> <nish>/runtime/runtime.c) with those two added. It needs a
  // WASI sysroot (WASI_SYSROOT, or one of build.sh's default places) and the wasm-ld
  // clang names.
  'nish-wasm': {
    name: 'nish → wasm (V8)',
    available: c => !!c.nish && has(NISH_BIN) && !!wasiSysroot() && !!wasmLd(),
    bin: nishWasmPath,
    run: c => tryRun('nish-wasm', c, () => {
      const home = dirname(dirname(whichPath(NISH_BIN))), ir = join(caseBuild(c), 'nish-wasm-ir')
      const opts = { cwd: BENCH_DIR, stdio: 'pipe', env: nishEnv, timeout: 120_000, killSignal: 'SIGKILL' }
      rmSync(ir, { recursive: true, force: true })
      mkdirSync(ir, { recursive: true })
      execFileSync(whichPath(NISH_BIN), [c.nish, ...LANE_FLAGS['nish-wasm'].emit, '-o', ir + '/'], opts)
      const modules = readdirSync(ir).filter(f => f.endsWith('.ll')).sort().map(f => join(ir, f))
      execFileSync(join(home, 'scripts', 'build.sh'), [...modules, join(home, 'runtime', 'runtime.c'), '-o', nishWasmPath(c), ...LANE_FLAGS['nish-wasm'].link], opts)
    }, ['node', '--no-warnings', join(LIB, 'run-wasi.mjs'), nishWasmPath(c)]),
  },
  // Blood is a ported language like Goose. Cases with a `<case>.blood` port (shared
  // _lib/bench.blood) build in release mode, clang -O3 -ffp-contract=off with every
  // index checked and overflow trapping where the port does not mark it wrapping, with
  // the two settings Blood's authors name for speed: `--lto thin`, off by default for an
  // executable (docs/guide/perf.md), and BLOOD_CPU=native, as their own comparison with
  // C sets it (bench/scheduler-eval), symmetric with the C and Rust lanes. Its profile-
  // guided build is left out, as no lane here has one.
  blood: {
    name: 'Blood → native (LLVM)',
    available: c => !!c.blood && has(BLOOD_BIN) && !!bloodCc(),
    bin: bloodBinPath,
    run: c => tryRun('blood', c, () => {
      execFileSync(whichPath(BLOOD_BIN), ['build', '--lto', 'thin', '-o', bloodBinPath(c)], {
        cwd: bloodPackage(join(caseBuild(c), 'blood-native'), c.blood), stdio: 'pipe',
        env: { ...bloodEnv(), BLOOD_CPU: 'native' }, timeout: 120_000, killSignal: 'SIGKILL',
      })
    }, [bloodBinPath(c)]),
  },
  // Blood's wasm: the same port for wasm32-wasip1, run in node's V8 like the other
  // rivals' wasm. A release build there is always ThinLTO at -O3 with SIMD on, so it
  // takes no further flag; it links no WASI sysroot.
  'blood-wasm': {
    name: 'Blood → wasm (V8)',
    available: c => !!c.blood && has(BLOOD_BIN) && !!bloodCc() && !!bloodWasmLd(),
    bin: bloodWasmPath,
    run: c => tryRun('blood-wasm', c, () => {
      execFileSync(whichPath(BLOOD_BIN), ['build', ...LANE_FLAGS['blood-wasm'], '-o', bloodWasmPath(c)], {
        cwd: bloodPackage(join(caseBuild(c), 'blood-wasm'), c.blood, true), stdio: 'pipe',
        env: bloodEnv(), timeout: 120_000, killSignal: 'SIGKILL',
      })
    }, ['node', '--no-warnings', join(LIB, 'run-wasi.mjs'), bloodWasmPath(c)]),
  },
  // BloodJS ahead of time: `bloodjs --aot` writes the case's own JavaScript as Blood
  // source, which Blood builds at the settings BloodJS's README builds with, `--opt 3
  // --lto thin`, and BLOOD_CPU=native as the blood lane does. It takes numbers, typed
  // arrays of lengths it can see and plain functions; a case with anything else (a
  // string, an object made in a loop, a closure, push, recursion) is its compile error.
  'bloodjs-aot': {
    name: 'BloodJS --aot → native (Blood)',
    available: () => has(BLOODJS_BIN) && has(BLOOD_BIN) && !!bloodCc(),
    bin: bloodjsAotBinPath,
    run: c => runAot('bloodjs-aot', c, () => [bloodjsAotBinPath(c)], ['--opt', '3', '--lto', 'thin', '-o', bloodjsAotBinPath(c)], { BLOOD_CPU: 'native' }),
  },
  // The same Blood source for wasm32-wasip1, always ThinLTO with SIMD, in node's V8.
  'bloodjs-aot-wasm': {
    name: 'BloodJS --aot → wasm (V8)',
    available: () => has(BLOODJS_BIN) && has(BLOOD_BIN) && !!bloodCc() && !!bloodWasmLd(),
    bin: bloodjsAotWasmPath,
    run: c => runAot('bloodjs-aot-wasm', c, () => ['node', '--no-warnings', join(LIB, 'run-wasi.mjs'), bloodjsAotWasmPath(c)],
      [...LANE_FLAGS['bloodjs-aot-wasm'], '-o', bloodjsAotWasmPath(c)]),
  },
  // BloodJS's own interpreter, the engine its README measures against QuickJS: fenced
  // like the QuickJS lanes. The command bounds a script to 10 million steps and 64 MB
  // unless told not to.
  bloodjs: {
    name: 'BloodJS (interpreter)',
    available: () => has(BLOODJS_BIN),
    bin: () => whichPath(BLOODJS_BIN),
    run: c => runFlat('bloodjs', c, src => [BLOODJS_BIN, '--unlimited', '--max-mem', '0', src], null, { env: rivalEnv }),
  },
  // FTLC compiles the C ports the clang lanes take, with a back end of its own. -O3 is
  // its default; -march=native, symmetric with those lanes, is read on x86-64 and
  // ignored on arm64. It fuses no multiply-add and has no fast-math: it accepts
  // -ffp-contract and -ffast-math and does nothing with either.
  ftlc: {
    name: 'C → native (FTLC -O3)',
    available: c => !!c.c && has(FTLC_BIN),
    bin: ftlcBinPath,
    run: c => tryRun('ftlc', c, () => {
      execFileSync(FTLC_BIN, ['-O3', '-march=native', '-o', ftlcBinPath(c), c.c, '-lm'], { cwd: BENCH_DIR, env: rivalEnv, stdio: 'pipe', timeout: 120_000, killSignal: 'SIGKILL' })
    }, [ftlcBinPath(c)]),
  },
  graaljs: {
    name: 'GraalJS',
    available: () => !!graalJsBin(),
    bin: flatPath,
    run: c => runFlat('graaljs', c, src => [graalJsBin(), src], null, { settle: true }),
  },
  jz: {
    name: 'jz → V8 wasm',
    available: () => has('node'),
    // Size column = the -Os build (jz's smallest); timing = the speed build.
    bin: jzSizeWasmPath,
    // jz×jz (the self-compile cell) preps via its own isolated child process —
    // see compileJzSelfIsolated above. Every other case's build is cheap
    // enough to run in bench.mjs's own process, same as always.
    run: c => tryRun('jz', c,
      c.id === 'jz' ? () => compileJzSelfIsolated(c) : () => { compileJzHost(c); compileJzSize(c) },
      ['node', join(LIB, 'run-jz-host.mjs'), jzHostWasmPath(c)]),
  },
  // The exact lane: jz's speed build at JavaScript's float results, timed beside `jz`
  // against the same rivals (bench/claims.mjs, the `wasm-exact` class). Its bytes are
  // its own build's. The self-compile cell stays with `jz`: a second build of the
  // compiler is most of an hour, and no wasm rival contests the case.
  'jz-exact': {
    name: 'jz at JS float results → V8 wasm',
    available: c => c.id !== 'jz' && has('node'),
    bin: jzExactWasmPath,
    run: c => tryRun('jz-exact', c, () => writeFileSync(jzExactWasmPath(c), compileJzAt(c, LANE_FLAGS['jz-exact'])),
      ['node', join(LIB, 'run-jz-host.mjs'), jzExactWasmPath(c)]),
  },
  'jz-base': {
    name: 'jz at base → V8 wasm',
    // The self-compile cell stays with `jz`: its prep is a child process of this tree.
    available: c => !!JZ_BASE_ROOT && c.id !== 'jz' && has('node') && existsSync(baseCasePath(c)),
    bin: jzBaseSizeWasmPath,
    run: c => tryRun('jz-base', c,
      () => { buildBase(c, 'speed', jzBaseWasmPath(c)); buildBase(c, 'size', jzBaseSizeWasmPath(c)) },
      ['node', join(LIB, 'run-jz-host.mjs'), jzBaseWasmPath(c)]),
  },
  as: {
    name: 'AssemblyScript (asc -O3)',
    available: c => !!c.as && has('asc'),
    // Size column = asc -Oz --converge (AS's smallest, what its -Osize expands to); timing = the -O3 speed build:
    // the fair mirror of jz's split (each compiler's best size vs best speed).
    bin: asSizeWasmPath,
    run: c => tryRun('as', c, () => {
      execFileSync('asc', [c.as, ...LANE_FLAGS.as, '-o', asWasmPath(c)], { cwd: BENCH_DIR, stdio: 'pipe' })
      execFileSync('asc', [c.as, ...LANE_FLAGS['as-size'], '-o', asSizeWasmPath(c)], { cwd: BENCH_DIR, stdio: 'pipe' })
    }, ['node', join(LIB, 'run-as.mjs'), asWasmPath(c)]),
  },
  // ── Rivals compiled to wasm32-wasi, run in node's V8 — the honest apples-to-apples
  //    axis (jz ships wasm; so does Rust/Go/Zig/C here). Native stays only as a labeled
  //    reference. Each rival is its own unmodified self-timing source. ──
  'rust-wasm': {
    name: 'Rust → wasm (V8)',
    available: c => !!c.rs && has('rustc'),
    bin: rustWasmPath,
    run: c => tryRun('rust-wasm', c, () => {
      execFileSync('rustc', [...LANE_FLAGS['rust-wasm'], '-o', rustWasmPath(c), c.rs], { cwd: BENCH_DIR, stdio: 'pipe' })
    }, ['node', '--no-warnings', join(LIB, 'run-wasi.mjs'), rustWasmPath(c)]),
  },
  'go-wasm': {
    name: 'Go → wasm (V8)',
    available: c => !!c.go && has('go'),
    bin: goWasmPath,
    run: c => tryRun('go-wasm', c, () => {
      const goCache = build('go-cache')
      mkdirSync(goCache, { recursive: true })
      execFileSync('go', ['build', '-ldflags=-s -w', '-o', goWasmPath(c), c.go], { cwd: BENCH_DIR, stdio: 'pipe', env: { ...process.env, GOOS: 'wasip1', GOARCH: 'wasm', GOCACHE: goCache } })
    }, ['node', '--no-warnings', join(LIB, 'run-wasi.mjs'), goWasmPath(c)]),
  },
  // zig 0.16's std.Io / Io.File.stdout writer is silent under node:wasi, and so is
  // wasi-libc (`-lc`) — both swallow stdout. So the cases time via the WASI
  // clock_time_get import and print via fd_write directly (shared _lib/bench.zig),
  // and the wasm build links NO libc. Verified under node:wasi AND wasmtime.
  'zig-wasm': {
    name: 'Zig → wasm (V8)',
    available: c => !!c.zig && has('zig'),
    bin: zigWasmPath,
    run: c => tryRun('zig-wasm', c, () => {
      const zigCache = build('zig-cache')
      const zigGlobalCache = build('zig-global-cache')
      mkdirSync(zigCache, { recursive: true })
      mkdirSync(zigGlobalCache, { recursive: true })
      execFileSync('zig', ['build-exe', ...LANE_FLAGS['zig-wasm'], '-femit-bin=' + zigWasmPath(c), '--cache-dir', zigCache, '--global-cache-dir', zigGlobalCache, ...zigModuleArgs(c.zig)], { cwd: BENCH_DIR, stdio: 'pipe' })
    }, ['node', '--no-warnings', join(LIB, 'run-wasi.mjs'), zigWasmPath(c)]),
  },
  'c-wasm': {
    name: 'C → wasm (V8)',
    available: c => !!c.c && has('zig'),   // zig cc bundles clang + wasi-libc (no emcc/wasi-sdk needed)
    bin: cWasmPath,
    run: c => tryRun('c-wasm', c, () => {
      execFileSync('zig', ['cc', ...LANE_FLAGS['c-wasm'], '-o', cWasmPath(c), c.c], { cwd: BENCH_DIR, stdio: 'pipe' })
    }, ['node', '--no-warnings', join(LIB, 'run-wasi.mjs'), cWasmPath(c)]),
  },
  // The C ports with -ffast-math: the float relaxation a rival grants itself (reassociated
  // sums, contracted multiply-adds, no NaN or infinity assumed), held against jz's relaxed
  // lane. A port whose output the relaxation changes reads DIFF and times nothing.
  'c-wasm-fast': {
    name: 'C → wasm, -ffast-math (V8)',
    available: c => !!c.c && has('zig'),
    bin: cWasmFastPath,
    run: c => tryRun('c-wasm-fast', c, () => {
      execFileSync('zig', ['cc', ...LANE_FLAGS['c-wasm-fast'], '-o', cWasmFastPath(c), c.c], { cwd: BENCH_DIR, stdio: 'pipe' })
    }, ['node', '--no-warnings', join(LIB, 'run-wasi.mjs'), cWasmFastPath(c)]),
  },
  // The same C ports by FTLC's own wasm back end, SIMD on, its libc inside the module.
  'ftlc-wasm': {
    name: 'C → wasm (FTLC, V8)',
    available: c => !!c.c && has(FTLC_WASM_BIN),
    bin: ftlcWasmPath,
    run: c => tryRun('ftlc-wasm', c, () => {
      execFileSync(FTLC_WASM_BIN, [...LANE_FLAGS['ftlc-wasm'], '-o', ftlcWasmPath(c), c.c], { cwd: BENCH_DIR, env: rivalEnv, stdio: 'pipe', timeout: 120_000, killSignal: 'SIGKILL' })
    }, ['node', '--no-warnings', join(LIB, 'run-wasi.mjs'), ftlcWasmPath(c)]),
  },
  'jz-wasmtime': {
    name: 'jz → wasmtime',
    available: c => !NO_STANDALONE.has(c.id) && has(WASMTIME_BIN) && (!NEEDS_EH.has(c.id) || wasmtimeHasEH()),
    bin: wasmPath,
    run: c => tryRun('jz-wasmtime', c, () => compileJz(c), [WASMTIME_BIN, '--invoke', 'main', wasmPath(c)]),
  },
  'jz-w2c': {
    name: 'jz → wasm2c → clang -O3',
    // wasm2c translates EH (see NEEDS_EH): only the cases no standalone build holds stay out.
    available: c => !NO_STANDALONE.has(c.id) && !w2cTools().error && has('clang'),
    bin: w2cBinPath,
    // The user-facing native path (scripts/native/compile.mjs, its memory-base
    // postprocess included) with the speed flags above and the case's `main` as entry.
    run: c => tryRun('jz-w2c', c, () => {
      compileJzW2c(c)
      wasm2native(w2cWasmPath(c), w2cBinPath(c), { dir: join(caseBuild(c), 'w2c'), cflags: W2C_CFLAGS,
        main: true, tools: { ...w2cTools(), cc: 'clang' } })
    }, [w2cBinPath(c)]),
  },
  // w2c2 twin of jz-w2c (audit-#12 step 2): same --no-tail-call wasm input
  // (w2cWasmPath), a different translator (turbolent/w2c2) through the same
  // clang -O3 backend. Corroborates the wasm2c native-lane numbers with an
  // independently-implemented translator instead of resting on one codegen.
  // available() only gates on toolchain presence — per-case SIMD-in-corpus
  // failures (w2c2 has no v128 support at all) surface as an honest per-case
  // `status: 'fail'` through tryRun, same as any other compile failure; see
  // bench/README's native-lane section for the enumerated reason.
  'jz-w2c2': {
    name: 'jz → w2c2 → clang -O3',
    // Same EH_ABORT_VARIANT carve-out as jz-w2c above — same exceptions:false wasm input.
    available: c => !NO_STANDALONE.has(c.id) && (!NEEDS_EH.has(c.id) || EH_ABORT_VARIANT.has(c.id)) && has(W2C2_BIN) && has('clang') && existsSync(join(W2C2_DIR, 'w2c2_base.h')),
    bin: w2c2BinPath,
    run: c => tryRun('jz-w2c2', c, () => {
      compileJzW2c(c)
      const cFile = join(caseBuild(c), `${c.id}-w2c2.c`)
      const hFile = `${c.id}-w2c2.h`
      const host = join(caseBuild(c), `${c.id}-w2c2-host.c`)
      execFileSync(W2C2_BIN, [w2cWasmPath(c), cFile], { cwd: BENCH_DIR, stdio: 'pipe' })
      writeFileSync(host, w2c2Host(hFile, readFileSync(join(caseBuild(c), hFile), 'utf8')))
      execFileSync('clang', ['-O3', '-ffp-contract=off', ...macSysrootArgs, `-I${W2C2_DIR}`, host, cFile, '-lm', '-o', w2c2BinPath(c)], { cwd: BENCH_DIR, stdio: 'pipe' })
    }, [w2c2BinPath(c)]),
  },
  jawsm: {
    name: 'jawsm (wasm)',
    available: () => has('jawsm'),
    bin: jawsmWasmPath,
    run: c => tryRun('jawsm', c, () => {
      execFileSync('jawsm', [c.js, '-o', jawsmWasmPath(c)], { cwd: BENCH_DIR, stdio: 'pipe' })
    }, ['node', join(LIB, 'run-wasm.mjs'), jawsmWasmPath(c)]),
  },
  // Javy — JS→wasm by embedding QuickJS. A FENCED reference, never in the headline
  // geomean (SVG_TARGETS): it ships a full interpreter, so it answers "JS in a wasm
  // interpreter" — a different question from the compiled-code field jz competes in
  // (see bench/README.md). Runs the same flat source the JS engines do.
  javy: {
    name: 'Javy (QuickJS-in-wasm)',
    available: () => has('javy'),
    bin: javyWasmPath,
    run: c => runFlat('javy', c,
      () => ['node', '--no-warnings', join(LIB, 'run-javy.mjs'), javyWasmPath(c)],
      src => execFileSync('javy', ['compile', src, '-o', javyWasmPath(c)], { cwd: BENCH_DIR, stdio: 'pipe' })),
  },
  // js2wasm: JS → WasmGC, ahead of time, no engine inside. The Node-host target
  // (--target node) takes console and performance from node through the
  // generated imports helper (its runtime sits beside the CLI, dist/); the
  // shims' globalThis reads reach them.
  js2wasm: {
    name: 'js2wasm (JS → WasmGC)',
    available: () => has(JS2WASM_BIN),
    bin: c => join(caseBuild(c), 'js2wasm', `${c.id}-flat.wasm`),
    run: c => runFlat('js2wasm', c, () => ['node', '--no-warnings', join(LIB, 'run-js2wasm.mjs'), targets.js2wasm.bin(c),
      join(dirname(whichPath(JS2WASM_BIN)), 'runtime.js')], src => {
      mkdirSync(join(caseBuild(c), 'js2wasm'), { recursive: true })
      boundedBuild(JS2WASM_BIN, [src, '--target', 'node', '--no-wat', '--no-dts', '-q', '-o', join(caseBuild(c), 'js2wasm')], { cwd: caseBuild(c) }, 300)
    }),
  },
  // QuickJS-NG's own WASI build, fenced like Javy: the release's engine module
  // reads the flat script from a preopened directory and interprets it. No
  // prep, so the engine file is never a build artifact; its size is the column.
  'qjs-wasi': {
    name: 'QuickJS-NG (qjs-wasi.wasm)',
    available: () => !!QJS_WASI && existsSync(QJS_WASI),
    bin: () => QJS_WASI,
    run: c => runFlat('qjs-wasi', c, src => ['node', '--no-warnings', join(LIB, 'run-qjs-wasi.mjs'), QJS_WASI, src]),
  },
  // componentize-qjs: QuickJS embedded in a component, initialized by Wizer.
  // QuickJS here has no console or performance; _lib/qjs-host.js
  // binds them to wasi:cli/stdout and wasi:clocks/monotonic-clock. --sync
  // embeds the runtime without component-model async, which wasmtime runs as is.
  'componentize-qjs': {
    name: 'componentize-qjs (QuickJS component)',
    available: () => has(CQJS_BIN) && has(WASMTIME_BIN),
    bin: c => componentPath(c, 'cqjs'),
    run: c => runFlat('componentize-qjs', c, () => [WASMTIME_BIN, 'run', componentPath(c, 'cqjs')], flat => {
      const src = componentSource(c, 'cqjs', flat, readFileSync(join(LIB, 'qjs-host.js'), 'utf8'))
      boundedBuild(CQJS_BIN, ['--wit', COMPONENT_WIT, '--js', src, '--sync', '-o', componentPath(c, 'cqjs')], { cwd: caseBuild(c) })
    }, { deferMain: true }),
  },
  // ComponentizeJS through `jco componentize`: StarlingMonkey (SpiderMonkey)
  // embedded in a component, its console and clocks over WASI. The http and
  // fetch-event features import wasi:http, which a command needs none of.
  // --aot (weval) measured slower here (mandelbrot 735 vs 351 ms) and stays off.
  'componentize-js': {
    name: 'ComponentizeJS (StarlingMonkey component)',
    available: () => has(JCO_BIN) && has(WASMTIME_BIN),
    bin: c => componentPath(c, 'sm'),
    run: c => runFlat('componentize-js', c, () => [WASMTIME_BIN, 'run', componentPath(c, 'sm')], flat => {
      boundedBuild(JCO_BIN, ['componentize', componentSource(c, 'sm', flat), '--wit', COMPONENT_WIT,
        '--disable', 'http', 'fetch-event', '-o', componentPath(c, 'sm')], { cwd: caseBuild(c) })
    }, { deferMain: true }),
  },
  // TinyGo — the same .go sources as `go`/`go-wasm`, through LLVM instead of the gc
  // runtime: a much smaller/leaner wasm than `GOOS=wasip1`. A real wasm-band rival
  // (reuses the Go corpus, no new sources). Limited stdlib — cases it can't compile
  // surface as honest coverage misses.
  tinygo: {
    name: 'TinyGo → wasm (V8)',
    available: c => !!c.go && has('tinygo'),
    bin: tinygoWasmPath,
    run: c => tryRun('tinygo', c, () => {
      execFileSync('tinygo', ['build', ...LANE_FLAGS.tinygo, '-o', tinygoWasmPath(c), c.go], { cwd: BENCH_DIR, stdio: 'pipe' })
    }, ['node', '--no-warnings', join(LIB, 'run-wasi.mjs'), tinygoWasmPath(c)]),
  },
  // MoonBit — its own wasm-first language, compiled to the linear-memory `wasm`
  // backend and run in node's V8 like the other rivals' wasm, with the host moonrun
  // (MoonBit's own V8 runner) gives it: WASI's fd_write and a monotonic clock
  // (_lib/run-moonbit.mjs). moonrun runs a module once, with no hook for the pass rule's
  // next instance. The case .mbt drops into a generated single-package project alongside
  // the shared _lib/bench.mbt helper; `moon build --release` emits the standalone wasm.
  moonbit: {
    name: 'MoonBit → wasm (V8)',
    available: c => !!c.mbt && has('moon'),
    bin: moonbitWasmPath,
    run: c => tryRun('moonbit', c, () => {
      const proj = moonbitProjDir(c)
      mkdirSync(join(proj, 'src'), { recursive: true })
      writeFileSync(join(proj, 'moon.mod'), 'name = "bench/case"\nversion = "0.1.0"\n')
      writeFileSync(join(proj, 'src', 'moon.pkg'), 'import {\n  "moonbitlang/core/bench" @bench,\n}\noptions(\n  "is-main": true,\n)\n')
      copyFileSync(MOONBIT_LIB, join(proj, 'src', 'bench.mbt'))
      copyFileSync(c.mbt, join(proj, 'src', 'main.mbt'))
      execFileSync('moon', ['build', '--target', 'wasm', '--release', '--target-dir', join(proj, '_b')], { cwd: proj, stdio: 'pipe' })
    }, ['node', '--no-warnings', join(LIB, 'run-moonbit.mjs'), moonbitWasmPath(c)]),
  },
}

// Exact invocation per target — emitted into results.json meta so the bench
// page methodology table renders from data, not a hand-maintained copy.
// <case> stands for the case id.
const TARGET_CMDS = {
  nat: 'clang -O3 -march=native -ffp-contract=off <case>.c -lm',
  natgcc: 'gcc -O3 -ffp-contract=off <case>.c -lm',
  rust: 'rustc -C opt-level=3 -C target-cpu=native <case>.rs',
  go: 'go build -ldflags="-s -w" <case>.go',
  zig: 'zig build-exe <case>.zig -O ReleaseFast -lc (shared _lib/bench.zig)',
  numpy: 'python3 <case>.npy.py',
  wat: 'wat2wasm <case>.wat → node run-wat.mjs (V8 wasm)',
  v8: 'node run-v8.mjs <case>.js',
  deno: 'deno run --allow-read --allow-env run-v8.mjs <case>.js',
  bun: 'bun run-v8.mjs <case>.js',
  spidermonkey: 'js <case>-flat.js',
  jsc: 'jsc <case>-flat.js',
  shermes: 'shermes -O <case>-flat.js -o <case>-shermes (Hermes VM linked as a shared library, counted in the size; Date.now clock, ms) → run binary',
  graaljs: 'graaljs <case>-flat.js',
  'porf-native': 'porf native <case>-porf-flat.js -o <case>-porfnat (AOT via C, default cc -O3; LTO follows Porffor build mode) → run binary',
  scriptc: 'scriptc build <case>-native-flat.js -o <case>-scriptc (default release optimization, static runtime) → run binary',
  tslang: 'tslang --emit=exe --opt --opt_level=3 --relocation-model=pic --obj=tslang-clock.o <case>-tslang.ts -o <case>-tslang (unchanged JS saved as .ts; clock_gettime host timer) → run binary',
  perry: 'perry compile <case>-native-flat.js -o <case>-perry --fp-contract off --cache-dir <build>/perry-cache (default LLVM optimization, native CPU, linked runtime + GC) → run binary',
  tsn: 'tsn build --release <case>-native-flat.js -o <case>-tsn (its C backend: the emitted C built at -O2 -ffp-contract=off by clang on macOS, gcc on Linux; linked runtime + GC) → run binary',
  tov: 'tov build <case>.tov -o <case>-tov (default -O3, checked integer overflow; C via clang -ffp-contract=off) → run binary',
  goose: 'goose build <case>.goose -o <case>-goose (release defaults: -O2 inlining, the emitted C built at -O2 by the C compiler goose finds) → run binary',
  bend: 'bend <case>.bend -o <case>-bend (release default: the emitted C built by clang -std=c11 -O3) → <case>-bend +RTS --threads 1 --gpu off -RTS (one core, no GPU)',
  nish: 'nish <case>.nish.ts --allow-panics --link <case>-nish --profile speed (the flags of nish\'s own benchmarks: clang -O3 -flto, a check kept where a range is not proven) → run binary',
  blood: 'BLOOD_CPU=native blood build --lto thin -o <case>-blood (release default clang -O3 -ffp-contract=off; bounds and overflow checked) → run binary',
  'bloodjs-aot': 'bloodjs --aot <case>-aot.js -o bloodjs-aot.blood (the unchanged JS, its main the module\'s one system); BLOOD_CPU=native blood build --opt 3 --lto thin -o <case>-bloodjs-aot → run binary',
  bloodjs: 'bloodjs --unlimited --max-mem 0 <case>-flat.js (its interpreter, native); fenced interpreter reference',
  ftlc: 'ftlc -O3 -march=native <case>.c -lm (no multiply-add fused; -march is read on x86-64, ignored on arm64)',
  'jz-base': 'the same builds by the checkout at JZ_BASE_ROOT, of its copy of the case (meta.base) → node (V8 wasm)',
  'jz-wasmtime': 'jz --host wasi -O3 <case>.js → wasmtime --invoke main',
  'jz-w2c': 'jz --host wasi -O3 --no-tail-call → wasm2c → native postprocess → clang -O3 -mcpu/-march=native -flto -mllvm -min-jump-table-entries=13 (x86: -mllvm -x86-cmov-converter=false)',
  'jz-w2c2': 'jz --host wasi -O3 --no-tail-call → w2c2 → clang -O3 -ffp-contract=off',
  jawsm: 'jawsm <case>.js → node (V8 wasm)',
  javy: 'javy compile <case>-flat.js → node (V8 wasm) · fenced interpreter reference',
  js2wasm: 'js2wasm <case>-flat.js --target node (JS-host WasmGC; wasm-opt where installed) → node (V8 wasm, its generated imports helper)',
  'qjs-wasi': 'qjs-wasi.wasm /case/<case>-flat.js (QuickJS-NG WASI build, the script preopened) → node (V8 wasm) · fenced interpreter reference',
  'componentize-qjs': 'componentize-qjs --wit bench.wit --js <case>-cqjs.js --sync (QuickJS + Wizer; entry exported as wasi:cli/run, console and clock over WASI) → wasmtime run · fenced interpreter reference',
  'componentize-js': 'jco componentize <case>-sm.js --wit bench.wit --disable http fetch-event (StarlingMonkey + Wizer; entry exported as wasi:cli/run) → wasmtime run · fenced interpreter reference',
  moonbit: 'moon build --target wasm --release <case>.mbt → node (V8 wasm, moonrun\'s imports)',
  // the claim lanes: the strings of the flags their builds read (bench/claims.mjs)
  ...LANE_CMDS,
}

const allCases = discoverCases()
const caseById = Object.fromEntries(allCases.map(c => [c.id, c]))
const targetIds = Object.keys(targets)
const targetIdWidth = Math.max(11, ...targetIds.map(id => id.length))
let selectedCases = allCases.map(c => c.id)
let selectedTargets = targetIds

// --json[=path]: write bench/results.json (consumed by bench/index.html) plus
// per-case browser wasm artifacts under bench/web/ for the live in-page runner.
// --emit-web: write only bench/web/*.wasm (skip all measurement) — the cheap
// path pages.yml runs to (re)build the live-runner artifacts at deploy time.
let JSON_PATH = null
let EMIT_WEB = false
let NO_WEB_EMIT = false
// --paired[=N]: the release-verdict measurement protocol. Each case first runs
// one UNCOUNTED warm round (builds every artifact once — tryRun memoizes the
// prep — and heats caches), then N counted rounds (default 4), each executing
// the targets in ABBA order (forward then reverse WITHIN the round) so both
// position classes contribute equally to every round — a per-round value is
// the mean of its two position-symmetric runs, killing the first-runner bias
// a plain alternating order only halves. Verdict: per-round ratios vs the
// first selected target, median of ratios (never cross-run absolutes),
// persisted under cases[id].paired when --json is on. The normal table/json
// rows still get each target's median-of-round values. Use focused:
// `bench.mjs --paired --targets=jz,as shapes --json`.
let PAIRED = 0
// --merge (composes with --json[=path], bench/README.md Piece 1):
// a fast jz-only refresh writes just the selected (case,target) rows into the
// existing file at JSON_PATH — every other row is byte-preserved — instead of
// --json's plain whole-file rewrite. REFUSES (nonzero exit, no write —
// audit-#12 item 4) when there's no PREV to merge into (JSON_PATH missing or
// unparseable) or when the merge would drop a case/target PREV had, unless
// --merge-allow-shrink opts in. Was previously a silent no-op-into-full-write
// on a missing/corrupt PREV — the exact shape that once dropped 59/60 cases
// from bench/results.json. ALSO refuses (audit-#13 hygiene item 2a) when the
// resulting meta.partial has no anchors backing it (neither this run's
// --verify-anchors nor a carried prior PASS) — see --allow-unanchored below.
let MERGE = false
// --merge-allow-shrink (audit-#12 item 4): the explicit escape hatch for a
// DELIBERATE corpus change — dropping a case/target on purpose, or starting
// a --merge over a fresh/corrupt file on purpose. Without it, --merge below
// refuses rather than silently narrowing the corpus.
let MERGE_ALLOW_SHRINK = false
// --verify-anchors[=N] (design Piece 2): after the selected measurement,
// re-measure N fixed rival rows and compare fresh vs the stored evidence —
// the honest check that machine state hasn't drifted since that evidence was
// recorded. Default 3 (the whole seed set below).
let VERIFY_ANCHORS = 0
// --allow-unanchored (audit-#13 hygiene item 2a): the explicit escape hatch
// for the partial+unanchored write guard below — a --merge write is refused
// by default when the resulting meta.partial is true and no anchors
// verification (this run's --verify-anchors, or a carried prior PASS from
// PREV.meta.anchors) backs it. The a9269390 manual restore proved this hole:
// a narrow --merge with neither flag can drop/stale anchors silently.
let ALLOW_UNANCHORED = false
// --contenders[=N]: measure what can contest a case — jz, the N fastest rivals of
// each claim class by the stored evidence (bench/claims.mjs contenders) and
// Porffor — instead of every lane. A far slower rival keeps its stored row (with
// --merge) or is simply absent; the per-case verdict needs only the lanes that
// could lead. A case with no stored evidence measures every selected lane.
// Default 2: the two nearest rivals per class. --targets narrows further.
let CONTENDERS = 0
// --paired-targets=a,b,…: under --paired, pair only these lanes, in this order (the
// first is the ratio base, so name jz first); every other selected lane runs once,
// in the same case on the same machine. The release protocol pairs the claim lanes
// and times the rest once (bench/shards.mjs).
let PAIRED_TARGETS = null
// --list: print the selected cases in corpus order and exit (bench/shards.mjs plans from it).
let LIST = false
// --passes=first (or JZ_BENCH_PASSES=first): every lane times its first pass alone, the
// protocol before the pass rule (_lib/passes.js), for comparing the two. The runners
// read the variable; the shells run the plain script (runFlat).
// (a count of passes is the state check's own, set for its one process: a dataset timed
// by a count would name the rule as its protocol)
if (process.env.JZ_BENCH_PASSES && process.env.JZ_BENCH_PASSES !== 'first') {
  console.error(`JZ_BENCH_PASSES=${process.env.JZ_BENCH_PASSES}: bench.mjs times by the pass rule, or by 'first'`)
  process.exit(1)
}
let FIRST_PASS_ONLY = process.env.JZ_BENCH_PASSES === 'first'
for (const arg of process.argv.slice(2)) {
  if (arg.startsWith('--targets=')) selectedTargets = arg.slice(10).split(',').filter(Boolean)
  else if (arg === '--passes=first') { FIRST_PASS_ONLY = true; process.env.JZ_BENCH_PASSES = 'first' }
  else if (arg === '--paired') PAIRED = 4
  else if (arg.startsWith('--paired=')) PAIRED = Math.max(2, +arg.slice(9) || 4)
  else if (arg.startsWith('--paired-targets=')) PAIRED_TARGETS = arg.slice(17).split(',').filter(Boolean)
  else if (arg === '--list') LIST = true
  else if (arg.startsWith('--cases=')) selectedCases = arg.slice(8).split(',').filter(Boolean)
  else if (arg.startsWith('--workloads=')) selectedCases = arg.slice(12).split(',').filter(Boolean)
  else if (arg === '--json') JSON_PATH = join(BENCH_DIR, 'results.json')
  else if (arg.startsWith('--json=')) JSON_PATH = resolve(arg.slice(7))
  else if (arg === '--emit-web') EMIT_WEB = true
  else if (arg === '--no-web') NO_WEB_EMIT = true
  else if (arg === '--merge') MERGE = true
  else if (arg === '--merge-allow-shrink') MERGE_ALLOW_SHRINK = true
  else if (arg === '--verify-anchors') VERIFY_ANCHORS = 3
  else if (arg.startsWith('--verify-anchors=')) VERIFY_ANCHORS = Math.max(1, +arg.slice(17) || 3)
  else if (arg === '--allow-unanchored') ALLOW_UNANCHORED = true
  else if (arg === '--contenders') CONTENDERS = 2
  else if (arg.startsWith('--contenders=')) CONTENDERS = Math.max(1, +arg.slice(13) || 2)
  // Bare args are CASES first (the documented `bench.mjs mat4` form): `jz` is
  // both a case (the self-compile compiler workload) and a target — the case
  // wins; select the target via --targets=jz.
  else if (caseById[arg]) selectedCases = [arg]
  else if (targetIds.includes(arg)) selectedTargets = [arg]
  else { console.error(`unknown case/target: ${arg}`); process.exitCode = 2 }
}
const jsonOut = { meta: null, cases: {} }
if (process.exitCode) process.exit(process.exitCode)

for (const id of selectedTargets) if (!targets[id]) { console.error(`unknown target: ${id}`); process.exit(2) }
for (const id of selectedCases) if (!caseById[id]) { console.error(`unknown case: ${id}`); process.exit(2) }
if (PAIRED_TARGETS && !PAIRED) { console.error('--paired-targets needs --paired'); process.exit(2) }
for (const id of PAIRED_TARGETS ?? []) if (!selectedTargets.includes(id)) { console.error(`--paired-targets: ${id} is not a selected target`); process.exit(2) }
if (LIST) { console.log(allCases.map(c => c.id).filter(id => selectedCases.includes(id)).join('\n')); process.exit(0) }

// Stored evidence, loaded before any write:
//   PREV   — the file already at JSON_PATH, if any. --merge's own scope: it
//            only activates "when results.json already exists at the target
//            path" (design Piece 1). Also the first parity authority below;
//            every refresh scores against an established reference checksum,
//            never a majority vote over the rows this run happens to touch.
//   CANONICAL — committed checksums also fill holes in an older failed snapshot.
//   ANCHOR_BASE — PREV if present, else the canonical committed
//            bench/results.json — --verify-anchors' drift baseline (design
//            Piece 2: "the fresh results.json at HEAD is the anchor
//            baseline"). Falls back to canonical so `--verify-anchors` works
//            standalone (no --json) and so a first --merge into a fresh
//            scratch path still has something to compare against.
const loadJson = p => { try { return JSON.parse(readFileSync(p, 'utf8')) } catch { return null } }
const CANONICAL_RESULTS = join(BENCH_DIR, 'results.json')
const JSON_EXISTS = !!(JSON_PATH && existsSync(JSON_PATH))
const PREV = JSON_EXISTS ? loadJson(JSON_PATH) : null
const CANONICAL = loadJson(CANONICAL_RESULTS)
const ANCHOR_BASE = PREV || CANONICAL
// The lanes measured for a case: every selected one, or under --contenders those
// the stored evidence ranks as able to contest it, among the lanes available here
// (a rival without its toolchain or source yields its place to the next).
const caseTargets = c => {
  if (!CONTENDERS) return selectedTargets
  const here = selectedTargets.filter(tid => targets[tid].available(c))
  const picked = contenders(ANCHOR_BASE?.cases?.[c.id], CONTENDERS, here)
  return picked.length > 1 ? picked : selectedTargets
}

// --merge shrink-guard (audit-#12 item 4): an agent's naive `--merge` once
// silently degraded to a plain full-file overwrite when PREV failed to load
// (dropped 59/60 cases — recovered by hand). Refuse BEFORE doing any
// measurement work, not just before the write, so a doomed invocation fails
// fast: --merge with no PREV to merge into (missing or unparseable file at
// JSON_PATH) is refused unless --merge-allow-shrink opts into starting over.
if (MERGE && !PREV && !MERGE_ALLOW_SHRINK) {
  console.error(JSON_EXISTS
    ? `--merge: ${JSON_PATH} exists but failed to parse — refusing to risk overwriting possibly-corrupt evidence with a partial run. Use --merge-allow-shrink to force a fresh write.`
    : `--merge: no existing file at ${JSON_PATH} to merge into — refusing (a bare --merge would silently become a full write of only this run's selected cases/targets, shrinking the corpus). Use --merge-allow-shrink to start fresh, or drop --merge for an ordinary --json write.`)
  process.exit(1)
}

// The pass protocol a run times by (meta.passes): the rule's constants, or 'first'. A
// dataset that names none predates the rule and timed each lane's first pass. Rows of
// two protocols are never merged, and stored rows of another are no anchor.
const PASSES = FIRST_PASS_ONLY ? 'first' : { settleMs: SETTLE_MS, firstMs: FIRST_MS }
const passesText = data => JSON.stringify(data?.meta ? data.meta.passes ?? 'first' : PASSES)
if (MERGE && PREV && passesText(PREV) !== JSON.stringify(PASSES)) {
  console.error(`--merge: ${JSON_PATH} was timed by the pass protocol ${passesText(PREV)}, this run by ${JSON.stringify(PASSES)}: refusing to mix them. A full --json run times every row by one, or --passes=first matches a dataset from before the pass rule.`)
  process.exit(1)
}

// --emit-web: compile just the page's playable cases to bench/web/ and stop — no
// measurement, no native/JS-engine toolchains. The cheap step pages.yml runs to
// (re)build the live in-page runner's artifacts at deploy. The self-compile (NO_WEB)
// is never emitted: its jz.wasm is the multi-MB compiler, a build of most of an hour.
if (EMIT_WEB) {
  const { built } = emitWebWasm(selectedCases.filter(cid => !NO_WEB.has(cid)))
  console.log(`wrote bench/web/{${built.join(',')}}.wasm`)
  process.exit(0)
}

// Per case, the timed rows with accepted checksums (dataset shape), for bench.svg.
const grid = {}
const FMA_CHECKSUMS = {
  biquad: 3650557234, fft: 4196606268, synth: 1018085448,
  nbody: 587496398, lorenz: 1903597547, raytrace: 2776628753,
  // Native Go and Porffor arm64; disabling only FMA restores 1711808418 in both.
  resample: [3397518485, 3638658781],
  // Native Go arm64; -gcflags=-d=fmahash=n restores each strict reference.
  gainclass: 359062747, slices: 3246044915, delayline: 2056124083,
}
// New cases need an independent oracle before their first measured snapshot.
// entity agrees across native C, Node, JZ, Go-Wasm and Porffor (2026-09-24).
// A case's oracle before its first stored row: V8's checksum of the case (valid
// jz is valid JS). The library cases (bench/README.md "pending") are pinned here
// until a reference refresh stores them.
const REFERENCE_CHECKSUMS = {
  entity: 1275530752,
  // the libm probes, hashed at 16 significant bits (benchlib checksumF64Near16):
  // node 25 (V8 14.1) and 22 (V8 12.4), deno 2.6 (V8 14.5), bun 1.3 (JSC) and jz at
  // 'speed', at 'speed' with relaxedFloat off, the default level and 'size' agree on each (arm64, 2026-11-14)
  deltae: 2299855818, colorconv: 3485184154, colorlch: 58790493, colorlog: 3459716430, colorpq: 3897623418,
  'stdlib-exp': 4129678277, 'stdlib-gamma': 2961059269, 'stdlib-erf': 2529385925, 'stdlib-pow': 1170594757,
  'stdlib-ddot': 187360325, 'stdlib-special': 2131273638,
  // its NaN results hashed as one encoding (the case's `checksum`): node 20, 22
  // and 25, deno, bun and jz agree on arm64. Under the raw-bits hash every
  // engine gave 2524697909 on x64, this sum with bit 31 flipped: the sign an
  // x64 NaN carries and an arm64 one does not.
  'stdlib-dists': 377214261,
  polytri: 84696351, worley: 4117862664, fabrik: 2711562489, quatmul: 3862405384,
  // three.js's math classes (checksumF64Near where sin, cos or acos feed the result):
  // node 25, deno, bun, jsc and jz agree
  threescene: 2202287547, threeanim: 1484561098, threecull: 1233517740, threegeom: 2972009138,
  // (native C, V8 and jz agree: clang -O3, node 25, jz e93a9cd3)
  sosfilter: 3613342271, movavg: 4274945053, upfirdn: 2901183035, pcmconvert: 1465809949,
  // the @audio/decode cases (scripts/decode-cases.mjs): node 25 and jz agree
  'decode-wav': 3424770831, 'decode-qoa': 1568129605, 'decode-tta': 802205439, 'decode-alac': 1512721827, 'decode-dsd': 3828901074,
  // color-space's kernels (checksumF64Near, single precision): V8, Deno, bun and jz agree
  munsell: 319975139, hsl: 782821123, hwb: 2131370600, jzazbz: 2539556348, jzczhz: 3569912359,
  cam16: 3498772996, hct: 2742489630, a98rgb: 4116453917, ipt: 3620802574,
  // JSON, Map/Set and async workloads: node 25, deno 2.6 and bun 1.3 agree on each,
  // and so does every port (Go's encoding/json for the JSON pair)
  stringify: 1432176915, jsontransform: 3050146119,
  mapstr: 1026625040, mapint: 3954235254, mapobj: 854729057, setops: 1463522228,
  async: 535752168,
  // Perry's benchmark suite (PerryTS/perry benchmarks/suite): node 25, deno 2.6 and
  // bun 1.3 agree on each, and so does every port
  jsonroundtrip: 513158889, arraydowngrade: 4159919390, arraynumeric: 2668943355,
  // eight of tsn's microbenchmarks (typenoon/tsn bench/<name>/main.ts at 46cdf39): node 25,
  // deno 2.9, bun 1.3, the jsc shell, jz and tsn 0.5.1 agree on each, and each is what
  // tsn's own program prints under node at the case's size, folded as the case folds it
  stackvm: 2643331202, alloc: 4049166284, quicksort: 3305498194, csvparse: 3887510164,
  nbodyaos: 517775882, closures: 649551143, mapfilter: 4048899838, strfind: 411205113,
  // two of nish's benchmark programs (amritk/nish bench/<name>.ts at 0.70.0): node 25,
  // deno, bun, the jsc shell and jz agree on each, spectral at single precision
  spectral: 1590348307, treesum: 557937103,
  // each pass writes a value of the running hash into the first element, so none is taken
  // once for all: native C, Rust, Go and Zig, node 25, deno, bun, AssemblyScript, MoonBit and jz agree
  dotprod: 3407563844, poly: 4243140248,
}
// The self-compile case checksums the bytes the compiler under test emits, so
// every codegen change moves its answer and no stored checksum can be its
// oracle (at a841739a every engine read DIFF against September's bytes). Its
// oracle is the compiler's source run as JS on this harness's Node (valid jz is
// valid JS): one run per case, apart from the rows it scores. A failed run
// leaves the rows unclassified, never scored against the stale bytes.
// JZ_BENCH_ORACLE=source makes it every case's: the held-out lane's programs, which
// no stored checksum may answer for before they are first run.
const SOURCE_ORACLE = new Set(['jz'])
const ALL_SOURCE_ORACLE = process.env.JZ_BENCH_ORACLE === 'source'
// A case whose source changed its checksum: its pinned reference wins over the one an
// earlier dataset stored under the old hash, until a reference run stores the new one.
const REPINNED = new Set(['deltae', 'colorconv', 'colorlch', 'colorlog', 'colorpq', 'dotprod', 'poly'])
const sourceOracle = c => {
  const r = runProc([process.execPath, join(LIB, 'run-v8.mjs'), c.js], { env: { ...process.env, JZ_BENCH_PASSES: 'first' } })
  if (r.error) console.log(`[oracle] ${c.id} FAIL: ${r.error}`)
  else console.log(`[oracle] ${c.id} source under node → cs=${r.checksum}`)
  return r.error ? null : r.checksum
}

for (const cid of selectedCases) {
  const c = caseById[cid]
  // The case's wall time on this machine, builds included: bench/shards.mjs sizes
  // shards from it.
  const caseStart = performance.now()
  const wallMs = () => Math.round(performance.now() - caseStart)
  console.log(`\n# ${c.name} (${c.id})`)
  // A failed measurement cannot erase its oracle or make a later result its own reference.
  const refCs = ALL_SOURCE_ORACLE || SOURCE_ORACLE.has(cid) ? sourceOracle(c)
    : REPINNED.has(cid) ? REFERENCE_CHECKSUMS[cid]
    : PREV?.cases?.[cid]?.ref ?? CANONICAL?.cases?.[cid]?.ref ?? REFERENCE_CHECKSUMS[cid] ?? null
  const results = []
  // Targets that were AVAILABLE (toolchain present + source exists) but failed to
  // compile or run — the honest "did not compile" signal. Distinct from a skip
  // (toolchain absent / no source for this case), which is simply not measured.
  // A failure's stage, where the run says it: 'build' (the lane's compile of the case
  // failed) or 'timeout'; any other failure is the run's own (an exit, a trap).
  const failures = []
  const recordFailure = (id, reason, r) => {
    const stage = r?.buildFailed ? 'build' : r?.timedOut ? 'timeout' : null
    if (!failures.some(f => f.id === id)) failures.push({ id, reason, ...(stage && { stage }) })
  }
  const failureRow = f => [f.id, { status: 'fail', reason: f.reason, ...(f.stage && { stage: f.stage }) }]
  let pairedInfo = null   // per-pair {ratios, median} when --paired (persisted into cases[id].paired)
  const lanes = caseTargets(c)
  if (CONTENDERS) console.log(`[contenders] ${lanes.join(' ')}`)
  const pairedLanes = !PAIRED ? [] : PAIRED_TARGETS ? PAIRED_TARGETS.filter(tid => lanes.includes(tid)) : lanes
  const singleLanes = lanes.filter(tid => !pairedLanes.includes(tid))
  if (pairedLanes.length) {
    // Order-aware paired rounds (see --paired above): reverse the target order
    // every round, verdict = median of per-round ratios vs the first target.
    const avail = pairedLanes.filter(tid => targets[tid].available(c))
    for (const tid of pairedLanes) if (!avail.includes(tid))
      console.log(`[skip] ${tid.padEnd(targetIdWidth)} ${targets[tid].name}`)
    const rounds = []   // Array<Map<tid, result>> — round-aligned so ratios pair same-round runs
    // WARM round (uncounted): builds every artifact (tryRun memoizes the prep)
    // and heats caches/tiering, so counted rounds execute prebuilt binaries
    // only — no compile churn between timed runs.
    PAIRED_REUSE = PAIRED_WARM = true
    pairedBuilt.clear()
    for (const tid of avail) {
      const r = targets[tid].run(c)
      if (r.error) {
        // a build that failed or a run past the limit will not recover in a counted round
        if (r.buildFailed || r.timedOut) recordFailure(tid, r.error, r)
        console.log(`[warm] ${tid.padEnd(targetIdWidth)} FAIL: ${r.error}${r.buildFailed || r.timedOut ? '' : '; retrying in counted rounds'}`)
        // (a jz lane's build exports no error transport: the case built with the host ABI says what it threw)
        const why = !r.buildFailed && !r.timedOut && LANE_FLAGS[tid] ? whyJz(c, tid) : null
        if (why) console.log(`[why]  ${tid.padEnd(targetIdWidth)} ${why}`)
      }
    }
    PAIRED_WARM = false
    for (let round = 0; round < PAIRED; round++) {
      // ABBA: forward then reverse within the round; per-target round value =
      // mean of the two position-symmetric runs.
      const seq = [...avail, ...[...avail].reverse()]
      const acc = new Map()
      for (const tid of seq) {
        // A failed lane cannot supply a complete paired result. Preserve its
        // error and continue the other lanes instead of repeating long builds.
        if (failures.some(f => f.id === tid)) continue
        const r = targets[tid].run(c)
        if (r.error) { recordFailure(tid, r.error, r); continue }
        if (!positiveTiming(r)) { recordFailure(tid, `counted run returned invalid median_us=${r.medianUs}`); continue }
        const a = acc.get(tid)
        if (a) a.push(r); else acc.set(tid, [r])
      }
      const m = new Map()
      for (const [tid, rs] of acc) {
        if (rs.some(r => r.checksum !== rs[0].checksum)) {
          recordFailure(tid, `counted run checksums differ: ${rs.map(r => r.checksum).join(', ')}`)
          continue
        }
        m.set(tid, { ...rs[0],
          medianUs: Math.round(rs.reduce((s, r) => s + r.medianUs, 0) / rs.length),
          firstUs: Math.round(rs.reduce((s, r) => s + r.firstUs, 0) / rs.length),
          // RSS uses both positions too; a missing measurement stays missing.
          memKb: rs.every(r => Number.isFinite(r.memKb) && r.memKb > 0)
            ? rs.reduce((s, r) => s + r.memKb, 0) / rs.length : null,
        })
      }
      rounds.push(m)
    }
    for (const tid of avail) {
      const checksums = new Set(rounds.map(m => m.get(tid)?.checksum).filter(x => x != null))
      if (checksums.size > 1) recordFailure(tid, `counted round checksums differ: ${[...checksums].join(', ')}`)
    }
    PAIRED_REUSE = false
    const failedIds = new Set(failures.map(f => f.id))
    for (const tid of avail) {
      if (failedIds.has(tid)) continue
      const rs = rounds.map(m => m.get(tid)).filter(Boolean)
      if (!rs.length) continue
      const med = [...rs].sort((a, b) => a.medianUs - b.medianUs)[rs.length >> 1]
      // memory: cross-round median (peak RSS is stable run-to-run; median kills a stray outlier)
      const mems = rs.map(r => r.memKb)
      med.memKb = mems.every(x => x != null) ? mems.sort((a, b) => a - b)[mems.length >> 1] : null
      // the first pass's cross-round median, beside the counted one's
      med.firstUs = rs.map(r => r.firstUs).sort((a, b) => a - b)[rs.length >> 1]
      console.log(`[paired] ${tid.padEnd(targetIdWidth)} rounds ${rs.map(r => r.medianUs).join(' ')} µs → median ${med.medianUs} µs (first pass ${med.firstUs} µs)  cs=${med.checksum}`)
      results.push(med)
    }
    // Against the first lane, and the exact lane against every lane past it: the base of
    // the exact wasm class is paired with the same rivals (bench/claims.mjs CLASS_BASE).
    const pairs = avail.slice(1).map(tid => [avail[0], tid])
    if (avail[0] !== 'jz-exact' && avail.includes('jz-exact'))
      for (const tid of avail.slice(avail.indexOf('jz-exact') + 1)) pairs.push(['jz-exact', tid])
    for (const [base, tid] of pairs) {
      if (failedIds.has(base) || failedIds.has(tid)) continue
      const ratios = rounds
        .filter(m => m.has(base) && m.has(tid))
        // (a lane timed on its first pass meets the other's first pass: pairedUs)
        .map(m => pairedUs(m.get(base), m.get(tid)) / pairedUs(m.get(tid), m.get(base)))
        .sort((a, b) => a - b)
      if (!ratios.length) continue
      const med = ratios[ratios.length >> 1]
      console.log(`[paired] ${base}/${tid} per-round ratios ${ratios.map(r => r.toFixed(3)).join(' ')} → median ${med.toFixed(3)}×`)
      ;(pairedInfo ??= {})[`${base}/${tid}`] = { ratios: ratios.map(r => +r.toFixed(4)), median: +med.toFixed(4) }
    }
  }
  for (const tid of singleLanes) {
    const t = targets[tid]
    if (!t.available(c)) {
      console.log(`[skip] ${tid.padEnd(targetIdWidth)} ${t.name}`)
      continue
    }
    process.stdout.write(`[run]  ${tid.padEnd(targetIdWidth)} ${t.name} … `)
    const r = t.run(c)
    if (r.error) { console.log(`FAIL: ${r.error}`); recordFailure(tid, r.error, r); continue }
    // (test/bench.js reads `<n> µs  cs=<n>` off this line)
    console.log(`${r.medianUs} µs  cs=${r.checksum}  (${r.passes} pass${r.passes === 1 ? '' : 'es'}, the first ${r.firstUs} µs)`)
    results.push(r)
  }

  // A target-only refresh can legitimately have zero successful rows (for
  // example the full jz×jz lab cell). Persist the attempted failure anyway:
  // the old early-continue silently carried a months-old failure + measuredAt,
  // making the page and provenance lie about what this run just observed.
  if (!results.length) {
    if (JSON_PATH && failures.length) jsonOut.cases[c.id] = {
      name: c.name, ref: refCs,
      targets: Object.fromEntries(failures.map(failureRow)),
      wallMs: wallMs(),
    }
    continue
  }

  const fmtSize = bytes => {
    if (bytes == null) return '—'
    if (bytes < 1024) return `${bytes} B`
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} kB`
    return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
  }
  // `linked`: the shared libraries an artifact cannot run without, counted in.
  // Each counts as a release ships it, without debug info or symbol names
  // (_lib/release-bytes.js), measured on a copy.
  const sizeOf = id => {
    const t = targets[id]
    if (!t.bin) return null
    try {
      const paths = [t.bin(c), ...t.linked?.(c) ?? []]
      return paths.every(p => p && existsSync(p)) ? paths.reduce((s, p) => s + releaseBytes(p, join(caseBuild(c), '.strip')), 0) : null
    } catch (e) { console.warn(`[bench] ${id} size unmeasured: ${e.message.split('\n')[0]}`); return null }
  }

  for (const r of results) r.bytes = sizeOf(r.id)
  // (test/bench.js reads the sizes off this line: the table rounds them to a tenth of a kB)
  console.log(`[bytes] ${results.filter(r => r.bytes != null).map(r => `${r.id}=${r.bytes}`).join(' ')}`)
  // Known FMA-fusion parity classes (Go's arm64 backend fuses a*b+c to
  // FMADDD by default, so its recurrence/butterfly rounding differs
  // by the last ulp; still IEEE-correct, same algorithm). Each alternative is
  // independently verified; different backends can fuse different operations.
  const fmaCs = FMA_CHECKSUMS[c.id]

  // A checksum becomes evidence only against an established reference. Full
  // refreshes retain the prior canonical answer just like partial merges; a
  // new case with no reference stays unclassified until its oracle is pinned.
  const parityOf = checksum => classifyBenchmarkChecksum(checksum, refCs, fmaCs)
  const correctResults = results.filter(r => {
    const parity = parityOf(r.checksum)
    return parity === 'ok' || parity === 'fma'
  })
  const correctTimedResults = correctResults.filter(positiveTiming)
  if (pairedInfo) {
    const correctIds = new Set(correctTimedResults.map(r => r.id))
    for (const key of Object.keys(pairedInfo))
      if (key.split('/').some(tid => !correctIds.has(tid))) delete pairedInfo[key]
    if (!Object.keys(pairedInfo).length) pairedInfo = null
  }
  // Record correct-result medians for the geomean SVG (a DIFF result is excluded).
  grid[cid] = { targets: Object.fromEntries(correctTimedResults.map(r => [r.id, { medianUs: r.medianUs, parity: parityOf(r.checksum) }])) }
  const nat = correctTimedResults.find(r => r.id === 'nat')
  const baseline = nat || [...correctTimedResults].sort((a, b) => a.medianUs - b.medianUs)[0]

  if (JSON_PATH) {
    jsonOut.cases[c.id] = {
      name: c.name,
      samples: results[0].samples, stages: results[0].stages, runs: results[0].runs,
      ref: refCs,
      targets: Object.fromEntries([
        ...results.map(r => [r.id, {
          medianUs: r.medianUs,
          // the first pass's median: what a cold run costs (the counted one where it ran alone)
          firstUs: r.firstUs,
          // the passes its process ran: 1 where the first was FIRST_MS or more, or ran alone
          passes: r.passes,
          // a JS lane on a case whose main carries state between calls: its first pass counted
          ...(r.settled === false && { settled: false }),
          bytes: r.bytes ?? null,
          memKb: r.memKb ?? null,
          parity: parityOf(r.checksum),
        }]),
        // Attempted-but-failed targets carry their reason (no medianUs) so the page
        // can render coverage honestly instead of silently dropping the row.
        ...failures.map(failureRow),
      ]),
      // --paired: order-symmetric per-round ratios + median (the release
      // verdict form — consumers gate on these, never cross-run absolutes).
      ...(pairedInfo && { paired: pairedInfo }),
      wallMs: wallMs(),
    }
  }

  console.log()
  console.log(`samples=${results[0].samples} stages=${results[0].stages} runs=${results[0].runs} reference_checksum=${refCs}`)
  const fmtMem = kb => kb == null ? '—' : kb < 1024 ? `${kb} kB` : `${(kb / 1024).toFixed(1)} MB`
  console.log(`  ${'target'.padEnd(28)}  ${'median'.padStart(10)}  ${'first pass'.padStart(10)}  ${'×base'.padStart(8)}  ${'throughput'.padStart(10)}  ${'size'.padStart(10)}  ${'mem'.padStart(9)}  ${'parity'.padStart(8)}`)
  console.log(`  ${'-'.repeat(28)}  ${'-'.repeat(10)}  ${'-'.repeat(10)}  ${'-'.repeat(8)}  ${'-'.repeat(10)}  ${'-'.repeat(10)}  ${'-'.repeat(9)}  ${'-'.repeat(8)}`)
  for (const r of [...results].sort((a, b) => a.medianUs - b.medianUs)) {
    const ms = (r.medianUs / 1000).toFixed(2) + ' ms', first = (r.firstUs / 1000).toFixed(2) + ' ms'
    const ratio = baseline && positiveTiming(r) ? (r.medianUs / baseline.medianUs).toFixed(2) + '×' : '–'
    const throughput = positiveTiming(r) ? (r.samples / r.medianUs).toFixed(2) : '–'
    const size = fmtSize(r.bytes)
    const parity = parityOf(r.checksum)
    console.log(`  ${targets[r.id].name.padEnd(28)}  ${ms.padStart(10)}  ${first.padStart(10)}  ${ratio.padStart(8)}  ${throughput.padStart(10)}  ${size.padStart(10)}  ${fmtMem(r.memKb).padStart(9)}  ${parity.padStart(8)}`)
  }
}

// --verify-anchors[=N] (design Piece 2, bench/README.md): a fast
// jz-only refresh trusts the STORED rival rows unchanged — the honest
// question is whether this machine still produces the same numbers for them.
// Seed set kept as a hand-picked const, not computed: the (case,target) pairs
// with the lowest historical run-to-run variance among rival lanes that are
// each the best-rival for at least one claims case (test/bench-claims.js
// CLAIM_RIVALS) — c-wasm's toolchain (zig cc → wasm32-wasi, no libc, static
// memory layout, no GC) and AS's asc -O3 output are both structurally
// low-variance builds, and mat4/fft/synth are tight, allocation-free numeric
// kernels. Shared-runner noise can still exceed the tolerance; a failed
// anchor means the stored timing cannot be certified by this invocation.
const ANCHORS = [
  { case: 'mat4', target: 'c-wasm' },
  { case: 'fft', target: 'c-wasm' },
  { case: 'synth', target: 'as' },
]
// Within 10%: same machine state, stored rival evidence still trustworthy.
// Wider than the WASM_BAND_TOL (1.08) claims use for jz-vs-rival comparisons —
// this tolerance is for the SAME toolchain's output against itself run-to-run,
// which should be tighter than a cross-toolchain claim band, but the anchors
// intentionally run cold (no warm round, unlike --paired) so a little more
// slack is honest here.
const ANCHOR_TOL = 1.10
let anchorsResult = null
if (VERIFY_ANCHORS) {
  const chosen = ANCHORS.slice(0, VERIFY_ANCHORS)
  const pairs = []
  const driftLines = []
  console.log(`\n# --verify-anchors (${chosen.length} rival row${chosen.length === 1 ? '' : 's'} vs stored evidence)`)
  for (const { case: cid, target: tid } of chosen) {
    const key = `${tid}×${cid}`
    const c = caseById[cid]
    const t = targets[tid]
    const storedRow = ANCHOR_BASE?.cases?.[cid]?.targets?.[tid]
    if (!c || !t) {
      driftLines.push(`${key}: unknown case/target`)
      pairs.push({ case: cid, target: tid, storedUs: null, freshUs: null, ratio: null, pass: false })
      continue
    }
    if (passesText(ANCHOR_BASE) !== JSON.stringify(PASSES)) {
      driftLines.push(`${key}: the stored evidence was timed by the pass protocol ${passesText(ANCHOR_BASE)}, this run by ${JSON.stringify(PASSES)}`)
      pairs.push({ case: cid, target: tid, storedUs: storedRow?.medianUs ?? null, freshUs: null, ratio: null, pass: false })
      continue
    }
    if (!timedBenchmarkRow(storedRow)) {
      driftLines.push(`${key}: no accepted stored baseline to compare against (run a full --json refresh first)`)
      pairs.push({ case: cid, target: tid, storedUs: null, freshUs: null, ratio: null, pass: false })
      continue
    }
    if (!t.available(c)) {
      driftLines.push(`${key}: target unavailable on this machine`)
      pairs.push({ case: cid, target: tid, storedUs: storedRow.medianUs, freshUs: null, ratio: null, pass: false })
      continue
    }
    process.stdout.write(`[anchor] ${key.padEnd(targetIdWidth + 12)} … `)
    const r = t.run(c)
    if (r.error) {
      console.log(`FAIL: ${r.error}`)
      driftLines.push(`${key}: re-measure failed: ${r.error}`)
      pairs.push({ case: cid, target: tid, storedUs: storedRow.medianUs, freshUs: null, ratio: null, pass: false })
      continue
    }
    const ref = ANCHOR_BASE.cases[cid]?.ref
    const parity = classifyBenchmarkChecksum(r.checksum, ref, FMA_CHECKSUMS[cid])
    if (!positiveTiming(r) || ref == null || (parity !== 'ok' && parity !== 'fma')) {
      const reason = !positiveTiming(r) ? `invalid median_us=${r.medianUs}`
        : ref == null ? 'missing checksum reference' : `checksum ${r.checksum} differs from reference ${ref}`
      console.log(`FAIL: ${reason}`)
      driftLines.push(`${key}: ${reason}`)
      pairs.push({ case: cid, target: tid, storedUs: storedRow.medianUs,
        freshUs: positiveTiming(r) ? r.medianUs : null, ratio: null, pass: false })
      continue
    }
    const ratio = Math.max(r.medianUs, storedRow.medianUs) / Math.min(r.medianUs, storedRow.medianUs)
    const pass = ratio <= ANCHOR_TOL
    console.log(`${r.medianUs} µs (stored ${storedRow.medianUs} µs) → ${ratio.toFixed(3)}× ${pass ? 'PASS' : 'DRIFT'}`)
    if (!pass) driftLines.push(`${key}: fresh ${r.medianUs}µs vs stored ${storedRow.medianUs}µs = ${ratio.toFixed(3)}× (tol ${ANCHOR_TOL}×)`)
    pairs.push({ case: cid, target: tid, storedUs: storedRow.medianUs, freshUs: r.medianUs, ratio: +ratio.toFixed(4), pass })
  }
  const pass = pairs.length > 0 && pairs.every(p => p.pass)
  anchorsResult = { pairs, ratios: Object.fromEntries(pairs.map(p => [`${p.target}×${p.case}`, p.ratio])), pass }
  if (pass) {
    console.log(`[anchors] PASS — stored rival evidence certified still-valid at today's machine state (${pairs.length}/${pairs.length} within ${ANCHOR_TOL}×)`)
  } else {
    console.error(`[anchors] DRIFT DETECTED — stored evidence no longer matches this machine:\n  ${driftLines.join('\n  ')}\n[anchors] a full recontest is due (engine/OS/machine changed since the stored evidence was recorded)`)
    process.exitCode = 1
  }
}

// Regenerate bench/bench.svg only when every case and every chart target were
// selected. A case-filtered or target-filtered run must not clobber the committed
// artifact with a partial chart. ratio = geomean(engine / jz) over correct-result
// cases both ran.
const svgCases = allCases.map(c => c.id)
if (completeBenchSvgRun(SVG_TARGETS, selectedTargets, svgCases, selectedCases)) {
  const { rows, cases: n } = svgRows(Object.fromEntries(selectedCases.map(cid => [cid, grid[cid] ?? { targets: {} }])))
  if (completeBenchSvgRun(SVG_TARGETS, selectedTargets, svgCases, selectedCases, rows)) {
    renderBenchSvg(rows, n)
    console.log(`\nwrote bench/bench.svg — ${rows.map(r => `${r.label} ${r.ratio.toFixed(2)}×`).join('  ')}`)
  }
}

// Compile the page's playable cases to bench/web/<case>.wasm for the live
// in-browser runner. Default js-host lowering, so jz/interop's instantiate()
// wires console/perf with zero custom imports; a graph case's host adapters
// become throwing modules (stubAdapters), as in its standalone build. The compile
// is timed (median of 3) — the same number the page measures live in the
// visitor's tab. A case with a module graph (WEB_BUNDLED) also gets
// bench/web/<case>.js, its JavaScript bundled to one module for the page's JS row:
// the site serves no node_modules. A build that uses relaxed SIMD also gets
// bench/web/<case>.portable.wasm, for an engine without it (scripts/portable.mjs).
// Returns { built:[ids], compileMs:{id} };
// callers pass the playable set, so the self-compile's wasm is never written.
function emitWebWasm(caseIds) {
  mkdirSync(WEB_DIR, { recursive: true })
  const built = []
  const compileMs = {}
  for (const cid of caseIds) {
    const c = caseById[cid]
    // the JS row plays whether or not jz compiles the case
    if (WEB_BUNDLED.has(cid)) try {
      writeFileSync(join(WEB_DIR, `${c.id}.js`), esbuildSync().buildSync({
        entryPoints: [c.js], bundle: true, format: 'esm', write: false, platform: 'neutral',
        mainFields: ['module', 'main'], conditions: ['import'],
        alias: Object.fromEntries((HOST_ADAPTERS[c.id] ?? []).map(name => [name, HOST_STUB])),
        logLevel: 'silent',
      }).outputFiles[0].text)
    } catch (e) {
      console.error(`[web] ${cid}.js: ${String(e.message || e).split('\n')[0]}`)
    }
    try {
      const isWatr = c.id === 'watr'
      const isGraph = GRAPH_CASES.has(c.id)
      let code, modules
      if (isGraph) {
        let imports
        ;({ code, modules, imports } = graphSources(c, resolveModuleGraph))
        stubAdapters(modules, imports)
        modules[resolve(LIB, 'benchlib.js')] = readFileSync(join(LIB, 'benchlib.js'), 'utf8')
      } else {
        code = readFileSync(c.js, 'utf8')
        modules = {
          '../_lib/benchlib.js': readFileSync(join(LIB, 'benchlib.js'), 'utf8'),
          ...(isWatr ? watrModuleSources() : {}),
        }
      }
      const opts = { modules, optimize: { level: 'speed' }, ...caseMemory(c) }
      let wasm
      const times = []
      for (let i = 0; i < 3; i++) {
        const t0 = performance.now()
        wasm = compile(code, opts)
        times.push(performance.now() - t0)
      }
      writeWasm(join(WEB_DIR, `${c.id}.wasm`), compile, code, opts, wasm)
      compileMs[cid] = +times.sort((a, b) => a - b)[1].toFixed(1)
      built.push(cid)
    } catch (e) {
      console.error(`[web] ${cid}: ${String(e.message || e).split('\n')[0]}`)
    }
  }
  return { built, compileMs }
}

// ── --json: machine-readable snapshot + browser wasm artifacts ───────────────
if (JSON_PATH) {
  const ver = cmd => versionText(cmd).trim().split('\n')[0] || null
  const usedTargets = new Set()
  for (const c of Object.values(jsonOut.cases)) for (const tid of Object.keys(c.targets)) usedTargets.add(tid)
  jsonOut.meta = {
    date: new Date().toISOString().slice(0, 16).replace('T', ' ') + ' UTC',
    commit: gitHead(ROOT),
    // The commit `jz-base` rows were compiled by.
    ...(JZ_BASE_ROOT && usedTargets.has('jz-base') && { base: gitHead(JZ_BASE_ROOT) }),
    host: { platform: process.platform, arch: process.arch, cpu: cpus()[0]?.model ?? null,
      ...(process.env.JZ_BENCH_HOST_NOTE && { note: process.env.JZ_BENCH_HOST_NOTE }) },
    versions: Object.fromEntries(Object.entries({
      jz: JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).version,
      // the codegen dependency the claims gate cross-checks (test/bench-claims.js
      // freshness): evidence compiled with a different watr than installed is stale.
      watr: JSON.parse(readFileSync(join(ROOT, 'node_modules/watr/package.json'), 'utf8')).version,
      node: process.version,
      asc: has('asc') && ver('asc'),
      // Includes checkout HEAD when available; also invalidates the prep cache.
      porffor: has(PORF_BIN) && porfIdentity(),
      scriptc: has(SCRIPTC_BIN) && ver(SCRIPTC_BIN),
      shermes: has(SHERMES_BIN) && ver(SHERMES_BIN),
      'quickjs-ng': !!QJS_WASI && existsSync(QJS_WASI) &&
        spawnSync('node', ['--no-warnings', join(LIB, 'run-qjs-wasi.mjs'), QJS_WASI, '--version'], { encoding: 'utf8' }).stdout.trim(),
      'componentize-qjs': has(CQJS_BIN) && npmVersion(CQJS_BIN, 'componentize-qjs'),
      'componentize-js': has(JCO_BIN) && npmVersion(JCO_BIN, '@bytecodealliance/componentize-js'),
      wasmtime: has(WASMTIME_BIN) && ver(WASMTIME_BIN),
      js2wasm: has(JS2WASM_BIN) && ver(JS2WASM_BIN),
      tslang: has(TSLANG_BIN) && (versionText(TSLANG_BIN).match(/tslang version[^\n]*/)?.[0] || ver(TSLANG_BIN)),
      perry: has(PERRY_BIN) && ver(PERRY_BIN),
      tsn: has(TSN_BIN) && tsnIdentity(),
      // moonc names the compiler release; moon's own number is the build tool's.
      moonbit: has('moonc') && spawnSync('moonc', ['-v'], { encoding: 'utf8' }).stdout?.trim(),
      tov: has(TOV_BIN) && tovIdentity(),
      goose: has(GOOSE_BIN) && gooseIdentity(),
      bend: has(BEND_BIN) && bendIdentity(),
      nish: has(NISH_BIN) && nishIdentity(),
      'nish-wasm': has(NISH_BIN) && nishWasmIdentity(),
      blood: has(BLOOD_BIN) && bloodIdentity(),
      'blood-wasm': has(BLOOD_BIN) && bloodWasmIdentity(),
      bloodjs: has(BLOODJS_BIN) && bloodjsIdentity(),
      'bloodjs-aot': has(BLOODJS_BIN) && has(BLOOD_BIN) && bloodjsAotIdentity(),
      'bloodjs-aot-wasm': has(BLOODJS_BIN) && has(BLOOD_BIN) && bloodjsAotWasmIdentity(),
      ftlc: ftlcIdentity(),
      'ftlc-wasm': ftlcWasmIdentity(),
      rust: rustIdentity(),
      zig: zigIdentity(),
      go: goIdentity(),
      tinygo: tinygoIdentity(),
      jsc: jscBuild(),
      bun: has(BUN_BIN) && ver(BUN_BIN),
      deno: has(DENO_BIN) && ver(DENO_BIN),
      clang: has('clang') && ver('clang'),
    }).filter(([, v]) => v)),
    invocations: Object.fromEntries([...usedTargets].filter(tid => TARGET_CMDS[tid]).map(tid => [tid, TARGET_CMDS[tid]])),
    // memKb methodology: peak RSS of the whole per-case process (engine + module) of one
    // pass, read from the child's rusage via time(1); bounded runs leave memKb null.
    ...(TIME_BIN && { memory: `peak RSS of a process of one pass (${TIME_BIN} ${TIME_ARGS[0]})` }),
    // how each engine lane was timed (_lib/passes.js): after its tiers settle, or 'first'
    passes: PASSES,
    // machineState (audit-#13 hygiene item 2b): captured on every timing write,
    // not gated on --merge/--verify-anchors — swap/uptime/load/powermode are
    // the validity CONTEXT test/bench-claims.js's VALIDITY row checks against a
    // sane bound. See bench/machine-state.mjs for the WARM/MEMORY-FLOOR provenance.
    machineState: machineState(),
    // --contenders: the lanes measured per case are the stored evidence's nearest
    // rivals of each claim class; test/bench-claims.js reads coverage by class.
    ...(CONTENDERS && { contenders: CONTENDERS }),
    // --verify-anchors verdict (design Piece 2) — independent of --merge:
    // compares against ANCHOR_BASE, the file's content from BEFORE this run
    // (or the canonical committed evidence), so it's a real machine-state
    // check regardless of whether this run also merges.
    ...(anchorsResult && { anchors: anchorsResult }),
  }

  // Per-case wasm for the in-page runner (playable cases only — the self-compile
  // (NO_WEB) never ships its multi-MB artifact).
  // compileMs lands back on each case as the page's live compile-time reference.
  const { built, compileMs } = NO_WEB_EMIT ? { built: [], compileMs: {} }
    : emitWebWasm(selectedCases.filter(cid => !NO_WEB.has(cid)))
  for (const [cid, ms] of Object.entries(compileMs)) if (jsonOut.cases[cid]) jsonOut.cases[cid].compileMs = ms

  // --merge (design Piece 1): fold only the measured (case,target) rows into
  // PREV — the file's content before this run — instead of the plain
  // whole-file rewrite below. Unmeasured rows are spread from PREV untouched
  // (byte-preserved); every row this run actually touched (success OR
  // recorded failure — both are "measured") gains measuredAt provenance.
  // No-op (falls through to the plain write) when PREV is null — nothing to
  // merge into, e.g. the first run at a fresh JSON_PATH.
  let finalOut = jsonOut
  if (MERGE && PREV) {
    const shortSha = jsonOut.meta.commit
    const stampRows = targetsObj => Object.fromEntries(
      Object.entries(targetsObj).map(([tid, row]) => [tid, { ...row, measuredAt: shortSha }]))
    const mergedCases = { ...PREV.cases }
    for (const [cid, fresh] of Object.entries(jsonOut.cases)) {
      const prevCase = mergedCases[cid]
      if (!prevCase) {
        mergedCases[cid] = { ...fresh, targets: stampRows(fresh.targets) }
        continue
      }
      // A paired ratio belongs to both target rows. Replacing either row
      // invalidates the old ratio; unrelated pairs remain byte-preserved.
      const touched = new Set(Object.keys(fresh.targets))
      const paired = Object.fromEntries([
        ...Object.entries(prevCase.paired || {}).filter(([key]) =>
          key.split('/').every(tid => !touched.has(tid))),
        ...Object.entries(fresh.paired || {}),
      ])
      const merged = { ...prevCase, ...fresh,
        targets: { ...prevCase.targets, ...stampRows(fresh.targets) } }
      if (Object.keys(paired).length) merged.paired = paired
      else delete merged.paired
      mergedCases[cid] = merged
    }
    // partial: true the moment any surviving row's measuredAt isn't THIS run's
    // commit — includes rows with no measuredAt at all (pre-dating --merge
    // entirely), which is exactly the common case the first time --merge runs.
    const mixedVintage = Object.values(mergedCases)
      .some(c => Object.values(c.targets).some(t => t.measuredAt !== shortSha))
    // meta.invocations is per-target, same shape as a case's `targets` dict —
    // merge it the same way rows merge: overlay this run's targets onto
    // PREV's full dict instead of letting jsonOut.meta's narrow set (built
    // from usedTargets, i.e. only the cases/targets this run touched)
    // silently drop every other target's invocation string.
    const mergedInvocations = { ...PREV.meta?.invocations, ...jsonOut.meta.invocations }
    // A partial refresh must not relabel untouched artifacts with whichever
    // compiler versions happen to be installed today.
    const versionKeys = new Set([...usedTargets].flatMap(id => TARGET_VERSIONS[id] || [id]))
    const versions = { ...PREV.meta?.versions, ...Object.fromEntries(
      Object.entries(jsonOut.meta.versions).filter(([key]) => versionKeys.has(key))) }
    // anchors carry-forward (audit-#13 item 2a, tightened per audit-#14 item
    // 8): this run's own --verify-anchors verdict wins when present; a PREV
    // verdict rides through for the RECORD but stamped carried:true — it was
    // certified against a machine state that may no longer hold (and this
    // merge writes a NEW meta.machineState it was never measured under), so
    // a carried verdict can never satisfy the partial-write guard below.
    const anchorsForMeta = anchorsResult
      || (PREV.meta?.anchors ? { ...PREV.meta.anchors, carried: true } : null)
    finalOut = { meta: { ...jsonOut.meta, versions, invocations: mergedInvocations, ...(mixedVintage && { partial: true }), ...(anchorsForMeta && { anchors: anchorsForMeta }) }, cases: mergedCases }

    // Shrink-guard, defense in depth (audit-#12 item 4): the spread-then-
    // overlay merge above can only ADD/UPDATE case and target keys, never
    // remove one — so this should never fire under the current algorithm.
    // Checked anyway, against PREV precisely (not just aggregate counts), so
    // a future change to the merge shape that DOES lose a key fails loudly
    // instead of silently shipping a narrower corpus.
    if (!MERGE_ALLOW_SHRINK) {
      for (const [cid, prevCase] of Object.entries(PREV.cases)) {
        const finalCase = finalOut.cases[cid]
        if (!finalCase) {
          console.error(`--merge: case '${cid}' would be dropped (present in PREV, absent from the merged output) — refusing. Use --merge-allow-shrink for a deliberate corpus change.`)
          process.exit(1)
        }
        const prevTargets = Object.keys(prevCase.targets || {})
        const finalTargets = new Set(Object.keys(finalCase.targets || {}))
        const droppedTargets = prevTargets.filter(t => !finalTargets.has(t))
        if (droppedTargets.length) {
          console.error(`--merge: case '${cid}' would drop target(s) [${droppedTargets.join(', ')}] (present in PREV, absent from the merged output) — refusing. Use --merge-allow-shrink for a deliberate corpus change.`)
          process.exit(1)
        }
      }
    }
  }

  // Structural partial+unanchored write guard (audit-#13 item 2a, tightened
  // per audit-#14 item 8): commit a9269390's manual restore proved a narrow
  // --merge with no --verify-anchors can leave meta.partial=true riding on
  // rival-anchor evidence nobody actually confirmed still holds. A CARRIED
  // prior PASS does not count — it certifies a different machine state than
  // the one this write records. Refuse the write outright — not a warning —
  // unless anchors were verified THIS invocation, or the caller explicitly
  // opts out via --allow-unanchored.
  if (finalOut.meta.partial && !(anchorsResult?.pass === true) && !ALLOW_UNANCHORED) {
    console.error(`--merge: refusing to write partial evidence without a SAME-INVOCATION anchors pass (a carried prior verdict certifies a different machine state) — add --verify-anchors to this run, or --allow-unanchored to write anyway.`)
    process.exit(1)
  }

  writeFileSync(JSON_PATH, JSON.stringify(finalOut, null, 1))
  console.log(`\nwrote ${JSON_PATH}${MERGE && PREV ? ' (merged)' : ''}${NO_WEB_EMIT ? '' : ` + bench/web/{${built.join(',')}}.wasm`}`)
}
