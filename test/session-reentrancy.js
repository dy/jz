/**
 * Reentrancy probe. Not another "compile twice in one process" determinism check
 * (test/determinism.js already has that) — this compares a WARM in-process compile
 * against a compile of the SAME program in a BRAND-NEW node process, so a bug that
 * corrupts BOTH the warm and a same-process "fresh" compile identically (e.g. a
 * wrong default baked in at module load) can't hide.
 *
 * Two pairs, each picked to bleed through exactly the state this slice folded
 * into ONE reset choreography (src/ctx.js's RESET_HOOKS / src/session.js's
 * SESSION_RESET_HOOKS):
 *   - regex-heavy → regex-free: exercises module/regex.js's parser globals
 *     (src/idx/groupNum/groupNames).
 *   - prepare-state-heavy → minimal: exercises prepare/index.js's 14-let
 *     working set (scopes, static-const tracking, rename/owner stacks, …).
 *
 * For each pair: compile A then B sequentially in THIS process (the ordering the
 * ruling calls out — "two sequential compiles in one process with DIFFERENT
 * programs"), and separately compile A alone and B alone in fresh child
 * processes. Assert the warm B equals the fresh B (and warm A equals fresh A,
 * for good measure — same probe, no extra cost).
 */
import test from 'tst'
import { is, ok } from 'tst/assert.js'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { instantiate } from '../interop.js'
import * as ctxModule from '../src/ctx.js'
import { ctx } from '../src/ctx.js'
import { enterActiveFunction, isInactiveFunction, restoreActiveFunction } from '../src/compile/active-function.js'
import { createFunctionPlan, installFunctionPlan } from '../src/compile/function-plan.js'
import {
  BIGINT_REP_BOXED, BIGINT_REP_CLOSED, BIGINT_REP_RAW,
  REP_EDGE_BOX, REP_EDGE_HOST_BOX, REP_EDGE_REJECT,
  representationActionCount, representationBindingRep, representationBoundaryActionCount,
  representationParamRep, representationPlanOf, representationProgramHasBigint,
  representationProgramRejectCount, representationResultRep,
} from '../src/compile/representation-plan.js'
import { withControlFrame, withExpectedValue, withInitializerScope } from '../src/compile/flow-state.js'
import { onKernel, ownedLevels } from './_matrix.js'
import { compile } from './util.js'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const WORKER = join(ROOT, 'test', '_fresh-compile-worker.mjs')

const compileFresh = (src, opts = {}) => {
  const arg = Buffer.from(JSON.stringify({ src, opts })).toString('base64')
  const r = spawnSync(process.execPath, [WORKER, arg], { encoding: 'utf8', timeout: 60_000, maxBuffer: 64 * 1024 * 1024 })
  if (r.status !== 0) throw new Error(`fresh compile failed (exit ${r.status}): ${r.stderr}`)
  return Buffer.from(r.stdout.trim(), 'base64')
}

const eq = (a, b) => a.length === b.length && a.every((x, i) => x === b[i])

// Regex-heavy: many literals (alternation, quantifiers, char classes, named
// groups, backreferences, flags) across module scope and inside a function —
// several sequential parseRegex() calls within ONE compile, then a second
// program that never touches module/regex.js at all.
const REGEX_HEAVY = `
  const WORD = /^(?<head>\\w+)[-_](?<tail>\\w+)$/
  const LOOSE = /a(b)?c+|d*e/gi
  export let scan = (s) => {
    let m = s.match(WORD)
    let n = s.match(/(\\d{2,4})-(\\d{2})-(\\d{2})/)
    let hit = LOOSE.test(s)
    let back = /(foo)\\1/.test(s)
    return (m ? 1 : 0) + (n ? 1 : 0) + (hit ? 1 : 0) + (back ? 1 : 0)
  }`
const REGEX_FREE = `
  export let add = (a, b) => a + b
  export let mix = (n) => { let s = 0; for (let i = 0; i < n; i++) s += i * i; return s }`

