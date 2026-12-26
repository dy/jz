// The rivals and bands of the published speed claims. One definition for the
// release gate (test/bench-claims.js), the ledger (scripts/ledger.mjs) and the
// harness's contenders (bench/bench.mjs --contenders). A lane is timed after its
// engine's tiers settle, and the first pass is recorded beside it (_lib/passes.js).
import { correctBenchmarkRow, timedBenchmarkRow } from '../assets/headline.js'

/** "Fastest wasm": every wasm producer the reference dataset must contest, each built
 *  strict (LANE_FLAGS): no fast-math, no multiply-add contracted to one rounding. */
export const CLAIM_RIVALS = ['c-wasm', 'rust-wasm', 'go-wasm', 'tinygo', 'zig-wasm', 'as', 'nish-wasm', 'blood-wasm', 'ftlc-wasm', 'bloodjs-aot-wasm']
/** A rival that compiles the case's own JavaScript has a program for every case and takes
 *  the part of them its language covers: the cases its lane answers rightly, held as its
 *  floor of rows where a rival on ports is held to a share of its ports. BloodJS 0.5.1's
 *  `--aot` takes numbers and typed arrays of fixed length: 25 of the 116 cases, on
 *  2026-12-26. A floor only rises. */
export const RIVAL_ROWS = { 'bloodjs-aot-wasm': 25 }
/** The rivals' own float relaxation beside jz's: the C ports with -ffast-math. */
export const FAST_RIVALS = ['c-wasm-fast']
/** "Outruns the JIT", by engine family. */
export const V8_FAMILY_RIVALS = ['v8', 'deno']
export const JSC_FAMILY_RIVALS = ['bun', 'jsc']
export const JIT_RIVALS = [...V8_FAMILY_RIVALS, ...JSC_FAMILY_RIVALS]
/** A ratio inside the band is a tie, never a lead: it passes the gate and is printed
 *  as a target. 8% by the owner's ruling of 2026-11-17 ("5-8% can be said ties"),
 *  5% before it. */
export const WASM_BAND_TOL = 1.08

/** The compiler's source: every input of what jz emits (test/bench-claims.js says why each
 *  is listed). Evidence is stale past a commit that changes one, and a held-out program's
 *  first contact measures none changed since its registration (bench/heldout/lane.mjs). */
export const SOURCE_SCOPE = ['src', 'module', 'jzify', 'index.js', 'interop.js', 'wasi.js', 'layout.js', 'layout-kinds.js', 'err-codes.js', 'package.json', 'package-lock.json']

/** The flags each claim lane is built with: one definition for the harness's builds,
 *  the dataset's record of them (meta.invocations, LANE_CMDS) and the test that pins
 *  them (test/bench-claims.js). jz is timed at 'speed', where its float rewrites may
 *  round otherwise than JavaScript (README, "Float results at 'speed'"); `jz-exact` is
 *  the same build at JavaScript's float results; jz's bytes are its size build. The
 *  rivals build as their compilers do by default for speed, which keeps the source's
 *  float order: clang with no fast-math and no contraction (`-ffp-contract=off`), rustc
 *  and zig with no float relaxation (zig's ReleaseFast leaves its float mode strict),
 *  asc with none to offer, nish's build.sh with `-ffp-contract=off` on every unit of
 *  its own. nish's wasm is two steps: the IR its compiler emits for wasm32-wasi
 *  (`emit`, nish's benchmark flag `--allow-panics` with it), then build.sh's link with
 *  its fastest wasm options (`link`). Blood's is its release build, which for wasm is
 *  always -O3 -ffp-contract=off with SIMD and ThinLTO; BloodJS's is that build of the
 *  Blood its `--aot` writes, at the `--opt 3` its README names. FTLC's -O3 is its default,
 *  with SIMD; it has no float relaxation and fuses no multiply-add. AssemblyScript's bytes
 *  are `-Oz --converge`, the expansion of its `-Osize` (asc 0.28's options table). */
