import { cloneNode, isLeaf, nodeEqual, walkAst } from '../../ast.js'
import { guardedInt32Operand } from '../../ir/numeric.js'
import { constNum, hasBranchOrReturn, hasSideEffect, isI32Const, isLocalGet, matchMirrorAddr } from './addr-model.js'
import { aosAddrPair, aosGather, aosStore, getOrAllocLanedLocal } from './aos.js'
import { matchCanonBlock, matchCanonSelect, matchMagnitude } from './idioms.js'
import { inlinePureCallExpr } from './inline-pure.js'
import { CONVERT_LANES, INT_WIDEN_F32, LANE_COMPARE, LANE_INFO, LANE_PURE, LOAD_OPS, PPC_CALL2, STORE_OPS } from './lane-tables.js'
import { isArr } from './node-utils.js'
import { immediate } from '../rules.js'

// Wrap an already-lifted v128 value `coreV` in per-lane NaN canonicalization:
//   v128.bitselect(splat(C), coreV, laneNe(coreV, coreV))
// coreV is referenced three times. When it's a bare local.get (the common
// flattened form, where the core was already hoisted to a temp) we share it
// directly — matching the scalar select, which likewise reads the temp thrice.
// Otherwise we materialize a fresh v128 temp so the core evaluates once.
function liftCanon(coreV, C, ctx, info) {
  const laneNe = ctx.laneType === 'f32' ? 'f32x4.ne' : 'f64x2.ne'
  // The f32-via-f64 canon carries an f64 NaN const — splat it as f32 (demote is
  // exact for the canonical NaN, and the lane value coreV is already f32x4).
  const cF = ctx.laneType === 'f32' && isArr(C) && C[0] === 'f64.const' ? ['f32.const', C[1]] : C
  const splatC = [info.splat, cF]
  if (isArr(coreV) && coreV[0] === 'local.get') {
    return ['v128.bitselect', splatC, coreV, [laneNe, coreV, coreV]]
  }
  const tmp = `$__canon${ctx.freshIdRef.next++}`
  ctx.extraLocals.push(['local', tmp, 'v128'])
  const g = ['local.get', tmp]
  return ['block', ['result', 'v128'],
    ['local.set', tmp, coreV],
    ['v128.bitselect', splatC, g, [laneNe, g, g]]]
}

// A lane minimum against a literal that is no NaN is the pseudo-minimum, `b < a ? b : a`
// with the literal as b: the literal never wins a NaN's lane, so the other operand's NaN
// stays, and of the ties only -0 against +0 tells the two apart, where Math.min keeps -0
// and the pseudo-minimum the other operand: exact but for the literal -0 (the maximum's
// +0). One `minpd` on x64, where V8 spends seven instructions on f64x2.min's NaN and
// signed-zero rules (hsl's `Math.min(h / 6, 1)`). Which operand, 1 or 2, is such a
// literal, or 0.
const PSEUDO = new Set(['f64x2.min', 'f64x2.max', 'f32x4.min', 'f32x4.max'])
const literalOf = (e, ctx) => {
  if (isArr(e) && e[0] === 'local.get' && ctx.constLocals?.has(e[1])) return ctx.constLocals.get(e[1])
  if (!isArr(e) || (e[0] !== 'f64.const' && e[0] !== 'f32.const')) return NaN
  const v = e[1]
  return typeof v === 'number' ? v : typeof v === 'string' && v ? Number(v.replace(/^([-+]?)inf$/i, '$1Infinity')) : NaN
}
const pseudoOperand = (simd, expr, ctx) => {
  if (!PSEUDO.has(simd)) return 0
  const zero = simd.endsWith('min') ? -0 : 0
  const keeps = v => v === v && !Object.is(v, zero)
  return keeps(literalOf(expr[2], ctx)) ? 2 : keeps(literalOf(expr[1], ctx)) ? 1 : 0
}

// The maximum against the literal +0 is the one the pseudo-maximum misses: of a -0 it keeps
// the -0 where Math.max answers +0. Every other lane of `x < 0 ? 0 : x` is +0, a positive or
// x's NaN, so its magnitude is the maximum exactly (a NaN's sign is no part of a Number): a
// `maxpd` and an `andpd` on x64 for f64x2.max's eight instructions. Which operand is the +0.
const zeroMaxOperand = (simd, expr, ctx) => !PSEUDO.has(simd) || !simd.endsWith('max') ? 0
  : Object.is(literalOf(expr[2], ctx), 0) ? 2 : Object.is(literalOf(expr[1], ctx), 0) ? 1 : 0

// --why-not-simd diagnostics. `vecState.whyNotActive` is armed only for the duration of a
// vectorizeLaneLocal call made with the flag on (cleared on exit — never leaks into
// codegen, which never reads it). `vecState.whyNotReason` captures the FIRST (deepest) lift
// bail for the block currently under the recognizer chain; the walk reads it after.
// `reasons`, where a warnings sink asks for a loop's verdict (index.js), every lift's first
// refusal for that block, `[kind, text]`: 'cost' (the lanes would cost more), 'carried' (a
// local carried from one pass to the next), 'stride' (a record wider than a gather reads) or
// 'shape' (the rest).
// `fn`: the function a vectorizeLaneLocal call lifts; `onceRead`: its once-read locals, taken
// on the first question (onceReadOf)
// `reads`: the locals it reads, taken on the first question (deadTee); `words`: its f64 locals
// that hold a word, the same way (wordsOf).
export const vecState = { whyNotActive: false, whyNotReason: null, reasons: null, relaxF32: false, relaxedSimd: false, crPow: false, fn: null, onceRead: null, reads: null, words: null }
// Float32 storage still computes JavaScript expressions in f64 lanes. The
// promote/demote strip for a pure f32 copy round-trips losslessly and stays
// on unconditionally. Armed for the duration of a vectorizeLaneLocal call.

// optimize.relaxedSimd, armed the same way: the engine runs relaxed SIMD, so a lane
// truncation a word test holds takes the relaxed opcode (else trunc_sat).

// optimize.crPow, armed the same way — the const-exponent pow arm picks its lowering
// from it (lift ctx objects don't carry the optimize config; module flag is the pattern).

// Reset choreography: the arm/disarm pair around each vectorizeLaneLocal call (below)
// is a manual per-call-site contract,
// not exception-safe — a thrown error mid-walk skips the disarm lines and leaves
// these flags armed for the rest of the warm process. Registering a session-
// boundary reset means that leak can never survive past the NEXT compile's
// reset()/beginSession(), even though within-compile correctness still relies on
// the call-site arm/disarm (unchanged here). The module stage registers it
// (wat/assemble/optimize-module.js): no pass reads the compile's state.
export const resetVectorizeState = () => { vecState.whyNotActive = false; vecState.whyNotReason = null; vecState.reasons = null; vecState.relaxF32 = false; vecState.relaxedSimd = false; vecState.crPow = false; vecState.fn = null; vecState.onceRead = null; vecState.reads = null; vecState.words = null }

// The one lift context shape: the self-compile kernel infers one struct layout per shared
// callee (liftStmt/liftExprV/liftFail), so every recognizer builds its ctx here rather than
// as its own literal. Positional, so no differently-shaped option objects reach it either.
// Omitted trailing fields read as absent: no AoS stride, no pure-call inlining, no
// constant locals, no ramp. `held`: scalar nodes a lift has lifted itself (gather-map.js: a
// value packed lane by lane, an invariant's splat, a conversion between lane types), node →
// its v128 value, which liftExprV takes before anything else; null where none is. `reads`:
// the reads a recognizer proved contiguous at their own width, node → the elements its
// address steps a trip (1 or -1, steppedRead), and `unordered` where the lanes of the term
// may be its trips in any order (every read of it steps back); null and false where none is.
export const liftCtx = (laneType, incVar, localKind, freshIdRef, fnLocals = null, newLanedLocals = new Map(), extraLocals = [],
  aosPixelStride = 1, pureFuncMap = null, constLocals = null, rampVar = null, widenLoads = false) =>
  ({ laneType, incVar, rampVar, rampTemp: null, widenLoads, localKind, fnLocals, newLanedLocals, extraLocals, freshIdRef,
    fail: false, failReason: null, aosPixelStride, pureFuncMap, inlineDepth: 0, constLocals, laneFit: new Map(), held: null,
    reads: null, unordered: false })

// ---- A read that steps back, or reads a narrower integer ----------------------------
// Lane L of a strip is trip iv + L (a strip counting down is lifted at its lowest trip,
// scaffold.js simdLoop). A read whose address steps one element back a trip (`x[i - k]`,
// optimize/address.js byCounter: the counter's scale the element's bytes, negated) holds trip
// iv + L at iv's address less L elements: its lanes are one whole load from the pass's lowest
// address, trip iv + lanes - 1's, in the reverse order, which one shuffle restores (a term all
// of whose reads step back skips it, `unordered`: its lanes are the same trips in another
// order, which a reduction that folds them in any order does not see). A narrower integer
// element read into an i32 lane widens as the scalar load extends it, by its own sign.
// Each vector load carries `span`, the bytes the read moves from one pass to the next (signed),
// by which a reduction's further accumulators shift it (reduce.js reducePart).
const EXTEND_I32 = {
  'i32.load16_s': ['v128.load16x4_s'], 'i32.load16_u': ['v128.load16x4_u'],
  'i32.load8_s': ['v128.load32_zero', 'i16x8.extend_low_i8x16_s', 'i32x4.extend_low_i16x8_s'],
  'i32.load8_u': ['v128.load32_zero', 'i16x8.extend_low_i8x16_u', 'i32x4.extend_low_i16x8_u'],
}
/** Whether a lane of `laneType` reads the element of `load` (a scalar load) as its own or widened. */
export const laneReadable = (load, laneType) => LOAD_OPS[load[0]] === laneType || laneType === 'i32' && !!EXTEND_I32[load[0]]
/** The shuffle that reverses the lanes of a vector of `lanes`, each `bytes` wide. */
export const reverseLanes = (v, lanes, bytes) => ['i8x16.shuffle',
  ...Array.from({ length: 16 }, (_, b) => String((lanes - 1 - Math.floor(b / bytes)) * bytes + b % bytes)), v, ['v128.const', 'i32x4', '0', '0', '0', '0']]
function steppedRead(load, dir, ctx) {
  if (!laneReadable(load, ctx.laneType)) return liftFail(ctx, `${load[0]}: no ${ctx.laneType} lane reads it`)
  const info = LANE_INFO[ctx.laneType], bytes = LANE_INFO[LOAD_OPS[load[0]]].stride
  const ext = LOAD_OPS[load[0]] === ctx.laneType ? ['v128.load'] : EXTEND_I32[load[0]]
  const memarg = typeof load[1] === 'string' && load[1].startsWith('offset=') ? +load[1].slice(7) : 0
  let addr = load[load.length - 1], off = memarg - (dir < 0 ? (info.lanes - 1) * bytes : 0)
  if (off < 0) { addr = ['i32.add', addr, ['i32.const', off]]; off = 0 }
  let v = off ? [ext[0], `offset=${off}`, addr] : [ext[0], addr]
  v.span = dir * info.lanes * bytes
  for (let i = 1; i < ext.length; i++) v = [ext[i], v]
  return dir < 0 && !ctx.unordered ? reverseLanes(v, info.lanes, info.stride) : v
}