// Prepare-state-heavy: deep arrow nesting, sibling-block name shadowing (forces
// funcLocalNames rename), static-const string/array tracking, a loop-captured
// let, a reassigned top-level binding, catch, destructuring — exercises most of
// prepare/index.js's 14-let working set in one compile.
const PREPARE_HEAVY = `
  let counter = 0
  export let reassignMe = () => { counter += 1; return counter }
  const STR = "abc"
  const ARR = [1, 2, 3]
  export let deep = (n) => {
    const outer = (x) => {
      if (x > 0) { let y = x + 1; return y * 2 }
      else { let y = x - 1; return y * 3 }
    }
    let fns = []
    for (let i = 0; i < 3; i++) {
      let captured = i
      fns.push(() => captured * 2)
    }
    let total = 0
    for (const f of fns) total += f()
    let [a, b, ...rest] = ARR
    let result
    try {
      if (n < 0) throw n
      result = outer(n) + total + a + b + rest.length + STR.length
    } catch (e) {
      result = -e
    }
    return result
  }`
const MINIMAL = `export let f = () => 1`

// Closure/loop-plan pair (audit-#19 P0 probe): compile/closure-plan.js's closure plans,
// compile/loop-model.js's loop plans, and ir.js's loopPlanLink used to be module-global
// WeakMaps — under self-compiling WeakMap lowers to a strong Map (no native GC), so
// entries from a PRIOR compile() survive into the next one, and the kernel's arena-reset
// offset reuse can pointer-collide a fresh AST node with a stale key, producing a
// stale-plan HIT exactly where every reader here fails open on a miss. CLOSURE_LOOP_A/B
// are STRUCTURALLY parallel — same shape/position for a zero-capture closure, a
// heap-capture closure, a boxed-cell closure (a reassigned-inside-closure counter), and
// two loops (one with a typed hull, one plain) — but with different literal bounds, so a
// stale plan leaking from A into B's same-shaped nodes would read the WRONG
// hull/boundConst/storage and miscompile, not merely no-op.
const CLOSURE_LOOP_A = `
  export let mk = (n) => {
    let zero = () => 42
    let base = n
    let heapFn = () => base + 1
    let counter = 0
    let inc = () => { counter += 1; return counter }
    let total = 0
    for (let i = 0; i < n; i++) { if (i < 100) total += i * 2 }
    let acc = 0
    for (let j = 0; j < 50; j++) acc += heapFn() + zero()
    counter = inc() + inc()
    return total + acc + counter
  }`
const CLOSURE_LOOP_B = `
  export let mk = (n) => {
    let zero = () => 7
    let base = n * 2
    let heapFn = () => base - 3
    let counter = 100
    let inc = () => { counter -= 1; return counter }
    let total = 0
    for (let i = 0; i < n; i++) { if (i < 10) total += i }
    let acc = 0
    for (let j = 0; j < 5; j++) acc += heapFn() - zero()
    counter = inc() - inc()
    return total + acc + counter
  }`

// One counter numbers the private names (compile/active-function.js): prepare and the plan mint by the
// session frame's, and a frame entered counts on from the one it displaces, so a name the tree brings in is
// never one the emitter mints for its own use. A runtime helper's frame, where no code of the program
// stands, counts from 0.
test('private names: one counter, which each frame carries on and each compile starts anew', () => {
  if (onKernel()) return
  const src = 'export let f = ({ x }, ...ys) => x + ys[0] + ys[1]'
  compile(src)
  const count = ctx.func.uniq
  ok(count > 0, 'prepare minted its names by the session frame')
  compile(src)
  is(ctx.func.uniq, count, 'a compile starts the count anew')
  const session = enterActiveFunction(ctx, {})
  is(ctx.func.uniq, count, 'a frame goes on from the one it displaces')
  const outer = enterActiveFunction(ctx, {}, 0)
  is(ctx.func.uniq, 0, 'a runtime helper\'s counts from 0')
  restoreActiveFunction(ctx, outer)
  restoreActiveFunction(ctx, session)
  is(ctx.func.uniq, count, 'and leaves the displaced frame\'s count alone')
})