export const LANE_FLAGS = {
  jz: { level: 'speed' },
  'jz-exact': { level: 'speed', relaxedFloat: false },
  'jz-size': { level: 'size' },
  'c-wasm': ['-target', 'wasm32-wasi', '-msimd128', '-O3', '-ffp-contract=off'],
  'c-wasm-fast': ['-target', 'wasm32-wasi', '-msimd128', '-O3', '-ffast-math'],
  'rust-wasm': ['--target', 'wasm32-wasip1', '-C', 'opt-level=3', '-C', 'target-feature=+simd128'],
  'zig-wasm': ['-target', 'wasm32-wasi', '-mcpu=generic+simd128', '-O', 'ReleaseFast'],
  tinygo: ['-target=wasip1', '-opt=2', '-no-debug'],
  'nish-wasm': { emit: ['--allow-panics', '--target', 'wasm32-wasi'], link: ['--profile', 'wasi', '--opt', 'speed', '--cpu', 'simd128'] },
  'blood-wasm': ['--target', 'wasm32-wasip1'],
  'bloodjs-aot-wasm': ['--target', 'wasm32-wasip1', '--opt', '3'],
  'ftlc-wasm': ['-O3'],
  as: ['-O3', '--runtime', 'stub', '--noAssert'],
  'as-size': ['-Oz', '--converge', '--runtime', 'stub', '--noAssert'],
}
// (a level alone is written as the option takes it, `'speed'`, the record's form before the table)
const optimizeText = o => Object.keys(o).length === 1 && 'level' in o ? `'${o.level}'` : `{ ${Object.entries(o).map(([k, v]) => `${k}: ${typeof v === 'string' ? `'${v}'` : v}`).join(', ')} }`
/** The record of each claim lane's build in the dataset (meta.invocations), from LANE_FLAGS. */
export const LANE_CMDS = {
  jz: `time: compile(src, { optimize: ${optimizeText(LANE_FLAGS.jz)} }); size: compile(src, { optimize: ${optimizeText(LANE_FLAGS['jz-size'])} }) → node (V8 wasm)`,
  'jz-exact': `compile(src, { optimize: ${optimizeText(LANE_FLAGS['jz-exact'])} }) → node (V8 wasm)`,
  'c-wasm': `zig cc ${LANE_FLAGS['c-wasm'].join(' ')} <case>.c → node (V8 wasm)`,
  'c-wasm-fast': `zig cc ${LANE_FLAGS['c-wasm-fast'].join(' ')} <case>.c → node (V8 wasm)`,
  'rust-wasm': `rustc ${LANE_FLAGS['rust-wasm'].join(' ')} <case>.rs → node (V8 wasm)`,
  'zig-wasm': `zig build-exe ${LANE_FLAGS['zig-wasm'].join(' ')} <case>.zig (no libc) → node (V8 wasm)`,
  tinygo: `tinygo build ${LANE_FLAGS.tinygo.join(' ')} <case>.go → node (V8 wasm)`,
  'go-wasm': 'GOOS=wasip1 GOARCH=wasm go build <case>.go → node (V8 wasm)',
  'nish-wasm': `nish <case>.nish.ts ${LANE_FLAGS['nish-wasm'].emit.join(' ')} -o <ir>/; scripts/build.sh <ir>/*.ll runtime/runtime.c ${LANE_FLAGS['nish-wasm'].link.join(' ')} → node (V8 wasm)`,
  'blood-wasm': `blood build ${LANE_FLAGS['blood-wasm'].join(' ')} (release default: -O3 -ffp-contract=off, ThinLTO, SIMD; bounds and overflow checked) → node (V8 wasm)`,
  'ftlc-wasm': `ftlc-wasm32-wasi ${LANE_FLAGS['ftlc-wasm'].join(' ')} <case>.c (SIMD on; no multiply-add fused) → node (V8 wasm)`,
  'bloodjs-aot-wasm': `bloodjs --aot <case>-aot.js -o bloodjs-aot-wasm.blood (the unchanged JS, its main the module's one system); blood build ${LANE_FLAGS['bloodjs-aot-wasm'].join(' ')} (ThinLTO, SIMD) → node (V8 wasm)`,
  as: `time: asc <case>.as.ts ${LANE_FLAGS.as.join(' ')}; size: asc <case>.as.ts ${LANE_FLAGS['as-size'].join(' ')}`,
}
/** Cases the gate does not require a correct JZ timing for: the compiler workloads
 *  (watr, jessie, the jz self-compile, whose build can outlast a runner). They enter
 *  every aggregate; only this check passes over them. (The colour probes left it on
 *  2026-11-14: hashed at 16 significant bits, every engine's libm and jz's agree.) */