// ---- A comparison in a byte or 16-bit lane -------------------------------------
// The scalar compares two i32; the lane sees only its own bits. They agree where both
// operands fit the lane under one reading. An element loaded zero-extended, a mask of one
// and a constant within 0..2^w-1 fit unsigned, and are compared by the unsigned lane
// operator whichever the scalar's is (both are non-negative, where the two orders are
// one). An element loaded sign-extended and a constant in the signed range fit signed,
// and keep the scalar's operator: sign extension keeps both orders. Anything else, a sum,
// a shift, a clamp's temporary, may hold what the lane drops, and is no lane comparison:
// a Uint8ClampedArray's store clamps by `v < 0` and `v > 255` on the i32, and lanes
// compared signed wrote 0 for every byte past 127 of `b[i] = a[i] & c[i]`.
const NARROW_BITS = { i8: 8, i16: 16 }
/** How the i32 `n` fits a lane of `bits`: 'u' within 0..2^bits-1, 's' within the signed
 *  range, 'b' within both, null where nothing says. */
const narrowFit = (n, bits, ctx) => {
  if (!isArr(n)) return null
  const op = n[0]
  if (op === 'i32.const') {
    const c = constNum(n)
    return c >= 0 && c < 2 ** (bits - 1) ? 'b' : c >= 0 && c < 2 ** bits ? 'u' : c < 0 && c >= -(2 ** (bits - 1)) ? 's' : null
  }
  if (op === `i32.load${bits}_u`) return 'u'
  if (op === `i32.load${bits}_s`) return 's'
  if (op === 'local.tee' && n.length === 3) return narrowFit(n[2], bits, ctx)
  if (op === 'local.get') return ctx.laneFit.get(n[1]) ?? null
  if (op === 'i32.and' && n.length === 3) {
    // (a mask by a non-negative operand is within it, whatever the other holds)
    const a = narrowFit(n[1], bits, ctx), b = narrowFit(n[2], bits, ctx)
    return a === 'b' || b === 'b' ? 'b' : a === 'u' || b === 'u' ? 'u' : null
  }
  return null
}
/** The lane operator of the scalar comparison `op` of `a` and `b` (scalar nodes), or null. */
function laneCompare(ctx, op, a, b) {
  const simd = LANE_COMPARE[ctx.laneType]?.[op] ?? null
  const bits = NARROW_BITS[ctx.laneType]
  if (!simd || !bits) return simd
  const fa = narrowFit(a, bits, ctx), fb = narrowFit(b, bits, ctx)
  if (!fa || !fb) return null
  if (fa !== 's' && fb !== 's') return simd.replace(/_s$/, '_u')
  return fa !== 'u' && fb !== 'u' ? simd : null
}
// A comparison in an f32 lane. jz compares Float32Array data as doubles, the elements
// promoted; between two singles the f32 comparison answers as the double one (a promotion is
// exact and keeps the order, IEEE 754-2019 §5.11). Against a double d no single need equal,
// it compares with f = RN32(d) (§4.3.1) and takes the strictness the tie needs: for a single
// x other than f, x and d lie on one side of f, d's nearest single, and at x = f the truth is
// f's own against d, in double:
//   x OP d  =  x OP' f  or  (x == f and f OP d)     OP' the strict form of OP
// so `x > 0.1` is `x >= RN32(0.1)` (0.1 rounds up), `x < 0.1` is `x < RN32(0.1)`, `x == 0.1`
// is false; NaN on either side answers as the double comparison. A constant's tie is decided
// here; an invariant's is a mask of its own, its splats computed ahead of the strips
// (hoist-splats.js). No comparison is answered at the nearest single alone, at any level.
const FLIP = { eq: 'eq', ne: 'ne', lt: 'gt', le: 'ge', gt: 'lt', ge: 'le' }
const STRICT = { lt: 'lt', le: 'lt', gt: 'gt', ge: 'gt' }
const TIED = { lt: 'le', le: 'le', gt: 'ge', ge: 'ge' }
const REL = { eq: (a, b) => a === b, ne: (a, b) => a !== b, lt: (a, b) => a < b, le: (a, b) => a <= b, gt: (a, b) => a > b, ge: (a, b) => a >= b }
// (the value an f64 constant's immediate spells, NaN's included; null for anything else)
const constValue = (v) => typeof v === 'number' ? v : typeof v === 'string' && /^[-+]?nan/i.test(v) ? NaN : immediate('f64.const', v)
// (a double operand of an f32-lane comparison: a constant `{ inv: false, value }`, an f64
// invariant `{ inv: true }`, or null)
const doubleOf = (n, ctx) => {
  if (!isArr(n)) return null
  if (n[0] === 'f64.const') { const v = constValue(n[1]); return v === null ? null : { inv: false, value: v } }
  if (n[0] !== 'local.get' || typeof n[1] !== 'string') return null
  if (ctx.constLocals?.has(n[1])) return { inv: false, value: ctx.constLocals.get(n[1]) }
  return ctx.localKind.get(n[1]) === 'invariant' && ctx.fnLocals?.get(n[1]) === 'f64' ? { inv: true, value: 0 } : null
}
/** Whether lifted lane code holds a call. */
const holdsCall = (n) => isArr(n) && (n[0] === 'call' || n.some(holdsCall))

/** The lane test of the scalar comparison `cond`, to build once what evaluates before it has
 *  been lifted (laneTest), or null where it is not a lane comparison. */
function laneTestOf(ctx, cond) {
  if (!isArr(cond) || cond.length !== 3 || typeof cond[0] !== 'string') return null
  if (ctx.laneType === 'f32' && cond[0].startsWith('f64.')) {
    const rel = cond[0].slice(4)
    if (!(rel in FLIP)) return null
    const da = doubleOf(cond[1], ctx), db = doubleOf(cond[2], ctx)
    if (da && db) return null
    return da ? { rel: FLIP[rel], x: cond[2], d: cond[1], k: da } : { rel, x: cond[1], d: cond[2], k: db }
  }
  const simd = laneCompare(ctx, cond[0], cond[1], cond[2])
  return simd ? { simd, a: cond[1], b: cond[2] } : null
}
/** The lane mask of a test of laneTestOf, or null (failed). */
function laneTest(ctx, t) {
  if (t.simd) {
    const a = liftExprV(t.a, ctx); if (ctx.fail) return null
    const b = liftExprV(t.b, ctx); if (ctx.fail) return null
    return [t.simd, a, b]
  }
  const x = liftExprV(t.x, ctx); if (ctx.fail) return null
  const { rel, k } = t
  if (!k) { const y = liftExprV(t.d, ctx); return ctx.fail ? null : [`f32x4.${rel}`, x, y] }
  if (!k.inv) {
    const c = k.value, f = Math.fround(c), F = ['f32x4.splat', ['f32.const', f]]
    if (rel === 'eq' || rel === 'ne') {
      if (f === c) return [`f32x4.${rel}`, x, F]
      // (no single equals c: the same answer in every lane, x still evaluated)
      const w = rel === 'eq' ? '0' : '-1'
      return ['block', ['result', 'v128'], ['drop', x], ['v128.const', 'i32x4', w, w, w, w]]
    }
    return [`f32x4.${REL[rel](f, c) ? TIED[rel] : STRICT[rel]}`, x, F]
  }
  // an invariant v: f = demote(v), the tie `promote(f) OP v` a lane mask, both splats
  // invariant; x read twice through a temp
  const F = () => ['f32x4.splat', ['f32.demote_f64', cloneNode(t.d)]]
  const tie = (r) => ['i32x4.splat', ['i32.sub', ['i32.const', 0], [`f64.${r}`, ['f64.promote_f32', ['f32.demote_f64', cloneNode(t.d)]], cloneNode(t.d)]]]
  const tmp = isArr(x) && x[0] === 'local.get' ? null : `$__cmp${ctx.freshIdRef.next++}`
  if (tmp) ctx.extraLocals.push(['local', tmp, 'v128'])
  const X = () => tmp ? ['local.get', tmp] : cloneNode(x)
  const eq = ['v128.and', ['f32x4.eq', X(), F()], tie('eq')]
  const mask = rel === 'eq' ? eq : rel === 'ne' ? ['v128.not', eq] : ['v128.or', [`f32x4.${STRICT[rel]}`, X(), F()], ['v128.and', ['f32x4.eq', X(), F()], tie(rel)]]
  return tmp ? ['block', ['result', 'v128'], ['local.set', tmp, x], mask] : mask
}

/** A lane local's write, for the comparisons that read it: `value` its scalar value where
 *  the write is its one plain definition, null where an arm or a mask sets it. */
const noteLaneWrite = (ctx, name, value) => {
  const bits = NARROW_BITS[ctx.laneType]
  if (!bits) return
  const fit = value && !ctx.laneFit.has(name) ? narrowFit(value, bits, ctx) : null
  ctx.laneFit.set(name, fit)
}

// A counter's advance over `lanes` iterations of `step` (a constant or an invariant local).
export const laneStep = (step, lanes) => isI32Const(step) ? ['i32.const', Number(step[1]) * lanes]
  : lanes === 1 ? cloneNode(step) : ['i32.mul', cloneNode(step), ['i32.const', lanes]]

// A load whose index follows a secondary counter (`k += step`): lane L reads the element at
// k + L·step, one scalar load per lane, packed into the vector in lane order. An index
// temporary on the way (`t = k + 1`) holds lane 0's value, so lane L reads its definition.
function gatherLanes(load, { name, step }, info, defs) {
  const shape = info.splat.slice(0, info.splat.indexOf('.'))
  const at = (L) => {
    // (lane L reads an index temporary or an address tee through its definition, and runs no
    // tee of its own: lane 0's holds lane 0's value for the reads after it)
    const lane = (n) => !isArr(n) ? n
      : n[0] === 'local.get' && n[1] === name ? ['i32.add', ['local.get', name], laneStep(step, L)]
      : n[0] === 'local.get' && defs?.has(n[1]) ? lane(defs.get(n[1]))
      : n[0] === 'local.tee' && n.length === 3 && defs?.has(n[1]) ? lane(n[2])
      : n.map(lane)
    return L ? lane(load) : cloneNode(load)
  }
  let v = [info.splat, at(0)]
  for (let L = 1; L < info.lanes; L++) v = [`${shape}.replace_lane`, L, v, at(L)]
  return v
}

// Mark a lift bail and record its reason. First-write-wins: the innermost failing op
// sets ctx.failReason; outer frames see ctx.fail already set and return without
// overwriting, so the reason names the actual blocking op, not a wrapper. `kind`: what the
// refusal is, for a loop's verdict (vecState.reasons).
export const liftFail = (ctx, reason, kind = 'shape') => {
  ctx.fail = true
  if (ctx.failReason == null) { ctx.failReason = reason; vecState.reasons?.push([kind, reason]) }
  if (vecState.whyNotActive && vecState.whyNotReason == null) vecState.whyNotReason = reason
  return null
}

/** A refusal of a lift built without a lift context (a cost gate): recorded as liftFail does. */
export const refusedFor = (kind) => { vecState.reasons?.push([kind, null]); return null }

// An arm's statements, through a single wrapping block.
function armBody(arm) {
  let body = arm.slice(1)
  if (body.length === 1 && isArr(body[0]) && body[0][0] === 'block') {
    const b = body[0]; let i = 1
    if (typeof b[i] === 'string' && b[i].startsWith('$')) i++
    if (isArr(b[i]) && b[i][0] === 'result') i++
    body = b.slice(i)
  }
  return body
}