test('ProgramFunctions authority is distinct from the active function frame', () => {
  if (onKernel()) return
  compile(MINIMAL)
  ok(ctx.funcs && ctx.funcs !== ctx.func, 'program registry and active frame must be separate records')
  ok(Array.isArray(ctx.funcs.list) && ctx.funcs.list.length > 0, 'program registry owns the prepared function list')
  ok(ctx.funcs.names instanceof Set && ctx.funcs.map instanceof Map, 'program registry owns its derived indexes')
  ok(!('list' in ctx.func) && !('names' in ctx.func) && !('map' in ctx.func) && !('exports' in ctx.func),
    'active frame retains no compatibility mirror of ProgramFunctions fields')
})

test('ProgramFunctions resets between sequential compiles', () => {
  if (onKernel()) return
  compile('export let first = () => 1')
  ok(ctx.funcs.names.has('first'), 'first compile registered its function')
  compile('export let second = () => 2')
  ok(!ctx.funcs.names.has('first') && ctx.funcs.names.has('second'),
    'second compile receives a fresh program registry, not the prior session catalog')
})

test('function-entry state pins: P1 predictions and diagnostic identity are frame-local', () => {
  if (onKernel()) return
  compile('export let a = () => { let xs = [1, 2]; return xs[0] }')
  const first = ctx.func
  ok('p1Predicted' in first && first.p1Predicted === null,
    'the record declares p1Predicted; the inactive frame holds it unallocated (its first writer creates it)')
  compile('export let b = () => { let o = { x: 1 }; return o.x }')
  ok(ctx.func !== first && ctx.func.p1Predicted === null,
    'a later function/session cannot inherit the prior frame prediction set')
  ok(!('name' in ctx.func), 'dead ctx.func.name authority was not introduced; diagnostics use current?.name')
})

test('ActiveFunction swaps and restores record identity, not selected fields', () => {
  if (onKernel()) return
  compile('export let f = x => x + 1')
  const outer = ctx.func
  const displaced = enterActiveFunction(ctx, {
    sig: { name: 'probe', params: [], results: [] },
    body: ['{}'],
  }, 17)
  ok(displaced === outer && ctx.func !== outer, 'entry displaces the whole prior record')
  ok(ctx.func.p1Predicted === null && ctx.func.hoistTempDefs === null && ctx.func.uniq === 17,
    'the complete constructor owns prediction, hoist-temp, and temp-name state')
  outer.typedElem = new Map([['outer', 'Float64Array']])
  outer.typedLen = new Map([['outer', 4]])
  ok(ctx.func.typedElem === null && ctx.func.typedLen === null,
    'entered record starts with its own clean typed facts')
  ctx.func.localValTypesOverlay.set('inner-only', 1)
  ctx.func.typedElem = new Map([['inner', 'Int32Array']])
  restoreActiveFunction(ctx, displaced)
  ok(ctx.func === outer && !ctx.func.localValTypesOverlay.has('inner-only'),
    'restore reinstates prior identity; inner overlays cannot leak')
  ok(ctx.func.typedElem.has('outer') && ctx.func.typedLen.get('outer') === 4,
    'typed facts return with the displaced record, not a parallel ambient store')
  outer.typedElem = null
  outer.typedLen = null
})

test('FlowState scopes restore the owning frame even when nested work throws', () => {
  if (onKernel()) return
  compile('export let f = x => x')
  const frame = ctx.func
  const outer = frame._expect
  let threw = false
  try {
    withExpectedValue('void', () => {
      ok(ctx.func === frame && ctx.func._expect === 'void', 'scope mutates the active record, not a detached facade')
      withExpectedValue('inner', () => { throw new Error('probe') })
    })
  } catch { threw = true }
  ok(threw && ctx.func === frame && ctx.func._expect === outer,
    'nested throw restored both scopes and preserved active-record identity')
})

