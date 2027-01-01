import { runFiles } from './_run.js'

const TESTS = [
  'runner',
  'test-infrastructure',
  'bench-build',
  'errors',
  'error-text',
  'source-map',
  'error-location',
  'identifiers',
  'to-primitive',
  'run-keys',
  'property-order',
  'bare-objects',
  'math',
  'pmath',
  'stdlib-kernels',
  'math-ulp',
  'math-entry',
  'simd-intrinsics',
  'bytebeat',
  'floatbeat',
  'imports',
  'host-functions',
  'dynamic-import',
  'resolve',
  'statements',
  'multi-return',
  'types',
  'pointers',
  'data',
  'destruct',
  'closures',
  'function-props',
  'classes',
  'class-members',
  'es5',
  'typed-classes',
  'class-accessors',
  'method-receivers',
  'array-methods',
  'array-holes',
  'numeric-arrays',
  'features',
  'feature-gating',
  'strings',
  'string-builder',
  'missing-plus',
  'symbols',
  'rest-params',
  'spread',
  'object-rest',
  'member-targets',
  'number',
  'unknown-sum',
  'unnamed-receivers',
  'builtin-globals',
  'builtin-names',
  'json',
  'date',
  'wasi',
  'web-smoke',
  'site',
  'guide',
  'webglobals',
  'std',
  'snapshot',
  'wat-bytes',
  'static-storage',
  'fixed-memory',
  'mem',
  'allocation',
  'frame-effects',
  'value-number',
  'schedule',
  'lazy-select',
  'split-funcs',
  'inline-tiny',
  'recursion',
  'lanes',
  'buffer',
  'node-buffer',
  'resizable-buffer',
  'host-globals',
  'host-classes',
  'websocket-server',
  'typed-ctors',
  'workers',
  'generators',
  'iterator-params',
  'async',
  'async-factory',
  'regex',
  'regex-match',
  'simd',
  'cli',
  'options',
  'objects',
  'js-parity',
  'conditional-spread',
  'dyn-keys',
  'interop',
  'array-holes-interop',
  'abi',
  'external',
  'watr',
  'optimizer-words',
  'optimizer-licm',
  'optimizer-unroll',
  'pack-operands',
  'standing-terms',
  'straight-lines',
  'arm-loops',
  'lane-price',
  'paired-products',
  'straight-lines-population',
  'optimizer-devirt',
  'optimizer-promote',
  'optimizer-induction',
  'optimizer-passes',
  'optimizer-inline',
  'optimizer-branches',
  'optimizer-versioning',
  'optimizer-word-numbers',
  'optimizer-nan-canon',
  'optimizer-schedule',
  'optimizer-keep',
  'optimizer-cursors',
  'wrap-branches',
  'optimizer-typed-bounds',
  'optimizer-array-reads',
  'address-offsets',
  'loop-pointers',
  'store-streams',
  'stage-memo',
  'threads',
  'optimizer-array-bounds',
  'tape',
  'summary',
  'summary-queries',
  'summary-keys',
  'bigint-boundary',
  'reachability',
  'unreached',
  'held-atoms',
  'quiet-reads',
  'reachability-mutants',
  'self-families',
  'interval-proof',
  'element-bounds',
  'licm-typed-views',
  'licm-float32',
  'licm-loop-bounds',
  'flow-range',
  'store-merge',
  'const-seed',
  'guarded-update',
  'quantize',
  'idle-passes',
  'present-init',
  'missing-arith',
  'super-order',
  'definite-init',
  'missing-read', 'missing-value',
  'missing-key',
  'throwing-read',
  'number-or-missing',
  'typed-fill',
  'typed-copy',
  'typed-sort',
  'typed-length',
  'length-words',
  'declare-unseen-keys',
  'closed-layouts',
  'integral-loops',
  'byte-reads',
  'boxed-counters',
  'rules',
  'index-words',
  'buffer-alias',
  'unswitch-loops',
  'split-lives',
  'entered-loops',
  'reciprocal-loops',
  'loop-versions',
  'field-update',
  'nan-payload',
  'single-compare',
  'record-lanes',
  'nullable-arrays',
  'chosen-calls',
  'closure-families',
  'construction-sites',
  'present-elements',
  'plain-array-copies',
  'lift-called',
  'box-tags',
  'store-where-present',
  'receiver-args',
  'loop-fields',
  'absent-member',
  'mixed-read',
  'literal-digits',
  'called-args',
  'maker-copies',
  'object-reads',
  'kind-split',
  'remainder',
  'elem-heads',
  'offset-bound',
  'module-ends',
  'module-code',
  'run-once',
  'select-order',
  'pointer-join',
  'union-kinds',
  'captured-counters',
  'typed-rebound',
  'late-field',
  'index-key',
  'primitive-store',
  'num-shadow',
  'guarded-clone',
  'host-closure',
  'typed-any-view',
  'kind-tests',
  'advanced-index',
  'variant-result',
  'call-boundary',
  'array-kinds',
  'call-release',
  'compact',
  'typed-payload',
  'typed-decode',
  'typed-store',
  'typed-wide-index',
  'index-width',
  'counter-width',
  'shift-precedence',
  'loop-step',
  'normalize',
  'field-cse',
  'tag-literals',
  'scalar-record',
  'array-load-cse',
  'guarded-read',
  'shift-remainder',
  'scalar-unroll',
  'fixed-length',
  'element-numbers',
  'definite-assign',
  'number-eq',
  'index-store',
  'array-scan',
  'element-runs',
  'present-receiver',
  'block-present',
  'header-hoist',
  'iterate-present',
  'param-range',
  'param-range-population',
  'typed-present',
  'fn-alias',
  'forward-store',
  'mem-alias',
  'address',
  'static-scratch',
  'static-locals',
  'iteration-release',
  'round-memory',
  'memory-cells',
  'held-number',
  'split-bindings',
  'module-scratch',
  'unread-globals',
  'parse-list',
  'rename',
  'link-cjs',
  'alias',
  'float32',
  'constants',
  'splice',
  'loop-invariants',
  'held-method',
  'held-regex',
  'unroll-cost',
  'sentinel-guard',
  'twin-locals',
  'carry-elements',
  'loop-cells',
  'unit-codes',
  'carry-stores',
  'sink-stores',
  'share-quotients',
  'skip-latches',
  'extreme-guards',
  'relaxed-extremes',
  'exit-tests',
  'still-loads',
  'still-runs',
  'walk-callbacks', 'receivers', 'defined-accessors', 'open-model', 'host-handles', 'host-names', 'wide-bigint', 'regex-runtime',
  'low-bits',
  'pair-tests',
  'branch-choices',
  'word-reads',
  'cold-arms',
  'quiet-receivers',
  'word-params',
  'word-elements',
  'carry-keys',
  'array-view',
  'param-defaults',
  'accessor-enumeration',
  'passes',
  'dyn-closure-tables',
  'preeval',
  'inference',
  'audit-regressions',
  'node-keys',
  'pass-table',
  'effects',
  'provenance-inference',
  'speculate',
  'unsigned',
  'word-locals',
  'held-words', 'rotates', 'folded-calls', 'number-booleans', 'missing-words', 'word-pairs', 'word-identities', 'word-pairs-functions',
  'tested-counter',
  'guard-views',
  'inline-pure-leaf',
  'inline-dispatch',
  'lean-dict',
  'int-narrow', 'numbering', 'settled-tests', 'liveness',
  'specialize', 'alias-locals', 'guards', 'inline-args', 'inline-hoist', 'inline-cycles', 'growth', 'push', 'forward-hops',
  'store-int32',
  'present-number',
  'sequence-values', 'bigint-division', 'bigint-tag', 'bigint-places',
  'perf',
  'timers',
  'invariants',
  'refactor-oracle',
  'layout-kinds',
  'struct-inline',
  'pow',
  'pow-base',
  'pow-int',
  'relaxed-float',
  'wat-invariants',
  'loop-square',
  'inplace-store',
  'slot-hazards',
  'never-grown',
  'abrupt-oob',
  'hoist-loop-global',
  'iteration',
  'slp',
  'cond-vectorize',
  'vector-legality',
  'loop-forms',
  'loop-heads',
  'loop-writes',
  'vector-dependence',
  'boxed-counters-population',
  'rules-population',
  'try-population',
  'finalizer-population',
  'reentry-population',
  'uint-loops-population',
  'bound-wrap-population',
  'uint-division-population',
  'counter-widths-population',
  'vector-alias-population',
  'vector-order-population',
  'vector-narrow-population',
  'alias-fuzz-population',
  'box-tier-population',
  'box-population',
  'box-forms-population',
  'box-probe-population',
  'bound-tier-population',
  'float-reduction-population',
  'single-compare-population',
  'compare-population',
  'search-population',
  'record-lanes-population',
  'lane-convert-population',
  'lane-division-population',
  'nested-lanes-population',
  'guarded-lanes-population',
  'row-offsets-population',
  'serial-ends-population',
  'idle-passes-population',
  'word-elements-population',
  'copied-constructions-population',
  'copies-population',
  'view-order-population',
  'handler-population',
  'reset-population',
  'map-population',
  'method-chains-population',
  'start-population',
  'store-population',
  'durable-join-population',
  'elem-population',
  'exit-population',
  'member-population',
  'key-population',
  'plain-lift-population',
  'float-order-population',
  'licm-population',
  'constant-reads-population',
  'memory-population',
  'effects-population',
  'ranges-population',
  'nan-bits-population',
  'identity-population',
  'element-receivers-population',
  'row-shapes-population',
  'accessor-reach-population',
  'run-ways-population',
  'scopes-population',
  'definite-assign-population',
  'maker-copies-population',
  'prototype-values-population',
  'private-names-population',
  'class-chains-population',
  'keyed-members-population',
  'implicit-code-population',
  'bigint-values-population',
  'bigint-carriers-population',
  'bigint-answers-population', 'bigint-places-population',
  'static-accessors-population',
  'rest-population',
  'module-writes-population',
  'run-once-population',
  'module-code-population',
  'module-locals-population',
  'steady-names',
  'steady-names-population',
  'rebound-names-population',
  'object-keys-population',
  'instance-fields-population',
  'object-accessors-population',
  'optional-chain-population',
  'logical-assign-population',
  'argument-places-population',
  'key-conversion-population',
  'run-keys-population',
  'argument-count-population',
  'nested-rounds-population',
  'word-steps-population',
  'recurrence-population',
  'name-writes-population',
  'outer-counters-population',
  'boolean-population',
  'value-reads-population',
  'comma-population',
  'feature-tests-population',
  'operand-population',
  'known-records-population',
  'object-locals-population',
  'spread-args-population',
  'guarded-keys-population',
  'held-lengths-population',
  'unit-reads-population',
  'empty-receivers-population',
  'loop-bounds-population',
  'loop-heads-population',
  'tallies-population',
  'own-members-population',
  'constructions-population',
  'short-fills-population',
  'filed-members-population',
  'kept-values-population',
  'callback-rounds-population',
  'listed-tables-population',
  'read-ways-population',
  'late-closures-population',
  'given-names-population',
  'call-order-population',
  'recursion-population',
  'words-population',
  'word-pairs-population',
  'compact-stress',
  'unswitch-typed-param',
  'wide-accumulator',
  'runtime-inspect',
  'differential',
  'fuzz',
  'determinism',
  'session-reentrancy',
  'grid-current',
  'perf-ratchet',
  'spellings',
  'data-forms',
  'vector-coverage',
  'reduce-coverage',
  'silent-cliffs',
  'parser-bugs',
  'grammar-population',
  'self-build',
  'kernel-gate',
  'kernel-marks',
  'self-checkpoint',
  'self-compile',
  'self-compile-source',
  'self-compile-includes',
  'eager-stdlib-parity',
  'jsstring',
  'booleans',
  'bool-number',
  'bool-null',
  'bigint-slots',
  'warnings',
  'deopt',
  'minimal-output',
  'bench-svg',
  'bench-shards',
  'bench-porffor',
  'bench-perry',
  'bench-competitors',
  'bench-memory',
  'bench-c',
  'native-lowering',
  'kernel-parity',
  'kernel-oracle',
  'headline',
  'examples',
  'symbol-to-primitive',
  'limits',
]