/** Lift a statement. Returns lifted stmt, or null to skip, or ['__seq__', ...] for multiple. */
// Conditional lane-local assignment in a stencil/map body — the sibling of the
// if-STORE path below, but the destination is a 'lane' LOCAL, not memory:
//   if (C) L = A   [else L = B | else <nested if assigning L>]
// the saturation / clamp shape (waves' amplitude clamp `if(nb>CAP)nb=CAP; else
// if(nb<-CAP)nb=-CAP`). Built as ONE nested `v128.bitselect` EXPRESSION so every
// mask reads the PRE-assignment lane value (no intermediate stores ⇒ order-free,
// and bit-exact with the scalar select chain — a comparison mask is all-ones /
// all-zeros per lane, so bitselect is an exact lane select), then a single
// `local.set` of the laned local. Returns the lifted node, or null when `stmt` is
// not a lane-assignment if (so the if-STORE path can try). Sets ctx.fail only once
// committed (a lane-if shape that cannot be lifted).
function tryLiftLaneIf(stmt, ctx) {
  // The lane being assigned: the innermost then-arm's single local.set target.
  const laneOf = (node) => {
    if (!isArr(node)) return null
    if (node[0] === 'local.set' && typeof node[1] === 'string' && ctx.localKind.get(node[1]) === 'lane') return node[1]
    if (node[0] === 'if' && isArr(node[2]) && node[2][0] === 'then') {
      const body = armBody(node[2])
      if (body.length === 1) return laneOf(body[0])
    }
    return null
  }
  const lane = laneOf(stmt)
  if (!lane) return null
  // The chain this lift takes: single-statement arms assigning `lane`, each test a
  // lane comparison. Any other conditional is the predicated lift's (below).
  const fits = (node) => {
    if (isArr(node) && node[0] === 'local.set' && node[1] === lane) return true
    if (!isArr(node) || node[0] !== 'if' || !isArr(node[2]) || node[2][0] !== 'then') return false
    const thenBody = armBody(node[2])
    if (thenBody.length !== 1 || !fits(thenBody[0])) return false
    let cond = node[1]
    if (isArr(cond) && cond[0] === 'i32.ne' && isI32Const(cond[2]) && cond[2][1] === 0) cond = cond[1]
    if (!(isArr(cond) && cond.length === 3 && laneCompare(ctx, cond[0], cond[1], cond[2]))) return false
    if (node.length > 3) {
      if (!isArr(node[3]) || node[3][0] !== 'else') return false
      const elseBody = armBody(node[3])
      if (elseBody.length !== 1 || !fits(elseBody[0])) return false
    }
    return true
  }
  if (!fits(stmt)) return null
  // Recurse the if-chain into nested bitselects; each `local.set L = V` is a leaf value.
  const buildVal = (node) => {
    if (isArr(node) && node[0] === 'local.set' && node[1] === lane) return liftExprV(node[2], ctx)
    if (isArr(node) && node[0] === 'if' && isArr(node[2]) && node[2][0] === 'then') {
      const thenBody = armBody(node[2])
      if (thenBody.length !== 1) return liftFail(ctx, 'lane-if: non-single then arm')
      let cond = node[1]
      if (isArr(cond) && cond[0] === 'i32.ne' && isI32Const(cond[2]) && cond[2][1] === 0) cond = cond[1]
      const cmp = isArr(cond) && cond.length === 3 ? laneCompare(ctx, cond[0], cond[1], cond[2]) : null
      if (!cmp) return liftFail(ctx, 'lane-if: condition is not a lane comparison')
      const ca = liftExprV(cond[1], ctx); if (ctx.fail) return null
      const cb = liftExprV(cond[2], ctx); if (ctx.fail) return null
      const thenVal = buildVal(thenBody[0]); if (ctx.fail) return null
      const elseArm = (isArr(node[3]) && node[3][0] === 'else') ? armBody(node[3]) : null
      let elseVal
      if (elseArm) {
        if (elseArm.length !== 1) return liftFail(ctx, 'lane-if: non-single else arm')
        elseVal = buildVal(elseArm[0]); if (ctx.fail) return null
      } else {
        elseVal = ['local.get', getOrAllocLanedLocal(lane, ctx.newLanedLocals)]   // no else ⇒ keep current
      }
      return ['v128.bitselect', thenVal, elseVal, [cmp, ca, cb]]
    }
    return liftFail(ctx, 'lane-if: unrecognized arm shape')
  }
  const val = buildVal(stmt)
  if (ctx.fail || val == null) return null
  noteLaneWrite(ctx, lane, null)
  return ['local.set', getOrAllocLanedLocal(lane, ctx.newLanedLocals), val]
}

// A conditional over lane locals alone, `if (C) { L = A; M = f(L); … } [else { … }]`
// with nested conditionals of the same kind (a rounding step behind a flag, a clamp
// ladder, a branch of several assignments): every arm runs on every lane, and each
// assignment keeps its old value in the lanes the arm's mask leaves out,
//   L = bitselect(A, L, mask)
// so a lane sees exactly the assignments its own path makes. The masks are taken
// before the arm that may change what they read (then = outer & C, else = outer &
// ~C). Lane ops are trap-free, so the arms run speculatively. A lane local
// read after the conditional is written before it or on both paths: the lane
// classification declines a read some path leaves unwritten (laneAccess).
// Returns null, without failing, for a conditional with any other statement
// (a store is the if-store lift's).
// (a value that writes a local, a global or memory would write it on every lane)
const writesState = (n) => {
  let found = false
  walkAst(n, { enter: x => {
    if (found) return false
    const op = x[0]
    if (op === 'global.set' || op === 'local.set' || op === 'local.tee' || (typeof op === 'string' && (op.includes('.store') || op.startsWith('memory.')))) { found = true; return false }
  } })
  return found
}
function predicable(n, ctx) {
  if (!isArr(n) || n[0] !== 'if' || !isArr(n[2]) || n[2][0] !== 'then') return false
  if (n.length > 4 || (n.length === 4 && !(isArr(n[3]) && n[3][0] === 'else'))) return false
  const assigns = (s) => predicable(s, ctx) || (isArr(s) && s[0] === 'local.set' && s.length === 3 && typeof s[1] === 'string'
    && s[1] !== ctx.incVar && s[1] !== ctx.rampVar && (ctx.localKind.get(s[1]) === 'lane' || ctx.localKind.get(s[1]) === undefined)
    && !writesState(s[2]))
  const thenBody = armBody(n[2])
  return thenBody.length > 0 && thenBody.every(assigns) && (n.length === 3 || armBody(n[3]).every(assigns))
}

// A loop-invariant scalar condition: constants, globals and invariant locals under
// pure operators, no memory, no lane value.
function invariantScalar(n, ctx) {
  let ok = true
  walkAst(n, { enter: x => {
    if (!ok) return false
    const op = x[0]
    if (op === 'local.get') { if (ctx.localKind.get(x[1]) !== 'invariant') ok = false; return }
    if (op === 'call' || op === 'call_indirect' || op === 'local.set' || op === 'local.tee' || op === 'global.set' || LOAD_OPS[op] || STORE_OPS[op] || op === 'if' || op === 'block') ok = false
  } })
  return ok
}

// The all-ones/all-zeros lane mask of an `if` condition, or null (failed).
function condMask(cond, ctx) {
  if (isArr(cond) && cond[0] === 'i32.ne' && isI32Const(cond[2]) && cond[2][1] === 0) cond = cond[1]
  const test = laneTestOf(ctx, cond)
  if (test) return laneTest(ctx, test)
  const intMask = liftIntMask(cond, ctx)
  if (intMask) return intMask
  // the same truth in every lane: 0 - (C != 0) is all ones or none in each word
  if (invariantScalar(cond, ctx)) return ['i32x4.splat', ['i32.sub', ['i32.const', 0], ['i32.ne', cond, ['i32.const', 0]]]]
  if (ctx.laneType === 'i32') {
    const v = liftExprV(cond, ctx); if (ctx.fail) return null
    return ['i32x4.ne', v, ['i32x4.splat', ['i32.const', 0]]]
  }
  // Tests joined bitwise (`d > e || d < -e`, `!(a < b)`): each is 0 or 1 in every lane, so
  // the join of their masks is the mask of the join, both sides evaluated as the scalar does.
  const join = isArr(cond) && cond.length === 3 && MASK_JOIN[cond[0]]
  if (join && isTest(cond[1]) && isTest(cond[2])) {
    const a = condMask(cond[1], ctx); if (ctx.fail) return null
    const b = condMask(cond[2], ctx); if (ctx.fail) return null
    return [join, a, b]
  }
  if (isArr(cond) && cond[0] === 'i32.eqz' && cond.length === 2 && isTest(cond[1])) {
    const a = condMask(cond[1], ctx); if (ctx.fail) return null
    return ['v128.not', a]
  }
  // The short-circuit forms, `A ? 1 : B` (`||`) and `A ? B : 0` (`&&`): the same join where
  // B may run on every lane, a test reading no memory (a read B guards by A stays scalar).
  const sc = shortCircuit(cond)
  if (sc) {
    const a = condMask(sc.a, ctx); if (ctx.fail) return null
    const b = condMask(sc.b, ctx); if (ctx.fail) return null
    return [sc.join, a, b]
  }
  return liftFail(ctx, `predicated if: ${isArr(cond) ? cond[0] : 'condition'} is not a lane mask`)
}
// A condition whose value is 0 or 1: a comparison, a test for zero, or such tests joined.
const MASK_JOIN = { 'i32.and': 'v128.and', 'i32.or': 'v128.or', 'i32.xor': 'v128.xor' }
const isTest = (n) => isArr(n) && (/^[if](?:32|64)\.(?:eqz?|ne|[lg][te](?:_[su])?)$/.test(n[0])
  || (n.length === 3 && !!MASK_JOIN[n[0]] && isTest(n[1]) && isTest(n[2])) || !!shortCircuit(n))
const isConstI32 = (n, v) => isI32Const(n) && Number(n[1]) === v
function shortCircuit(n) {
  if (!isArr(n) || n[0] !== 'if' || n.length !== 5 || !isArr(n[1]) || n[1][0] !== 'result' || n[1][1] !== 'i32') return null
  let [, , a, th, el] = n
  if (!isArr(th) || th[0] !== 'then' || th.length !== 2 || !isArr(el) || el[0] !== 'else' || el.length !== 2) return null
  // As lowered, `A || B` keeps A in a local its then arm reads (`A && B`: its else arm); read
  // nowhere else, that arm is the constant A was there.
  let held = null
  if (isArr(a) && a[0] === 'local.tee' && a.length === 3 && onceReadOf().has(a[1])) { held = a[1]; a = a[2] }
  if (!isTest(a)) return null
  const isA = (v, k) => isConstI32(v, k) || (held != null && isLocalGet(v, held))
  const safe = (b) => isTest(b) && !writesState(b) && !hasLoad(b)
  if (isA(th[1], 1) && safe(el[1])) return { join: 'v128.or', a, b: el[1] }
  if (isA(el[1], 0) && safe(th[1])) return { join: 'v128.and', a, b: th[1] }
  return null
}
/** A tee of a local the function being lifted never reads: its value alone. jz stages each access's
 *  base in a temp of its own (`(local.tee $ab BASE)`, read again only where the access tests its
 *  bounds), so two reads of one element differ by their temps' names. */