test('FlowState multi-field and control-stack scopes restore on throw', () => {
  if (onKernel()) return
  compile('export let f = x => x')
  const frame = ctx.func
  let threw = false
  try {
    withInitializerScope('x', () =>
      withControlFrame({ brk: '$probe', loop: '$probeLoop' }, control => {
        ok(ctx.func === frame && ctx.func.stack.at(-1) === control,
          'transaction and control scope mutate the same active record')
        throw new Error('probe')
      }))
  } catch { threw = true }
  ok(threw && ctx.func === frame && frame.stack.length === 0 &&
      frame._selfAccumConcat === null,
    'throw restored every field and popped the owning control stack')
})

test('FunctionPlan is linearly retired after its sole emission consumer', () => {
  if (onKernel()) return
  compile('export let planned = n => { let xs = [n, n + 1]; return xs[0] }')
  const func = ctx.funcs.map.get('planned')
  ok(!ctx.plans.functions.has(func),
    'emitted function no longer roots its consumed FunctionPlan/fact maps')
})

test('RepresentationPlan v2 publishes normalized edge facts without exposing mutable state', () => {
  if (onKernel()) return
  compile(`
    function raw() { return 4n + 1n }
    function tagged(x) { return typeof x }
    function mixed(c) { let x = c ? 5n : 2; return typeof x }
    export function host(x) { return typeof x }
    export function closureRun(c) { let tag = x => typeof x; return c ? tag(1n) : tag(2) }
    export function run(c) { return [raw(), tagged(1n), tagged(2), mixed(c)] }
  `, { optimize: false })
  const raw = ctx.funcs.map.get('raw')
  const tagged = ctx.funcs.map.get('tagged')
  const mixed = ctx.funcs.map.get('mixed')
  const host = ctx.funcs.map.get('host')
  const rawPlan = representationPlanOf(ctx, raw)
  const taggedPlan = representationPlanOf(ctx, tagged)
  const mixedPlan = representationPlanOf(ctx, mixed)
  const RAW = BIGINT_REP_RAW | BIGINT_REP_CLOSED
  const BOXED = BIGINT_REP_BOXED | BIGINT_REP_CLOSED

  ok(Object.keys(rawPlan).length === 0 && Object.keys(taggedPlan).length === 0 &&
      Object.keys(mixedPlan).length === 0,
    'body plans are opaque identities; canonical maps and edge records stay private')
  ok(representationResultRep(ctx, raw) === RAW,
    'a closed internal BigInt arithmetic result remains a raw i64 carrier')
  ok(representationParamRep(ctx, tagged, 0, false) === BOXED &&
      representationParamRep(ctx, tagged, 0, true) === BOXED,
    'a Number-or-BigInt parameter is already normalized to the tagged carrier')

  const names = []
  const collect = node => {
    if (typeof node === 'string') { if (node.startsWith('x\uE000')) names.push(node); return }
    if (Array.isArray(node)) for (let i = 1; i < node.length; i++) collect(node[i])
  }
  collect(mixed.body)
  const x = names[0]
  ok(x && representationBindingRep(ctx, mixedPlan, x, false) === RAW &&
      representationBindingRep(ctx, mixedPlan, x, true) === BOXED,
    'a raw-BigInt-or-Number local has a boxed normalized target, never TOP-as-discriminator')
  ok(representationActionCount(ctx, mixedPlan, REP_EDGE_BOX) > 0 &&
      representationActionCount(ctx, mixedPlan, REP_EDGE_REJECT) === 0,
    'the mixed join records an explicit box edge and no unresolved fallback')
  ok(representationBoundaryActionCount(ctx, host, REP_EDGE_HOST_BOX) === 1,
    'an uncovered exported parameter records a host-boundary normalization edge')
  ok(representationProgramRejectCount(ctx) === 0,
    'closed origins propagate across calls, joins, bindings, returns, closures, and host edges without TOP fallback')

  // Mutating the opaque identity cannot mutate private canonical facts.
  rawPlan.result = 0
  ok(representationResultRep(ctx, raw) === RAW,
    'public-handle mutation cannot alter canonical RepresentationPlan data')

  // An export's BigInt result crosses boxed (its contract: callers unknown),
  // so the typed read's raw element boxes at the return edge.
  compile(`export let typedOnly = () => { let a = new BigInt64Array(1); return a[0] }`, { optimize: false })
  ok(representationProgramHasBigint(ctx) &&
      representationResultRep(ctx, ctx.funcs.map.get('typedOnly')) === BOXED &&
      representationProgramRejectCount(ctx) === 0,
    'BigInt typed-array reads activate raw planning without a BigInt literal or BigInt() call')
  compile(`export let numericOnly = x => x + 1`, { optimize: false })
  ok(!representationProgramHasBigint(ctx),
    'the complete graph census proves a numeric-only program BigInt-free')
})