export const PARITY_EXEMPT = new Set(['watr', 'jessie', 'jz'])

/** The standalone lanes whose runtimes take everything jz emits (wasmtime, wasm2c): a row of theirs
 *  that failed is jz's. w2c2 translates no v128, and a failed row of its lane is its own. */
export const STANDALONE_LANES = ['jz-wasmtime', 'jz-w2c']
/** The rows of the lanes that run jz's code standalone that are not right, as `case/lane: what`: a
 *  differing answer of any of them where some lane of the case reproduces the reference (the case is
 *  no libm-divergent probe), and a failed row of a lane in STANDALONE_LANES. The claims read the jz
 *  and jz-exact lanes; these rows no test read, and ten of the wasmtime lane's stood failed in the
 *  weekly dataset of 2026-11-30 (.work/architecture.md, the land-c37 landing). */
// a failed row's reason in a line: the fault or the trap it names, else its first line
const why = (reason) => {
  if (!reason) return ''
  const lines = String(reason).split('\n').map(l => l.trim())
  return ` (${(lines.find(l => /fault|trap/.test(l)) ?? lines[0]).slice(0, 120)})`
}
export const laneAnswers = (cases) => {
  const wrong = []
  for (const [id, c] of Object.entries(cases)) for (const [lane, row] of Object.entries(c.targets ?? {})) {
    if (!lane.startsWith('jz-') || lane === 'jz-exact' || lane === 'jz-base' || correctBenchmarkRow(row)) continue
    if (row.status != null ? STANDALONE_LANES.includes(lane) : Object.values(c.targets).some(correctBenchmarkRow))
      wrong.push(`${id}/${lane}: ${row.status != null ? row.status + why(row.reason) : `parity ${row.parity ?? 'unknown'}`}`)
  }
  return wrong
}

/** The claim classes as [label, rivals]. "Fastest wasm" is held twice, like against
 *  like: `wasm`, the jz lane (relaxed floats) against the best of the strict rivals and
 *  the fast ones; `wasm-exact`, the jz-exact lane (JavaScript's floats) against the
 *  strict rivals. */
export const CLAIM_CLASSES = [
  ['wasm', [...CLAIM_RIVALS, ...FAST_RIVALS]],
  ['wasm-exact', CLAIM_RIVALS],
  ['v8', V8_FAMILY_RIVALS],
  ['jsc', JSC_FAMILY_RIVALS],
]
/** The jz lane a class times, where it is not `jz`. */
export const CLASS_BASE = { 'wasm-exact': 'jz-exact' }
export const baseOf = label => CLASS_BASE[label] ?? 'jz'
/** A class that is a claim measured another way answers to that claim's named
 *  exceptions and unmet cases: `wasm-exact` is "fastest wasm" as `wasm` is. */