export function deadTee(n) {
  if (!isArr(n) || n[0] !== 'local.tee' || n.length !== 3 || typeof n[1] !== 'string' || !vecState.fn) return false
  if (!vecState.reads) {
    const reads = vecState.reads = new Set()
    walkAst(vecState.fn, { enter: c => { if (c[0] === 'local.get' && typeof c[1] === 'string') reads.add(c[1]) } })
  }
  return !vecState.reads.has(n[1])
}
// The locals the function being lifted reads once and writes once: a lowered `A || B` keeps A
// in one of them for its then arm alone. Taken once per function, where a condition asks.
const NO_NAMES = new Set()
function onceReadOf() {
  if (vecState.onceRead) return vecState.onceRead
  const fn = vecState.fn
  if (!fn) return NO_NAMES
  const reads = new Map(), writes = new Map()
  const bump = (m, k) => m.set(k, (m.get(k) || 0) + 1)
  walkAst(fn, { enter: c => {
    if (typeof c[1] !== 'string') return
    if (c[0] === 'local.get') bump(reads, c[1])
    else if (c[0] === 'local.set' || c[0] === 'local.tee') bump(writes, c[1])
  } })
  const once = new Set()
  for (const [name, n] of reads) if (n === 1 && writes.get(name) === 1) once.add(name)
  return vecState.onceRead = once
}
// The f64 locals of the function being lifted that hold a word: every write of one converts an
// i32 (`f64.convert_i32_s`/`_u`), and it is no parameter (a local starts at 0, a word too). Its
// value is an integer within ±2^32, so it takes from or adds to a converted word exactly in f64,
// and the ToInt32 of that is the words' wrapping i32 add or subtract (liftAddSubOfConverts).
function wordsOf() {
  if (vecState.words) return vecState.words
  const fn = vecState.fn
  if (!fn) return NO_NAMES
  const words = new Set(), not = new Set()
  for (const c of fn) if (isArr(c) && c[0] === 'param' && typeof c[1] === 'string') not.add(c[1])
  walkAst(fn, { enter: c => {
    if ((c[0] !== 'local.set' && c[0] !== 'local.tee') || typeof c[1] !== 'string') return
    const v = c[2]
    if (c.length === 3 && isArr(v) && (v[0] === 'f64.convert_i32_s' || v[0] === 'f64.convert_i32_u')) words.add(c[1])
    else not.add(c[1])
  } })
  for (const name of not) words.delete(name)
  return vecState.words = words
}
const hasLoad = (n) => {
  let found = false
  walkAst(n, { enter: x => { if (found) return false; if (LOAD_OPS[x[0]] || x[0] === 'call' || x[0] === 'call_indirect') { found = true; return false } } })
  return found
}

function liftPredicated(stmt, ctx, outer = null) {
  if (!predicable(stmt, ctx)) return null
  const m = condMask(stmt[1], ctx); if (ctx.fail) return null
  const id = ctx.freshIdRef.next++
  const thenMask = `$__pm${id}`
  ctx.extraLocals.push(['local', thenMask, 'v128'])
  const out = ['__seq__', ['local.set', thenMask, outer ? ['v128.and', ['local.get', outer], m] : m]]
  let elseMask = null
  if (stmt.length === 4) {
    elseMask = `$__pn${id}`
    ctx.extraLocals.push(['local', elseMask, 'v128'])
    out.push(['local.set', elseMask, outer ? ['v128.andnot', ['local.get', outer], ['local.get', thenMask]] : ['v128.not', ['local.get', thenMask]]])
  }
  const arm = (body, mask) => {
    for (const s of body) {
      if (s[0] === 'if') {
        const r = liftPredicated(s, ctx, mask); if (ctx.fail || !r) return liftFail(ctx, 'predicated if: nested arm')
        out.push(...r.slice(1))
        continue
      }
      const v = liftExprV(s[2], ctx); if (ctx.fail) return null
      const lane = getOrAllocLanedLocal(s[1], ctx.newLanedLocals)
      noteLaneWrite(ctx, s[1], null)
      out.push(['local.set', lane, ['v128.bitselect', v, ['local.get', lane], ['local.get', mask]]])
    }
    return true
  }
  if (!arm(armBody(stmt[2]), thenMask)) return null
  if (elseMask && !arm(armBody(stmt[3]), elseMask)) return null
  return out
}

export function liftStmt(stmt, ctx) {
  if (!isArr(stmt)) {
    // Bare strings like "drop" — produced by stack-form WAT. We unwrap value-blocks
    // separately so an isolated "drop" should not appear here, but tolerate it.
    if (stmt === 'drop') return null
    return liftFail(ctx, 'non-array statement')
  }
  const op = stmt[0]

  if (op === 'local.set' && typeof stmt[1] === 'string' && stmt.length === 3) {
    const name = stmt[1]
    const kind = ctx.localKind.get(name)
    if (kind === 'addr') {
      // Address-only local: lift the value as-is (it's i32 arithmetic on ind).
      return ['local.set', name, stmt[2]]
    }
    // 'lane', or an UNCLASSIFIED local — which can only be one introduced by an inlined pure
    // callee (classification covers every original body local; a pure helper's temps are fresh
    // per-iteration lane values, never loop-carried). Both lift as lane data.
    if (kind === 'lane' || kind === undefined) {
      const laneName = getOrAllocLanedLocal(name, ctx.newLanedLocals)
      const v = liftExprV(stmt[2], ctx)
      if (ctx.fail) return null
      noteLaneWrite(ctx, name, stmt[2])
      return ['local.set', laneName, v]
    }
    return liftFail(ctx, `local.set ${name}: loop-carried or unclassified local`, 'carried')
  }

  if (STORE_OPS[op]) {
    const sty = STORE_OPS[op]
    // AoS de-interleave scatter: `(f64.store [offset=X] A V)` → tee the f64x2 V once, then
    // write lane 0 at X (pixel i) and lane 1 at X + P*elemSize (pixel i+1) — the exact two
    // scalar stores. Handles the folded `offset=` memarg form (channels d[j+1], d[j+2]).
    if (ctx.aosPixelStride > 1) {
      if (sty !== ctx.laneType) return liftFail(ctx, 'AoS narrowing store unsupported')
      let baseOff = 0, addr, val
      if (typeof stmt[1] === 'string' && stmt[1].startsWith('offset=')) { baseOff = parseInt(stmt[1].slice(7)) || 0; addr = stmt[2]; val = stmt[3] }
      else { addr = stmt[1]; val = stmt[2] }
      const v = liftExprV(val, ctx)
      if (ctx.fail) return null
      const delta = ctx.aosPixelStride * LANE_INFO.f64.stride
      const { a0, a1 } = aosAddrPair(addr, ctx)
      const vt = `$__aosv${ctx.freshIdRef.next++}`
      ctx.extraLocals.push(['local', vt, 'v128'])
      return ['__seq__',
        ['local.set', vt, v],
        aosStore(baseOff, a0, ['f64x2.extract_lane', 0, ['local.get', vt]]),
        aosStore(baseOff + delta, a1, ['f64x2.extract_lane', 1, ['local.get', vt]])]
    }
    const addr = stmt[1]  // we leave addresses as-is (scalar i32 expressions)
    // Handle memarg if present (last positional after addr/val): unlikely in
    // pre-watr IR for this shape; bail if more than 3 children.
    if (stmt.length !== 3) return liftFail(ctx, `${op} with memarg`)
    // Mirror store `a[INV − iv] = lane` (f64, 2 lanes): the vector's lanes
    // (iv, iv+1) mirror to (INV−iv, INV−iv−1) — one v128 store at INV−iv−1
    // with the f64 lanes SWAPPED. The scalar remainder keeps the plain form.
    if (ctx.laneType === 'f64' && sty === 'f64') {
      const mm = matchMirrorAddr(addr, ctx.incVar)
      if (mm) {
        const v = liftExprV(stmt[2], ctx)
        if (ctx.fail) return null
        const vt = `$__mirv${ctx.freshIdRef.next++}`
        ctx.extraLocals.push(['local', vt, 'v128'])
        const mAddr = ['i32.add', mm.base,
          ['i32.shl', ['i32.sub', ['i32.sub', mm.invExpr, ['local.get', ctx.incVar]], ['i32.const', 1]],
            ['i32.const', mm.strideLog2]]]
        return ['__seq__',
          ['local.set', vt, v],
          ['v128.store', mAddr,
            ['i8x16.shuffle', '8', '9', '10', '11', '12', '13', '14', '15', '0', '1', '2', '3', '4', '5', '6', '7',
              ['local.get', vt], ['local.get', vt]]]]
      }
    }
    // Narrowing store: a narrower element written from a wider float lane (`o[i] =
    // narrow(f(x))` — codec encode / downsample). The scalar store value carries a
    // conversion (f32.demote_f64, or the float→int ToInt32 idiom); peel it, lift the
    // inner float expr, and let narrowStore apply the SIMD narrow + low-byte store.
    if (sty !== ctx.laneType) {
      // f64 integer narrowing preserves the scalar conversion lane by lane.
      // f32 arithmetic still belongs to the existing precision relaxation.
      if (ctx.laneType === 'f32' && sty !== 'f32' && !vecState.relaxF32)
        return liftFail(ctx, 'f32 integer narrowing needs relaxedFloat')
      const inner = peelNarrowConv(stmt[2], sty)
      if (!inner) return liftFail(ctx, `narrowing store ${ctx.laneType}->${sty}: unrecognized conversion`)
      const innerV = liftExprV(inner, ctx)
      if (ctx.fail) return null
      // A lane the body bounds within i32 truncates as a vector: there the
      // saturating lane conversion is the scalar word conversion, NaN to zero too.
      const ranged = sty !== 'f32' && isArr(inner) && inner[0] === 'local.get' && ctx.i32Ranged?.has(inner[1])
      // the inline fast path of the exact conversion keeps the call per lane
      const conv = unmaskStore(stmt[2], sty)[0]
      const ns = narrowStore(addr, innerV, ctx.laneType, sty, ctx, ranged ? 'i32.trunc_sat_f64_s' : conv === 'if' ? 'call' : conv)
      return ns || liftFail(ctx, `no narrowing ${ctx.laneType}->${sty}`)
    }
    const val = liftExprV(stmt[2], ctx)
    if (ctx.fail) return null
    return ['v128.store', addr, val]
  }

  // (block (result T) STMTS... TAIL_EXPR) followed by sibling "drop" — we get
  // the block alone here; the "drop" is a separate sibling and is returned as
  // null by the next call. Strip the wrapper, lift the inner stmts; the
  // dropped-tail expr is discarded.
  if (op === 'block') {
    // Block may be: ['block', LABEL?, RESULT?, ...stmts]
    let i = 1
    if (typeof stmt[i] === 'string' && stmt[i].startsWith('$')) i++
    const hasResult = isArr(stmt[i]) && stmt[i][0] === 'result'
    if (hasResult) i++
    const inner = stmt.slice(i)
    const stmts = hasResult ? inner.slice(0, inner.length - 1) : inner
    const out = ['__seq__']
    for (const s of stmts) {
      const lifted = liftStmt(s, ctx)
      if (ctx.fail) return null
      if (lifted == null) continue
      if (Array.isArray(lifted) && lifted[0] === '__seq__') out.push(...lifted.slice(1))
      else out.push(lifted)
    }
    return out
  }

  // Standalone conditional store: `if (COND) { …inter; store(addr,A) } [else { …inter; store(addr,B) }]`.
  // Both arms end in a store to the SAME address; a missing else keeps the current value. Speculatively
  // lift both arms (intermediate sets become lane locals; masked lanes are discarded — lane-pure ops
  // are trap-free) and emit ONE store of `bitselect(A, B, mask(COND))`. Unlocks per-pixel conditional
  // maps like lorenz's i32x4 trail fade (`if (p & 0xffffff) px[i] = fade(p)`).
  if (op === 'if' && isArr(stmt[2]) && stmt[2][0] === 'then') {
    // First: conditional lane-LOCAL assignment (clamp/saturation) → bitselect into the laned local.
    const laneLifted = tryLiftLaneIf(stmt, ctx)
    if (ctx.fail) return null
    if (laneLifted) return laneLifted
    // Then: assignments under a mask, several per arm, nested, any lane-mask condition.
    const predicated = liftPredicated(stmt, ctx)
    if (ctx.fail) return null
    if (predicated) return predicated
    const armOf = (arm) => {
      const body = armBody(arm)
      const last = body[body.length - 1]
      if (!isArr(last) || !STORE_OPS[last[0]] || last.length !== 3) return null
      return { inter: body.slice(0, -1), addr: last[1], val: last[2], store: last[0] }
    }
    const thenA = armOf(stmt[2]), elseA = (isArr(stmt[3]) && stmt[3][0] === 'else') ? armOf(stmt[3]) : null
    if (!thenA || (isArr(stmt[3]) && !elseA)) return liftFail(ctx, 'if-store: arm is not a conditional store')
    if (elseA && (!nodeEqual(thenA.addr, elseA.addr) || thenA.store !== elseA.store)) return liftFail(ctx, 'if-store: arms store differently')
    // The masked store writes a whole vector of the lane type: an element of another width
    // (a byte under i32 lanes, the ramp's) would be written as lanes, 16 bytes for 4.
    if (STORE_OPS[thenA.store] !== ctx.laneType) return liftFail(ctx, `if-store: ${thenA.store} under ${ctx.laneType} lanes`)
    // Speculation safety: an arm's `inter` statements (everything before its own tail store)
    // are lifted via the ORDINARY `liftStmt` dispatch below (`liftInter`) — which, for a bare
    // store, hits the UNCONDITIONAL `STORE_OPS` branch above (line ~3319), not this masked one.
    // A second store hiding in `inter` (`if (c) { out2[i]=f(x); out[i]=g(x) }`) would therefore
    // execute on EVERY lane regardless of `c` — silently wrong. `hasSideEffect` (store/call/
    // global.set) is the same predicate `matchBlockLoop`'s own preamble-clone gate already uses
    // for the identical "would this run unconditionally when it shouldn't" question; fail closed
    // (decline the whole if-store lift, not just the offending statement) rather than risk it.
    if (thenA.inter.some(s => hasSideEffect(s)) || (elseA && elseA.inter.some(s => hasSideEffect(s))))
      return liftFail(ctx, 'if-store: arm has a side-effecting intermediate statement (would run unconditionally)')
    const mask = condMask(stmt[1], ctx)
    if (ctx.fail) return null
    // Mask FIRST (matches liftExprV's own `if`-ternary convention above): `mask` may embed a
    // `local.tee` (COND reads a shared address CSE'd with an arm's own load — e.g. a stencil's
    // condition-on-loaded-value `if (a[i] > 0) out[i] = a[i-1] ^ a[i+1]`, where `a[i]`'s address
    // tee lives inside COND and is READ by the arm via a plain `local.get` of that same name).
    // Emitting the mask's `local.set` statement BEFORE the arms' intermediates run guarantees the
    // tee has already fired by the time anything downstream reads it — matching scalar order
    // (COND evaluates before either arm, always). Pushing it LAST (the previous shape) let an
    // arm's OWN intermediate `local.set` (lifted via `liftInter`, which runs before this push)
    // read the address local's STALE prior-iteration value — a real miscompile for exactly the
    // shared-tee shape above.
    const mtmp = `$__mask${ctx.freshIdRef.next++}`
    ctx.extraLocals.push(['local', mtmp, 'v128'])
    const out = ['__seq__', ['local.set', mtmp, mask]]
    const liftInter = (arm) => { for (const s of arm.inter) { const l = liftStmt(s, ctx); if (ctx.fail) return false; if (l != null) { if (Array.isArray(l) && l[0] === '__seq__') out.push(...l.slice(1)); else out.push(l) } } return true }
    if (!liftInter(thenA)) return null
    if (elseA && !liftInter(elseA)) return null
    const thenVal = liftExprV(thenA.val, ctx); if (ctx.fail) return null
    const elseVal = elseA ? liftExprV(elseA.val, ctx) : ['v128.load', thenA.addr]   // no else ⇒ keep current value
    if (ctx.fail) return null
    out.push(['v128.store', thenA.addr, ['v128.bitselect', thenVal, elseVal, ['local.get', mtmp]]])
    return out
  }

  // Standalone expression-as-statement (e.g. a load that gets dropped) — bail.
  return liftFail(ctx, `standalone ${op} statement`)
}