test('FunctionPlan transfers analysis collections through one opaque, linear handle', () => {
  if (onKernel()) return
  const facts = {
    block: true,
    locals: new Map([['x', 'f64']]), boxed: new Map(), capturedNames: new Set(), cellTypes: new Set(),
    flatObjects: new Map(), sliceViews: new Set(), distinctParams: null,
    leanHashLocals: new Set(), i32HashLocals: new Set(), leanHashDomains: new Map(),
    localReps: new Map([['x', { val: 1 }]]), typedElem: new Map([['buf', 'Float64Array']]), typedLen: new Map([['buf', 4]]),
  }
  const plan = createFunctionPlan(ctx, facts)
  ok(Object.keys(plan).length === 0, 'facts remain private behind an opaque handle')
  const displaced = enterActiveFunction(ctx)
  const installed = installFunctionPlan(ctx, plan)
  ok(installed.locals === facts.locals && installed.localReps === facts.localReps &&
      installed.typedElem === facts.typedElem && installed.typedLen === facts.typedLen,
    'install moves existing collections instead of allocating a cloned generation')
  let rejected = false
  try { installFunctionPlan(ctx, plan) } catch { rejected = true }
  ok(rejected, 'a consumed plan cannot be installed twice')
  restoreActiveFunction(ctx, displaced)
})

// typedElem/typedLen are owned by ActiveFunction itself.
test('closure bodies publish opaque FunctionPlans before their IR emission', () => {
  if (onKernel()) return
  compile(`export let outer = n => { let x = n; let a = y => { let b = z => x + y + z, hb = b; return hb(2) }, ha = a; return ha(1) }`)
  const bodies = ctx.closure.bodies || []
  ok(bodies.length >= 2, 'probe produced parent and nested closure bodies')
  ok(bodies.every(cb => {
    const repPlan = representationPlanOf(ctx, cb)
    return !ctx.plans.functions.has(cb) && repPlan && Object.keys(repPlan).length === 0
  }), 'every discovered closure body consumed and retired its FunctionPlan')
})

test('synthetic __start publishes an opaque FunctionPlan before module-init emission', () => {
  if (onKernel()) return
  compile(`let total = 0; for (let i = 0; i < 4; i++) total += i; export let read = () => total`)
  const start = ctx.plans.start
  const repPlan = start && representationPlanOf(ctx, start)
  ok(start?.name === '__start' && !ctx.plans.functions.has(start) &&
      repPlan && Object.keys(repPlan).length === 0,
    '__start retired its FunctionPlan while retaining its RepresentationPlan identity')
})

test('typedElem/typedLen active state does not leak past a nested-closure compile', () => {
  if (onKernel()) return  // white-box probe of ctx.types internals — no in-kernel host ctx to inspect
  compile(`
    export let mk = (n) => {
      let zero = () => 42
      let base = n
      let heapFn = () => base + 1
      let f = () => { let buf = new Float64Array(3); return buf[0] + buf.length }
      return zero() + heapFn() + f()
    }
  `)
  ok(ctx.func.current === null, 'session frame restored')
  ok(ctx.func.typedElem === null && ctx.func.typedLen === null,
    'inactive ActiveFunction has no closure-local typed facts')
  ok(!('typedElem' in ctx.types) && !('typedLen' in ctx.types),
    'ctx.types no longer duplicates function-local typed authority')
})