import { statSync, readFileSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { cpus, loadavg } from 'node:os'
import { fileURLToPath } from 'node:url'
import { suiteArgs, suiteOf, inSuite, splits, dividesLevels } from './_suites.js'
import { plan, arcs, estimated } from './_jobs.js'
import { runTasks, suiteJobs, legOf, formatCosts } from '../scripts/test-tasks.mjs'
const { suite, list, files: named, jobs: jobsArg, costs, slice, legLevels, touched } = suiteArgs(process.argv.slice(2), process.env.JZ_TEST_TARGET === 'jz.wasm')
// --touched=<ref>: the registered files a change touches, those that differ from the merge base with
// <ref> (the working tree's changes with the commits') and the new ones: the landing check's own leg
// (scripts/test-tasks.mjs landingTasks). A change that touches none runs none.
const touchedFiles = (ref) => {
  const cwd = fileURLToPath(new URL('..', import.meta.url))
  const git = a => { const g = spawnSync('git', a, { cwd, encoding: 'utf8' }); if (g.status !== 0) throw new Error(`git ${a.join(' ')}: ${g.stderr}`); return g.stdout.trim() }
  const base = git(['merge-base', 'HEAD', ref])
  const paths = [...git(['diff', '--name-only', base, '--', 'test/']).split('\n'), ...git(['ls-files', '--others', '--exclude-standard', '--', 'test/']).split('\n')]
  const names = new Set(paths.map(p => /^test\/([^/]+)\.js$/.exec(p)?.[1]).filter(Boolean))
  const files = TESTS.filter(name => names.has(name))
  console.log(`touched: ${files.length} test file${files.length === 1 ? '' : 's'} since ${base.slice(0, 9)} (${ref})${files.length ? ': ' + files.join(' ') : ''}`)
  return files
}
let argFilters = touched == null ? named : touchedFiles(touched)
if (touched != null && !argFilters.length) process.exit(0)
// The totals of runs in processes of their own: each run's last summary (a test may print a nested run's own).
const totalsOf = (results) => {
  const totals = {}
  for (const r of results) {
    const last = {}
    for (const [, key, n] of (r.log ? readFileSync(r.log, 'utf8') : '').matchAll(/^# (\w+) (\d+)$/gm)) last[key] = Number(n)
    for (const key in last) totals[key] = (totals[key] || 0) + last[key]
  }
  return totals
}
// A whole core or generated run may be split over processes and machines; named files
// and a suite whose files share artifacts run in this one (test/_suites.js).
const splittable = !argFilters.length && splits(suite)
if (jobsArg != null && !splittable) throw new Error('--jobs splits a whole core or generated run; named files and the other suites run in one process')
if (slice && !splittable) throw new Error('--slice cuts a whole core, generated or quick run over machines; named files and the other suites run whole')

// Files that are wholly host-bridge / host-runtime: their compile inputs depend
// on host options (imports/host globals, external js objects, CLI argv, host
// timers, multi-module graphs) or a different target (WASI command entry) that
// the jz.wasm kernel — which takes a single raw AST and owns compile internally —
// never receives. They cannot run on the self-compile leg by construction (not value
// miscompiles), and some throw uncaught (calling the real globalThis.fetch, or
// `Unknown module './src/compile.js'`) which would abort the run. Skip them under
// JZ_TEST_TARGET=jz.wasm so test:wasm is a clean signal of genuine self-compile
// correctness. Mixed files keep their per-test `onKernel()` guards instead.
//   - watr: compiles the watr WAT library, which is a multi-file module graph
//     (`import … from './src/compile.js'` etc.); the kernel takes one parsed AST
//     and has no host module resolver, so every case reports "Unknown module".
//   - warnings: every case asserts on the compile-time advisory channel
//     (`opts.warnings` Map / `inspect`), which the kernel — returning only IR —
//     never populates. Wholly metadata, not value behaviour; nothing to self-compile.
//   - perf-ratchet: a codegen-shape ratchet that compiles at optimize:2 and counts
//     loop-body ops vs a committed baseline. The kernel runs optimize:false (ignores
//     the level), so its op counts don't match the baseline — and it's not a value
//     test anyway. Excluded; the in-process leg owns it.
//   - spellings: loop-body op counts and SIMD presence per loop spelling at level 2
//     and 'speed' against a committed table; excluded for perf-ratchet's reason.
//   - data-forms: the same counts per form a program holds its data in, against a
//     committed table; excluded for the same reason.
//   - vector-coverage: SIMD presence per alias-battery loop at level 2 and 'speed'
//     against a committed table; excluded for the same reason.
//   - reduce-coverage: SIMD presence per way of writing a reduction, the same way.
//   - silent-cliffs: the bench corpus's loops that call a dynamic helper with no advisory, a listing that only shrinks.
//   - memory-cells: what a loop keeps of its passes at each level from 1 up, against
//     the named gaps; the kernel compiles at one level, so excluded the same way.
//   - wat-bytes: compile()'s bytes against watr's encoding of its text, the premise
//     of test/util.js jzWat, which on this leg compiles twice and does not use it.
//   - self-compile-source: a host-side scan of the self-compile kernel's own source for
//     labeled-statement misparses. Reads src via parse/jzify directly, never the
//     compiler-under-test, so the kernel leg would only re-run it identically.
//
// Optimizer-shape class (kernel runs optimize:false; shape asserts can't match
// — same as perf-ratchet above): simd, optimizer-*, never-grown, slot-hazards.
const KERNEL_EXCLUDE = new Set(['imports', 'host-functions', 'external', 'cli', 'options', 'web-smoke', 'snapshot', 'wat-bytes', 'timers', 'wasi', 'watr', 'warnings', 'perf-ratchet', 'spellings', 'data-forms', 'vector-coverage', 'reduce-coverage', 'silent-cliffs', 'memory-cells', 'unswitch-typed-param', 'bench-c', 'native-lowering', 'kernel-parity', 'kernel-oracle',
  'runner', 'bench-build', 'source-map', // JS entry/CLI options and debug metadata are outside the kernel ABI
  'guide', // runs the guide's examples against the browser bundle web-smoke builds, not the kernel
  // never-grown: value-correct in-kernel; ONE structural assert (raw-base WAT
  // shape) is an optimization-parity gap like unswitch — re-excluded 2026-07-22
  'never-grown',
  'self-compile-source', 'self-compile-includes', 'self-checkpoint', 'abi', 'examples', 'bench-porffor', 'bench-perry', 'bench-competitors', 'bench-memory',
  'pass-table', // the optimizer's order as data, read in the host: the kernel leg would run it again unchanged
  'grammar-population', // the reader beside acorn's and V8's, asked in the host
  'liveness', // the liveness walk, asked in the host on trees made there
  'effects', // the effects summary and the passes that ask it, called in the host on hand-written IR
  'eager-stdlib-parity', 'refactor-oracle',   // native harnesses: opts._eagerStdlib passthrough and scripts/refactor-oracle.mjs drive the Node compile() directly
  'simd', 'slot-hazards', 'struct-inline',
  'optimizer-words', 'optimizer-licm', 'optimizer-unroll', 'optimizer-devirt', 'optimizer-promote', 'optimizer-induction', 'optimizer-passes', 'optimizer-inline', 'optimizer-branches', 'optimizer-versioning', 'optimizer-word-numbers', 'optimizer-nan-canon', 'optimizer-schedule', 'optimizer-keep', 'optimizer-cursors', 'optimizer-typed-bounds', 'optimizer-array-reads', 'optimizer-array-bounds',
  ])
  // Files whose compile inputs are the same on every leg — measured, not assumed: each was run
  // under the default, opt0, opt3 and wasi legs with every in-process compile hashed (source
  // plus the options after the env defaults merge), and the four hash sets were identical.
  // They build the kernel, spawn tooling, or pass every option themselves, so a leg cannot
  // change what they test: the default leg owns them and the opt0/opt3/wasi legs skip them
  // (about 6 minutes a leg). Naming a file on the command line runs it on any leg.
const LEG_INVARIANT = new Set([
  'runner', 'test-infrastructure', // host test-runner lifecycle; no compiler inputs
  'liveness', 'grammar-population', 'word-identities', 'word-pairs-functions', // compile nothing
  'bench-build', // fixed host and size options, CLI subprocess
  'source-map', // fixed debug build, V8 debugger and CLI in the JS host
  'pmath', // the benchmark's fixed JS host and speed build on every leg
  'self-checkpoint', 'self-build', 'self-compile-source', 'kernel-marks', 'eager-stdlib-parity',
  'reachability-mutants', 'bench-c', 'bench-porffor', 'bench-perry', 'bench-competitors', 'bench-memory', 'bench-svg', 'bench-shards', 'cli', 'native-lowering',
  'headline', 'site', 'guide', 'web-smoke',
])
// Files that choose their own optimize levels (an explicit `optimize` on every
// compile; fuzz and wat-invariants sweep {0,1,2,3} themselves) but compile under the
// leg's host: the opt0/opt3 legs skip them, the wasi leg keeps them.
const OPT_INVARIANT = new Set(['fuzz', 'wat-invariants', 'kernel-gate', 'perf-ratchet', 'spellings', 'data-forms', 'vector-coverage', 'reduce-coverage', 'silent-cliffs', 'memory-cells', 'refactor-oracle', 'self-compile-includes', 'snapshot', 'vector-dependence'])
const onOptLeg = process.env.JZ_TEST_OPTIMIZE != null, onHostLeg = !!process.env.JZ_TEST_HOST
// (the bootstrap suite holds a native compile against the hosted compiler's on the default leg:
// test/bootstrap.mjs names its files there, and no other leg owns one)
const legSkips = (name) => (onOptLeg && (LEG_INVARIANT.has(name) || OPT_INVARIANT.has(name))) || (onHostLeg && LEG_INVARIANT.has(name)) ||
  ((onOptLeg || onHostLeg) && suiteOf(name) === 'bootstrap')

// A touched file runs on the legs that own it (one named on the command line runs on any): the
// landing check's WASI leg ran the bootstrap suite's test/self-compile.js, which no WASI leg owns.
if (touched != null) {
  argFilters = argFilters.filter(name => !legSkips(name))
  if (!argFilters.length) process.exit(0)
}
// The touched files of the suites whose files share nothing (test/_suites.js `splits`) run a process
// each, JZ_TEST_JOBS at a time: under the sweep of levels a file is its dearest run, and thirteen in
// one process took 7.4 minutes of the landing check's fifteen. The others run in this one, after.
if (touched != null && !list) {
  const apart = argFilters.filter(name => splits(suiteOf(name))), jobs = suiteJobs(process.env.JZ_TEST_JOBS || undefined, apart.length)
  if (apart.length > 1 && jobs > 1) {
    const results = await runTasks(apart.map(name => ({ name: `touched-${name}`, args: [fileURLToPath(import.meta.url), name], env: { JZ_TEST_JOBS: '1' } })), { jobs })
    console.log(Object.entries(totalsOf(results)).map(([key, n]) => `# ${key} ${n}`).join('\n'))
    argFilters = argFilters.filter(name => !apart.includes(name))
    if (results.some(r => r.code) || !argFilters.length) process.exit(results.some(r => r.code) ? 1 : 0)
  }
}

const target = process.env.JZ_TEST_TARGET
if (target && target !== 'jz.wasm') throw new Error(`Unknown JZ_TEST_TARGET '${target}'; use jz.wasm and set JZ_KERNEL to the compiler file`)
const onKernelTarget = target === 'jz.wasm'

const listed = (argFilters.length
  ? TESTS.filter(name => argFilters.includes(name))
  : TESTS.filter(name => inSuite(name, suite))
).filter(name => argFilters.includes(name) || !((onKernelTarget && (KERNEL_EXCLUDE.has(name) || suiteOf(name) === 'bootstrap' || name === 'test-infrastructure')) || legSkips(name)))
  .filter(name => !legLevels || dividesLevels(readFileSync(new URL(`./${name}.js`, import.meta.url), 'utf8')))

if (argFilters.length && listed.length !== argFilters.length) {
  const known = new Set(TESTS)
  const missing = argFilters.filter(name => !known.has(name))
  throw new Error(`Unknown test file(s): ${missing.join(', ')}`)
}

// test/native-costs.json: each file's [CPU seconds, tests, assertions] by suite and leg.
// --costs times every file of this run (test/_run.js): a run of named files or of the
// quick tier prints the times, a whole suite writes them over its row once every file
// is timed, counting the tests that failed, and an ordinary run never writes. The quick
// tier's files are core's, and weigh what core's row records. A slice prints its times with
// the row they are of and how many files that has: every slice of CI's does, and
// scripts/suite-costs.mjs writes the rows of a run from what its slices printed.
const owner = suite === 'quick' ? 'core' : suite
const COSTS = new URL('./native-costs.json', import.meta.url), row = `${suite}-${legOf()}`, load = loadavg()[0]
if (costs && onKernelTarget) throw new Error('--costs times the native legs; the hosted suite has test/hosted-costs.json')
if (costs && process.env.TST_GREP) throw new Error('--costs times whole files; TST_GREP would time a part of each')

// A file weighs its CPU seconds on this leg (under JZ_TEST_SAMPLE, its sampled seconds where
// the sampled row has them, else its whole seconds). A leg the table has no row for weighs by
// its armed twin's (level 3 plain and armed compile the same: scripts/test-tasks.mjs), else by
// the suite's default leg's. A file no row times weighs its bytes at the seconds a byte the
// timed files cost.
function weigh() {
  const runs = JSON.parse(readFileSync(COSTS, 'utf8')).runs, whole = { ...process.env, JZ_TEST_SAMPLE: undefined }
  const rowOf = env => runs[`${owner}-${legOf(env)}`]?.files
  const timed = { ...rowOf(whole) ?? rowOf({ ...whole, JZ_DEBUG_INVARIANTS: '1' }) ?? rowOf({}), ...rowOf(process.env) }
  return estimated(listed, Object.fromEntries(Object.entries(timed).map(([f, [s]]) => [f, s])), name => statSync(new URL(`./${name}.js`, import.meta.url)).size)
}
// The seed that moves the runs' boundaries (test/_jobs.js plan, arcs): JZ_TEST_SEED, or the
// commit checked out, so a run repeats on its commit and moves on the next.
function seedOf() {
  const seed = process.env.JZ_TEST_SEED ? Number(process.env.JZ_TEST_SEED)
    : parseInt(spawnSync('git', ['rev-parse', 'HEAD'], { cwd: fileURLToPath(new URL('..', import.meta.url)), encoding: 'utf8' }).stdout?.slice(0, 8), 16) || 0
  if (!Number.isSafeInteger(seed) || seed < 0) throw new Error(`JZ_TEST_SEED must be a whole number, not '${process.env.JZ_TEST_SEED}'`)
  return seed
}
const cut = slice || (splittable && !list), seed = cut ? seedOf() : 0, weight = cut ? weigh() : null
// --slice=<i>/<n>: arc i of the n the ring of the leg's files cuts into by their seconds, the
// same on every machine that checks out the commit (CI's test.yml runs an arc a job).
const selected = slice ? arcs(listed, weight, slice[1], seed)[slice[0] - 1] ?? [] : listed

// Listing is side-effect free: do not load the compiler or any test fixtures.
if (list) { console.log(selected.join('\n')); process.exit(0) }

function record(times, failed, processes) {
  if (suite === 'quick') return console.log(`# costs ${JSON.stringify(times)}`)
  if (slice) return console.log(`# costs ${row} ${listed.length} ${JSON.stringify(times)}`)
  const missing = selected.filter(f => !times[f])
  if (missing.length) return console.error(`--costs: ${row} not written: no time for ${missing.join(', ')}`)
  const table = JSON.parse(readFileSync(COSTS, 'utf8')), files = {}
  for (const f of selected) files[f] = [Math.round(times[f][0] * 10) / 10, times[f][1], times[f][2]]
  const commit = spawnSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: fileURLToPath(new URL('..', import.meta.url)), encoding: 'utf8' }).stdout?.trim() || 'an unknown commit'
  const measured = `${new Date().toISOString().slice(0, 10)} at ${commit} on ${cpus()[0]?.model}, ${processes === 1 ? 'one process' : `${processes} processes at a time`}, load average ${Math.round(load)} at the start and ${Math.round(loadavg()[0])} at the end${failed ? `, ${failed} test${failed > 1 ? 's' : ''} failed` : ''}`
  table.runs = Object.fromEntries(Object.entries({ ...table.runs, [row]: { measured, files } }).sort(([a], [b]) => a < b ? -1 : 1))
  writeFileSync(COSTS, formatCosts(table))
  console.log(`--costs: ${row} written: ${selected.length} files, ${Math.round(Object.values(files).reduce((sum, [s]) => sum + s, 0))} CPU seconds`)
}

// A splittable run spreads over the idle cores (scripts/test-tasks.mjs), or the count
// --jobs or JZ_TEST_JOBS names: each process takes a contiguous run of files,
// named to it, and runs them as below.
const jobs = splittable ? suiteJobs(jobsArg ?? (process.env.JZ_TEST_JOBS || undefined), selected.length) : 1
if (slice || jobs > 1) console.log(`# seed ${seed}: JZ_TEST_SEED=${seed} repeats these runs${slice ? `; slice ${slice.join(' of ')}: ${selected.length} of ${listed.length} files` : ''}`)
if (jobs > 1) {
  // A quick run's process takes under a minute; one past five is a hang (a miscompiled
  // loop that never ends), failed then rather than at an ordinary task's hour.
  const timeout = suite === 'quick' && !process.env.JZ_TEST_TIMEOUT ? 300_000 : undefined
  // A slice's arc is planned as it stands: the seed has moved it already.
  const results = await runTasks(plan(selected, weight, jobs, slice ? 0 : seed).map(({ files }) => ({
    name: `${suite}-${files[0]}`, args: [fileURLToPath(import.meta.url), ...costs ? ['--costs'] : [], ...files], env: { JZ_TEST_JOBS: '1' },
  })), { jobs, timeout })
  const totals = totalsOf(results), times = {}
  for (const r of results) Object.assign(times, JSON.parse([...(r.log ? readFileSync(r.log, 'utf8') : '').matchAll(/^# costs (.*)$/gm)].at(-1)?.[1] ?? '{}'))
  console.log(Object.entries(totals).map(([key, n]) => `# ${key} ${n}`).join('\n'))
  if (costs) record(times, totals.fail || 0, jobs)
  process.exit(results.some(r => r.code) ? 1 : 0)
}

// JZ_TEST_TARGET=jz.wasm — run the whole suite against the self-compiled jz.wasm
// kernel instead of the in-process compiler. Set the target BEFORE importing any
// test file (their compiles all pass through src/compiler.js — the same module singleton).
if (onKernelTarget) {
  const [{ setCompileTarget }, { compileViaKernel }] = await Promise.all([
    import('../src/compiler.js'), import('./kernel-target.js'),
  ])
  setCompileTarget(compileViaKernel)
}

// The leg's defaults (JZ_TEST_OPTIMIZE, JZ_TEST_HOST, JZ_TEST_STRICT) for every
// in-process compile, installed before any test file compiles.
await import('./_env.js')
// (the limit of a test that awaits is there for a promise that never settles, but it counts the compiles ahead of
// the await too, and a sweep compiles at every level)
const result = await runFiles(selected.map(name => new URL(`./${name}.js`, import.meta.url).href), { costs, timeout: 60_000 })
if (costs) {
  const times = Object.fromEntries(selected.map((f, i) => [f, result.costs[i].map(n => Math.round(n * 100) / 100)]))
  if (argFilters.length) console.log(`# costs ${JSON.stringify(times)}`)
  else record(times, result.failed.length, 1)
}
process.exit(result.failed.length ? 1 : 0)