// `f64.add(f64.convert_i32_{s,u}(A), f64.convert_i32_{s,u}(B))` — ES semantics for two i32-domain
// operands computed via jz's f64 fallback (opBound couldn't prove the native i32.add/sub path
// statically). The f64 op is always exact for this shape (both ±2³¹ operands and their sum/diff
// fit the 53-bit mantissa), so it lifts straight to i32x4.add/sub on the raw i32 operands — no
// i32.mul equivalent exists (its exact product can exceed the mantissa). Returns the lifted v128
// node or null (does NOT set ctx.fail — a non-matching shape is a normal decline, not an error).
/** The two elements an f64-lane step reads of an integer typed array, widened into
 *  the low i32x4 lanes. Reads exactly two elements, including the final vector chunk. */
export function intPairLanes(ld) {
  const w = INT_WIDEN_F32[ld[0]], ty = LOAD_OPS[ld[0]]
  const load = ty === 'i32' ? 'v128.load64_zero' : ty === 'i16' ? 'v128.load32_zero' : 'i32.load16_u'
  let v = [load, ...ld.slice(1)]
  if (ty === 'i8') v = ['i32x4.splat', v]
  for (const step of w.steps) v = [step, v]
  return v
}

const INT_LANE_COMPARE = {
  'i32.eq': 'i32x4.eq', 'i32.ne': 'i32x4.ne', 'i32.lt_s': 'i32x4.lt_s', 'i32.lt_u': 'i32x4.lt_u',
  'i32.gt_s': 'i32x4.gt_s', 'i32.gt_u': 'i32x4.gt_u', 'i32.le_s': 'i32x4.le_s', 'i32.le_u': 'i32x4.le_u',
  'i32.ge_s': 'i32x4.ge_s', 'i32.ge_u': 'i32x4.ge_u',
}
/** An integer comparison choosing between f64 lanes (`f[i] = bmp[i] === 1 ? 0 : INF`): the
 *  two lanes' integers compare in the low i32x4 lanes, and each 32-bit answer, all ones or
 *  none, sign-extends to its 64-bit lane. Operands: an integer typed element, a constant,
 *  an invariant integer local. Null for any other condition. */
function liftIntMask(cond, ctx) {
  if (ctx.laneType !== 'f64' || !isArr(cond)) return null
  let op = cond[0], a = cond[1], b = cond[2]
  if (op === 'i32.eqz' && cond.length === 2) { op = 'i32.eq'; b = ['i32.const', 0] }
  else if (cond.length !== 3) return null
  const simd = INT_LANE_COMPARE[op]
  if (!simd) return null
  const pair = (e) => !isArr(e) ? null
    : INT_WIDEN_F32[e[0]] ? intPairLanes(e)
    : e[0] === 'i32.const' ? ['i32x4.splat', e]
    : e[0] === 'local.get' && typeof e[1] === 'string' && ctx.localKind.get(e[1]) === 'invariant' && ctx.fnLocals?.get(e[1]) === 'i32' ? ['i32x4.splat', e]
    : null
  const av = pair(a), bv = pair(b)
  return av && bv ? ['i64x2.extend_low_i32x4_s', [simd, av, bv]] : null
}

// (an operand may be an invariant f64 local that holds a word, wordsOf: its word, splat)
function liftAddSubOfConverts(v, ctx) {
  if (!isArr(v) || (v[0] !== 'f64.add' && v[0] !== 'f64.sub') || v.length !== 3) return null
  const unconv = (n) => isArr(n) && (n[0] === 'f64.convert_i32_s' || n[0] === 'f64.convert_i32_u') && n.length === 2 ? n[1] : null
  const word = (n) => isArr(n) && n[0] === 'local.get' && typeof n[1] === 'string' && ctx.localKind.get(n[1]) === 'invariant' && ctx.fnLocals?.get(n[1]) === 'f64' && wordsOf().has(n[1])
  const lane = (n) => {
    if (word(n)) return ['i32x4.splat', ['i32.wrap_i64', ['i64.trunc_sat_f64_s', n]]]
    const x = unconv(n)
    return x && liftExprV(x, ctx)
  }
  if (!unconv(v[1]) && !unconv(v[2])) return null
  const av = lane(v[1]); if (!av || ctx.fail) return null
  const bv = lane(v[2]); if (!bv || ctx.fail) return null
  return [v[0] === 'f64.add' ? 'i32x4.add' : 'i32x4.sub', av, bv]
}