const CLAIM_OF = { 'wasm-exact': 'wasm' }
export const claimOf = label => CLAIM_OF[label] ?? label
/** The floor of cases each class contests: claimed cases (not pending, excepted or
 *  unmet) where its jz lane and at least one of its rivals carry a timed, correct row.
 *  Set from the reference run of 2026-11-14 (3420027c: wasm 76, v8 and jsc 82 each);
 *  wasm-exact takes wasm's, its lane running every case jz runs but the self-compile,
 *  which no wasm rival contests. A floor only rises: a lane lost on a case shows here
 *  before it leaves a claim vacuous. */
export const CONTESTED_FLOOR = { wasm: 76, 'wasm-exact': 76, v8: 82, jsc: 82 }

/** Named exceptions: a case one claim class holds to a band instead of leadership,
 *  jz over the class's fastest rival by the reference medians. Measurement earns an
 *  entry: the case's code shown optimal against that class, or the same code leading
 *  on some CPUs and trailing on others. An `open` entry is the one other kind, a gap
 *  the owner accepts for the release while it is worked on: a dynamic program (a
 *  parser, a compiler) where the JIT speculates on what each site has seen and jz's
 *  wasm carries only what it proves for every input. Each is a tripwire, not a claim:
 *  the gate (test/bench-claims.js) fails the moment the case leaves its band, and the
 *  entry goes the commit jz leads on every runner. The class `rss` holds a case of the
 *  peak-RSS claim (test/_memory-floor.js) to a band of jz's peak over V8's; the class
 *  `size` a case of the size bar (jz's size build strictly under `asc -Oz`) to a band
 *  of jz's bytes over AssemblyScript's, where the port is not the program the JS states.
 *  `cause` is the measured cause in a line, `evidence` where it was measured. */