test('active frame restores as one record after functions, late closures, and __start', () => {
  if (onKernel()) return
  compile(`
    let base = 3
    let make = n => x => x + n + base
    let add = make(4)
    export let run = x => add(x)
  `)
  ok(isInactiveFunction(ctx),
    'compile restored the inactive session frame instead of leaving function/start/expression fields')
  ok(ctx.func.atModuleScope === false && ctx.func.stack.length === 0 && ctx.func.uniq === 0,
    'synthetic __start and late-closure emission restored the displaced frame by identity')
  ok(ctx.func._expect === null && ctx.func._selfAccumConcat === null && ctx.func._schemaSpecSlow === false,
    'expression-emission scopes cannot leak out of the active record')
})

test('jsstring boundary planning leaves the session frame inactive across repeated and different programs', () => {
  if (onKernel()) return
  const digits = `export const f = s => {
    let n = 0
    for (let i = 0; i < s.length; i++) {
      const c = s.charCodeAt(i)
      if (c >= 48 && c <= 57) n = n * 10 + c - 48
    }
    return n
  }`
  const length = `export const f = (s = '') => s.length`
  const number = `export const f = s => s + 1`
  for (const optimize of ownedLevels(0, 2, 3)) {
    const retained = []
    for (const src of [digits, digits, length, number, digits]) {
      const bytes = compile(src, { host: 'js', optimize })
      ok(isInactiveFunction(ctx), 'boundary planning leaves no parameter rep on the session frame')
      const { exports } = instantiate(bytes)
      const cases = src === digits ? [['', 0], ['9', 9], ['abc123xyz', 123], ['99999999999', 99999999999], ['😀42', 42]]
        : src === length ? [[undefined, 0], ['', 0], ['abc', 3], ['😀', 2]]
        : [[0, 1], [2, 3], [-1, 0]]
      retained.push({ exports, cases })
      for (const { exports, cases } of retained) for (const [input, expected] of cases)
        is(exports.f(input), expected, 'later compiles preserve the current and earlier instances')
    }
  }
})

test('session-reentrancy: closure/loop-plan A then structurally-similar B — warm matches fresh-process (audit-#19 stale-plan probe)', () => {
  if (onKernel()) return
  const warmA = compile(CLOSURE_LOOP_A)
  const warmB = compile(CLOSURE_LOOP_B)
  const freshA = compileFresh(CLOSURE_LOOP_A)
  const freshB = compileFresh(CLOSURE_LOOP_B)
  ok(eq(warmA, freshA), 'closure/loop-plan A differs between warm (first in process) and fresh-process compile')
  ok(eq(warmB, freshB), 'closure/loop-plan B differs after structurally-similar A vs. fresh-process — a stale ctx.plans entry bled through')
})

test('session-reentrancy: closure/loop-plan order-reversed — B then A — warm matches fresh-process', () => {
  if (onKernel()) return
  const warmB = compile(CLOSURE_LOOP_B)
  const warmA = compile(CLOSURE_LOOP_A)
  ok(eq(warmB, compileFresh(CLOSURE_LOOP_B)), 'closure/loop-plan B (compiled first) differs from fresh-process compile')
  ok(eq(warmA, compileFresh(CLOSURE_LOOP_A)), 'closure/loop-plan A (compiled second, after structurally-similar B) differs from fresh-process — a stale plan entry bled through')
})

test('session-reentrancy: regex-heavy then regex-free — warm matches fresh-process', () => {
  if (onKernel()) return  // native reset-choreography probe; the wasm kernel owns its own internal reset, unrelated to src/ctx.js's RESET_HOOKS
  const warmA = compile(REGEX_HEAVY)
  const warmB = compile(REGEX_FREE)
  const freshA = compileFresh(REGEX_HEAVY)
  const freshB = compileFresh(REGEX_FREE)
  ok(eq(warmA, freshA), 'regex-heavy program differs between warm (after itself, first in process) and fresh-process compile')
  ok(eq(warmB, freshB), 'regex-free program differs after a regex-heavy predecessor vs. a fresh process — module/regex.js parser state bled through')
})