/** Lift a value expression into v128 context. */
export function liftExprV(expr, ctx) {
  if (!isArr(expr)) return liftFail(ctx, 'non-expression operand')
  const held = ctx.held?.get(expr)
  if (held) return held
  const op = expr[0]
  const info = LANE_INFO[ctx.laneType]

  // Widening byte-map: a narrow UNSIGNED load feeding i32-lane arithmetic. Load
  // the 4 elements as a partial vector and zero-extend to i32x4. Only the
  // widening recognizer sets ctx.widenLoads; tryVectorize ties the lane type to
  // the load width and never reaches here with a narrow load under i32 lanes.
  if (ctx.widenLoads && ctx.laneType === 'i32') {
    if (op === 'i32.load8_u')
      return ['i32x4.extend_low_i16x8_u', ['i16x8.extend_low_i8x16_u', ['v128.load32_zero', expr[1]]]]
    if (op === 'i32.load16_u')
      return ['i32x4.extend_low_i16x8_u', ['v128.load64_zero', expr[1]]]
  }

  // Widening f32→f64 load: a Float32Array read promoted to f64 (`f64.promote_f32(f32.load …)`,
  // e.g. schrodinger's f32 potential `V[idx]` inside an f64 stencil). Load the 2 f32 lanes
  // (load64_zero = 8 bytes = V[idx],V[idx+1]) and promote to f64x2 — the consecutive pair the
  // two f64 lanes need. Only in f64-lane context; bit-exact (same promote the scalar does).
  // (a read some caller packs a lane at a time, ctx.held, is promoted as packed)
  if (op === 'f64.promote_f32' && ctx.laneType === 'f64' && isArr(expr[1]) && expr[1][0] === 'f32.load') {
    const ld = expr[1], packed = ctx.held?.get(ld)
    if (packed) return ['f64x2.promote_low_f32x4', packed]
    const addr = typeof ld[1] === 'string' && ld[1].startsWith('offset=') ? ['v128.load64_zero', ld[1], ld[2]] : ['v128.load64_zero', ld[1]]
    return ['f64x2.promote_low_f32x4', addr]
  }
  if (ctx.laneType === 'f64' && (op === 'f64.convert_i32_s' || op === 'f64.convert_i32_u')
      && isArr(expr[1]) && INT_WIDEN_F32[expr[1][0]]) {
    return [CONVERT_LANES.f64[op], intPairLanes(expr[1])]
  }

  // f32-lane: jz computes Float32Array arithmetic in f64, wrapping the f32 load in
  // `f64.promote_f32` and the result in `f32.demote_f64`. The promote/demote are
  // lane-space identities — strip them (a promote-of-load + demote round-trips
  // losslessly: a pure `b[i]=a[i]` copy vectorizes bit-exactly, always).
  // Only sign operations commute with the store rounding; arithmetic uses
  // the f64 lane selected by floatLane.
  if (ctx.laneType === 'f32') {
    if (op === 'f64.promote_f32') return liftExprV(expr[1], ctx)
    if (op === 'f32.demote_f64') {
      // (a value every lane shares is rounded once)
      const v = expr[1]
      if (isArr(v) && v[0] === 'local.get' && ctx.localKind.get(v[1]) === 'invariant' && ctx.fnLocals?.get(v[1]) === 'f64') return ['f32x4.splat', expr]
      return liftExprV(v, ctx)
    }
    // int→f32 widening load: `f64.convert_i32_{s,u}(<intload>(addr))` → load 4 ints,
    // widen to i32x4, f32x4.convert. i8/i16 are exact in f32; i32 rounds (gated).
    if (CONVERT_LANES.f32[op] && isArr(expr[1]) && INT_WIDEN_F32[expr[1][0]]) {
      const ld = expr[1], w = INT_WIDEN_F32[ld[0]]
      if (w.lossy && op.startsWith('f64') && !vecState.relaxF32) return liftFail(ctx, `${ld[0]}→f32 SIMD rounds (i32 exceeds f32 mantissa) — needs relaxedFloat`)
      const addr = typeof ld[1] === 'string' && ld[1].startsWith('offset=') ? [w.load, ld[1], ld[2]] : [w.load, ld[1]]
      let v = addr
      for (const step of w.steps) v = [step, v]
      return [CONVERT_LANES.f32[op], v]
    }
    if (op === 'f64.const') {
      // (a constant single precision holds is itself in the lane; another rounds there)
      const v = constValue(expr[1])
      if (!vecState.relaxF32 && !(v !== null && Math.fround(v) === v)) return liftFail(ctx, 'f64 constant in f32 lane needs relaxedFloat (f32 round of the constant)')
      // (a NaN's payload, an undefined's, is no part of a lane's Number and does not fit its width)
      return ['f32x4.splat', ['f32.const', typeof expr[1] === 'string' && expr[1].startsWith('nan:') ? 'nan' : expr[1]]]
    }
    if (op === 'f64.neg' || op === 'f64.abs') return ['f32x4.' + op.slice(4), liftExprV(expr[1], ctx)]
  }

  // Loads → v128.load (preserving address, including any local.tee).
  if (LOAD_OPS[op]) {
    const dir = ctx.reads?.get(expr)
    if (dir) return steppedRead(expr, dir, ctx)
    if (LOAD_OPS[op] !== ctx.laneType) return liftFail(ctx, `${op}: load type ≠ lane type ${ctx.laneType}`)
    const gather = ctx.gathers?.get(expr)
    if (gather) return gatherLanes(expr, gather, info, ctx.indexDefs)
    // AoS de-interleave: consecutive elements are DIFFERENT channels, so a plain v128.load
    // would mix channels — gather the same channel of pixels i, i+1 into the f64x2 instead.
    if (ctx.aosPixelStride > 1) return aosGather(expr, ctx)
    // memarg form `(T.load offset=N addr)` — the stencil neighbour `a[i+1]` jz folds
    // onto `a[i]`'s address tee. `v128.load offset=N` reads the N-byte-shifted vector,
    // i.e. the (a[i+1], a[i+2]) pair — exactly the δ-shifted lane data. Preserve it.
    if (typeof expr[1] === 'string' && expr[1].startsWith('offset=')) return ['v128.load', expr[1], expr[2]]
    return ['v128.load', expr[1]]
  }

  // Constants → splat.
  if (op === info.constOp) {
    return [info.splat, expr]
  }

  // local.get
  if (op === 'local.get' && typeof expr[1] === 'string') {
    const name = expr[1]
    // Induction variable used AS DATA (ramp-map) → splat to a ramp vector
    // [i, i+1, … i+LANES-1]. Only set by tryRampMap (i32 lanes); other
    // recognizers leave ctx.rampVar undefined, so the IV stays address-only.
    if (name === ctx.rampVar) {
      // The ramp [i, i+1, i+2, i+3] is materialized once per iteration into
      // ctx.rampTemp (set at the top of the lifted body); every use reads it.
      return ['local.get', ctx.rampTemp]
    }
    const kind = ctx.localKind.get(name)
    if (kind === 'lane') {
      const laneName = getOrAllocLanedLocal(name, ctx.newLanedLocals)
      return ['local.get', laneName]
    }
    if (kind === 'invariant') {
      // An invariant whose wasm type ≠ the lane element type needs a scalar
      // convert before the splat. The common case: an f64 multiplier/gain splat
      // into an f32 lane (`out[i] = in[i] * k`). Demoting k to f32 is the same
      // precision relaxation as the f32 arithmetic itself, so gate it on relaxedFloat.
      if (ctx.laneType === 'f32' && ctx.fnLocals?.get(name) === 'f64') {
        if (!vecState.relaxF32) return liftFail(ctx, `${name}: f64 invariant in f32 lane needs relaxedFloat`)
        return [info.splat, ['f32.demote_f64', ['local.get', name]]]
      }
      return [info.splat, ['local.get', name]]
    }
    if (kind === 'addr' || name === ctx.incVar) {
      return liftFail(ctx, `${name}: address/induction var used as lane data`)
    }
    // Unclassified (undefined) & not the IV/addr: a local introduced by an inlined pure callee —
    // read its lane shadow (the matching lane-set default above allocated it).
    return ['local.get', getOrAllocLanedLocal(name, ctx.newLanedLocals)]
  }

  // `(local.tee $x V)` in value position — a CSE temp inside a value expression (e.g. the base
  // teed for reuse in an inlined `x**(k/5)` fifthroot / a repeated subexpression). Lift V into the
  // lane shadow of $x and tee it: later `(local.get $x)` reads resolve to the same shadow.
  if (op === 'local.tee' && typeof expr[1] === 'string' && expr.length === 3) {
    const name = expr[1]
    const kind = ctx.localKind.get(name)
    if (kind === 'lane' || kind === undefined) {
      const v = liftExprV(expr[2], ctx); if (ctx.fail) return null
      return ['local.tee', getOrAllocLanedLocal(name, ctx.newLanedLocals), v]
    }
    return liftFail(ctx, `local.tee ${name}: non-lane local in value position`)
  }

  // Loop-invariant global (e.g. a hoistConstantPool'd const, or any global the
  // loop never writes) → splat. The recognizer bails when the body contains a
  // global.set, so every global.get reaching here is invariant across lanes.
  if (op === 'global.get' && typeof expr[1] === 'string') {
    return [info.splat, expr]
  }

  // `f64(invariant i32)` — e.g. `x[i] / N` with N an i32 global/invariant: the convert is a
  // loop-invariant scalar, so compute once and splat (== scalar-then-splat, bit-exact). Unblocks
  // pure-f64 maps that scale/divide by an integer count (rfft cepstrum `cep[i] = x[i] / N`).
  if ((op === 'f64.convert_i32_s' || op === 'f64.convert_i32_u') && expr.length === 2) {
    const inner = expr[1]
    const inv = isArr(inner) && (inner[0] === 'global.get' || (inner[0] === 'local.get' && ctx.localKind.get(inner[1]) === 'invariant'))
    // (in an f32 lane the store's own rounding was peeled above: the scalar is that f64 demoted, a word made a
    // float once, which is what the store writes)
    if (inv) return ctx.laneType === 'f32' ? ['f32x4.splat', ['f32.demote_f64', expr]] : [info.splat, expr]
    // Sign / small-int ternary `cond ? A : B` (A,B integer literals) lowered to
    // `(f64.convert_i32_s (select (i32.const A) (i32.const B) COND))` — e.g. `a<0 ? -1 : 1`.
    // Convert the literals to f64 and bitselect by COND's lane mask (the f64-lane ternary).
    if (ctx.laneType === 'f64' && isArr(inner) && inner[0] === 'select' && inner.length === 4 &&
        isI32Const(inner[1]) && isI32Const(inner[2])) {
      let cond = inner[3]
      if (isArr(cond) && cond[0] === 'i32.ne' && isI32Const(cond[2]) && cond[2][1] === 0) cond = cond[1]
      const cmpS = isArr(cond) && cond.length === 3 ? LANE_COMPARE.f64?.[cond[0]] : null
      if (cmpS) {
        const ca = liftExprV(cond[1], ctx); if (ctx.fail) return null
        const cb = liftExprV(cond[2], ctx); if (ctx.fail) return null
        const mtmp = `$__mask${ctx.freshIdRef.next++}`
        ctx.extraLocals.push(['local', mtmp, 'v128'])
        return ['block', ['result', 'v128'],
          ['local.set', mtmp, [cmpS, ca, cb]],
          ['v128.bitselect', ['f64x2.splat', ['f64.const', inner[1][1]]], ['f64x2.splat', ['f64.const', inner[2][1]]], ['local.get', mtmp]]]
      }
    }
  }

  // i32 lane, ToIntN-store value expression: `a[i]+b[i]`/`a[i]-b[i]` on two FULL-RANGE i32
  // array elements can't prove i32.add/sub's fast path statically (opBound's magnitude-blind
  // default), so jz computes the op in f64 — exact, since both ±2³¹ operands and their sum/
  // diff always fit the 53-bit mantissa — and ToInt32-wraps the result back via wrapIntIR/
  // toI32's canon select. That wrap is mod-2³², EXACTLY i32.add/i32.sub's own wraparound
  // semantics (deliberately NOT extended to i32.mul: its exact 62-bit product can exceed the
  // f64 mantissa, so a rounded f64.mul then ToInt32 is NOT always the same value as i32.mul).
  // liftAddSubOfConverts recognizes the bare shape directly (the CSE'd-lane-local case is
  // pre-inlined into it by tryVectorize's body2 rewrite, above); the `select` case additionally
  // peels wrapIntIR/toI32's canon (peelNarrowConv, shared with the narrowing-store path below)
  // when the add/sub is still wrapped in it. Either way, skip the f64 round-trip entirely.
  if (ctx.laneType === 'i32') {
    const av = liftAddSubOfConverts(expr, ctx)
    if (av) return av
    if (op === 'select' || op === 'call' || op === 'if' || op === 'i32.wrap_i64') {
      const peeled = peelNarrowConv(expr, 'i32')
      const pv = peeled && liftAddSubOfConverts(peeled, ctx)
      if (pv) return pv
    }
    const word = matchMagnitude(expr)
    if (word) { const v = liftExprV(word, ctx); return ctx.fail ? null : ['i32x4.abs', v] }
  }

  // NaN-canonicalization wrapper (float lanes only; integer lanes never carry
  // it). Both the flattened `select` form and the un-flattened `block` form
  // lift to a per-lane v128.bitselect — canonical value in NaN lanes, X
  // elsewhere — exactly reproducing the scalar canonicalization lane-by-lane.
  if (op === 'select') {
    // NaN-canonicalization idiom `(select C X (T.ne X X))` — FLOAT lanes only (an
    // integer lane never carries it, since no i32 value is NaN).
    if (ctx.laneType === 'f64' || ctx.laneType === 'f32') {
      const m = matchCanonSelect(expr, ctx.laneType)
      if (m) {
        const coreV = liftExprV(m.val, ctx)
        return ctx.fail ? null : liftCanon(coreV, m.C, ctx, info)
      }
    }
    // General `select(X, Y, COND)` (wasm: X if COND else Y) — jz lowers a value
    // ternary `COND ? X : Y` to this when both arms are cheap/pure. Lift to
    // v128.bitselect(X, Y, mask), preserving select's X → Y → COND order:
    // a value operand can tee a local the comparison reads. Unlike `if`,
    // select evaluates both values before its condition. An f32 lane's comparison of
    // promoted operands is laneTestOf's, exact at every level.
    if (expr.length === 4) {
      const cond = expr[3]
      const test = laneTestOf(ctx, cond)
      const intMask = test ? null : liftIntMask(cond, ctx)
      if (!test && !intMask) return liftFail(ctx, `select condition ${isArr(cond) ? cond[0] : '?'} not a lane comparison`)
      const x = liftExprV(expr[1], ctx); if (ctx.fail) return null
      const y = liftExprV(expr[2], ctx); if (ctx.fail) return null
      if (intMask) return ['v128.bitselect', x, y, intMask]
      const mask = laneTest(ctx, test); if (ctx.fail) return null
      return ['v128.bitselect', x, y, mask]
    }
    return liftFail(ctx, 'non-canonical select (not a NaN-canon idiom)')
  }
  if ((ctx.laneType === 'f64' || ctx.laneType === 'f32') && op === 'block') {
    const m = matchCanonBlock(expr, ctx.laneType)
    if (m) { const coreV = liftExprV(m.core, ctx); return ctx.fail ? null : liftCanon(coreV, m.C, ctx, info) }
    // General value-block (a let-binding): `(block [label] (result T) …laneSets… TAILVALUE)`.
    // jz emits these for an inlined value function (e.g. `av ** e` → an exp∘log block). Lift the
    // intermediate lane-local sets, then the tail value. Sound ONLY when the block is straight-line
    // (no br/br_if/br_table/return targeting it — an early-exit can't be flattened) — bail otherwise.
    let bi = 1
    if (typeof expr[bi] === 'string') bi++
    if (isArr(expr[bi]) && expr[bi][0] === 'result') bi++
    const parts = expr.slice(bi)
    if (parts.length === 0 || parts.some(hasBranchOrReturn)) return liftFail(ctx, 'non-canonical value-block')
    const out = ['block', ['result', 'v128']]
    for (let k = 0; k < parts.length - 1; k++) {
      const l = liftStmt(parts[k], ctx); if (ctx.fail) return null
      if (l != null) { if (Array.isArray(l) && l[0] === '__seq__') out.push(...l.slice(1)); else out.push(l) }
    }
    const tail = liftExprV(parts[parts.length - 1], ctx); if (ctx.fail) return null
    out.push(tail)
    return out
  }

  // Conditional select — jz lowers `cond ? X : Y` to (if (result LT) COND (then X)
  // (else Y)). Lift to v128.bitselect(X, Y, mask), where mask is COND as an
  // all-ones/all-zeros lane comparison. Both branches are lane-pure (recursion
  // forbids stores/sets) and trap-free (no liftable op traps — int div/rem aren't
  // lane-pure), so speculatively evaluating both is safe; bitselect keeps the
  // chosen lane. The mask is hoisted to a temp and computed FIRST: bitselect
  // evaluates X,Y before its 3rd operand, but any address `local.tee` lives in
  // COND and must run before the branches read it (matching scalar order).
  if (op === 'if') {
    // jz lowers `cond ? X : Y` to (if (result T) COND (then X)(else Y)). In an f32
    // lane it computes in f64 (promote/demote around the store), so the `if` carries
    // `(result f64)` and COND is an `f64.*` compare — accept both, mapping to f32x4.
    // The branch values are f32-mapped by recursion; a constant single precision does not
    // hold is gated on relaxedFloat there.
    const resTy = isArr(expr[1]) && expr[1][0] === 'result' ? expr[1][1] : null
    if (resTy !== ctx.laneType && !(ctx.laneType === 'f32' && resTy === 'f64')) return liftFail(ctx, 'conditional without lane-typed result')
    const thenN = expr[3], elseN = expr[4]
    // A branch is `(then …preludeSets… TAILVALUE)` — usually just the tail (length 2), but jz's
    // NaN-canonicalization of a negation tees the value first (`(then (set $t (neg a)) (canon $t))`),
    // so accept intermediate lane-local sets before the tail. Both branches evaluate speculatively
    // (lane-pure ⇒ trap-free); each tail is snapshotted into its own temp BEFORE the other branch's
    // prelude runs, so a shared prelude local can't clobber the already-computed value.
    if (!isArr(thenN) || thenN[0] !== 'then' || thenN.length < 2) return liftFail(ctx, 'malformed conditional then-branch')
    if (!isArr(elseN) || elseN[0] !== 'else' || elseN.length < 2) return liftFail(ctx, 'malformed conditional else-branch')
    let cond = expr[2]
    if (isArr(cond) && cond[0] === 'i32.ne' && isI32Const(cond[2]) && cond[2][1] === 0) cond = cond[1]  // strip `!= 0`
    // f32 lane: operands were promoted, so the compare is `f64.*` (laneTestOf)
    const test = laneTestOf(ctx, cond)
    const intMask = test ? null : liftIntMask(cond, ctx)
    if (!test && !intMask) return liftFail(ctx, `${isArr(cond) ? cond[0] : 'condition'}: not a lane-vectorizable comparison`)
    const testMask = intMask ? null : laneTest(ctx, test); if (ctx.fail) return null
    // Lift a branch: its prelude sets, then its tail value snapshotted into `outTmp`.
    const liftArm = (arm, outTmp) => {
      const out = []
      for (let i = 1; i < arm.length - 1; i++) {
        const l = liftStmt(arm[i], ctx); if (ctx.fail) return null
        if (l != null) { if (Array.isArray(l) && l[0] === '__seq__') out.push(...l.slice(1)); else out.push(l) }
      }
      const v = liftExprV(arm[arm.length - 1], ctx); if (ctx.fail) return null
      out.push(['local.set', outTmp, v])
      return out
    }
    const id = ctx.freshIdRef.next++
    const tv = `$__then${id}`, ev = `$__else${id}`, mtmp = `$__mask${id}`
    ctx.extraLocals.push(['local', tv, 'v128'], ['local', ev, 'v128'], ['local', mtmp, 'v128'])
    // Mask FIRST: COND may carry an address `local.tee` the branch values read, so it must run
    // before them (matching scalar order — COND evaluates before the taken branch).
    const maskSet = ['local.set', mtmp, intMask ?? testMask]
    const thenSeq = liftArm(thenN, tv); if (ctx.fail) return null
    const elseSeq = liftArm(elseN, ev); if (ctx.fail) return null
    const blend = ['v128.bitselect', ['local.get', tv], ['local.get', ev], ['local.get', mtmp]]
    // An arm that calls runs only where a lane takes it. Run for every lane and blended away, a
    // guard's far arm cost its call at each step: a remainder by a literal keeps the long division
    // for a dividend past 2^53 (`__rem_v`), and took it for every pair of a loop none of whose
    // dividends was. The mask is whole lanes of ones or zeros, so its bytes answer for any width.
    const thenCalls = thenSeq.some(holdsCall), elseCalls = elseSeq.some(holdsCall)
    if (elseCalls && !thenCalls) return ['block', ['result', 'v128'], maskSet, ...thenSeq,
      ['if', ['result', 'v128'], ['i8x16.all_true', ['local.get', mtmp]], ['then', ['local.get', tv]], ['else', ...elseSeq, blend]]]
    if (thenCalls && !elseCalls) return ['block', ['result', 'v128'], maskSet, ...elseSeq,
      ['if', ['result', 'v128'], ['v128.any_true', ['local.get', mtmp]], ['then', ...thenSeq, blend], ['else', ['local.get', ev]]]]
    return ['block', ['result', 'v128'], maskSet, ...thenSeq, ...elseSeq, blend]
  }

  // Lane-pure op?
  const table = LANE_PURE[ctx.laneType]
  const entry = table?.get(op)
  if (entry) {
    const a = liftExprV(expr[1], ctx)
    if (ctx.fail) return null
    if (entry.shamtScalar) {
      // Second operand stays scalar i32 — must be const or invariant local.
      const b = expr[2]
      if (!isI32Const(b) && !(isArr(b) && b[0] === 'local.get' && ctx.localKind.get(b[1]) === 'invariant')) {
        return liftFail(ctx, `${op}: shift amount not a constant or loop-invariant`)
      }
      // A narrow lane shifts by its count modulo its width; the scalar shifts the i32 by the
      // count modulo 32 and the store keeps the low bits: they agree on a count below the width.
      const bits = ctx.laneType === 'i8' ? 8 : ctx.laneType === 'i16' ? 16 : 0
      if (bits && !(isI32Const(b) && (constNum(b) & 31) < bits)) return liftFail(ctx, `${op}: a count past the ${ctx.laneType} lane`)
      return [entry.simd, a, b]
    }
    if (expr.length === 2) {  // unary (neg, abs, sqrt)
      return [entry.simd, a]
    }
    const b = liftExprV(expr[2], ctx)
    if (ctx.fail) return null
    // (a minimum or maximum against a literal: the pseudo-operator, the literal second)
    const lit = pseudoOperand(entry.simd, expr, ctx)
    if (lit) return [entry.simd.replace('.m', '.pm'), lit === 2 ? a : b, lit === 2 ? b : a]
    // (a maximum against +0, a rectifier's `Math.max(x, 0)`: the pseudo-maximum's magnitude)
    const rect = zeroMaxOperand(entry.simd, expr, ctx)
    if (rect) return [entry.simd.slice(0, 6) + 'abs', [entry.simd.replace('.m', '.pm'), rect === 2 ? a : b, rect === 2 ? b : a]]
    return [entry.simd, a, b]
  }

  // Transcendental call → its bit-exact f64x2 mirror (pow/exp/log/exp2/sin/cos/atan2/hypot).
  // f64 lane only (the *2/_v helpers are f64x2). SIMD_PINNED keeps the scalar target alive
  // through watr's single-caller inlining so the `call` node still exists at lift time.
  // `$__to_num` is a numeric coercion jz wraps around a helper param it couldn't prove is f64
  // (e.g. `decode(src[j])`), boxing it via `i64.reinterpret_f64` first. Inside a pure helper
  // inlined below (inlineDepth > 0) every value is a genuine f64 (the helper's clone is folded
  // for an argument proven numeric, optimize/driver.js), so `__to_num(reinterpret_i64(x)) == x`:
  // lift straight through, peeling the box round-trip. Anywhere else the value may be a boxed
  // null, boolean or undefined (an emitter's ToNumber of a callback's result,
  // `Float64Array.from(a, x => null)`), which the identity would store as it is.
  if (op === 'call' && expr[1] === '$__to_num' && expr.length === 3 && ctx.inlineDepth > 0) {
    let arg = expr[2]
    if (isArr(arg) && arg[0] === 'i64.reinterpret_f64' && arg.length === 2) arg = arg[1]
    return liftExprV(arg, ctx)
  }

  // `$math.pow(x, c)` with a CONSTANT non-integer exponent under `optimize.crPow`: the
  // truly-2-wide correctly-rounded `$math.pow_fold_v` (module/math.js), the SIMD twin of the
  // scalar `$math.pow_fold` (c needs no pre-split; the shared kernel twoProd-splits both
  // multiply operands internally). Off crPow the scalar path is `$math.pow` itself (an ulp of
  // the host, one implementation for constant and runtime exponents), so the lift is the
  // per-lane `$math.pow2` of PPC_CALL2 below — bit-exact with the scalar loop. The 2-wide
  // `exp_v(c · log_v(x))` this used to take was a ~1e-9-relative second algorithm.
  if (op === 'call' && ctx.laneType === 'f64' && expr[1] === '$math.pow' && expr.length === 4 && vecState.crPow) {
    const ex = expr[3]
    let c = null
    if (isArr(ex) && ex[0] === 'f64.const') c = +ex[1]
    else if (isArr(ex) && ex[0] === 'local.get' && ctx.constLocals && ctx.constLocals.has(ex[1])) c = ctx.constLocals.get(ex[1])
    if (c != null && Number.isFinite(c) && !Number.isInteger(c)) {
      const base = liftExprV(expr[2], ctx); if (ctx.fail) return null
      return ['call', '$math.pow_fold_v', base, ['f64x2.splat', ['f64.const', c]]]
    }
  }

  // `copysign(a, b)` (an inline remainder's sign, `x % k` under its magnitude test): the
  // magnitude bits of a, the sign bit of b, both lanes at once — the scalar's own bits.
  if ((op === 'f64.copysign' && ctx.laneType === 'f64' || op === 'f32.copysign' && ctx.laneType === 'f32') && expr.length === 3) {
    const a = liftExprV(expr[1], ctx); if (ctx.fail) return null
    const b = liftExprV(expr[2], ctx); if (ctx.fail) return null
    const [splat, sign] = op === 'f64.copysign' ? ['i64x2.splat', ['i64.const', '0x8000000000000000']] : ['i32x4.splat', ['i32.const', '0x80000000']]
    return ['v128.bitselect', b, a, [splat, sign]]
  }

  if (op === 'call' && ctx.laneType === 'f64' && PPC_CALL2[expr[1]]) {
    const args = []
    for (let i = 2; i < expr.length; i++) { const a = liftExprV(expr[i], ctx); if (ctx.fail) return null; args.push(a) }
    return ['call', PPC_CALL2[expr[1]], ...args]
  }

  // Pure user-function call → inline its body as a value-expr and lift that (handles the callee's
  // ternaries/compares/pow via the arms above). Depth-guarded against pure→pure recursion.
  if (op === 'call' && ctx.laneType === 'f64' && ctx.pureFuncMap && ctx.pureFuncMap.has(expr[1]) && ctx.inlineDepth < 8) {
    const inlined = inlinePureCallExpr(expr, ctx.pureFuncMap, ctx.freshIdRef)
    if (inlined != null) {
      ctx.inlineDepth++
      const v = liftExprV(inlined, ctx)
      ctx.inlineDepth--
      return v
    }
  }

  return liftFail(ctx, `${op}: no lane-pure SIMD mapping for ${ctx.laneType}`)
}