export const CLAIM_EXCEPTIONS = [
  {
    case: 'vm', class: 'wasm', band: 1.12,
    cause: 'the same run_kernel code leads or trails by CPU: jz over the fastest wasm rival 0.751× on EPYC 9V74 (Zen 4), 0.763× on an Apple M4, 1.071-1.075× on EPYC 7763 (Zen 3, rust-wasm), 1.100× on EPYC 9V45 (Zen 5, c-wasm); 21 x64 instructions an interpreted op beside Rust\'s 21, and jz\'s dispatch jmp crosses a 64-byte line',
    evidence: 'reference runs 397e75bd (9V74), e65988e2 (9V45), e62d7a1c, 2c8f08ac and a841739a (7763), the run_kernel WAT byte-identical across them; the x64 code from node 24.22.1 --print-wasm-code',
  },
  {
    case: 'vm', class: 'jsc', band: 1.5,
    cause: "JSC's adaptive JIT runs the register VM's dispatch loop faster than V8 runs jz's wasm, whose loop is one fully inlined br_table over pure i32 (1.21-1.23× on EPYC 7763, 1.12× on EPYC 9V45)",
    evidence: "`git show c41d43f10:PLAN.md`, the vm row of 'Active focus, September 25'; reference runs e62d7a1c, 2c8f08ac, a841739a",
  },
  {
    case: 'dict', class: 'wasm', band: 1.25, open: true,
    cause: 'the case probes the same 8,192 keys sixty times over, and how far a processor has learnt which probes end at their first slot decides it: on a Xeon 6975P-C the same loop takes 0.6 of its time behind three stores that do nothing for it. A search of four slots at once takes 0.63 to 0.72 of the time on two Xeons and 1.2 to 1.6 on three EPYCs and an M4, so it is not built',
    evidence: "bench-probe runs 51665688128 and 51676588437 (Xeon 6975P-C: 1.186 to 1.190× zig-wasm); reference runs 51058373884 (1.081× zig-wasm) and 51700710029 (EPYC 9V74: 1.033× rust-wasm); `.work/architecture.md`, 'dict on the Xeon 6975P-C times the predictor, not the code'. Accepted by the owner on 2026-12-25",
  },
  {
    case: 'dict', class: 'jsc', band: 1.5,
    cause: "JSC's JIT runs the hash-probe chain faster than V8 runs jz's, which carries no bounds checks under a proven mask (four-round median 1.408, six-round repeat 1.350)",
    evidence: "`git show c41d43f10:PLAN.md`, the dict row of 'Active focus, September 25'",
  },
  {
    case: 'crc32', class: 'jsc', band: 1.5,
    cause: 'V8 adds the table base as a wrapped 32-bit word before each table load where JSC indexes base plus scaled index (paired 1.401; about 1.26 with the table at a constant address)',
    evidence: "`git show c41d43f10:PLAN.md`, the crc32 row of 'Active focus, September 25'",
  },
  {
    case: 'watr', class: 'jsc', band: 1.45, open: true,
    cause: "the JIT speculates on the shapes and kinds each site has seen (inline caches, deoptimizing on a miss) where jz's wasm carries only what it proves for every input; per-site shape caches in the wasm could close it, so the gap is not shown irreducible",
    evidence: 'reference runs 4922687e (EPYC 7763: watr 1.122× deno, 1.137× bun; jessie 1.070× jsc; jz 1.158× v8, 1.245× bun) and 825566d4 (watr 1.211× v8, 1.366× bun; jessie 1.127× jsc)',
  },
  {
    case: 'jessie', class: 'jsc', band: 1.4, open: true,
    cause: "the JIT speculates on the shapes and kinds each site has seen (inline caches, deoptimizing on a miss) where jz's wasm carries only what it proves for every input; per-site shape caches in the wasm could close it, so the gap is not shown irreducible",
    evidence: 'the ratio moves with the machine: reference runs 51700710029 (EPYC 9V45: 1.265×), 51058373884 (EPYC 9V74: 1.198×), 50617048643 (EPYC 7763: 1.351×) and 50365862648 (EPYC 9V45: 1.203×); bench-probe 51566836267 (1.242 to 1.371×). 1.2× until 2026-12-25, set from two runs (1.070×, 1.127×); 1.4× by the owner\'s ruling of that day',
  },
  {
    case: 'jz', class: 'jsc', band: 1.35, open: true,
    cause: "the JIT speculates on the shapes and kinds each site has seen (inline caches, deoptimizing on a miss) where jz's wasm carries only what it proves for every input; per-site shape caches in the wasm could close it, so the gap is not shown irreducible",
    evidence: 'reference runs 4922687e (EPYC 7763: watr 1.122× deno, 1.137× bun; jessie 1.070× jsc; jz 1.158× v8, 1.245× bun) and 825566d4 (watr 1.211× v8, 1.366× bun; jessie 1.127× jsc)',
  },
  {
    case: 'polytri', class: 'wasm', band: 2.6, open: true,
    cause: "no one rule: jz hands V8 its tests as values where C hands it branches (57 cset in the hot loop's machine code against 8), reads an index element twice and tests each read's bounds; the causes named and measured come to under 15% of the gap, the largest an `and` whose second half ran where the first failed, since closed (1.03-1.06 on an Apple M4, 1.056 on x64)",
    evidence: 'land-c49 and land-c50 in .work/architecture.md: 1.75× C wasm on an Apple M4, 2.50× on EPYC 9V45 before land-c50 and 2.40× after (bench-probe 47481895589); 2.296× on CI at 293b7f133 (bench run 47473173404)',
  },
  {
    case: 'webaudio', class: 'rss', band: 1.15, open: true,
    cause: "V8's compiled code for the speed build's 1.19 MB of wasm, about 13 MB resident, where the heap's high-water mark is 4.5 MB (the size build's 376 KB peaks at 70.0 MB)",
    evidence: 'reference run 4922687e (1.102×); paired local runs at d9c9e3a4 (75.7 MB against V8\'s 70.2 MB)',
  },
  {
    case: 'arraydowngrade', class: 'size', band: 5.6, open: true,
    cause: "AssemblyScript's port is a closed tagged union that appends the literal '[object Object]1' and reads NaN where JS concatenates, so it carries no Number::toString or ToNumber of a string; jz carries both (3.9 and 2.3 kB) until it proves which slots hold the object and the string: `checksum + arr[0]` concatenates where slot 0 may be the string, and benchlib's mix converts that checksum. The size tier releases what a call and a loop no longer hold since land-c35, and the walk that does it is 2.1 kB more",
    evidence: "size build at dbf685011 (13,594 B; 5.504× the 2,470 B of asc -Oz in bench run 46821356926; 11,480 B and 4.648× with `arenaReach: false`); at e61b0ba3, before the release walk, 12,184 B and 4.93×; the record's keyed read a guard since b9cf12ac. The band was 5 until 2026-12-02 (the owner's ruling)",
  },
]
/** The cases a claim class holds to a band: case → its exception. */
export const exceptionsOf = label => new Map(CLAIM_EXCEPTIONS.filter(e => e.class === claimOf(label)).map(e => [e.case, e]))

