// Bench pin tests — the competitive-regression gate.
//
// Project invariant (see CONTRIBUTING.md, "Performance & size invariant"): on the bench corpus, jz wasm is
//   • at least as fast as V8 and AssemblyScript (speed-tuned build),
//   • within the native-parity band of `clang -O3` (geomean jz/C ≈ parity),
//   • at least as small as AssemblyScript (-Oz), and
//   • no slower or larger than Porffor's native artifact by case or geomean
//     (committed evidence; the 2026 rewrite emits no wasm, so Porffor pins moved
//     off the wasm field).
// Plus a self-check: `wasm-opt -Oz` should not be able to meaningfully shrink
// jz's own output (any slack it finds is a codegen-size bug).
//
// This file pins what we currently achieve. A failing assertion = regression.
// `todo` entries are aspirational targets — printed for visibility, not asserted —
// and should be promoted to `win`/`tie` the moment they're reached (ratchet).
//
// Standalone runner: `npm run test:bench`. Skipped from `npm test` because
// it spawns the bench harness (~15-30 s) and needs optional toolchains
// (`asc`, `wasm-opt`); CI installs both (see .github/workflows/bench.yml).
//
// bench.yml runs it as parts, one job each, by BENCH_PART (bench/shards.mjs gatePart):
// `cases:<i>/<n>` runs the harnesses on part i of the corpus (gatePlan) and every
// assertion of a case it holds, and writes its rows to BENCH_ROWS; `rest` runs the
// assertions of no case; `corpus` runs the assertions over the whole corpus, from the
// rows of every case part. Unset, one process runs all of it.
import { execFileSync, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import test from 'tst'
import { is, ok } from 'tst/assert.js'
import { instantiate } from '../interop.js'
import { FLOATBEATS, moduleSrc } from '../examples/jukebox/floatbeats.js'
import { timedBenchmarkRow } from '../assets/headline.js'
import { PORFFOR_RELEASE, PORFFOR_REV, porfforEvidenceMatches, porfforFloor } from './_porffor-floor.js'
import { exceptionsOf, RIVAL_ROWS } from '../bench/claims.mjs'
import { WASM_BAND_TOL } from '../bench/claims.mjs'
import { GATE_UNTIMED, gatePart, gatePlan, joinGateRows } from '../bench/shards.mjs'
import { NISH_BIN, wasiSysroot, wasmLd } from '../bench/_lib/nish.js'
import { BLOOD_BIN, bloodCc, bloodWasmLd } from '../bench/_lib/blood.js'
import { BLOODJS_BIN } from '../bench/_lib/bloodjs.js'
import { FTLC_WASM_BIN } from '../bench/_lib/ftlc.js'
import { compile } from './util.js'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = join(HERE, '..')
const BENCH = join(ROOT, 'bench/bench.mjs')
const SIZE_SCRIPT = join(ROOT, 'scripts/bench-size.mjs')
const FUZZBENCH = join(ROOT, 'scripts/fuzz-bench.mjs')

const PART = gatePart(process.env.BENCH_PART)
const ROWS = process.env.BENCH_ROWS
// Does this process run the checks of case `id`: the one question every walk over cases asks.
const mine = id => PART.kind === 'all' || PART.cases?.includes(id) === true
// The corpus-wide figures are asserted where every case's rows are; the rest, where no case is.
const whole = PART.kind === 'all' || PART.kind === 'corpus'
const rest = PART.kind === 'all' || PART.kind === 'rest'
if (PART.kind === 'corpus' && !(ROWS && existsSync(ROWS))) throw Error(`BENCH_PART=corpus reads the case parts' rows from BENCH_ROWS (${ROWS ?? 'unset'})`)
const joined = PART.kind === 'corpus'
  ? joinGateRows(readdirSync(ROWS).filter(f => f.endsWith('.json')).map(f => JSON.parse(readFileSync(join(ROWS, f), 'utf8'))), gatePlan())
  : null

const TOOLS = ['asc', 'wasm-opt', 'clang', 'zig', 'rustc', 'go', 'tinygo', 'nish-wasm', 'blood-wasm', 'ftlc-wasm', 'bloodjs-aot-wasm']
const which = cmd => spawnSync('which', [cmd], { stdio: 'ignore' }).status === 0
// nish's wasm lane builds with its compiler, a WASI sysroot and wasm-ld (bench/_lib/nish.js),
// Blood's with its compiler, a clang and wasm-ld (bench/_lib/blood.js), BloodJS's with its
// own and Blood's, FTLC's with its compiler for wasm (bench/_lib/ftlc.js).
const present = t => t === 'nish-wasm' ? which(NISH_BIN) && !!wasiSysroot() && !!wasmLd()
  : t === 'blood-wasm' ? which(BLOOD_BIN) && !!bloodCc() && !!bloodWasmLd()
  : t === 'bloodjs-aot-wasm' ? which(BLOODJS_BIN) && present('blood-wasm')
  : which(t === 'ftlc-wasm' ? FTLC_WASM_BIN : t)
// In the corpus part a tool is present when every case part had it.
const have = cmd => joined ? joined.have[cmd] === true : present(cmd)
const ascAvailable = have('asc')
const wasmOptAvailable = have('wasm-opt')
const natAvailable = have('clang')

// Speed pins
//  win  — jz median strictly < target median (small headroom for noise)
//  tie  — jz median within 5% of target
//  near — jz median within 10% of target
//  todo — not yet won; printed, unasserted (next optimization candidate)
//  diff — not comparable (different checksum, e.g. tokenizer AS uses unicode tables)
//  na   — target unavailable / unable to run this case
const SPEED = {
  // ── the domain-matrix cases (colorjs/audio/font/generative closure — see bench/README "The
  // guarantee"). Local calibration 2026-07: jz beats rust-wasm on slices/resample/ glyfparse (the
  // last also edges native C), ties bezfit AND (since the scalar range-facts wave) delayline — paired
  // 1.020× vs rust-wasm, cs exact: the q16 chain stays i32 end-to-end, /65536 strength-reduces to
  // shr_u, the fraction split to an exact reciprocal multiply (pinned in test/optimizer-words.js). The
  // matching shape-classes (ring/fgather/slice/condref) are ratcheted in test/perf-ratchet.js so
  // progress is machine-independently pinned.
  slices:         { v8: 'win',  as: 'win' },
  trace:          { v8: 'win',  as: 'tie' },
  bezfit:         { v8: 'win',  as: 'win' },
  sdf:            { v8: 'win',  as: 'win' },
  resample:       { v8: 'todo', as: 'win' },
  delayline:      { v8: 'tie',  as: 'tie' },
  glyfparse:      { v8: 'win',  as: 'win' },
  callback:       { v8: 'win',  as: 'win' },
  mat4:           { v8: 'win',  as: 'win' },
  poly:           { v8: 'win',  as: 'tie' },
  // dot-product / multiply-accumulate reduction. JZ vectorizes it to 4 independent
  // SIMD accumulators (a fixed deterministic reassociation), beating the strict-fp
  // serial sum V8/AS/native run — by a wide margin (jz/v8 ~0.07×, jz/as ~0.03×).
  dotprod:        { v8: 'win',  as: 'win' },
  biquad:         { v8: 'win',  as: 'win' },
  // ── library idioms (bench/README "kernel classes"): a state bag whose fields
  // are absent on the first call, a history that is a number or an array, an
  // array of records with state as pairs, ratio parameters a gcd division made,
  // a dtype table choosing a typed array's width. Paired 2026-10-16 on a loaded
  // M-series host (ratios only): sosfilter 0.83× V8, upfirdn 0.88×, pcmconvert
  // 0.78×, movavg 0.98× (a tie band, not a lead: the loop still pays a
  // forwarding test and the durable snapshot test per sample). No AS port.
  sosfilter:      { v8: 'win',  as: 'na' },
  // (movavg, its window loop run a lap at a time (optimize/ring-laps.js), reads
  // 0.177× V8 paired on an M-series host and 0.163–0.176× on x64 runners, 2026-10-25)
  movavg:         { v8: 'win',  as: 'na' },
  upfirdn:        { v8: 'win',  as: 'na' },
  pcmconvert:     { v8: 'win',  as: 'na' },
  // ── the @audio/decode codecs, the packages' own code bundled (scripts/decode-cases.mjs).
  // jz/V8 time, paired: dsd 0.87 (six rounds, 2026-11-06, Apple M4 Max); alac 0.67,
  // qoa 0.71, wav 0.59, tta 0.69 (six rounds, 2026-12-18, the same host); on x64 (five
  // rounds, bench-probe 50259706491 and 50265602423) alac 0.90 (EPYC 9V74), qoa 0.71,
  // wav 0.51, tta 0.84 (EPYC 7763). .work/decode.md. No AS or C port.
  'decode-dsd':   { v8: 'win',   as: 'na' },
  'decode-alac':  { v8: 'win',   as: 'na' },
  'decode-tta':   { v8: 'win',   as: 'na' },
  'decode-wav':   { v8: 'win',   as: 'na' },
  'decode-qoa':   { v8: 'win',   as: 'na' },
  mandelbrot:     { v8: 'tie',  as: 'tie' },
  bitwise:        { v8: 'win',  as: 'win' },
  tokenizer:      { v8: 'win',  as: 'diff' },
  aos:            { v8: 'win',  as: 'win' },
  entity:         { v8: 'win',  as: 'win' },
  json:           { v8: 'win',  as: 'na' },
  // in-place heapsort over a Float64Array. The sift-down loop is deliberately
  // inline in the source so the case measures typed-array loop codegen, not
  // JS engine call overhead.
  sort:           { v8: 'win',  as: 'todo' },
  // CRC-32 table hash — pure-integer kernel over a Uint8Array with an Int32Array
  // LUT, hot inner call `crc32(buf, table)`. jz beats V8 and matches `asc -O3`.
  crc32:          { v8: 'win',  as: 'tie' },
  // ── audio + image showcase cases (cross-language, bit-exact) ──
  // bytebeat: pure-i32 one-line synthesis; jz beats the JS field, native
  // auto-vectorizes the stateless formula (so it's not in NATIVE — honest).
  bytebeat:       { v8: 'win',  as: 'win'   },
  // fft: radix-2 Cooley–Tukey; jz beats V8/AS and ties native (Rust/Zig).
  fft:            { v8: 'win',  as: 'tie'   },
  // synth: poly-sin osc + ADSR + biquad; jz is fastest of ALL targets here,
  // including native (the loop is loop-carried, so native can't vectorize either).
  synth:          { v8: 'win',  as: 'tie'   },
  // blur: separable RGBA box blur; jz beats the JS field, native SIMDs the stencil.
  blur:           { v8: 'win',  as: 'win'   },
  // ── codec / compression / hashing / ML showcase cases (cross-language, bit-exact) ──
  // hash: MurmurHash3 x86_32 — table-free multiply/rotate/xor; jz ties V8 and sits
  // at native-C parity (the integer mixing chain is jz's home turf). vs AS it's a
  // parity-class race whose median straddles 1.0× run-to-run → `near` to stay non-flaky.
  hash:           { v8: 'tie',  as: 'near' },
  // base64: 3→4 byte codec, encode+decode round-trip; pure integer shifts/masks.
  base64:         { v8: 'win',  as: 'win' },
  // wav: PCM-16 encoder — per-sample clamp+quantize+pack; one f64 multiply (no FMA).
  // jz ~ties AS (medians straddle 1.0–1.05×) → `near` to stay non-flaky.
  wav:            { v8: 'win',  as: 'near' },
  // conv2d: int8 quantized NN conv (i32 MAC + ReLU requant); jz beats the wasm
  // field, native auto-vectorizes int8 (so it's not in NATIVE — honest).
  conv2d:         { v8: 'win',  as: 'win' },
  // lz: LZSS greedy match finder + inflate round-trip; branchy byte twiddling.
  lz:             { v8: 'win',  as: 'tie' },
  // qoi: amortized cursor bounds erase all codec checks and pure boolean
  // chains lower to branchless i32.and. Isolated runs often win; the full
  // loaded frontier still lands ~1.06× AS, so keep the non-flaky near pin.
  qoi:            { v8: 'win',  as: 'near' },
  // hashjoin: probe-dominated relational hash join — the boss case. jz TRAILED V8
  // until valResult=NUMBER stamping (0fbe6ee) killed the polymorphic + on probe()'s
  // typed-array-param return (sum + probe() was lowering through __is_str_key/
  // __str_concat); now jz is the fastest target — beats V8, AS, native C, and every
  // wasm rival. Recheck-stabilised below (the V8 margin is real ~0.91× but slim).
  hashjoin:       { v8: 'win',  as: 'win'   },
  // watr is the one large real-program case (jz compiling the watr WAT encoder —
  // string-tokenizing + byte-array emission). jz's linear-memory strings
  // structurally trail V8's native strings + JIT here, so it lands ~1.12-1.20× of
  // V8 — and the 5-run median itself floats across that band run-to-run, so even
  // `near` (1.10×) flaked. `trail` is the honest non-flaky ceiling; it still gates
  // a real regression (a jump past 1.25× fails), and watr stays in the geomean (the
  // aggregate guarantee, where jz wins decisively).
  watr:           { v8: 'trail', as: 'na'   },
  // jessie is the subscript parser (jz compiling a Pratt parser: descriptor
  // dispatch, closure-set calls, AST arrays with a `loc` property). It ran at
  // 1.48× V8 before the closure-property, loop-guard and boolean-condition
  // work (September 18), 1.13× after it, and 0.99× once the
  // comment loop's for-in unrolled over its declared keys (jz 1.32 ms, V8
  // 1.33, paired on a quiet machine). `tie` (1.05×) gates that standing
  // without flaking on the hair's breadth; the residual (the dispatch
  // closure's generic truthiness on AST nodes, `node.loc = at` through
  // __dyn_set) is what `win` waits for.
  jessie:         { v8: 'tie',   as: 'na'   },
  // stdlib (https://stdlib.io): the library's own code, bundled with nothing
  // rewritten (scripts/stdlib-probe.mjs `bench` and `bench-all`). Paired on one
  // machine, jz/V8: exp 0.53, gamma 0.63, erf 0.43, pow 0.64, ddot 0.25 (in
  // lanes), special 0.66: its total is three functions' (polygamma, betaincinv
  // and its kernel), the geomean over its 339 functions 0.48; rechecked below,
  // the margin being what it is.
  'stdlib-special': { v8: 'win', as: 'na' },
  // every function of stats/base/dists that takes numbers, 429 packages, the same
  // way (geomean 0.45); studentized-range's cdf and quantile are left out, a sweep
  // of either would dwarf the namespace (scripts/stdlib-probe.mjs CALL_BUDGET)
  'stdlib-dists':   { v8: 'win', as: 'na' },
  'stdlib-exp':     { v8: 'win', as: 'na' },
  'stdlib-gamma':   { v8: 'win', as: 'na' },
  'stdlib-erf':     { v8: 'win', as: 'na' },
  'stdlib-pow':     { v8: 'win', as: 'na' },
  'stdlib-ddot':    { v8: 'win', as: 'na' },
}

// The color intrinsic probes are gap trackers with no cross-language port and
// checksums that depend on the host's libm, so they stay out of SPEED, whose keys
// drive this gate's geomeans, the fastest-wasm sweep and the coverage count
// (the published aggregates count them, bench/README.md). Their speed is still
// gated here: a tracker nobody asserts is a tracker that slips.
//
// Their jz row need not match V8 bit for bit, and where it does not, the
// divergence is NAMED, MEASURED and PINNED — that is the whole licence for
// comparing their times. Named: each `why` below was measured over 200k channel
// values in [0,1] (the range the cases feed), jz against V8. A math helper that
// changes its last bits changes the pin, and must say so here.
//
//   Their three `Math.cbrt` calls are bit-exact with V8 (0
//                       ulp) — jz runs the same fdlibm. colorlch's `Math.atan2`
//                       takes jz's atan (the degree-19 polynomial after a
//                       three-interval reduction): 11 ulp, 1.2e-15 relative over
//                       its 200k pixels (the atan it replaced was 5.4M ulp, 6e-10
//                       relative). colorlog `Math.pow(2, x)` takes jz's exp2,
//                       within 1 ulp of V8's (the 2^(j/64) table kernel,
//                       module/math/trig-tables.js EXP2_TAB: 0.52 ulp against a
//                       200-bit reference, V8's fdlibm about 1). Since 2026-11-14
//                       the cases hash 16 significant bits of each value
//                       (benchlib checksumF64Near16), where jz's answer and every
//                       engine's agree: each pin is the case's reference
//                       (bench/bench.mjs REFERENCE_CHECKSUMS).
const LAB_SPEED = {
  colorlog:  { v8: 'win', jz: 3459716430, why: 'Math.pow(2, x) through jz exp2 – 1 ulp' },
  colorlch:  { v8: 'win', jz: 58790493,   why: '** 2.4 through jz fifthroot fold — 4 ulp, 4.9e-16 relative; atan2 11 ulp; cbrt bit-exact' },
  colorconv: { v8: 'tie', jz: 3485184154, why: '** 2.4 through jz fifthroot fold — 4 ulp, 4.9e-16 relative; cbrt bit-exact' },
}
const SPEED_TOL = { win: 1.0, tie: 1.05, near: 1.10, trail: 1.25 }
// TIMING POLICY (extends the native-C rule below to every timing gate): a shared
// 2-core CI runner does not measure time — identical jz builds have read 15×
// slower there (biquad 30ms vs ~2ms local), and a ×1.10 jitter margin left the
// workflow red for 37 straight runs, which is zero signal. So every RATIO
// assertion (per-case speed, speed geomeans, fastest-wasm, perf-fuzz, examples,
// floatbeat) is ASSERTED off-CI — where the measurement is trustworthy and the
// release discipline runs it — and PRINTED as informational on CI. Checksums,
// parity, sizes and compile success stay hard-gated everywhere: CI red means
// real breakage again.
const okTiming = (cond, msg) => process.env.CI
  ? (cond || console.log(`  timing (informational on CI): ${msg}`))
  : ok(cond, msg)
// Aggregate speed ceiling: jz must not be slower than the field on average.
// (1.0 = parity; tighten as we win more.) Over cases with matching checksums.
const SPEED_GEOMEAN_MAX = { v8: 1.0, as: 1.0 }

// Native-C parity pins (jz wasm vs `clang -O3`)
// The headline guarantee: jz emits native-grade code. Measured geomean jz/C ≈
// 0.98× on the bench corpus — jz beats clang -O3 on poly/mat4/tokenizer/sort and
// ties mandelbrot/aos. `near` = jz trails native and the gap is structural, not
// a codegen regression: biquad is wasm-v1 ISA-bound (no scalar `fma` — hand-WAT
// ties it too), json is string-carrier bound. Tolerances are wider than the V8
// pins: `clang` runs in a separate process, so its medians carry more harness
// noise (aos/callback/json/crc32 are stabilised via the recheck loop below).
// aos is a `tie`, not a `win`: clang -O3 holds a ~6-7% edge on the AoS kernel —
// the jz hot loop is byte-identical to when this gate was first pinned, so the
// honest claim is parity (jz/C ≈ 1.06), not a win.
const NATIVE = {
  slices: 'tie', resample: 'win', glyfparse: 'tie', trace: 'na', bezfit: 'na', sdf: 'na', delayline: 'na',
  callback: 'tie',  mat4: 'win',     poly: 'win',  biquad: 'near',
  mandelbrot: 'tie', bitwise: 'tie', tokenizer: 'win', aos: 'tie',
  json: 'near',     sort: 'win',     crc32: 'tie', watr: 'na',
  // hash ties native C (pure-integer mix). base64/wav/lz trail clang -O3's mature
  // byte-twiddling backend, conv2d's int8 MAC is native-SIMD'd, and qoi trails by a
  // codegen margin — none claim native parity, so they sit out the NATIVE geomean.
  hash: 'tie', base64: 'na', wav: 'na', conv2d: 'na', lz: 'na', qoi: 'na',
  // hashjoin: the i32 probe loop is native-grade since the polymorphic-+ fix —
  // jz/C ≈ 0.9× (clean) / parity under load; sits in the native-parity geomean.
  hashjoin: 'tie',
  // the library idioms trail clang -O3 (2.2× to 8×: the generic array's element
  // tests, the durable snapshot per store, no SIMD for the conversion): none
  // claims native parity, so they sit out the NATIVE geomean.
  sosfilter: 'na', movavg: 'na', upfirdn: 'na', pcmconvert: 'na',
  'decode-wav': 'na', 'decode-qoa': 'na', 'decode-tta': 'na', 'decode-alac': 'na', 'decode-dsd': 'na',
  // jz beats `clang -O3 -ffp-contract=off` ~10× here: the multi-accumulator SIMD
  // reassociation extracts ILP the strict-fp serial sum can't.
  dotprod: 'win',
}
const NATIVE_TOL = { win: 1.05, tie: 1.20, near: 1.50 }
// Aggregate guarantee: jz geomean stays within the native-parity band of C.
const NATIVE_GEOMEAN_MAX = 1.05

// NARRATIVE ONLY — win/tie/todo below are historical annotations (why a case sat
// where it did, and the shape-class notes toward closing it), not gates: the
// actual size gate ("Assertions: size — strict per-case leadership" below) asserts
// jz < AS, hard, on every case in the full bench corpus, regardless of what's
// marked here. Promote an entry win→(delete comment) as fixes land; the prose
// stays useful as attribution even after the pin itself is redundant. jz now runs
// ~1% larger than `asc -Oz` (geomean) on the kernels; only `biquad`, `mat4`,
// `tokenizer` still trail (~1.1–1.2×). wasm-opt finds ~3% slack (geomean, worst
// case `shapes` ~9%; no single dominant lever on the bench-kernel corpus, mostly
// diffuse and concentrated in the largest/most-complex specimens).
const SIZE = {
  sosfilter:      { as: 'na' },
  movavg:         { as: 'na' },
  upfirdn:        { as: 'na' },
  pcmconvert:     { as: 'na' },
  'decode-wav':   { as: 'na' }, 'decode-qoa': { as: 'na' }, 'decode-tta': { as: 'na' }, 'decode-alac': { as: 'na' }, 'decode-dsd': { as: 'na' },
  slices:         { as: 'todo' },
  trace:          { as: 'todo' },
  bezfit:         { as: 'todo' },
  sdf:            { as: 'win' },
  resample:       { as: 'todo' },
  delayline:      { as: 'todo' },
  glyfparse:      { as: 'todo' },
  callback:       { as: 'win' },
  mat4:           { as: 'todo' },
  poly:           { as: 'win' },
  biquad:         { as: 'todo' },
  mandelbrot:     { as: 'win' },
  bitwise:        { as: 'win' },
  tokenizer:      { as: 'win' },
  // aos/sort were re-pinned after checked-by-default typed indexing (Root F):
  // JS-exact OOB semantics cost bytes per unproven site that AS's trap doesn't
  // pay. Restored by three engine waves: -Os lean lowering (if-form reads, len
  // hoist, guard-inline pure stores), watr 5.5.0 intguard checked-read collapse
  // (ToInt32-guarded reads → i32 if-forms through the -Os const pool), and the
  // cross-function PARAM TYPEDLEN channel (narrow.js: unanimous static
  // call-site lengths seed the callee's proof family — heapsort/codec params
  // read main-sized arrays). (Tried and REVERTED: $__typed_idx call route, +900
  // B vs ~3 inline sites.) Re-baselined win→tie (audit #7 P1, error-decode host
  // contract): keeping __jz_last_err_bits (global+export) on the no-EH trap
  // path adds a flat 26 B to every module with internal throw sites — aos's
  // margin over AS was exactly that thin (0.993× → 1.006×). Ring-ratchet
  // precedent: a deliberate, understood, sub-1% shift from a correct fix is
  // re-baselined, not chased.
  aos:            { as: 'tie' },
  entity:         { as: 'todo' },
  json:           { as: 'na' },
  sort:           { as: 'win' },
  crc32:          { as: 'win' },
  dotprod:        { as: 'win' },
  // Integer kernels: jz wasm is smaller than AS. Transcendental-heavy pipelines
  // (synth's poly-sin, fft's twiddles) emit more wasm than AS's lean output —
  // tracked as `todo` (printed, unasserted), not a size-parity claim.
  bytebeat:       { as: 'win' },
  fft:            { as: 'todo' },
  synth:          { as: 'todo' },
  // blur is a SPEED kernel — its win is throughput (vectorized: ~9× V8, ~5× AS), not
  // size. Honest `todo` like synth/fft, not a size-win claim.
  blur:           { as: 'todo' },
  // Integer codec/hash kernels — ALL WIN. Three engine waves: watr 5.5.0
  // intguard checked-read collapse (ToInt32-guarded reads → i32 if-forms,
  // single-read ring, const pool) took hash to 0.94; the param typedLen
  // channel + the `.length` interval atom then PROVED the codec loops and
  // header stores outright (encode's `out` is main-sized — wav's 24 RIFF
  // header guards and both verify loops dropped); the S2 loop fixpoint's
  // strided-cursor invariants (`for (; op + 3 <= N; op += 3)` proves
  // op ∈ [0, N−3]) erased the remaining checked families: hash 1086 B,
  // wav 1646, base64 1847 — comfortable margins where base64 was a
  // 1-byte squeak.
  hash:           { as: 'win' },
  base64:         { as: 'win' },
  wav:            { as: 'win' },
  conv2d:         { as: 'win' },
  // lz/qoi carry larger match-finder / codec state machines than AS's lean -Oz
  // output — honest `todo` (printed, unasserted), not a size-parity claim.
  lz:             { as: 'todo' },
  qoi:            { as: 'todo' },
  // hashjoin carries two hash fns + open-addressing probe/insert scaffolding —
  // ~2.2× AS's lean -Oz (honest `todo`, like lz/qoi).
  hashjoin:       { as: 'todo' },
  watr:           { as: 'na'  },
}
const SIZE_GEOMEAN_MAX = { as: 1.05 }  // jz/target geomean ceiling; ratchet `as` toward 1.0 (currently ~1.01×)
// `wasm-opt -Oz` slack budget: jz_opt / jz_raw must stay ≥ this (wasm-opt may
// remove ≤ (1-x) of jz output). Aspirational target: 0.95+. Ratcheted 0.70→0.90:
// the 0.70 floor was set 2026-05-15 and never revisited — fresh
// `scripts/bench-size.mjs --json` measurement at the time of this ratchet found
// geomean slack already down to ~3% and worst case (`shapes`) at 0.906,
// three-plus months of codegen work after the constant was set. 0.90 sits just
// below that measured worst case — shrink further as codegen tightens.
const WASMOPT_SLACK_MIN = 0.90

// Absolute byte backstop — catches gross codegen bloat independent of competitors.
// The benchmark table reports the size-tier artifact; timings use its separate speed build.
// `watr` pin is calibrated against the current watr lib version pinned in package.json:
// it sat ~205 kB at watr 4.6.10; the STR_INTERN_BIT machinery (per-string
// cached-hash headers + the literal-eq inline at every tag-compare site) costs
// ~26 kB at level 'speed' and is what flipped the watr CASE to beating V8 —
// deliberate speed-for-bytes, 'size' preset keeps it all off. When jz codegen
// tightens, ratchet this down rather than letting it drift up silently.
// bytebeat: the 16-wide ramp-map SIMD store (5c00cab) traded ~240 B for a ~1.4×
// throughput win that put it ahead of native clang/rustc -O3 — deliberate
// speed-for-bytes, like the watr STR_INTERN pin above. The vectorized output is
// wasm-opt-tight (passes the slack gate), so this is genuine SIMD code, not bloat.
// blur: the channel-reduce vectorizer (default-on at speed) SIMDs the RGBA box-filter
// accumulation — ~84 f64x2/i32x4 ops that buy ~9× V8 / ~5× AS throughput. The
// default-optimize build measured here is now the vectorized one (was ~2300 B scalar
// when blur landed); same deliberate speed-for-bytes trade as bytebeat. Ratchet down
// as codegen tightens.
// conv2d: the int8-MAC vectorizer (i8x16/i16x8 widening multiply → i32x4 accumulate,
// ~409 SIMD ops) buys a measured 5× speedup (0.91 ms vec vs 4.51 ms scalar, bit-exact)
// and is what puts jz ~10× ahead of V8. The vectorized build is wasm-opt-tight (slack
// 0.73 ≥ 0.70 — wasm-opt -Oz only reaches 3864 B), so this is genuine SIMD, not bloat;
// the old 3600 B budget was set for the ~2640 B scalar build and never updated when the
// SIMD landed. Same deliberate speed-for-bytes trade as bytebeat/blur. Ratchet down as
// codegen tightens.
const SIZE_BUDGET = {
  callback: 1850, mat4: 3400, poly: 1750, biquad: 4550, mandelbrot: 1500,
  bitwise: 1700, tokenizer: 2400, aos: 2500, sort: 2200, crc32: 1750,
  // json 12500 → 13600: a loop over JSON.parse of a text the run makes gives its rounds back (11473 → 13273 B).
  // The parser files a layout it meets first in memory of the round, so the loop had no release at all and kept every
  // text it parsed; it compacts now, and carries what that takes. Ratchet down when the restore keeps what was filed.
  json: 13600,
  // entity 1900 → 2300: fbf2bcec (absent packed elements preserved through a
  // field projection) measured 1754 → 2298 B. `ps[i].x` under a bound the
  // callee's length does not prove tests presence and throws the branded
  // TypeError (one shared thrower), and main's frame takes the escape-tracking
  // rewind for the boxed cursors it now holds. Soundness, not bloat; ratchet
  // down when a result's length proof reaches its caller's loop bound.
  entity: 2300,
  // watr 245000 → 298000: the old budget was calibrated at 9228c5d1, BEFORE BigInt
  // literals existed at all. Checkpoint attribution (perf/size-regressions, fixed
  // watr@5.9.1 specimen bytes at every jz checkpoint): 262,482 B pre-campaign → 292,173 B
  // at HEAD; 87% of the growth (25,825 B) is C1–C5 union materialization — load-bearing
  // correctness (watr's encode.js has real Number∪BigInt joins that MISCOMPILED before
  // the campaign; targetRepFor already keeps provably-closed single-rep values raw, so
  // this is genuinely-ambiguous-union boxing, ratified by ADR-0001). Ratchet down when
  // cross-function result-kind provenance lands (the walled precision-rung-3
  // prerequisite) — that is the only sound reducer. Ratchet down as those find a
  // size-tier form. watr 320000 → 332000: the October 1 soundness work
  // (e36aab3b..de50e8dc) measured 311701 → 332956 B. 77e45ad0 (noniterables rejected)
  // alone was 319895 → 327748, the inline `not iterable` throw at 230 spread sites; a
  // constant error now has one shared thrower (328068 B measured, CI's runner reads ~35 B
  // above a local build). Ratchet down as the kernel rules find size-tier forms.
  dotprod: 1450, bytebeat: 1600, fft: 3000, synth: 9000, blur: 3600, watr: 332000,
  // wav 2050 → 2250, base64 2300 → 2400: Root F checked reads/versioning in
  // the runtime-length codec loops (+100/+55 measured). Ratchet down with the
  // binding-narrowing round.
  hash: 1500, base64: 2400, wav: 2250, conv2d: 5600, lz: 9200, qoi: 10500,
  // hashjoin 1500 → 1900: checked-by-default typed indexing (Root F) added
  // inline bounds/undefined semantics to the probe/insert loops' unproven
  // reads (+343 B measured). Ratchet down with any checked-read size shrink.
  hashjoin: 1900,
}

// Fastest-wasm claim (AGENTS.md §Performance claims)
// jz must be the fastest WASM producer on every case — ahead of clang→wasm, rustc→wasm,
// tinygo→wasm, AssemblyScript, nish→wasm, Blood→wasm, FTLC→wasm, BloodJS→wasm (native clang -O3 is the only allowed-faster target). WASM_RIVALS
// are the wasm-emitting competitors; for each case jz's median must be ≤ the BEST rival's (within
// tolerance) UNLESS the case is in WASM_TODO — the explicit, shrinking gap list. A case that
// leaves the lead set (regresses below a rival) trips the gate; closing a WASM_TODO case (jz
// takes the lead) should delete it here. Availability probes match each target's ACTUAL builder:
// c-wasm compiles with `zig cc -target wasm32-wasi` (not clang), go-wasm with the standard Go
// toolchain (GOOS=wasip1, not tinygo — that mismatch silently dropped go-wasm from the gate on
// machines with go but no tinygo). tinygo and zig-wasm are their own rivals: each gates when its
// toolchain is present; a rival whose build fails produces no row and bestRival skips it — the
// coverage assertion below keeps that skip from silently zeroing out a whole producer.
const wasmRivalAvail = { 'c-wasm': have('zig'), 'rust-wasm': have('rustc'), 'go-wasm': have('go'), tinygo: have('tinygo'), 'zig-wasm': have('zig'), as: ascAvailable, 'nish-wasm': have('nish-wasm'), 'blood-wasm': have('blood-wasm'), 'ftlc-wasm': have('ftlc-wasm'), 'bloodjs-aot-wasm': have('bloodjs-aot-wasm') }
const WASM_RIVALS = ['c-wasm', 'rust-wasm', 'go-wasm', 'tinygo', 'zig-wasm', 'as', 'nish-wasm', 'blood-wasm', 'ftlc-wasm', 'bloodjs-aot-wasm'].filter(t => wasmRivalAvail[t])
// Cases where a wasm rival is currently faster than jz — the gap to close (general techniques,
// not per-bench tweaks; see AGENTS.md). Each notes who leads and why; delete on overtake.
// Root causes below are MEASURED, not assumed — each was verified against the emitted WAT, and the
// once-obvious fixes (param-distinctness for mat4, etc.) were ruled out by experiment. These are the
// genuinely-hard tail; each needs a new vectorizer pass or has no jz-side fix. Don't re-chase the
// disproven hypotheses.
const WASM_TODO = {
  mapobj:   "jz 1.55× c-wasm and 1.65× ftlc-wasm on an EPYC 9V74 (bench-probe run 51992737291), 1.13× and 1.69× on an Apple M4 Max (paired, both 2026-12-26). Of jz's time a third is Map lookups, a fifteenth roots logged for the collector, half the pass itself (profile on the M4). The C port's tables are not Maps: a slot holds the key and the value, unordered, where jz's Map reads an index, then an entry in insertion order. Lever, untried: a Map no code reads the order of, in one table of slots. Between the two C builds it is the allocator: calloc and realloc take a third of c-wasm's time, a twentieth of FTLC's.",
  mapint:   'jz 1.19× c-wasm and 1.23× ftlc-wasm on an EPYC 9V74 (bench-probe run 51992737291, 2026-12-26). The lever of mapobj.',
  fabrik:   'jz 1.19× c-wasm and 1.11× ftlc-wasm on an EPYC 9V74 (bench-probe run 51992737291, 2026-12-26). UNDISSECTED.',
  // the library idioms (bench/README "kernel classes"), against clang's wasm on a
  // loaded host, 2026-10-16. The hot loops make no call; what remains is the
  // generic array's price against a C array: a tomb test per element read where
  // the cell may hold a hole, a NaN canonicalization per stored result, a
  // durable snapshot test per store into a pair the stage picks anew, two
  // nullish tests of elements the summary cannot yet prove present. General
  // levers: coverage proofs (a loop over the array's own count fills it: no
  // hole), a canonical-NaN contract for values a typed read produced, and SIMD
  // lowering of the float-to-int conversion (pcmconvert's clamp and round).
  sosfilter: 'jz 0.76× c-wasm on an EPYC 9V74, 0.86× on an EPYC 7763, 0.93× on a Xeon 8573C (bench-probe, 2026-12-11): the stage loop written out over the count the design function built, its state in locals and its coefficients read from their records, each section\'s output computed three sections ahead of its state updates (optimize/lead-chains.js). The order costs 5% on the 7763 and saves 8 to 11% on the two others; without it jz stood at 1.04× on the Xeon. Delete once the reference run leads on every runner.',
  pcmconvert: 'jz 2.43× c-wasm: no SIMD for the clamp-and-round conversion (the vectorizer reads the per-iteration `let v` as loop-carried) and a `__to_int32` call per integer store.',
  sdf:      "jz 0.98–1.01× c-wasm across local interleaved runs (best: min 14.57 vs 14.64 ms, median 14.91 vs 15.13): a tie within jitter; delete this entry once the CI reference run shows the lead (1.12× before the pop's guards split, 1.41× before sentinel guards). Every fast path is check-free (compile/sentinel-guard.js), and the pop tests each bound where its read runs: z[k] needs k >= 0, tested once a round, v[k - 1] needs k >= 1, tested in the body, so a pass that stops at the hull's bottom (k = 0, 17% of rounds) no longer runs the checked loop. The seed map `bmp[i] === 1 ? 0 : INF` runs in f64x2 lanes over the widened i32x4 comparison (vectorize/lift.js liftIntMask), where clang's build is scalar. Carrying z[k] across rounds in a register, as clang does, measured within noise; so did strength-reducing and unrolling the column copies.",
  trace:    'jz 1.445× c-wasm. narrowMutatedParams landed the fixable ~45% (1.86→1.47, monotone-cursor i32 representation); the residual is the ledgered branch-layout hard tail (data-dependent if(inside) with no conditional store in wasm — V8-neutral surgeries confirmed). Next honest lever is machine-code profiling, not WAT shape.',
  lz:       'jz 1.107× zig-wasm (f1e877b8 — NEWLY outside the band; the prior snapshot read 1.051 band-edge). UNDISSECTED at this ratio: needs the standard dissection (WAT surgery + ABBA retimes) before any lever is named. LZSS greedy match + inflate — branchy byte twiddling, likely the scalar-codegen-race class (qoi/sort/dict family), but that is a guess until measured.',
  synth:    'focused runs: jz 2.70ms vs asc 2.43ms = 1.11× on V8 — while jz-wasmtime (2.10ms) BEATS asc outright, placing the residual in the V8-tier scheduling class (shapes/sort/dict/qoi family), not jz codegen. Open lever: machine-code profiling.',
  glyfparse: "jz at parity with c-wasm (0.998× per-round ratio, 16 alternating rounds at load 11; 1.122× before). Not the bounds checks: dropping every stream and flagBuf check by hand measured no change. The versioned coordinate loops accumulate in i32 (compile/twin-locals.js: the checked twin writes locals of its own), and the flag loop's `rep` stays a word (the census admits uses a missing element and zero answer alike). A hand-hinted scratch variant with the same fast code measured ~0.96× c-wasm: quiet paired evidence decides the lead.",
  noise:    "jz ~1.66 ms vs rust-wasm ~1.45 ms (1.13×; it led at 84af634, 0.90×). The per-octave op census matches rust within a few ops; the ToInt32 guards and the perm bounds checks measured no cost (dropped by hand, no change), and unrolling the four octaves measured 3.6% slower than the loop, so a small-constant unroll now stops at 1000 body nodes. SLP stays disproven (the four corners need different per-lane inputs; a hand-vectorized perlin ran 65% slower). The residual is V8-codegen-level.",
  fft:      'dual-IV SIMD butterfly is structurally present and usually leads, but the latest loaded frontier measured jz 1.51ms vs rust-wasm 1.43ms (1.060×), just outside the hard 5% band. Keep visible until repeated loaded evidence or a general SIMD scheduling improvement closes it.',
  raytrace: 'repeated same-engine runs put jz at ~1.14–1.24ms vs rust-wasm ~0.97–1.00ms. The hot sphere loop is scalar in both outputs; the remaining gap is the previously verified scheduling/invariant-hoist class. Unsafe scratch renaming and benchmark-specific source hoists remain rejected.',
  nqueens:  "jz 1.08× blood-wasm at speed and 1.06× exact, the same bytes (Apple M4 Max, paired, 2026-12-24): the edge of the tie band; it leads c-wasm, rust-wasm and zig-wasm there (0.92, 0.98, 0.93). V8 inlines a recursive wasm function into itself while its size fits a budget, twice the function's in a module with few small functions (--trace-wasm-inlining: `budget=min(576, 700), size 288->576 not enough`): solve(), which optimize/recurse.js has unrolled twice, gets no copy, Blood's gets three. Without V8's inliner (--no-wasm-inlining) jz takes 0.69 of Blood's time; one unused small function added to jz's module raises the budget and takes 0.90 of the time. The f64 count is no cause: an i64 count in its place measured no faster. On x64 a tie: 0.97 of blood-wasm on three EPYC 7763, 1.03 on a Xeon 6975P-C (bench-probe run 52411630117, 2026-12-28). Deeper than the two levels its budget lets in was tried: three ran 1.07 of the time and four 1.00 on the M4, four 0.95 to 0.96 on two EPYC 9V45 and a Xeon 8573C (run 51588727566), but 1.4 on an EPYC 9V74 in a module of more small functions, where V8 makes the copies itself (loop-probe run 51587996471).",
  qoi:      'amortized cursor bounds, call-free pure boolean chains, and branch-loop unrolling cut jz from ~10.5ms to ~7.6–9.4ms. Rust-wasm is ~7.5–8.1ms and still crosses the 5% band in loaded runs. Typed checks are gone; the remaining broad class is branch-heavy scalar scheduling/code shape under V8 wasm.',
  sort:     "heapsort sift-down, 1.0–1.09× zig-wasm paired (0.76× rust, 0.93× c). Two lowering defects, both fixed: watr's ifset folded the child pick `if (child+1 < n && a[child] < a[child+1]) child++` into a select over a branchy condition, which V8 runs 35% slower than the branch (ifset now keeps branchy conditions); and the sift reloaded a[i]/a[child] after the compare (load CSE now survives an exit-only if). The residual is the dependent-load chain.",
  dict:     'open-addressing linear-probe hash table — AS leads ~1.09×. NOT a narrowing leak: the hot insert/probe/lookup loop is verified clean i32 (0 trunc_sat / 0 f64.convert / 0 reinterpret in $runKernel; the 2 f64.const-nan are discarded void-insert returns, the module f64 is all in benchlib). Same scalar-codegen-race class as qoi — the probe loop`s branch/bounds quality, no jz-side narrowing fix.',
  treesum:  "jz 1.51× nish-wasm on an Apple M4 Max, 1.70× on an EPYC 9V74, 2.90× on a Xeon 6975P-C (paired, 2026-12-17; bench-probe run 50131620551), 5.03× on an EPYC 9V45 (the reference run 50211079532, nish's wasm 16.5 ms where its native build took 13.0). Dissected on the M4 by hand edits of jz's speed build, timed in alternating runs: the free `sum` as a loop down its right spine, the left call's sum added into an accumulator (what LLVM's tail-recursion pass makes of nish's), 0.86 of the time; nodes of 24 bytes without the 16-byte header, 0.91; both, 0.78. nish's node is 16 bytes, an i32 value and two i32 pointers, its sums i32. Against blood-wasm 1.22× on the M4 (paired, 2026-12-24), whose sums are two calls and an overflow check: V8 inlines three copies of them into themselves and none of jz's, whose budget is exactly the size of one copy (as nqueens), so without V8's inliner jz takes 0.96 of Blood's time; one unused small function in jz's module, which raises the budget, takes 0.76 of its time, where the dissection above had each edit's code and V8's choice together (without the inliner: the spine loop 0.78, no header 0.91). Since then optimize/recurse.js splices the sum into both its calls, every level adding into one local, and at speed optimize/recursion-loops.js makes the last call a loop: 0.68 to 0.72 of its time and 0.96 to 1.00 of Blood's on three EPYC 7763, 0.77 and 0.73 on a Xeon 6975P-C (bench-probe run 52411630117, 2026-12-28). Against nish's wasm not asked since; the splice alone stood at 3.7 to 3.9 times it on two EPYC 9V45 and 1.15 on a Xeon 8573C (run 51588727566). General levers left: a field a class stores only integers, or only one class's instances or null, into held in 32 bits; no header on an instance nothing reads one from.",
  gainclass: 'jz 1.13× nish-wasm on an Apple M4 Max (paired, rounds 1.08–1.14×, 2026-12-17), 0.99× on an EPYC 9V74 and 0.93× on a Xeon 6975P-C (bench-probe run 50131620551), 0.99× there in the reference run 50211079532. UNDISSECTED: the gain loop is f64x2, four vectors a round, check-free, its buffers 16-byte aligned by the allocator; the residual is outside its instructions, unmeasured.',
  shapes:   'megamorphic shape scan — the closed heterogeneous-record representation LANDED end to end: byte-stride packed raw-i32 union records (20 B at stride 5, no pad cell), guard-free discriminant-refined reads, carrier-specialized raw-i32 clones ($measure$union takes (param i32), zero unbox). Focused alternated pairs put jz ≈1.10–1.15× AS, stable; op census ≤ AS and every A/B lever is exhausted (inline beats call, 20 B ≈ 24 B). The residual ~0.8 cy/record is V8-codegen-level (regalloc/scheduling of the fused loop) — next lever is machine-code profiling (Instruments/xctrace or a V8 debug build), not a representation change.',
}
// Three DISTINCT verdicts per case (the audit's strict-lead/band/red split —
// a 1.04× row is a statistical TIE inside microbench jitter, not a "lead"):
//   strict  ratio < 1.00          — jz genuinely fastest
//   band    1.00 ≤ ratio ≤ 1.05   — inside the jitter band; tolerated, never called a lead
//   red     ratio > 1.05          — a rival leads; fails the gate
// The gate's failure bar is unchanged (red fails); the split changes what the
// evidence CLAIMS: the strict/band/red counts print with every run.

// Run the speed harness
// Full corpus (no --cases): the fastest-wasm claim is gated on EVERY case, not a curated
// subset. The per-target v8/as SPEED table + its geomean stay scoped to their own keys.
// A case part runs the harnesses a case at a time and keeps each case's seconds, which
// bench/shard-costs.json `gate` records (the corpus part prints them joined).
const speedTargets = ['v8', 'jz', ...(natAvailable ? ['nat'] : []), ...WASM_RIVALS]
const costs = {}
const timed = (id, fn) => { const t = performance.now(); try { return fn() } finally { costs[id] = Math.round((costs[id] ?? 0) + (performance.now() - t) / 1000) } }
const speedRun = ids => execFileSync('node', [BENCH, `--targets=${speedTargets.join(',')}`, ...(ids ? [`--cases=${ids.join(',')}`] : [])], { encoding: 'utf8', cwd: ROOT, maxBuffer: 64 * 1024 * 1024 })
let speedOut = ''
if (PART.kind === 'all') {
  console.log(`bench: speed — full corpus × {${speedTargets.join(',')}}…`)
  speedOut = speedRun()
} else if (PART.cases) {
  const ids = PART.cases.filter(id => !GATE_UNTIMED.has(id))
  console.log(`bench: speed — part ${PART.label}, ${ids.length} of its ${PART.cases.length} case(s) × {${speedTargets.join(',')}}${PART.cases.some(id => GATE_UNTIMED.has(id)) ? ` (untimed here: ${PART.cases.filter(id => GATE_UNTIMED.has(id)).join(', ')})` : ''}…`)
  speedOut = ids.map(id => timed(id, () => speedRun([id]))).join('\n')
}

const TARGET_BY_NAME = {
  'jz → V8 wasm': 'jz', 'V8 (node)': 'v8',
  'AssemblyScript (asc -O3)': 'as',
}
function parseBenchOutput(text) {
  const parsed = {}
  let cur = null
  for (const line of text.split('\n')) {
    const header = line.match(/^# .* \(([^)]+)\)$/)
    if (header) { cur = header[1]; parsed[cur] = {}; continue }
    if (!cur) continue
    const run = line.match(/^\[run\]\s+(\w[\w-]*)\s+.*…\s*(\d+) µs\s+cs=(-?\d+)/)
    if (run) { parsed[cur][run[1]] = { medianUs: +run[2], checksum: (+run[3]) >>> 0 }; continue }
    // Attempted-but-failed builds — captured with their reason so the coverage
    // gate can compare succeeded vs attempted AND say WHY a toolchain is
    // broken instead of silently ignoring it.
    const fail = line.match(/^\[run\]\s+(\w[\w-]*)\s+.*…\s*FAIL(?:\s*[:\u2013\u2014]\s*(.*))?$/)
    if (fail) { parsed[cur][fail[1]] = { failed: true, reason: fail[2]?.trim() }; continue }
    if (line.startsWith('[bytes] ')) {
      for (const [, id, n] of line.matchAll(/ ([\w-]+)=(\d+)/g)) if (parsed[cur][id]) parsed[cur][id].sizeBytes = +n
      continue
    }
    // table row: label  median  ×base  throughput  size  mem  parity
    const row = line.match(/^ {2}(jz → V8 wasm|V8 \(node\)|AssemblyScript \(asc -O3\))\s+[\d.]+ ms.*?\s\d+(?:\.\d+)? (?:B|kB|MB)\s+(?:[\d.]+ (?:kB|MB)|—)\s+(\w+)\s*$/)
    if (row) {
      const tid = TARGET_BY_NAME[row[1]]
      const r = parsed[cur][tid]
      if (r) r.parity = row[2]
    }
  }
  return parsed
}

if (rest) test('bench parser: current and legacy failure delimiters retain reasons', () => {
  const parsed = parseBenchOutput(`# fixture (edge)
[run]  colon  target … FAIL: current
[run]  en     target … FAIL \u2013 legacy-en
[run]  em     target … FAIL \u2014 legacy-em
[run]  bare   target … FAIL`)
  ok(parsed.edge.colon.failed && parsed.edge.colon.reason === 'current', 'colon-delimited failure')
  ok(parsed.edge.en.failed && parsed.edge.en.reason === 'legacy-en', 'legacy en-dash failure')
  ok(parsed.edge.em.failed && parsed.edge.em.reason === 'legacy-em', 'legacy em-dash failure')
  ok(parsed.edge.bare.failed && parsed.edge.bare.reason == null, 'failure without a reason')
})

if (rest) test('bench parser: a size is the bytes themselves, not the table\'s tenth of a kB', () => {
  const { edge } = parseBenchOutput(`# fixture (edge)
[run]  jz     target … 40 µs  cs=7  (12 passes, the first 60 µs)
[bytes] jz=13570 as=912
  jz → V8 wasm                     0.04 ms     0.06 ms     1.00×       14.63     13.3 kB    55.5 MB        ok`)
  is(edge.jz, { medianUs: 40, checksum: 7, sizeBytes: 13570, parity: 'ok' })
})

const runs = joined ? joined.runs : parseBenchOutput(speedOut)
// Cases that actually ran (full corpus minus whatever the harness skipped). The fastest-wasm
// gate iterates these; the curated v8/as SPEED table iterates its own keys (∩ runs).
const speedCases = Object.keys(runs)

// These cases' medians are noisy run-to-run — take the median of a few extra
// samples so the gate reflects steady-state, not whichever scheduler hiccup
// happened to land on the single bench.mjs invocation above.
const median = xs => [...xs].sort((a, b) => a - b)[xs.length >> 1]
const recheckTargets = `v8,jz${natAvailable ? ',nat' : ''}`
// (the corpus part reads the rows after their rechecks)
for (const id of joined ? [] : ['watr', 'sort', 'crc32', 'callback', 'json', 'aos', 'hash', 'base64', 'hashjoin', 'stdlib-special', 'stdlib-dists']) {
  if (!mine(id) || !speedCases.includes(id) || !runs[id]?.v8 || !runs[id]?.jz) continue
  const s = { v8: [runs[id].v8.medianUs], jz: [runs[id].jz.medianUs] }
  if (runs[id].nat) s.nat = [runs[id].nat.medianUs]
  timed(id, () => {
    for (let i = 1; i < 5; i++) {
      const x = parseBenchOutput(execFileSync('node', [BENCH, `--cases=${id}`, `--targets=${recheckTargets}`], { encoding: 'utf8', cwd: ROOT }))
      if (x[id]?.v8?.medianUs) s.v8.push(x[id].v8.medianUs)
      if (x[id]?.jz?.medianUs) s.jz.push(x[id].jz.medianUs)
      if (s.nat && x[id]?.nat?.medianUs) s.nat.push(x[id].nat.medianUs)
    }
  })
  runs[id].v8.medianUs = median(s.v8); runs[id].jz.medianUs = median(s.jz)
  if (s.nat) runs[id].nat.medianUs = median(s.nat)
}

// Run the size harness
const sizeRun = ids => execFileSync('node', [SIZE_SCRIPT, '--json', ...ids], { encoding: 'utf8', cwd: ROOT })
let sizeOut = ''
if (PART.kind === 'all') {
  console.log('bench: size — compiling jz/AS + wasm-opt self-check…')
  sizeOut = sizeRun([])
} else if (PART.cases) {
  console.log(`bench: size — part ${PART.label}, compiling jz/AS + wasm-opt self-check…`)
  sizeOut = PART.cases.map(id => timed(id, () => sizeRun([id]))).join('\n')
}
const sizes = joined ? joined.sizes : {}  // id → { jz, jzOpt, as }
for (const line of sizeOut.split('\n')) {
  const m = line.match(/^SIZE (\S+) jz=(\d*) jz_wasmopt=(\d*) as=(\d*)/)
  if (m) sizes[m[1]] = { jz: +m[2] || null, jzOpt: +m[3] || null, as: +m[4] || null }
}

// A case part's rows, for the corpus part, with its cases' seconds.
if (PART.cases) {
  console.log(`bench: seconds a case in part ${PART.label}: ${JSON.stringify(costs)}`)
  if (ROWS) {
    const pick = o => Object.fromEntries(PART.cases.filter(id => id in o).map(id => [id, o[id]]))
    mkdirSync(ROWS, { recursive: true })
    writeFileSync(join(ROWS, `${PART.label.replace(/\W/g, '-')}.json`), JSON.stringify({
      part: PART.label, cases: PART.cases, have: Object.fromEntries(TOOLS.map(t => [t, present(t)])), runs: pick(runs), sizes: pick(sizes), costs,
    }))
  }
}
if (joined) console.log(`bench: seconds a case, every case part (bench/shard-costs.json gate): ${JSON.stringify(joined.costs)}`)

// Snapshot table
const fmtMs = us => us == null ? '   —  ' : (us / 1000).toFixed(2).padStart(6)
const fmtKb = b => b == null ? '   —  ' : b < 1024 ? `${b} B`.padStart(7) : `${(b / 1024).toFixed(1)} kB`.padStart(7)
const mark = { win: '✓', tie: '≈', near: '~', trail: '↓', todo: '✗', diff: '?', na: ' ' }
const ratioCell = (claim, num, den) => num != null && den != null ? `${mark[claim] ?? ' '} ${(num / den).toFixed(2)}×` : `${mark[claim] ?? ' '}  —`

// The table and the geomeans print what this process holds: a case part's cases, named as
// its, the corpus part's whole corpus, nothing in the rest part.
const scope = PART.cases ? ` of part ${PART.label} (its cases alone, not asserted here)` : ''
const shown = [...Object.keys(SPEED), ...Object.keys(LAB_SPEED)].filter(id => mine(id) || joined)
if (shown.length) console.log(`\nbench snapshot${scope} (speed = median ms, size = wasm bytes; "×" = jz/target):`)
if (shown.length) console.log(`  ${'case'.padEnd(13)}  ${'jz_ms'.padStart(6)}  spd.v8       spd.C        spd.as       ${'jz_sz'.padStart(7)}  sz.AS        slack`)
if (shown.length) console.log(`  ${'-'.repeat(13)}  ${'-'.repeat(6)}  -----------  -----------  -----------  ${'-'.repeat(7)}  -----------  ------`)
// A case absent from a claim table has no expectation there: the cell prints
// its ratio unmarked, and the assertion loops below never visit it.
for (const id of shown) {
  const claim = SPEED[id] ?? LAB_SPEED[id]
  const r = runs[id] || {}, sz = sizes[id] || {}
  const slack = sz.jz && sz.jzOpt ? `${((sz.jzOpt / sz.jz) * 100).toFixed(0)}%` : '  — '
  console.log(`  ${id.padEnd(13)}  ${fmtMs(r.jz?.medianUs)}  ` +
    `${ratioCell(claim?.v8, r.jz?.medianUs, r.v8?.medianUs).padEnd(11)}  ` +
    `${ratioCell(NATIVE[id], r.jz?.medianUs, r.nat?.medianUs).padEnd(11)}  ` +
    `${ratioCell(claim?.as, r.jz?.medianUs, r.as?.medianUs).padEnd(11)}  ` +
    `${fmtKb(sz.jz)}  ` +
    `${ratioCell(SIZE[id]?.as, sz.jz, sz.as).padEnd(11)}  ${slack.padStart(5)}`)
}

const validTiming = r => !!r && !r.failed && Number.isFinite(r.medianUs) && r.medianUs > 0
const geomean = xs => xs.length ? Math.exp(xs.reduce((a, b) => a + Math.log(b), 0) / xs.length) : null
const geoSpeed = tid => geomean(Object.keys(SPEED)
  .map(id => runs[id]).filter(r => validTiming(r?.jz) && validTiming(r?.[tid]) && r.jz.checksum === r[tid].checksum)
  .map(r => r.jz.medianUs / r[tid].medianUs))
// Native-parity geomean is scoped to the cases that CLAIM parity (NATIVE keys).
// bytebeat/blur are embarrassingly-parallel kernels native auto-vectorizes — jz
// beats the JS field on them but doesn't claim native parity there, so they're
// out of the guarantee (still shown per-case in the table and on the page).
const geoNative = () => geomean(Object.keys(NATIVE)
  .filter(id => NATIVE_TOL[NATIVE[id]] && validTiming(runs[id]?.jz) && validTiming(runs[id]?.nat) && runs[id].jz.checksum === runs[id].nat.checksum)
  .map(id => runs[id].jz.medianUs / runs[id].nat.medianUs))
// Size geomean runs over the FULL bench corpus scripts/bench-size.mjs
// discovers (every case with a jz AND a target artifact), not just the
// curated SIZE table's win/tie subset — the owner's bar (below) holds the
// whole corpus to strict per-case leadership, so the aggregate check should
// see the whole corpus too, not a pre-filtered slice of it.
const geoSize = tid => geomean(Object.keys(sizes)
  .filter(id => sizes[id]?.jz && sizes[id]?.[tid])
  .map(id => sizes[id].jz / sizes[id][tid]))
const geoSlack = geomean(Object.values(sizes).filter(s => s.jz && s.jzOpt).map(s => s.jzOpt / s.jz))
const gV8 = geoSpeed('v8'), gNatT = geoNative(), gAsT = geoSpeed('as')
const gAsS = geoSize('as')
if (PART.kind !== 'rest') {
  console.log(`\n  geomean speed jz/target${scope}:  v8 ${gV8?.toFixed(3) ?? '—'}×   C ${gNatT?.toFixed(3) ?? '—'}×   as ${gAsT?.toFixed(3) ?? '—'}×`)
  console.log(`  geomean size  jz/target${scope}:  as ${gAsS?.toFixed(3) ?? '—'}×   wasm-opt slack ${geoSlack?.toFixed(3) ?? '—'}×`)
  console.log()
}

// Assertions: speed
for (const [id, claims] of Object.entries(SPEED)) {
  if (!mine(id)) continue
  for (const tid of ['v8', 'as']) {
    const claim = claims[tid]
    if (!SPEED_TOL[claim]) continue
    if (tid === 'as' && !ascAvailable) continue
    test(`bench: speed ${id} jz ${claim} vs ${tid}`, () => {
      const r = runs[id]
      ok(validTiming(r?.jz), `${id}: JZ timing unavailable: ${r?.jz?.reason ?? "missing or invalid timing"}`)
      ok(validTiming(r?.[tid]), `${id}: ${tid} timing unavailable: ${r?.[tid]?.reason ?? "missing or invalid timing"}`)
      ok(r.jz.checksum === r[tid].checksum, `${id}: checksum mismatch jz=${r.jz.checksum} ${tid}=${r[tid].checksum} — pin should be 'diff'`)
      const ratio = r.jz.medianUs / r[tid].medianUs
      const limit = SPEED_TOL[claim]
      okTiming(ratio <= limit, `${id}: jz ${(r.jz.medianUs / 1000).toFixed(2)}ms / ${tid} ${(r[tid].medianUs / 1000).toFixed(2)}ms = ${ratio.toFixed(3)}× > ${claim} limit ${limit.toFixed(3)}×`)
    })
  }
}
// The color trackers: same tolerance vocabulary, no aggregate, and a pinned jz
// checksum in place of the checksum-equality every SPEED case must meet.
for (const [id, claim] of Object.entries(LAB_SPEED)) {
  const tol = SPEED_TOL[claim.v8]
  if (!tol || !mine(id)) continue
  test(`bench: lab ${id} jz ${claim.v8} vs v8 (divergence: ${claim.why})`, () => {
    const r = runs[id], tid = 'v8'
    ok(validTiming(r?.jz), `${id}: JZ timing unavailable: ${r?.jz?.reason ?? 'missing or invalid timing'}`)
    ok(validTiming(r?.[tid]), `${id}: ${tid} timing unavailable: ${r?.[tid]?.reason ?? 'missing or invalid timing'}`)
    ok(r.jz.checksum === claim.jz, `${id}: jz checksum ${r.jz.checksum} is not the pinned ${claim.jz} — the divergence this entry licenses is a KNOWN output; a changed one needs a new measurement and a new pin`)
    {
      const ratio = r.jz.medianUs / r[tid].medianUs
      okTiming(ratio <= tol, `${id}: jz ${(r.jz.medianUs / 1000).toFixed(2)}ms / ${tid} ${(r[tid].medianUs / 1000).toFixed(2)}ms = ${ratio.toFixed(3)}× > ${claim.v8} limit ${tol}×`)
    }
  })
}

for (const tid of whole ? ['v8', 'as'] : []) {
  if (tid === 'as' && !ascAvailable) continue
  const g = geoSpeed(tid)
  if (g == null) continue
  test(`bench: speed geomean jz/${tid} ≤ ${SPEED_GEOMEAN_MAX[tid]}×`, () => {
    okTiming(g <= SPEED_GEOMEAN_MAX[tid], `geomean jz/${tid} = ${g.toFixed(3)}× > ${SPEED_GEOMEAN_MAX[tid]}×`)
  })
}

// THE bar (AGENTS.md §Performance claims): on EVERY case jz must lead every available wasm
// rival (within microbench jitter). No allowlist — a rival faster anywhere FAILS the gate.
// WASM_TODO doesn't excuse a case; it only annotates the failure with the general technique
// that closes it, so a red gate reads as a work list. Delete a WASM_TODO entry once it leads.
{
  const bestRival = (id) => {
    let best = null, who = null
    for (const t of WASM_RIVALS) {
      const r = runs[id]?.[t]
      if (!r || r.checksum !== runs[id]?.jz?.checksum) continue   // unavailable / different checksum → not comparable
      if (best == null || r.medianUs < best) { best = r.medianUs; who = t }
    }
    return best == null ? null : { us: best, who }
  }
  const verdicts = { strict: [], band: [], red: [] }
  for (const id of speedCases) {
    const jz = runs[id]?.jz; if (!jz) continue
    const br = bestRival(id); if (br == null) continue   // no comparable wasm rival ran (e.g. self-compile rows)
    const ratio = jz.medianUs / br.us
    verdicts[ratio < 1.0 ? 'strict' : ratio <= WASM_BAND_TOL ? 'band' : 'red'].push(`${id} ${ratio.toFixed(2)}×${ratio >= 1.0 ? ` (${br.who})` : ''}`)
    if (mine(id)) test(`bench: fastest-wasm ${id} (jz ≤ every wasm rival)`, () => {
      const why = WASM_TODO[id] ? ` [known gap → ${WASM_TODO[id]}]` : ''
      okTiming(ratio <= WASM_BAND_TOL, `${id}: jz ${(jz.medianUs / 1000).toFixed(2)}ms TRAILS ${br.who} ${(br.us / 1000).toFixed(2)}ms = ${ratio.toFixed(3)}× > ${WASM_BAND_TOL.toFixed(3)}× — not the fastest wasm.${why}`)
    })
  }
  if (speedCases.length) console.log(`\nfastest-wasm verdicts${scope}: ${verdicts.strict.length} strict / ${verdicts.band.length} band / ${verdicts.red.length} red`)
  if (verdicts.band.length) console.log(`  band (jitter ties, NOT leads): ${verdicts.band.join(', ')}`)
  if (verdicts.red.length) console.log(`  red: ${verdicts.red.join(', ')}`)
  // Coverage backstop: an AVAILABLE rival whose builds all fail contributes
  // zero rows — bestRival then skips it everywhere and the fastest-wasm gate
  // can stay green with no competition at all. HARD assertion (compile success
  // is deterministic — same policy as checksums/parity, asserted on CI too):
  // every available rival must produce comparable rows for a MAJORITY of the
  // cases it attempted (ran or failed). A toolchain-version breakage (e.g.
  // zig API churn taking a rival to 0/43) reads as red, not as a free win.
  // MANDATORY rivals: the "fastest wasm" claim names these producers, so an
  // ABSENT one must not silently shrink the field — a missing toolchain makes
  // the claim unproven, not satisfied. Asserted where the full rig is expected
  // (CI, or JZ_FULL_RIG=1); on a dev box missing one it prints, so local runs
  // stay usable. This is the counterpart to the coverage floor below: that
  // catches a rival that ran and failed, this catches one that never ran.
  const REQUIRED_RIVALS = ['c-wasm', 'rust-wasm', 'go-wasm', 'tinygo', 'zig-wasm', 'as', 'nish-wasm', 'blood-wasm', 'ftlc-wasm', 'bloodjs-aot-wasm']
  {
    const missing = REQUIRED_RIVALS.filter(t => !wasmRivalAvail[t])
    const fullRig = process.env.CI || process.env.JZ_FULL_RIG
    if (whole) test('bench: required wasm rivals present (the claim names them)', () => {
      const msg = `missing mandatory rival toolchain(s): ${missing.join(', ')} — the fastest-wasm claim is UNPROVEN against them, not satisfied`
      if (fullRig) ok(missing.length === 0, msg)
      else ok(true, missing.length ? `(dev rig) ${msg}` : 'all mandatory rivals available')
    })
  }
  // Per-rival coverage floor: a majority of attempted cases must produce
  // comparable rows (a toolchain rival that compiles the corpus); a rival that compiles
  // the cases' own JavaScript, the count of them it takes (RIVAL_ROWS).
  const RIVAL_COVERAGE_MIN = RIVAL_ROWS
  for (const t of WASM_RIVALS) {
    const attempted = speedCases.filter(id => runs[id]?.[t]).length
    if (!attempted) continue   // no eligible sources for this rival — not measured, not asserted
    const rows = speedCases.filter(id => runs[id]?.[t]?.checksum != null && runs[id][t].checksum === runs[id]?.jz?.checksum).length
    const need = RIVAL_COVERAGE_MIN[t] ?? Math.ceil(attempted / 2)
    const reasons = [...new Set(speedCases.map(id => runs[id]?.[t]?.reason).filter(Boolean))].slice(0, 2)
    if (whole) test(`bench: rival coverage ${t} (comparable rows ≥ ${RIVAL_COVERAGE_MIN[t] != null ? need : 'half of attempted'})`, () => {
      ok(rows >= need, `${t}: ${rows}/${attempted} comparable rows (need ≥ ${need}) — builds failing or diverging; the fastest-wasm gate is under-contested by this producer${reasons.length ? `. sample failures: ${reasons.join(' | ')}` : ''}`)
    })
  }
}

// Native-C parity (the headline guarantee)
// jz wasm vs `clang -O3` is a CROSS-SUBSTRATE comparison: jz runs as wasm in
// V8, clang emits a native binary. Their *ratio* is a property of the host —
// V8's wasm tier-up, the CPU's auto-vectorisation width — not of jz's codegen.
// The V8/AS/Porffor pins above stay portable because every payload there runs
// as wasm/JS in the same process on the same machine; the native ratio does
// not. On dev hardware jz holds parity (geomean jz/C ≈ 0.96×); the identical
// jz output reads 1.1–1.3× on a shared CI runner purely from the runner. So
// the native ratios are PRINTED everywhere (snapshot table + geomean line
// above) but ASSERTED only off-CI, where the measurement is trustworthy — a
// native regression still shows in the snapshot and fails local test:bench.
// Per-case `near` entries (biquad, json) genuinely trail clang -O3 — they are
// regression backstops, not parity claims; the geomean is the guarantee.
const gNat = natAvailable ? geoNative() : null
if (natAvailable && process.env.CI && speedCases.length)
  console.log(`  native-C parity${scope}: informational on CI (cross-substrate ratio is host-bound) — geomean jz/C ${gNat?.toFixed(3) ?? '—'}×\n`)
if (natAvailable && !process.env.CI) {
  for (const [id, claim] of Object.entries(NATIVE)) {
    if (!NATIVE_TOL[claim] || !mine(id)) continue
    test(`bench: native ${id} jz ${claim} vs C`, () => {
      const r = runs[id]
      ok(validTiming(r?.jz), `${id}: JZ timing unavailable: ${r?.jz?.reason ?? "missing or invalid timing"}`)
      ok(validTiming(r?.nat), `${id}: native timing unavailable: ${r?.nat?.reason ?? "missing or invalid timing"}`)
      ok(r.jz.checksum === r.nat.checksum, `${id}: checksum mismatch jz=${r.jz.checksum} nat=${r.nat.checksum}`)
      const ratio = r.jz.medianUs / r.nat.medianUs
      ok(ratio <= NATIVE_TOL[claim], `${id}: jz ${(r.jz.medianUs / 1000).toFixed(2)}ms / C ${(r.nat.medianUs / 1000).toFixed(2)}ms = ${ratio.toFixed(3)}× > ${claim} limit ${NATIVE_TOL[claim]}×`)
    })
  }
  if (gNat != null && whole) test(`bench: native geomean jz/C ≤ ${NATIVE_GEOMEAN_MAX}× (native-parity guarantee)`, () => {
    ok(gNat <= NATIVE_GEOMEAN_MAX, `geomean jz/C = ${gNat.toFixed(3)}× > ${NATIVE_GEOMEAN_MAX}× — jz no longer at native parity`)
  })
}

// Native-lowering reference caps live in test:claims, including the CI artifact
// path. This live-measurement suite must not block refreshing stale evidence.

// ── memory-column pipeline gate (committed evidence): the refreshed dataset must
// carry memKb (bench.mjs wraps every run in time(1) for peak RSS — the page's
// memory axis). A macOS time-output format change or a wrapper regression would
// silently null the whole column at the next refresh; this reds instead.
if (rest) test('bench: memKb present in committed evidence', () => {
  const res = JSON.parse(readFileSync(join(ROOT, 'bench/results.json'), 'utf8'))
  let n = 0
  for (const c of Object.values(res.cases)) if (c.targets?.jz?.memKb > 0) n++
  ok(n >= 40, `only ${n} cases carry jz memKb — the peak-RSS measurement pipeline broke (expected ≥ 40 of ~60)`)
})

// ── Porffor pins (committed evidence): the 2026 rewrite is an AOT-native
// engine (no wasm target), benched as its shipping artifact via `porf-native`.
// No fast row may hide a JZ loss. Artifact bytes are pinned by case and geomean.
if (rest) test('bench: JZ does not lose to Porffor native by case or geomean (committed evidence)', () => {
  const res = JSON.parse(readFileSync(join(ROOT, 'bench/results.json'), 'utf8'))
  const porfforVersion = res.meta?.versions?.porffor || ''
  ok(porfforEvidenceMatches(porfforVersion), `Porffor evidence ${porfforVersion || 'missing'}; required ${PORFFOR_RELEASE} ${PORFFOR_REV.slice(0, 7)}`)
  ok(readFileSync(join(ROOT, '.github/workflows/bench.yml'), 'utf8').includes(PORFFOR_REV.slice(0, 7)),
    `bench workflow Porffor pin drifted from ${PORFFOR_REV}`)
  const { speed, size, speedLosses, sizeLosses, speedGeomean, sizeGeomean } = porfforFloor(res.cases)
  ok(speed.length >= 40, `${speed.length} comparable porf-native speed rows (need 40)`)
  ok(speedLosses.length === 0, speedLosses.length
    ? `Porffor speed wins: ${speedLosses.map(([name, ratio]) => `${name} ${(1 / ratio).toFixed(3)}×`).join(', ')}`
    : `JZ leads all ${speed.length} comparable Porffor speed rows`)
  ok(speedGeomean >= 1, `porf-native/jz runtime geomean ${speedGeomean?.toFixed(3) ?? 'missing'}×`)
  ok(size.length >= 40, `${size.length} comparable porf-native artifact-size rows (need 40)`)
  ok(sizeLosses.length === 0, sizeLosses.length
    ? `Porffor artifact-size wins: ${sizeLosses.map(([name, ratio]) => `${name} ${(1 / ratio).toFixed(3)}×`).join(', ')}`
    : `JZ is smaller on all ${size.length} comparable Porffor rows`)
  ok(sizeGeomean >= 1, `porf-native/jz artifact-byte geomean ${sizeGeomean?.toFixed(3) ?? 'missing'}×`)
})

// Assertions: size — strict per-case leadership
// The owner's bar: jz wasm is ALWAYS smaller than AssemblyScript's, ×1, on
// EVERY comparable case — not par-or-tie. Unlike speed, size is deterministic
// (no run-to-run jitter to excuse with a tolerance band), so the gate is a
// plain `<`, no tolerance table. Runs over the FULL bench corpus scripts/bench-
// size.mjs discovers (every case with both a jz and an AS artifact), not just
// the curated SIZE table above: that table's win/tie/todo verdicts and the
// per-case prose above it remain as a shape-class narrative (why each case
// historically sat where it did — real evidence for the fixes that close the
// gap) but no longer gate anything themselves. A case that used to be `todo`
// (printed, unasserted) now fails the build until the compiler genuinely
// emits fewer bytes than `asc -Oz`.
// An owner-accepted `size` exception (bench/claims.mjs CLAIM_EXCEPTIONS) holds
// its case to its band instead, and fails past it.
if (ascAvailable) {
  const excepted = exceptionsOf('size')
  for (const id of Object.keys(sizes).sort()) {
    const s = sizes[id], e = excepted.get(id)
    if (!mine(id) || !(s.jz > 0) || !(s.as > 0)) continue   // no comparable AS artifact for this case
    if (e) test(`bench: size ${id} jz within its ${e.band}× band over as (open exception)`, () => {
      ok(s.jz / s.as <= e.band, `${id}: jz ${s.jz} B over AS ${s.as} B is ${(s.jz / s.as).toFixed(3)}×, past the ${e.band}× band of its exception — ${e.cause}`)
    })
    else test(`bench: size ${id} jz < as (strict, per case)`, () => {
      ok(s.jz < s.as, `${id}: jz ${s.jz} B ≥ AS ${s.as} B (${(s.jz / s.as).toFixed(3)}×) — jz must be strictly smaller than AssemblyScript`)
    })
  }
}
for (const tid of whole ? ['as'] : []) {
  if (tid === 'as' && !ascAvailable) continue
  const g = geoSize(tid)
  if (g == null) continue
  test(`bench: size geomean jz/${tid} ≤ ${SIZE_GEOMEAN_MAX[tid]}×`, () => {
    ok(g <= SIZE_GEOMEAN_MAX[tid], `geomean size jz/${tid} = ${g.toFixed(3)}× > ${SIZE_GEOMEAN_MAX[tid]}×`)
  })
}

// Assertions: wasm-opt self-check (codegen size slack)
if (wasmOptAvailable) {
  for (const id of Object.keys(SIZE).filter(mine)) {
    test(`bench: ${id} wasm-opt slack ≥ ${WASMOPT_SLACK_MIN}× (jz codegen not bloated)`, () => {
      const s = sizes[id]
      ok(s?.jz && s?.jzOpt, `missing wasm-opt size for ${id}`)
      const slack = s.jzOpt / s.jz
      ok(slack >= WASMOPT_SLACK_MIN, `${id}: wasm-opt -Oz cut jz output ${s.jz} B → ${s.jzOpt} B (${slack.toFixed(3)}× < ${WASMOPT_SLACK_MIN}×) — codegen leaving too much on the table`)
    })
  }
}

// Assertions: absolute byte backstop
for (const [id, budget] of Object.entries(SIZE_BUDGET)) {
  if (mine(id)) test(`bench: ${id} jz wasm size ≤ ${budget} B (backstop)`, () => {
    const r = runs[id]
    ok(r?.jz?.sizeBytes != null, `missing size for ${id}`)
    ok(r.jz.sizeBytes <= budget, `${id}: jz wasm ${r.jz.sizeBytes} B exceeds budget ${budget} B (+${r.jz.sizeBytes - budget})`)
  })
}

const benchlibHostSource = () => {
  const src = readFileSync(join(ROOT, 'bench/_lib/benchlib.js'), 'utf8')
  return src.replace(`export let printResult = (medianUs, checksum, samples, stages, runs) => {
  console.log(\`median_us=\${medianUs} checksum=\${checksum} samples=\${samples} stages=\${stages} runs=\${runs}\`)
}`, `export let printResult = (medianUs, checksum, samples, stages, runs) => {
  env.logResult(medianUs, checksum, samples, stages, runs)
}`)
}
const sizeCompile = id => compile(readFileSync(join(ROOT, `bench/${id}/${id}.js`), 'utf8'), {
  modules: { '../_lib/benchlib.js': benchlibHostSource() },
  imports: { env: { logResult: { params: 5 } }, performance: { now: { params: 0, returns: 'number' } } },
  // the SIZE preset (as the name of these pins says) — an object base defaults
  // to level 2, which carries speed-tier trades (loop-versioning twins put
  // mat4 at 3172 B against its 2500 budget while `-Os` compiles to ~2 kB)
  optimize: { level: 'size', smallConstForUnroll: false, scalarTypedArrayLen: 8 },
  alloc: false,
}).length
if (mine('mat4')) test('bench: mat4 size-optimized compile ≤ 2500 B', () => { const b = sizeCompile('mat4'); ok(b <= 2500, `mat4 size-optimized compile: ${b} B exceeds 2500 B`) })
if (mine('biquad')) test('bench: biquad size-optimized compile ≤ 3000 B', () => { const b = sizeCompile('biquad'); ok(b <= 3000, `biquad size-optimized compile: ${b} B exceeds 3000 B`) })

// Needs only jz — no external toolchain — so it always runs here. CI-sized (~7 s);
// `npm run bench:fuzz` runs the heavier local thesis-check.
if (rest) test('bench: perf-fuzz median jz/v8 ≤ 1.15× per category (broad speed win)', () => {
  let out
  try { out = execFileSync('node', [FUZZBENCH, '--count=30', '--n=150000', '--iters=12'], { encoding: 'utf8', cwd: ROOT }) }
  catch (e) { okTiming(false, `perf-fuzz regression (gate exit ${e.status}):\n${e.stdout || ''}${e.stderr || ''}`); return }
  okTiming(/^PASS:/m.test(out), `perf-fuzz did not report PASS:\n${out}`)
})

// The kernel corpus missed the module-global-state shape (rfft 0.13×,
// diffusion 0.19×, game-of-life 0.41× — all invisible while the
// kernels stayed green) until hoistGlobalPtrOffset landed. examples/bench.mjs
// runs the SAME demo source as jz wasm vs V8 ESM and self-gates: geomean > 1
// AND every non-`opt` example ≥ 0.9× — it exits non-zero otherwise, so a
// regression in any demo (the public face of jz) trips CI, not a user.
if (rest) test('bench: examples corpus — jz beats V8 per frame (geomean > 1, winners ≥ 0.9×)', () => {
  let out
  try { out = execFileSync('node', [join(ROOT, 'examples/bench.mjs')], { encoding: 'utf8', cwd: ROOT }) }
  catch (e) { okTiming(false, `examples perf regression (gate exit ${e.status}):\n${e.stdout || ''}${e.stderr || ''}`); return }
  okTiming(/✓ jz faster overall/.test(out), `examples bench did not report pass:\n${out}`)
  // The V1 letter — STRICT wins, not ≥0.9×. The floor above stays the
  // regression guard; this is the absolute claim gate (Q1 discipline: the band
  // never weakens to "statistical parity"), red until every gated example
  // strictly beats V8.
  const strict = out.match(/^strict: .*$/m)?.[0] ?? 'strict: (line missing)'
  okTiming(/strictly beat V8/.test(strict), `examples not strict wins — ${strict}`)
})

// Floatbeat perf gate
// The numeric kernel corpus never exercises closures + arrays + per-sample dispatch
// the way the jukebox floatbeats do, so a codegen regression there is invisible to it
// — e.g. the dcbb433 `__ptr_offset` cliff cost aos 4× and any object/array-read beat
// shares that pattern. Pin it: each jz-compiled floatbeat must stay at least as fast as
// V8's JS run of the same `(t)=>sample` source, measured at the player's chunk (sr/2),
// so a future slowdown trips here even while the kernel corpus stays green.
const fbMed = xs => [...xs].sort((a, b) => a - b)[xs.length >> 1]
const fbClamp = s => s < -1 ? -1 : s > 1 ? 1 : s
const fbTime = fn => { const ts = []; for (let k = 0; k < 13; k++) { const t = performance.now(); fn(); if (k >= 4) ts.push(performance.now() - t) } return fbMed(ts) }
const fbRatios = []
if (rest) console.log('\nbench: floatbeats (jz wasm fill vs V8 JS, at jukebox chunk = sr/2):')
for (const tn of rest ? FLOATBEATS : []) {
  const N = Math.round(tn.sr * 0.5)
  let exports, memory
  try { ({ exports, memory } = instantiate(compile(moduleSrc(tn.body), { optimize: 3 }))) } catch { continue }
  const beat = new Function('t', 'return (' + tn.body + ')(t)')
  const jsOut = new Float64Array(N)
  const jz = fbTime(() => { const out = memory.Float64Array(new Float64Array(N)); exports.fill(out, N, 0); memory.reset() })
  const js = fbTime(() => { for (let j = 0; j < N; j++) jsOut[j] = fbClamp(beat(j)) })
  const ratio = jz / js
  fbRatios.push({ name: tn.name, ratio })
  console.log(`  ${tn.name.padEnd(24)} jz ${(jz * 1000).toFixed(0).padStart(6)}µs  v8 ${(js * 1000).toFixed(0).padStart(6)}µs  ${ratio.toFixed(2)}×`)
}
const fbGeo = fbRatios.length ? Math.exp(fbRatios.reduce((a, b) => a + Math.log(b.ratio), 0) / fbRatios.length) : null
if (rest) console.log(`  geomean jz/v8 ${fbGeo?.toFixed(3) ?? '—'}×\n`)
// Aggregate guarantee: jz wins the floatbeat corpus decisively. narrowLoopBound
// (f64 loop bound → i32, unlocks SIMD on the per-sample fill loop) moved the
// corpus from ~0.6× to ~0.5× geomean / 0.21–0.78× per beat — the 0.85 ceiling
// locks that in: losing the bound-narrowing (or the vectorizer behind it)
// regresses the geomean past it even while the kernel corpus stays green.
if (rest) test('bench: floatbeat geomean jz/v8 ≤ 0.85× (jz wins the jukebox corpus, SIMD fill pinned)', () => {
  okTiming(fbGeo != null && fbGeo <= 0.85,
    `floatbeat geomean jz/v8 = ${fbGeo?.toFixed(3)}× > 0.85× — slow beats: ${fbRatios.filter(r => r.ratio > 1).map(r => `${r.name} ${r.ratio.toFixed(2)}×`).join(', ') || 'none'}`)
})
// Per-beat backstop: catch a single beat regressing grossly (an __ptr_offset-style 4× cliff)
// that the corpus geomean would absorb. ~Parity (1.05×) asserted off-CI where hardware is
// stable — every beat runs ≤ 0.93× locally, so any beat merely TYING V8 on a dev machine
// fails; on CI it prints informational like every timing gate (policy at okTiming). End
// state: ≤ 1.0 per beat, everywhere — the faster-than-JS guarantee is per-program, not
// on-average; each compiler win should tighten these.
const fbBackstop = 1.05
for (const { name, ratio } of fbRatios) {
  test(`bench: floatbeat "${name}" jz ≤ ${fbBackstop}× V8 (no gross regression)`, () => {
    okTiming(ratio <= fbBackstop, `floatbeat ${name}: jz ${ratio.toFixed(2)}× V8 > ${fbBackstop}× — gross codegen regression`)
  })
}