// Build the store for a ramp-map iteration: i32x4 `vval` → element width of
// `storeOp` at scalar address `addr`. i32.store is the full vector; i32.store8
// truncates (low byte of each lane) via i8x16.shuffle — exactly matching scalar
// store8, with no value-range assumption (shuffle selects, never saturates).
// Narrowing-map store: pack a wider float lane vector `val` down to a narrower
// store element and write the low bytes (extract_lane 0 + scalar store, like
// buildRampStore). f64→f32 demotes (bit-exact vs scalar); f64→i32 truncates;
// f32→i16/i8 truncate to i32x4 then WRAP via i8x16.shuffle (low bytes = scalar
// store{8,16}, never saturates). Returns the store stmt or null (unsupported).
// Peel the scalar narrowing conversion off a store value, returning the inner float
// expr to lift (narrowStore then applies the SIMD narrow). f32 store: f32.demote_f64(X).
// int store: toI32's guarded select, the exact element-store conversion call
// (toInt32, src/ir/numeric.js), or a bare trunc_sat. The inner X is the f64/f32
// lane value computed before the cast.
// A mask that keeps every bit the store writes is idle: `(v | 0) & 0xffff` into
// a 16-bit element stores the low word of `v | 0`.
const STORE_BITS = { i8: 0xff, i16: 0xffff }
export function unmaskStore(val, sty) {
  const bits = STORE_BITS[sty]
  while (bits && isArr(val) && val[0] === 'i32.and' && val.length === 3 && isI32Const(val[2]) && (Number(val[2][1]) & bits) === bits) val = val[1]
  return val
}