test('session-reentrancy: prepare-state-heavy then minimal — warm matches fresh-process', () => {
  if (onKernel()) return
  const warmA = compile(PREPARE_HEAVY)
  const warmB = compile(MINIMAL)
  const freshA = compileFresh(PREPARE_HEAVY)
  const freshB = compileFresh(MINIMAL)
  ok(eq(warmA, freshA), 'prepare-state-heavy program differs between warm and fresh-process compile')
  ok(eq(warmB, freshB), 'minimal program differs after a prepare-state-heavy predecessor vs. a fresh process — prepare/index.js working-set state bled through')
})

// Reverse order too: the leak, if any, could run either direction (a "small"
// program leaving state a "big" one reads, not just the other way round).
test('session-reentrancy: order-reversed — minimal then prepare-heavy, regex-free then regex-heavy', () => {
  if (onKernel()) return
  const warmMinimal = compile(MINIMAL)
  const warmPrepHeavy = compile(PREPARE_HEAVY)
  ok(eq(warmMinimal, compileFresh(MINIMAL)), 'minimal (compiled first) differs from fresh-process compile')
  ok(eq(warmPrepHeavy, compileFresh(PREPARE_HEAVY)), 'prepare-heavy (compiled second) differs from fresh-process compile')

  const warmRegexFree = compile(REGEX_FREE)
  const warmRegexHeavy = compile(REGEX_HEAVY)
  ok(eq(warmRegexFree, compileFresh(REGEX_FREE)), 'regex-free (compiled first) differs from fresh-process compile')
  ok(eq(warmRegexHeavy, compileFresh(REGEX_HEAVY)), 'regex-heavy (compiled second) differs from fresh-process compile')
})

// This test now documents that known limitation directly (a regression guard against
// silently reintroducing partial-mutation visibility, not a reentrancy-safety claim)
// rather than asserting the now-false identity-swap behavior. Reentrancy is a named
// future slice, deferred pending the write-site forensic (b8f802b8's own "concrete
// next step") rather than re-landed blind.
test('session-reentrancy: swap-reverted — a ctx reference held across a later reset() is NOT a stable snapshot (known limitation, deferred)', () => {
  if (onKernel()) return  // white-box probe of ctx.js's own module-binding identity
  compile(PREPARE_HEAVY)
  const held = ctx
  ok(held.funcs.names.has('reassignMe') && held.funcs.names.has('deep'),
    'held reference reflects PREPARE_HEAVY\'s own function registry immediately after compile')
  compile(MINIMAL)
  ok(ctx === held, 'reset() mutates the ctx binding in place (const ctx, swap-reverted) — same object identity, not a fresh one')
  ok(ctxModule.ctx === ctx, 'the live import binding still tracks the current session')
  ok(held.funcs.names.has('f') && !held.funcs.names.has('reassignMe'),
    'the previously-held reference now reports MINIMAL\'s registry — mutated underfoot, not a coherent snapshot of PREPARE_HEAVY')
})

// What a compile leaves behind. GROWS passes an array to a function that pushes into
// it (emit/call.js paramGrows reads the callee) and has helpers the inliner splices.
const GROWS = `const fill = (a, n) => { for (let i = 0; i < n; i++) a.push(i); return a.length }
const sq = (x) => x * x
export let f = (n) => { const a = []; fill(a, n); fill(a, n); let s = 0; for (let i = 0; i < a.length; i++) s += sq(a[i]); return a.length + s }`
// The function records of A that are still alive once B has compiled and the heap is collected.
const recordsLeftBy = async (A, B, opts) => {
  const { collect } = await import('./_gc.js')
  // (A at level 2 on every leg: the level that reads its callees' growth and splices its helpers)
  const records = (() => { compile(A, { optimize: 2 }); return ctx.funcs.list.map(f => new WeakRef(f)) })()
  compile(B, opts)
  // (a WeakRef holds its target to the end of the job that made it)
  for (let i = 0; i < 2; i++) { await new Promise(r => setTimeout(r, 0)); collect(true) }
  return records.filter(r => r.deref() !== undefined).length
}

