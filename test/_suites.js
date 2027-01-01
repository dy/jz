import { positiveInteger } from '../scripts/test-tasks.mjs'

// A file has one owner. The full gate runs every owner; the core matrix never
// starts a bootstrap build or a generated population sweep implicitly.
const bootstrap = new Set(['self-compile', 'self-checkpoint', 'kernel-parity', 'kernel-oracle'])
const generated = new Set(['fuzz', 'wat-invariants', 'perf-ratchet', 'spellings', 'data-forms', 'vector-coverage', 'reduce-coverage', 'silent-cliffs', 'vector-dependence', 'boxed-counters-population', 'rules-population', 'try-population', 'finalizer-population', 'reentry-population', 'uint-loops-population', 'bound-wrap-population', 'uint-division-population', 'counter-widths-population', 'vector-alias-population', 'vector-order-population', 'vector-narrow-population', 'alias-fuzz-population', 'box-tier-population', 'box-population', 'box-forms-population', 'box-probe-population', 'bound-tier-population', 'float-reduction-population', 'view-order-population', 'lane-convert-population', 'lane-division-population', 'nested-lanes-population', 'guarded-lanes-population', 'row-offsets-population', 'serial-ends-population', 'idle-passes-population', 'word-elements-population', 'copied-constructions-population', 'straight-lines-population', 'copies-population', 'handler-population', 'reset-population', 'map-population', 'method-chains-population', 'start-population', 'store-population', 'durable-join-population', 'elem-population', 'exit-population', 'member-population', 'key-population', 'single-compare-population', 'record-lanes-population', 'plain-lift-population', 'float-order-population', 'licm-population', 'constant-reads-population', 'compare-population', 'search-population', 'memory-population', 'effects-population', 'ranges-population', 'nan-bits-population', 'identity-population', 'element-receivers-population', 'row-shapes-population', 'accessor-reach-population', 'run-ways-population', 'maker-copies-population', 'scopes-population', 'definite-assign-population', 'prototype-values-population', 'private-names-population', 'class-chains-population', 'keyed-members-population', 'run-keys-population', 'param-range-population', 'implicit-code-population', 'bigint-values-population', 'bigint-carriers-population', 'static-accessors-population', 'compact-stress', 'limits', 'rest-population', 'module-writes-population', 'run-once-population', 'module-code-population', 'module-locals-population', 'steady-names-population', 'rebound-names-population', 'object-keys-population', 'instance-fields-population', 'object-accessors-population', 'optional-chain-population', 'logical-assign-population', 'argument-places-population', 'key-conversion-population', 'argument-count-population', 'nested-rounds-population', 'word-steps-population', 'recurrence-population', 'name-writes-population', 'outer-counters-population', 'boolean-population', 'value-reads-population', 'comma-population', 'feature-tests-population', 'operand-population', 'recursion-population', 'known-records-population', 'object-locals-population', 'spread-args-population', 'guarded-keys-population', 'held-lengths-population', 'empty-receivers-population', 'loop-bounds-population', 'loop-heads-population', 'tallies-population', 'own-members-population', 'constructions-population', 'short-fills-population', 'filed-members-population', 'kept-values-population', 'callback-rounds-population', 'listed-tables-population', 'read-ways-population', 'late-closures-population', 'given-names-population', 'bigint-answers-population', 'bigint-places-population', 'call-order-population', 'grammar-population', 'unit-reads-population', 'words-population', 'word-pairs-population'])
const integration = new Set([
  'pmath', 'watr', 'examples', 'refactor-oracle', 'reachability-mutants',
  'web-smoke', 'site', 'guide', 'headline', 'cli', 'bench-build',
  'bench-c', 'native-lowering', 'bench-porffor', 'bench-perry', 'bench-competitors', 'bench-memory', 'bench-svg', 'bench-shards',
])
export const SUITES = ['core', 'integration', 'generated', 'bootstrap']
export const suiteOf = name => bootstrap.has(name) ? 'bootstrap' : generated.has(name) ? 'generated' : integration.has(name) ? 'integration' : 'core'
// The quick tier (`--suite=quick`, npm run test:quick), what a writer runs after every
// edit: core files only, owned there, a cheap one or two for each subject of the
// compiler, the determinism and pass-table gates, and the cheapest pins of each family
// of passes. Each fault of test/_mutations.js FAULTS fails one of them (`node
// scripts/quick-faults.mjs`). test/test-infrastructure.js holds the tier to 600 CPU seconds
// on the default leg's row of test/native-costs.json, under two minutes at 8 jobs: files grow,
// and the tier is chosen again when the table written from CI's runs says so.
export const QUICK = new Set([
  // the gates: one compile a source, a compile's state (nine of the faults show in it), the
  // passes' order and registry (kernel-marks: a plan sweep or an optimizer step the phase table does not name)
  'determinism', 'session-reentrancy', 'node-keys', 'pass-table', 'passes', 'kernel-marks',
  // parse, rejections, jzify (classes, arguments, collections, generators), prepare, modules
  'shift-precedence', 'identifiers', 'error-location', 'features', 'super-order', 'receivers',
  'definite-init', 'rest-params', 'conditional-spread', 'resolve',
  'preeval', 'fn-alias', 'builtin-globals', 'num-shadow',
  // compile: plan, analyze, narrow, emit
  'inline-args', 'inline-hoist', 'inline-cycles', 'constants', 'lanes', 'held-number', 'unread-globals', 'loop-invariants', 'scalar-unroll', 'unswitch-loops', 'reciprocal-loops', 'object-reads',
  'const-seed', 'variant-result', 'guarded-clone', 'bigint-boundary', 'definite-assign', 'loop-versions', 'block-present',
  'pointers', 'number-or-missing', 'number-eq', 'index-key', 'remainder',
  // (a string the runtime makes: a wrong constant in toUpperCase's kernel fails it)
  'union-kinds',
  // (a plan sweep that copies a loop it has no use for: the copy's store opens an array of fixed length, and no
  // other file here says so)
  'array-scan',
  'scalar-record', 'chosen-calls', 'iterate-present',
  // summary, type, kind
  'summary-keys', 'absent-member', 'flow-range', 'loop-square',
  // link, the tape, assemble and the stdlib pull, the ABI and the host boundary, layout
  'tape', 'source-map', 'runtime-inspect', 'eager-stdlib-parity', 'self-compile-includes',
  'abi', 'array-holes-interop', 'layout-kinds', 'elem-heads',
  // module/ (the runtime) and the memory plans
  'math-entry', 'math-ulp', 'pow-int', 'pow-base', 'typed-copy', 'length-words', 'held-regex', 'date', 'workers',
  'static-storage', 'growth', 'snapshot', 'feature-gating',
  // wrong-code corpora against Node
  'differential', 'self-families',
  // one or more pins a family of passes: rules, LICM, narrowing, loads and stores, branches,
  // the speed tier's, inlining, versioning, unrolling, devirtualization, representation,
  // canons, vector lifts, watr's tail
  'rules', 'address', 'licm-typed-views', 'licm-float32', 'hoist-loop-global', 'int-narrow', 'numbering', 'liveness', 'forward-store', 'static-scratch', 'store-merge', 'still-loads', 'still-runs', 'low-bits',
  'select-order', 'pair-tests', 'skip-latches', 'extreme-guards', 'carry-stores', 'share-quotients', 'shift-remainder', 'settled-tests', 'exit-tests', 'tested-counter',
  // (pack-pairs alone sees the counted loops' pass gone)
  'inline-tiny', 'alias-locals', 'wide-accumulator', 'unroll-cost', 'dyn-closure-tables', 'optimizer-promote',
  'slp', 'simd-intrinsics', 'schedule', 'lazy-select',
])
export const inSuite = (name, suite) => suite === 'all' || (suite === 'quick' ? QUICK.has(name) : suiteOf(name) === suite)
// A core or generated file compiles in its own process and leaves nothing behind,
// so a run of them may be split over processes. An integration or bootstrap file
// builds what a later one reads (web-smoke's bundle for guide): their order and
// their one process are part of the test.
export const splits = suite => suite === 'core' || suite === 'generated' || suite === 'quick'