export function peelNarrowConv(val, sty) {
  val = unmaskStore(val, sty)
  if (!isArr(val)) return null
  if (sty === 'f32') return val[0] === 'f32.demote_f64' ? val[1] : null
  // int element (i8/i16/i32): peel ToInt32 (`x | 0`). jz's general lowering is an
  // Infinity-guarded saturating trunc:
  //   (select (i32.wrap_i64 (i64.trunc_sat_f64_s X)) (i32.const 0) (f64.ne X' Inf))
  // where X is `(local.tee $inf <f64 expr>)` and X' the matching get. Peel to the inner f64.
  if (val[0] === 'select' && val.length === 4 && isI32Const(val[2]) && val[2][1] === 0 &&
      isArr(val[1]) && val[1][0] === 'i32.wrap_i64' && isArr(val[1][1]) && val[1][1][0] === 'i64.trunc_sat_f64_s') {
    let inner = val[1][1][1]   // the f64 operand of the trunc, captured in a `(local.tee $inf …)`
    const read = inner?.[0] === 'local.tee' ? ['local.get', inner[1]] : isLeaf(inner) ? inner : null
    if (!read || !nodeEqual(val[3], ['f64.ne', read, ['f64.const', Infinity]])) return null
    if (isArr(inner) && inner[0] === 'local.tee' && inner.length === 3) inner = inner[2]   // peel to the tee's VALUE
    return inner
  }
  // The exact ES ToIntN element-store conversion is preserved per lane.
  if (val[0] === 'call' && val[1] === '$__to_int32' && val.length === 3) return val[2]
  // The same behind its inline fast path (toInt32 at the speed tiers):
  //   (if (result i32) (f64.lt (f64.abs [local.tee T] X) 2^63) (then (wrap (trunc T))) (else (call $__to_int32 T)))
  const held = guardedInt32Operand(val)
  if (held) {
    return isArr(held) && held[0] === 'local.tee' && held.length === 3 ? held[2] : held
  }
  if (val[0] === 'i32.trunc_sat_f64_s' || val[0] === 'i32.trunc_sat_f64_u') return val[1]
  // Bare wrap-through-i64 (asI32's boundary coercion — ES ToInt32 wrap, no guard).
  if (val[0] === 'i32.wrap_i64' && isArr(val[1]) && val[1][0] === 'i64.trunc_sat_f64_s') return val[1][1]
  return null
}

/** The words of the float lanes the v128 local `vt` holds (f64x2 or f32x4 by `laneType`), in
 *  the low lanes of an i32x4, each lane the scalar's own conversion of its value: `conversion`
 *  'call' the exact ToInt32 ($__to_int32), 'select' the Infinity-guarded word of the i64
 *  truncation, anything else that word alone. Every lane strictly inside ±2³¹: truncation
 *  lands in a word, so the saturating lane truncation is each of the exact forms. NaN and the
 *  infinities fail the test and take the lane-by-lane conversion. */
export function laneWords(vt, laneType, conversion) {
  const lanes = laneType === 'f64' ? 2 : 4, shape = `${laneType}x${lanes}`
  const convert = i => {
    let x = [`${shape}.extract_lane`, i, ['local.get', vt]]
    if (laneType === 'f32') x = ['f64.promote_f32', x]
    if (conversion === 'call') return ['call', '$__to_int32', x]
    const word = ['i32.wrap_i64', ['i64.trunc_sat_f64_s', x]]
    return conversion === 'select'
      ? ['select', ['i32.const', 0], word, ['f64.eq', x, ['f64.const', 'inf']]] : word
  }
  let exact = ['i32x4.splat', convert(0)]
  for (let i = 1; i < lanes; i++) exact = ['i32x4.replace_lane', i, exact, convert(i)]
  const inWord = ['i32x4.all_true', [`${shape}.lt`, [`${shape}.abs`, ['local.get', vt]], [`${shape}.splat`, [`${laneType}.const`, 2147483648]]]]
  // (where the test holds, the relaxed truncation is the same word, cheaper on x64)
  const trunc = [`i32x4.${vecState.relaxedSimd ? 'relaxed_trunc' : 'trunc_sat'}_${shape}_s${laneType === 'f64' ? '_zero' : ''}`, ['local.get', vt]]
  return ['if', ['result', 'v128'], inWord, ['then', trunc], ['else', exact]]
}

// i8x16.shuffle masks that pack a 4×i32 vector down to the low bytes of each lane
// (truncating-wrap = scalar store{8,16}), tail zero-filled: _I16 keeps the low 2
// bytes of each lane (→ 8 bytes / i64.store), _I8 the low byte (→ 4 bytes / i32.store).
const PACK_I32_TO_I16 = [0, 1, 4, 5, 8, 9, 12, 13, 0, 0, 0, 0, 0, 0, 0, 0]
const PACK_I32_TO_I8 = [0, 4, 8, 12, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]

function narrowStore(addr, val, laneType, sty, ctx, conversion) {
  const tmp = `$__nv${ctx.freshIdRef.next++}`
  ctx.extraLocals.push(['local', tmp, 'v128'])
  const g = ['local.get', tmp]
  const sh = (idx) => ['i8x16.shuffle', ...idx.map(String), g, g]
  const sets = []
  let pre, lane8, store
  if (laneType === 'f64' && sty === 'f32') { pre = ['f32x4.demote_f64x2_zero', val]; lane8 = g; store = 'i64.store' }
  else if ((laneType === 'f64' && (sty === 'i32' || sty === 'i16' || sty === 'i8')) ||
           (laneType === 'f32' && (sty === 'i16' || sty === 'i8'))) {
    const lanes = laneType === 'f64' ? 2 : 4
    // Saturation is valid only when present in the scalar program. Otherwise
    // retain its exact helper or word conversion, then pack the low bytes.
    if (conversion === 'i32.trunc_sat_f64_s' || conversion === 'i32.trunc_sat_f64_u') {
      const sign = conversion.endsWith('_u') ? 'u' : 's'
      pre = [`i32x4.trunc_sat_${laneType}x${lanes}_${sign}${laneType === 'f64' ? '_zero' : ''}`, val]
    } else {
      const vt = `$__nvi${ctx.freshIdRef.next++}`
      ctx.extraLocals.push(['local', vt, 'v128'])
      sets.push(['local.set', vt, val])
      pre = laneWords(vt, laneType, conversion)
    }
    lane8 = sty === 'i32' ? g : sh(sty === 'i16' ? PACK_I32_TO_I16 : PACK_I32_TO_I8)
    const bytes = lanes * (sty === 'i32' ? 4 : sty === 'i16' ? 2 : 1)
    store = bytes === 8 ? 'i64.store' : bytes === 4 ? 'i32.store' : 'i32.store16'
  }
  else return null
  // 8-byte stores extract an i64 lane; the 4-byte i8 pack extracts an i32 lane.
  const packed = store === 'i64.store' ? ['i64x2.extract_lane', 0, lane8] : ['i32x4.extract_lane', 0, lane8]
  return ['block', ...sets, ['local.set', tmp, pre], [store, addr, packed]]
}