// (each collects the whole heap twice a compile it asks about: past tst's five seconds in a process late in its
// files, on a machine with as many of them as cores)
const COLLECTS = { timeout: 60000 }
test('session: a compile keeps no function record of the compile before it', COLLECTS, async () => {
  if (onKernel()) return
  // (emit/call.js kept whether each parameter grows in a module Map keyed by record, never
  // cleared; SPLICED has a helper to splice, so the inliner's run replaces what it holds)
  const SPLICED = `const dbl = (x) => x * 2
export let g = (n) => { let s = 0; for (let i = 0; i < n; i++) s += dbl(i); return s }`
  is(await recordsLeftBy(GROWS, SPLICED, { optimize: 2 }), 0, 'none of GROWS\'s records after SPLICED compiles')
})

test('session: a compile that runs no inliner keeps no function record of the compile before it', COLLECTS, async () => {
  if (onKernel()) return
  // (plan/inline.js kept its candidates' records and a summary view until a later run with
  // candidates replaced them)
  is(await recordsLeftBy(GROWS, MINIMAL, { optimize: 2 }), 0, 'none after a compile with nothing to splice')
  is(await recordsLeftBy(GROWS, MINIMAL, { optimize: { level: 2, sourceInline: false } }), 0, 'none after a compile with inlining off')
  is(await recordsLeftBy(GROWS, MINIMAL, { optimize: false }), 0, 'none after a compile at the level off')
})

// A kernel a caller splices, whose bytes read what the inliner holds while it splices into a
// closure (plan/inline.js inClosure), and a closure it splices into.
const KERNEL = `const sumTo = (n) => { let s = 0; for (let i = 0; i < n; i++) s += i; return s }
const h = (n) => { const r = sumTo(n); return r * 3 }
export let f = (n) => h(n) + h(n + 1)`
const CLOSURE = `const sq = (x) => x * x
export let make = (k) => (y) => sq(y) + k`
// (on every leg: the level the inliner runs at)
const AT = { optimize: 2 }
// Compile `src` with the summary's view of a closure throwing when the inliner, splicing
// into that closure, asks it anything: no program is known to throw there, so the throw is put in.
const throwInClosureSplice = (src) => {
  const own = Object.getOwnPropertyDescriptor(ctx, 'summary')
  let held = own.value
  const inSplice = () => {
    const limit = Error.stackTraceLimit
    Error.stackTraceLimit = Infinity
    const stack = new Error().stack
    Error.stackTraceLimit = limit
    return stack.includes('spliceClosures')
  }
  Object.defineProperty(ctx, 'summary', { configurable: true, enumerable: own.enumerable, get: () => held, set: (s) => {
    if (s && typeof s.at === 'function') {
      const at = s.at
      s.at = (x) => {
        const view = at(x)
        if (!view || !Array.isArray(x) || !inSplice()) return view
        return new Proxy(view, { get: (t, k) => typeof t[k] === 'function' ? () => { throw new Error('a throw in the closure splice') } : t[k] })
      }
    }
    held = s
  } })
  try { return compile(src, AT) } finally { Object.defineProperty(ctx, 'summary', { ...own, value: held }) }
}

test('session: a compile that throws at any stage leaves the next one as a cold process makes it', () => {
  if (onKernel()) return
  const cold = compileFresh(KERNEL, AT)
  for (const [stage, run] of [
    ['a syntax error', () => compile('export let f = (n) => { return n +', AT)],
    ['an early error', () => compile('export let f = (n) => { let n = 1; return n }', AT)],
    ['an emit error', () => compile('export let f = (n) => { const a = new Float64Array(4); return a.foo(n) }', AT)],
    ['a throw inside the inliner\'s closure splice', () => throwInClosureSplice(CLOSURE)],
  ]) {
    let message = null
    try { run() } catch (e) { message = String(e.message) }
    ok(message != null, `${stage} throws`)
    ok(eq(compile(KERNEL, AT), cold), `after ${stage}, the bytes of a cold process`)
  }
})