export function suiteArgs(args, kernel = false) {
  let suite = kernel ? 'all' : 'core', list = false, costs = false, seen = false, legLevels = false, jobs, slice, touched
  const files = []
  for (const arg of args) {
    if (arg === '--list') list = true
    else if (arg === '--costs') costs = true
    else if (arg === '--leg-levels') legLevels = true
    else if (arg.startsWith('--touched=') && arg.length > 10 && touched == null) touched = arg.slice(10)
    else if (arg.startsWith('--slice=')) {
      const m = /^([1-9]\d*)\/([1-9]\d*)$/.exec(arg.slice(8))
      if (slice || !m || +m[1] > +m[2]) throw new Error(`--slice=<i>/<n>, once, with i from 1 to n, not '${arg}'`)
      slice = [+m[1], +m[2]]
    }
    else if (arg.startsWith('--jobs=')) {
      if (jobs != null) throw new Error('--jobs may be specified only once')
      jobs = positiveInteger(arg.slice(7), '--jobs')
    }
    else if (arg.startsWith('--suite=')) {
      if (seen) throw new Error('--suite may be specified only once')
      seen = true
      suite = arg.slice(8)
      if (suite !== 'all' && suite !== 'quick' && !SUITES.includes(suite)) throw new Error(`Unknown suite '${suite}'; use ${[...SUITES, 'quick', 'all'].join(', ')}`)
    } else if (arg.startsWith('-')) throw new Error(`Unknown test argument '${arg}'`)
    else files.push(arg.replace(/^test\//, '').replace(/\.js$/, ''))
  }
  if (new Set(files).size !== files.length) throw new Error('A test file was selected more than once')
  if (legLevels && files.length) throw new Error('--leg-levels selects of a suite; named files run as named')
  if (touched != null && (files.length || seen || slice || jobs != null || legLevels)) throw new Error('--touched=<ref> names the files itself: the files a change touches, in one process')
  return { suite, list, files, jobs, costs, slice, legLevels, touched }
}
// A file that divides its levels over the legs (test/_matrix.js levels, ownedLevels) runs
// on each leg the levels that leg owns, and the rest nowhere when it runs on one leg alone:
// the generated suite's files of that kind run on CI's level-0 and level-3 jobs too
// (--leg-levels), where every other generated file, fixing its own levels, would repeat.
export const dividesLevels = source => /\b(?:levels|ownedLevels)\(/.test(source)