/** Unmet cases: a case a claim class claims where jz does not lead yet. No band
 *  holds it: the gate lists it as todo until jz leads, the README names it beside
 *  the claim, and the entry goes the commit jz leads on every runner. `cause` is
 *  what is measured of the gap in a line, `evidence` where it was measured. */
export const CLAIM_UNMET = [
  {
    case: 'watr', class: 'v8',
    cause: "V8 runs jz's wasm as baseline (Liftoff) code until its optimizing compile lands, and the timed run lasts about 3 ms on CI, so most rounds run baseline code; optimized, jz runs 0.59× V8's time (--no-liftoff)",
    evidence: 'reference run 4922687e (EPYC 7763: 1.122× deno); probe runs 41131902865 and 41141556353 (1.112× by default, 0.590× under --no-liftoff)',
  },
  {
    case: 'jz', class: 'v8',
    cause: "not established: the self-compile case runs 1.02× V8 on an Apple M4 and 1.158× on EPYC 7763, and peaks at 1451 MB resident against V8's 453 MB",
    evidence: 'reference run 4922687e; local profile at 072827ee (Apple M4 Max)',
  },
]
/** The cases a claim class claims and does not lead yet. */
export const unmetOf = label => new Set(CLAIM_UNMET.filter(e => e.class === claimOf(label)).map(e => e.case))

/** The lanes measured for a case under --contenders: jz and the jz lanes the classes
 *  time (jz-exact), the `n` fastest rivals of each claim class by the stored evidence,
 *  Porffor, and every selected lane no claim ranks (jz's own native lanes, the reference
 *  C). A rival with no timed row for the case cannot be ranked and waits for a full
 *  refresh, unless its class has no timed row at all (a case new to the corpus): a class
 *  the evidence cannot rank measures every one of its lanes. `lanes` is the selection
 *  (every lane when null), so a rival absent from it is neither ranked nor measured. */
const BASES = ['jz', ...Object.values(CLASS_BASE)]
const RANKED = new Set([...BASES, ...CLAIM_RIVALS, ...FAST_RIVALS, ...JIT_RIVALS, 'porf-native'])
export const contenders = (caseEvidence, n, lanes = null) => {
  const rows = caseEvidence?.targets ?? {}
  const fastest = rivals => {
    const here = rivals.filter(r => !lanes || lanes.includes(r)), timed = here.filter(r => timedBenchmarkRow(rows[r]))
    return timed.length ? timed.sort((a, b) => rows[a].medianUs - rows[b].medianUs).slice(0, n) : here
  }
  return [...new Set([...BASES.filter(b => b === 'jz' || !lanes || lanes.includes(b)),
    ...CLAIM_CLASSES.flatMap(([, rivals]) => fastest(rivals)), ...fastest(['porf-native']),
    ...(lanes ?? []).filter(l => !RANKED.has(l))])]
}
