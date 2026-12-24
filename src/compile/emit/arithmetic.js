/**
 * peelI32, tryI32Arith, widensUnsigned, stripCanon, emitNeg, foldConst plus the +, -, u+, u-, *, / and % emitter properties.
 *
 * @module compile/emit/arithmetic
 */

import { ctx, inc, LAYOUT } from '../../ctx.js'
import { asF64, asI32, block64, coerceAtomsToNum, coerceNullishToNum, deferBigintBox, emitNum, f64rem, isGlobal, isLit, isPureIR, litVal, missToNaN, numberCarrierIR, readI64, storedElement, temp, tempI32, tempI64, toNumF64, toStrI64, typed, withTemp } from '../../ir.js'
import { MUTATE_OPS, some, isReassigned, walkAst, literalNumber, ACCESSOR_GET } from '../../ast.js'
import { censusMaybeUndefined, censusMaybeUndefinedKind, isPresentNumber, numericDenied, valTypeOf, stringMayMiss } from '../../kind.js'
import { VAL, mayBeUndefined, repOf } from '../../reps.js'
import { STRINGISH_KINDS, CONVERTING_KINDS } from '../../kind-traits.js'
import { intExprRange, negRangeFitsI32, forCounterRange, cancelledIntExpr, constNumExpr, intLiteralValue } from '../../static.js'
import { NUMBER as NUMBER_NUMS, nrBinary, nrPoint, nrReals } from '../../summary/num-range.js'
import { K, core, hasTag, tagsOf, tagOf, paramOf, UNKNOWN, typedAux, bitOf, TAGS, NULL_BITS } from '../../summary/kind.js'
import { ctorFromElemAux } from '../../../layout.js'
import { exprType, wholeKey } from '../../type.js'
import { scanBindingUses, BINDING_USE_INIT } from '../analyze-scans.js'
import { TO_PRIMITIVE_METHODS } from '../../member-uses.js'
import { representationProgramHasBigint } from '../representation-plan.js'
// whether an expression is at least one in magnitude: a literal, or a name or expression the range solver holds off (-1, 1)
const atLeastOne = (e) => {
  if (Array.isArray(e) && e[0] == null) return typeof e[1] === 'number' && Math.abs(e[1]) >= 1
  if (typeof e === 'number') return Math.abs(e) >= 1
  const body = ctx.func.body
  const r = intExprRange(e) ?? (typeof e === 'string' && Array.isArray(body) ? counterRanges(body).get(e) : null)
  return !!r && (r[0] >= 1 || r[1] <= -1)
}
// An element of an integer typed array stays within its element type (a read
// past the end is NaN, which no magnitude test needs to catch).
const INT_ELEM_MAGNITUDE = { Int8Array: 128, Uint8Array: 255, Uint8ClampedArray: 255, Int16Array: 32768, Uint16Array: 65535, Int32Array: 2 ** 31, Uint32Array: 2 ** 32 - 1 }
const typedElemMagnitude = (recv) => {
  const k = ctx.summary?.at(ctx.func.current)?.kindOfExpr(recv)
  if (k == null || tagOf(k) !== K.TYPED) return null
  const ctor = ctorFromElemAux(typedAux(k))
  return typeof ctor === 'string' ? INT_ELEM_MAGNITUDE[ctor.split('.')[1]] ?? null : null
}
// The values a body assigns `name`: each declaration's initializer and each plain
// assignment's value, or null where another write (`+=`, `++`, a destructuring) moves it.
const plainWrites = (body, name) => {
  const out = []
  let other = false
  walkAst(body, { enter: (n) => {
    if (other) return false
    if ((n[0] === 'let' || n[0] === 'const' || n[0] === 'var')) {
      for (let i = 1; i < n.length; i++) {
        const d = n[i]
        if (d === name) out.push(undefined)
        else if (Array.isArray(d) && d[0] === '=' && d[1] === name) out.push(d[2])
      }
      return
    }
    if (n[0] === '=' && n[1] === name) { out.push(n[2]); return }
    if (MUTATE_OPS.has(n[0]) && n[1] === name) other = true
  } })
  return other ? null : out
}
// the magnitude an expression of int32 words and literals stays below, by their widths alone
const i32Magnitude = (e, depth = 0) => {
  if (typeof e === 'number') return Math.abs(e)
  if (typeof e === 'string') {
    const body = ctx.func.body
    if (!Array.isArray(body)) return null
    // a hull the range solver holds (a counter under its bound, a stamped declaration)
    const r = intExprRange(e) ?? counterRanges(body).get(e)
    if (r) return Math.max(-r[0], r[1])
    // an int32 word (a name whose every number is one has its range above, the proof's)
    if (ctx.func.locals?.get(e) === 'i32') return 2 ** 31
    // a name only its declaration writes, from such an expression (`srcIdx = upIdx - k`), is bounded as it is;
    // one every write of which is a plain assignment of such an expression by the largest of them
    if (depth >= 4) return null
    if (isReassigned(body, e)) {
      const writes = plainWrites(body, e)
      if (writes === null || !writes.length) return null
      let m = 0
      // (a declaration without a value holds undefined, NaN to arithmetic: no magnitude to bound)
      for (const w of writes) { if (w === undefined) continue; const x = i32Magnitude(w, depth + 1); if (x == null) return null; if (x > m) m = x }
      return m
    }
    const init = scanBindingUses(body).get(e)?.[BINDING_USE_INIT]
    return init != null ? i32Magnitude(init, depth + 1) : null
  }
  if (!Array.isArray(e)) return null
  if (e[0] == null) return typeof e[1] === 'number' ? Math.abs(e[1]) : null
  if ((e[0] === '+' || e[0] === '-' || e[0] === '*') && e.length === 3) { const x = i32Magnitude(e[1], depth), y = i32Magnitude(e[2], depth); return x == null || y == null ? null : e[0] === '*' ? x * y : x + y }
  if (e[0] === 'u-' && e.length === 2) return i32Magnitude(e[1], depth)
  // a quotient stays below its dividend's magnitude where the divisor is at least one in magnitude
  // (`len / d` with `d` 1e-20 is 1e23: a bound read off the dividend alone would let its
  // rounding take a word's remainder)
  if (e[0] === '/' && e.length === 3) return atLeastOne(e[2]) ? i32Magnitude(e[1], depth) : null
  // a rounding moves a value by less than one; a length is below 2^32
  if (e[0] === '()' && e.length === 3 && typeof e[1] === 'string' && /^math\.(floor|ceil|round|trunc)$/.test(e[1])) { const x = i32Magnitude(e[2], depth); return x == null ? null : x + 1 }
  if (e[0] === '.' && e.length === 3 && e[2] === 'length') return 2 ** 32
  if (e[0] === '[]' && e.length === 3) return typedElemMagnitude(e[1])
  // a remainder by a nonzero constant stays below it and its dividend (or is NaN, where its dividend is not finite)
  if (e[0] === '%' && e.length === 3) {
    const k = constNumExpr(e[2], intLiteralValue), x = i32Magnitude(e[1], depth)
    if (!k || !Number.isFinite(k)) return null
    const r = nrBinary('%', x == null ? NUMBER_NUMS : nrReals(-x, x), nrPoint(k))
    return Math.max(-r.lo, r.hi)
  }
  return null
}
// a body → the hull of each `for` counter under its bound (static.js forCounterRange), where the bound hulls
const counterHulls = new WeakMap()
// the hull a bound of known magnitude keeps a counter below (plus the step that ends the loop)
const boundBelow = (e) => { const m = i32Magnitude(e); return m == null || !Number.isFinite(m) ? null : [-m, m + 1] }
const counterRanges = (body) => {
  let m = counterHulls.get(body)
  if (m) return m
  counterHulls.set(body, m = new Map())
  // the declaration of `name` among the statements before index `at` of `list`, with no loop, arm or write of it between
  const hoistedInit = (list, at, name) => {
    if (!Array.isArray(list)) return null
    for (let k = at - 1; k >= 1; k--) {
      const prev = list[k]
      if (!Array.isArray(prev) || prev[0] === 'for' || prev[0] === 'while' || prev[0] === 'do' || prev[0] === 'if' || prev[0] === '{}') return null
      if (prev[0] === 'let' && prev.length === 2 && Array.isArray(prev[1]) && prev[1][0] === '=' && prev[1][1] === name) return prev
      if (isReassigned(prev, name)) return null
    }
    return null
  }
  walkAst(body, { enter: (n, parent, index) => {
    if (n[0] === '=>') return false
    // A while over a counter declared before it and stepped up inside by literals
    // (the unroller's `let k = 0; while (k < n - 1) { …; k += 2 }`): from its start
    // to the bound plus the largest step, where the bound hulls.
    if (n[0] === 'while' && n.length === 3 && Array.isArray(n[1]) && (n[1][0] === '<' || n[1][0] === '<=') && typeof n[1][1] === 'string') {
      const name = n[1][1], init = hoistedInit(parent, index, name), bound = intExprRange(n[1][2]) ?? boundBelow(n[1][2])
      const startNode = init?.[1][2], start = typeof startNode === 'number' ? (Number.isInteger(startNode) ? startNode : null) : Array.isArray(startNode) && startNode[0] == null && Number.isInteger(startNode[1]) ? startNode[1] : null
      if (start == null || !bound || !Number.isFinite(bound[1])) return
      let step = 0, ok = true
      walkAst(n[2], { enter: (w) => {
        if (w[0] === '=>') { if (isReassigned(w, name)) ok = false; return false }
        if (!MUTATE_OPS.has(w[0]) || w[1] !== name) return
        // `++k`, `k += c` (a Number's steps, src/normalize.js), a word copy's `k = (k + c) | 0`: a step up by a literal
        const lit = (e) => typeof e === 'number' ? (Number.isInteger(e) && e > 0 ? e : null) : Array.isArray(e) && e[0] == null && Number.isInteger(e[1]) && e[1] > 0 ? e[1] : null
        const rhs = w[0] === '=' && Array.isArray(w[2]) && w[2][0] === '|' && w[2].length === 3 && Array.isArray(w[2][2]) && w[2][2][0] == null && w[2][2][1] === 0 ? w[2][1] : null
        const k = w[0] === '++' ? 1 : w[0] === '+=' ? lit(w[2]) : Array.isArray(rhs) && rhs[0] === '+' && rhs.length === 3 && rhs[1] === name ? lit(rhs[2]) : null
        if (k == null) ok = false; else step = Math.max(step, k)
      } })
      if (ok && step > 0) m.set(name, [start, Math.max(start, bound[1] + step)])
      return
    }
    if (n[0] !== 'for' || n.length !== 5) return
    // (a counter declared by the statement before its loop, the plan's hoisted head: `let k = 0; for (; k < n; k++)`)
    let init = n[1]
    if (init == null && typeof n[2]?.[1] === 'string') init = hoistedInit(parent, index, n[2][1])
    if (!Array.isArray(init) || init[0] !== 'let') return
    for (let i = 1; i < init.length; i++) {
      const d = init[i]
      if (!Array.isArray(d) || d[0] !== '=' || typeof d[1] !== 'string' || isReassigned(n[4], d[1])) continue
      const r = forCounterRange(init, n[2], n[3], d[1], undefined, n[4])
      if (r) { m.set(d[1], [r[0], r[1]]); continue }
      // (a bound of no hull but a known magnitude, `i < len` under `len = samples.length`: the counter stays below it, stepped up by one)
      const startNode = d[2], start = Array.isArray(startNode) && startNode[0] == null && Number.isInteger(startNode[1]) ? startNode[1] : typeof startNode === 'number' && Number.isInteger(startNode) ? startNode : null
      const below = Array.isArray(n[2]) && (n[2][0] === '<' || n[2][0] === '<=') && n[2][1] === d[1] ? boundBelow(n[2][2]) : null
      const unit = Array.isArray(n[3]) && n[3][0] === '++' && n[3][1] === d[1]
      if (start != null && below && unit) m.set(d[1], [start, Math.max(start, below[1])])
    }
  } })
  return m
}
import { storedValue } from '../../bridge.js'
import {
  bigIntDivIR, bigIntDomainsCanMix, bigIntJointDispatch, bigIntOperand, bigIntUnary, bigintMixReject, bigintResult, computedBoxOf, hasBigintDomain,
} from './bigint.js'
import { emit, emitBoolStr, tryConcatChain } from './dispatch.js'
import {
  addBoundedFaithful, addFitsI32, addLiteralFitsI32, addRangeFitsI32, mulBoundedFaithful, mulFitsI32, mulRangeFitsI32, subLiteralFitsI32, subRangeFitsI32,
} from './i32-bounds.js'
import { belowDivisorRem, foldOperandPure, isI32Num, isNumArm, isSideEffectFree, sumOfNames } from './shared.js'


// Peel an emitted operand back to its raw i32 value when it carries one: a value already
// typed i32 (integer literals included — they emit as i32.const), or an integer read wrapped
// in f64.convert_i32_s/u (typed-array / i32-global reads default to the f64 rep). Else null.
const peelI32 = (v) =>
  isI32Num(v) ? v
    : (Array.isArray(v) && (v[0] === 'f64.convert_i32_s' || v[0] === 'f64.convert_i32_u'))
      ? (Array.isArray(v[1]) ? typed(v[1], 'i32') : v[1])
      : null
// The i32 whose signed reading is the value: no uint32 word, flagged or behind its widening.
const signedWord = (v) => v.unsigned || Array.isArray(v) && v[0] === 'f64.convert_i32_u' ? null : peelI32(v)

// A source-inlined uint32 result may retain f64 storage. Its settled all-writes
// fact still proves an exact unsigned word, provided the read is present.
const unsignedWord = (a, v) =>
  isI32Num(v) && v.unsigned ? v
    : v[0] === 'f64.convert_i32_u' ? typed(v[1], 'i32')
      : typeof a === 'string' && repOf(a)?.unsigned && isPresentNumber(ctx, a)
        ? typed(['i32.trunc_sat_f64_u', toNumF64(a, v)], 'i32') : null

// Native wrapping i32 arithmetic for `+`/`-`/`*` whose result is consumed as i32. Peels the
// f64.convert_i32_s/u that integer reads (`DX[i]`, a global Int32Array) wrap their load in, so
// `ax = ax + DX[i]` (ax and DX[i] both i32) lowers to one i32.add instead of the
// convert → f64.add → trunc_sat round-trip that doubled hot integer loops (ulam's spiral walk,
// ring-buffer indexing). Bit-identical for an i32 result: ToInt32(exact) ≡ two's-complement wrap.
// Gated on exprType(whole expr)==='i32' so an f64-consumed sum — or an unsigned-wide (uint32)
// operand, which exprType already reports as f64 — still widens. Returns null when inapplicable.
// Widening contract: this is the DECIDE side of the numeric widening invariant —
// the mirror (exprType's i32/f64 prediction) and the full rule set live in
// src/type.js's header. Edit either side only with the other open.
const tryI32Arith = (wasmOp, astOp, a, b, va, vb) => {
  const pa = peelI32(va); if (pa == null) return null
  const pb = peelI32(vb); if (pb == null) return null
  if (exprType([astOp, a, b], ctx.func.locals, undefined, true) !== 'i32') return null
  return typed([wasmOp, pa, pb], 'i32')
}

// An operand whose uint32 value can be *observed as a JS number* — a `>>>`
// result, an `unsignedResult` call, or an unsigned i32.const. Its magnitude can
// exceed signed-i32 range, so wrapping i32 arithmetic would corrupt it; widen to
// f64 instead. A `.wrapSafe` operand is also unsigned but is a `narrowUint32`
// accumulator read proven to be re-truncated by a `>>>` (ToUint32) sink at every
// use — wrapping is exactly its intended semantics, so it stays on the i32 path.
const widensUnsigned = (v) => v.unsigned && !v.wrapSafe

// Strip a redundant NaN-canon wrapper (math.js `canon`) from an operand that
// feeds a NaN-propagating f64 op. `f64.sqrt`/`min`/`max` mint a sign-nondeterministic
// NaN that math.js canon-izes so it can't be bit-confused with a NaN-boxed pointer in
// `===`/`typeof`. But when the result flows straight into `f64.add`/`sub`/`mul`/`div`,
// the consumer propagates that NaN identically and is itself canon-ized if IT escapes —
// so the inner per-op canon (local.set + select + f64.ne, ~3 ops) is dead on the
// critical path. This is THE gap that put sqrt-heavy kernels ~23% behind V8
// (julia/raymarcher/boids); stripping it makes them match native JS.
export const stripCanon = (v) => {
  if (!v) return v
  if (v.canonOf != null) return typed(v.canonOf, 'f64')
  // A NaN-canon nested in the VALUE arm of a `select` / `(if result f64)` is equally
  // dead: the consumer that called stripCanon (f64.add/sub/mul/div, or a math call)
  // propagates the NaN identically and the outermost escape re-canon-izes. Recurse into
  // the arms so `(cond ? x : -x) + v` (the Perlin-gradient sign-select, and every other
  // conditional negation) drops the per-neg select+f64.ne, same as a bare `x + -y`.
  if (Array.isArray(v)) {
    if (v[0] === 'select' && v.length === 4) {
      const a = stripCanon(v[1]), b = stripCanon(v[2])
      if (a !== v[1] || b !== v[2]) return typed(['select', a, b, v[3]], 'f64')
    } else if (v[0] === 'if' && Array.isArray(v[1]) && v[1][0] === 'result' && v[1][1] === 'f64'
               && Array.isArray(v[3]) && v[3][0] === 'then' && v[3].length === 2
               && Array.isArray(v[4]) && v[4][0] === 'else' && v[4].length === 2) {
      const t = stripCanon(v[3][1]), e = stripCanon(v[4][1])
      if (t !== v[3][1] || e !== v[4][1]) return typed(['if', v[1], v[2], ['then', t], ['else', e]], 'f64')
    } else if (v[0] === 'local.get' && typeof v[1] === 'string') {
      // hoistNestedCalls' temp (see isHoistTemp above) severs the structural link a
      // direct inline expression would keep: `const __tmp = sinTau(ph)` stores the
      // FULL (possibly canon-guarded) return value, and the use site sees only a
      // fresh `local.get $__tmp` with no `.canonOf` of its own. Since the temp is
      // single-def/single-use by construction, its ONE reader gets to decide whether
      // the guard is dead — recurse into the recorded def and, if anything strips,
      // mutate that def NODE IN PLACE (same array object the earlier `local.set`
      // already references) so the guard is gone at its one definition, not recomputed
      // here. The read itself stays a bare `local.get` either way.
      const def = ctx.func.hoistTempDefs?.get(v[1].slice(1))
      if (def) {
        const stripped = stripCanon(def)
        if (stripped !== def) {
          for (let i = 0; i < stripped.length; i++) def[i] = stripped[i]
          def.length = stripped.length
          def.type = stripped.type
        }
      }
    }
  }
  return v
}

/** Emit unary negation: constant-fold, or i32 sub from 0 / f64.neg. */
const emitNeg = (a, self) => {
  // BigInt operands (literal or otherwise) always carry VAL.BIGINT statically —
  // a bigint LITERAL is the self-describing `['bigint', decimalStr]` node
  // (kind.js VT.bigint), never a raw `[null, number]` node (audit P0-2: the
  // parser tags bigint literals structurally, off the source `n` suffix, so
  // there's no longer a bit-pattern to conflate with a genuine subnormal
  // NUMBER literal here — see parse.js). No magnitude heuristic needed for
  // literals; the runtime magnitude heuristic (emit.js TYPEOF.bigint) remains
  // for genuinely dynamic/unknown-kind values, a separate, real carrier limit.
  // Use the full summary kind as well as legacy value-type evidence so a
  // present-or-undefined BigInt producer still takes the branch-aware path.
  if (hasBigintDomain(a))
    return bigIntUnary(a, i64v => ['i64.sub', ['i64.const', 0], i64v], v => ['f64.neg', v], computedBoxOf(self))
  const v = emit(a)
  // `.unsigned` carries its uint32 value as a signed i32 bit pattern (litVal/i32.sub
  // both read that raw pattern), so negating either fast path directly negates the
  // WRONG number for any magnitude ≥ 2^31 (e.g. `-h` on a `(…) >>> 0` accumulator
  // holding 3000000000 gave 1294967296, not -3000000000). A literal still folds —
  // just via its true unsigned value; a runtime i32 widens through the f64 path
  // below, whose `toNumF64` → `asF64` already convert_i32_u's an `.unsigned` operand.
  if (isLit(v)) return emitNum(-(v.unsigned ? litVal(v) >>> 0 : litVal(v)))
  if (isI32Num(v)) {
    if (!v.unsigned && negRangeFitsI32(a)) return typed(['i32.sub', ['i32.const', 0], v], 'i32')
    // Integer carriers are finite: widening preserves -0 and I32_MIN's
    // positive counterpart without a NaN-canonicalization guard.
    return typed(['f64.neg', asF64(v)], 'f64')
  }
  // f64.neg flips the sign bit, so negating a NaN yields 0xFFF8.. — a non-canonical
  // number-NaN that overlaps the NaN-boxed value space (jz reserves 0x7FF8.. as THE
  // number-NaN). `__is_truthy`/`__eq` compare against that exact pattern, so a sign-
  // flipped NaN reads as a tagged value (truthy / not-NaN). Fold any NaN result back
  // to canonical — the same invariant math.sqrt/min/max keep via `canon` (module/math.js).
  const t = temp('ng')
  const raw = ['f64.neg', toNumF64(a, v)]
  const ir = typed(['block', ['result', 'f64'],
    ['local.set', `$${t}`, raw],
    ['select', ['f64.const', 'nan'], ['local.get', `$${t}`],
      ['f64.ne', ['local.get', `$${t}`], ['local.get', `$${t}`]]]], 'f64')
  // Tag the un-canon'd `f64.neg` so a NaN-propagating consumer (f64.add/sub/mul/div, which
  // canon-ize on their OWN escape) strips this redundant inner canon — same contract as the
  // sqrt/min/max canons in math.js. A bare `x * -y` / `a - -b` then drops the per-neg
  // select + f64.ne instead of carrying it into the multiply/add.
  ir.canonOf = raw
  return ir
}

/** Try constant-folding binary arith: returns emitNum(result) or null. */
// `.unsigned` literals carry a uint32 value whose i32 `litVal` is its *signed* bit
// pattern (e.g. `-1` for 4294967295), so folding them through `fn` numerically would
// be wrong. Bail to the runtime path — the arithmetic handlers widen unsigned operands
// to f64 (convert_i32_u), reproducing the JS-spec result.
const foldConst = (va, vb, fn, guard) =>
  isLit(va) && isLit(vb) && !va.unsigned && !vb.unsigned && (!guard || guard(litVal(vb)))
    ? emitNum(fn(litVal(va), litVal(vb))) : null

// Whether an operand of open kind may join a sum as text: the summary lists a string among its kinds, or
// a heap value, whose ToPrimitive is one (`[1] + 2` is '12'). A kind nothing bounds is the host's to
// pass: such a name joins where the numeric demand pass denied it a number.
const mayJoin = (node) => {
  const tags = tagsOf(ctx.summary?.at(ctx.func.current)?.kindOfExpr(node) ?? K.NONE)
  return tags === 0 || tags === TAGS ? numericDenied(node) : (tags & ~(NUMERIC_PRIMITIVE | bitOf(K.BIGINT))) !== 0
}

// Whether an OBJECT operand may reach a user conversion method: its schema slot or class
// method, or its getter, or a dynamic write the program makes somewhere. Only possible when
// the ToPrimitive prelude exists (compile/emit/to-primitive.js).
const objectMayPrimitiveMethod = (node) => {
  if (!ctx.funcs.runtimeRoots.has('__jz_tp_num')) return false
  const k = ctx.summary?.at(ctx.func.current)?.kindOfExpr(node)
  const sid = k != null && tagOf(k) === K.OBJECT ? paramOf(k) : UNKNOWN
  if (sid === UNKNOWN) return true
  const brand = ctx.schema.brandOf?.(sid), methods = brand && ctx.transform.classes?.get(brand)?.methods
  return TO_PRIMITIVE_METHODS.some(name => [name, name + ACCESSOR_GET].some(slot =>
    ctx.schema.list[sid]?.includes(slot) || methods?.has(slot)) || ctx.summary.memberMayBeOwn(name))
}
// (kind-traits.js STRINGISH_KINDS: the heap kinds that join as text)
const stringishOperand = (vt, n) => vt != null && (CONVERTING_KINDS.has(vt) ? !objectMayPrimitiveMethod(n) : STRINGISH_KINDS.has(vt))
const dynamicObjectOperand = (vt, n) => CONVERTING_KINDS.has(vt) && objectMayPrimitiveMethod(n)

// Whether `node` may evaluate to a missing value: a binding the summary lets be
// absent or nullish, or an expression whose kind carries either.
const mayBeMissing = (node) => {
  if (typeof node === 'string') return !!ctx.func.maybeNullish?.has(node) || mayBeUndefined(node)
  const k = ctx.summary?.at(ctx.func.current)?.kindOfExpr(node)
  return k != null && (hasTag(k, K.ABSENT) || hasTag(k, K.NULLISH))
}

// Whether the summary holds `node` to a number or a missing value: a field a
// literal declared undefined and every store made a number, an element past
// the end of a number array, a Map's read of its Number values. Any other
// call's result keeps the generic sum: its kind is the callee's, which a
// closure table's call sites pin as open (test/closures.js, the fail-open
// pins of the parameter lattice).
const NUMBER_OR_ABSENT = bitOf(K.NUMBER) | bitOf(K.ABSENT)
// A Map's own read (`m.get(k)` of a proven Map no own `get` shadows) is no
// callee's: its kind is the summary's of the Map's values, or missing.
const mapRead = (node) => {
  if (node[0] !== '()' || !Array.isArray(node[1]) || node[1][0] !== '.' || node[1][2] !== 'get') return false
  let t
  try { t = tagOf(core(ctx.summary.at(ctx.func.current).kindOfExpr(node[1][1]))) } catch { return false }
  return t === K.MAP && !ctx.summary.memberMayBeOwnOn('get', VAL.MAP)
}
const opaqueCall = (node) => Array.isArray(node) && node[0] === '()' && !mapRead(node)
// A fused read-modify-write's old value (compile/slot-update.js) stands for the
// read it replaced, in an operand of its own (`(m.get(k) || 0) + 1`) too.
const readOf = (node) => {
  const reads = ctx.func.slotReads
  if (!reads) return node
  if (typeof node === 'string') return reads.get(node) ?? node
  if (!Array.isArray(node) || node[0] == null || node[0] === 'str') return node
  let changed = false
  const out = node.map((c, i) => { if (i === 0) return c; const r = readOf(c); if (r !== c) changed = true; return r })
  return changed ? out : node
}
// (a value held to the missing ones alone is of the same two shapes: a field no store reaches
// at one construction site reads undefined there, where the class's other objects hold numbers)
export const numberOrMissing = (node) => {
  node = readOf(node)
  if (opaqueCall(node)) return false
  const k = ctx.summary?.at(ctx.func.current)?.kindOfExpr(node)
  return k != null && (tagOf(core(k)) === K.NUMBER || (k & TAGS) !== 0 && (k & TAGS & ~NULL_BITS) === 0)
}

// Whether the summary holds `node` to numbers, booleans and missing values:
// a primitive whose ToNumber needs no ToPrimitive and that no `+` can
// concatenate (`l = is(c)` of a predicate answering `true` or a length). A
// call's result keeps the generic sum, as `numberOrMissing` reads it.
const NUMERIC_PRIMITIVE = bitOf(K.NUMBER) | bitOf(K.BOOL) | NULL_BITS
const numericPrimitive = (node) => {
  node = readOf(node)
  if (opaqueCall(node)) return false
  const k = ctx.summary?.at(ctx.func.current)?.kindOfExpr(node)
  return k != null && (k & TAGS & ~NULL_BITS) !== 0 && (k & TAGS & ~NUMERIC_PRIMITIVE) === 0
}
// Whether the summary holds `node` to strings, numbers, booleans and missing
// values: no object whose ToPrimitive runs and no BigInt, so beside a Number
// what is no string adds as its number (true 1, false and null 0, undefined NaN).
const STRING_OR_NUMERIC_PRIMITIVE = NUMERIC_PRIMITIVE | bitOf(K.STRING)
const stringOrNumericPrimitive = (node) => {
  node = readOf(node)
  if (opaqueCall(node)) return false
  const k = ctx.summary?.at(ctx.func.current)?.kindOfExpr(node)
  return k != null && (k & TAGS & ~NULL_BITS) !== 0 && (k & TAGS & ~STRING_OR_NUMERIC_PRIMITIVE) === 0
}


// A side of known kind beside one of open kind enters the runtime's `+` as it is, a Number with its
// NaN normalized: the concatenation and the helper read a box off the bits, and the sum, a value
// of open kind, is stored as it comes (kind/payload.js).
const knownSide = (vt, n) => asF64(vt === VAL.NUMBER ? numberCarrierIR(n, emit(n)) : emit(n))

// Unknown addition shares one coercion path. The numeric guard keeps ordinary
// numbers inline; the helper owns ToPrimitive, string precedence and BigInts.
// Its sum is a value of any kind, a box where it is a BigInt (`v + 1n`, `v` of
// open kind): marked so, a reader of its bits unboxes (ir/bigint.js readI64).
const genericAdd = (a, b, slowOnly = false) => {
  ctx.module.include('string')
  inc('__add_slow')
  const va = storedValue(a), vb = storedValue(b)
  const slow = (x, y) => ['call', '$__add_slow', ['i64.reinterpret_f64', x], ['i64.reinterpret_f64', y]]
  const boxed = (sum) => representationProgramHasBigint(ctx) ? deferBigintBox(sum, () => sum) : sum
  if (slowOnly) return boxed(typed(slow(va, vb), 'f64'))
  const x = temp('add'), y = temp('add')
  const readX = () => ['local.get', `$${x}`], readY = () => ['local.get', `$${y}`]
  return boxed(block64(['local.set', `$${x}`, va], ['local.set', `$${y}`, vb],
    ['if', ['result', 'f64'], ['i32.and', ['f64.eq', readX(), readX()], ['f64.eq', readY(), readY()]],
      ['then', ['f64.add', readX(), readY()]], ['else', slow(readX(), readY())]]))
}

export const arithmeticOps = {
  // === Arithmetic (type-preserving) ===

  '+': (a, b, self) => {
    // A self-accumulation `a = a + …` over a plain binding is an append of the binding's build
    // (module/string.js `__sb_append`). Read it for THIS concat, then clear: a nested
    // operand is no accumulation target and takes the fresh copy.
    const selfAccum = typeof a === 'string' && a === ctx.func._selfAccumConcat
    ctx.func._selfAccumConcat = null
    // String concat-CHAIN fusion: `i + ',' + name + ',' + v + '\n'` is
    // left-associated pairwise `+`, and pairwise lowering re-copies the whole
    // growing prefix at every step (triangular bytes moved, one fresh heap
    // buffer per `+`). Flatten the chain and emit ONE measure→alloc→copy pass
    // instead. Fusion crosses a nested `+` only when a side is statically
    // string-ish (so a numeric `1 + 2 + s` keeps its numeric ADD as a single
    // leaf); ToString order stays left-to-right (leaves evaluate in order).
    // A self-accumulating head (`line = line + a + b`) keeps leaf 0 pairwise
    // so the build's append survives — only the tail fuses.
    {
      const fused = tryConcatChain(a, b, selfAccum)
      if (fused) return fused
    }
    // String concatenation: pure string operands skip generic ToString coercion.
    // Number/nullish joins cannot concatenate. The numeric path still applies
    // ToNumber, preserving null as zero and a missing value as NaN.
    const kindA = valTypeOf(a) ?? (censusMaybeUndefinedKind(a) === VAL.NUMBER ? VAL.NUMBER : null)
    const kindB = valTypeOf(b) ?? (censusMaybeUndefinedKind(b) === VAL.NUMBER ? VAL.NUMBER : null)
    // A string that may be missing decides the sum only beside a string that
    // is there (a concatenation either way): beside anything else the missing
    // value adds as NaN, so its kind is open and the run decides.
    const missA = kindA === VAL.STRING && stringMayMiss(a), missB = kindB === VAL.STRING && stringMayMiss(b)
    const vtA = missA && !(kindB === VAL.STRING && !missB) ? null : kindA
    const vtB = missB && !(kindA === VAL.STRING && !missA) ? null : kindB
    // So does an array, or an object, that may be missing: beside no value that joins as text
    // and is there the sum is the runtime's (`rows[i] + 1` past the end is NaN).
    const heapA = kindA === VAL.OBJECT || STRINGISH_KINDS.has(kindA), heapB = kindB === VAL.OBJECT || STRINGISH_KINDS.has(kindB)
    if (heapA || heapB) {
      const textA = heapA ? !stringMayMiss(a) : kindA === VAL.STRING && !missA, textB = heapB ? !stringMayMiss(b) : kindB === VAL.STRING && !missB
      if (!textA && !textB) return genericAdd(a, b, true)
    }
    // mayBeUndefined join (Slice 3, .work/archive/todo.md §deletion-sweep
    // §4 — the "NEWLY added" `+` STRING-concat gap): a STRING claim whose only
    // proof is a maybeUndefined-flagged dict/Map census read (or a bare name
    // that copies one through) is "every value ever WRITTEN was a string", not
    // "this key exists" — the actual runtime value can be real `undefined`,
    // whose ToString is `"undefined"`, not raw string bits. concatRaw below
    // reinterprets its operands' bits AS string pointers with zero coercion —
    // sound only when both sides are GENUINELY strings. Gated out of both the
    // raw-concat fast path (no censusMaybeUndefined guard at all before this
    // fix) and coercionFree's STRING arm just below (which otherwise treated
    // the same unproven claim as "already a string, skip ToString") so a
    // flagged operand always falls through to the explicit `strI64`/toStrI64
    // coercion — that function's OWN existing censusMaybeUndefined guard
    // already stringifies the sentinel correctly ("undefined", not garbage).
    // An element or a character read where the index may pass the end is a
    // string only when it is there: past it the read is undefined, which adds
    // as NaN and concatenates as "undefined" (stringMayMiss).
    const stringSafe = (vt, n) => vt === VAL.STRING && !censusMaybeUndefined(n) && !stringMayMiss(n)
    if (stringSafe(vtA, a) && stringSafe(vtB, b)) {
      // Fused append-unit: `buf += s[i]` skips 1-char SSO construction + generic concat dispatch
      // when rhs is a string-index: the code unit flows from __char_at into the build's buffer.
      // (a local's build: a module's binding takes the append that reads it again)
      if (selfAccum && !isGlobal(a) && Array.isArray(b) && b[0] === '[]' && ctx.core.stdlib['__sb_append_unit'] && ctx.core.stdlib['__char_at']) {
        if (valTypeOf(b[1]) === VAL.STRING) {
          inc('__char_at')
          return typed(ctx.abi.string.ops.appendUnit(asF64(emit(a)),
            ctx.abi.string.ops.charCodeAt(asF64(emit(b[1])), asI32(emit(b[2])), ctx), ctx), 'f64')
        }
      }
      // A side statically longer than the SSO capacity (a literal, a module
      // const) makes the result heap-only: the twin without SSO arms serves.
      const staticLen = (n) => Array.isArray(n) && n[0] === 'str' && typeof n[1] === 'string' ? n[1].length
        : typeof n === 'string' ? ctx.scope.constStrs?.get(n)?.length ?? -1 : -1
      if (selfAccum) return typed(ctx.abi.string.ops.append(asF64(emit(a)), asF64(emit(b)), ctx, staticLen(b) > LAYOUT.MAX_SSO), 'f64')
      const long = staticLen(a) > LAYOUT.MAX_SSO || staticLen(b) > LAYOUT.MAX_SSO
      return typed(ctx.abi.string.ops.concatRaw(asF64(emit(a)), asF64(emit(b)), ctx, long), 'f64')
    }
    // Either conversion method can yield a number. Even beside a string, `+`
    // uses the default hint, so an unknown object must not reach ToString first.
    const dynamicObject = dynamicObjectOperand(vtA, a) || dynamicObjectOperand(vtB, b)
    if (dynamicObject || ctx.funcs.runtimeRoots.has('__jz_tp_num') && (vtA == null || vtB == null)) {
      return genericAdd(a, b, dynamicObject || vtA === VAL.STRING || vtB === VAL.STRING)
    }
    if (vtA === VAL.STRING || vtB === VAL.STRING || stringishOperand(vtA, a) || stringishOperand(vtB, b)) {
      if (vtA !== VAL.STRING && vtB !== VAL.STRING) ctx.module.include('string')
      // A heap operand coerces via ToPrimitive(string) at compile time: an
      // array joins, an object renders through its user toString or the
      // inherited tag, a Date its time.
      // A BOOL operand renders "true"/"false" rather than its 0/1 carrier.
      const strOperand = (vt, n) => vt === VAL.OBJECT || STRINGISH_KINDS.has(vt) ? typed(['f64.reinterpret_i64', toStrI64(n, emit(n))], 'f64')
        : vt === VAL.BOOL ? emitBoolStr(n) : knownSide(vt, n)
      // Coercion-free sides are already strings: a known STRING is raw; OBJECT/BOOL
      // were stringified by `strOperand`. An unknown side still needs ToString, but
      // we can apply it *once* (explicit `__to_str` via `strI64`) and join with
      // concatRaw — equivalent to `__str_concat`'s internal `__to_str` on that side,
      // while NOT re-coercing the already-string side. This drops the redundant
      // per-append `__to_str` on the accumulator in `s += part` (s proven STRING):
      //   - both coercion-free  → concatRaw(ea, eb)
      //   - one unknown         → concatRaw(known, __to_str(unknown))
      //   - both unknown        → cat (unchanged; its runtime __to_str covers both)
      // STRING arm reuses stringSafe (defined above) — a mayBeUndefined-flagged
      // STRING claim is NOT coercion-free (see that comment); OBJECT/BOOL are
      // unaffected (strOperand already applies real coercion for those, never
      // a raw-bits passthrough, so no census claim to falsify there).
      const coercionFree = (vt, n) => stringSafe(vt, n) || vt === VAL.OBJECT || vt === VAL.BOOL || STRINGISH_KINDS.has(vt)
      const cfA = coercionFree(vtA, a), cfB = coercionFree(vtB, b)
      const strI64 = (n) => typed(['f64.reinterpret_i64', toStrI64(n, emit(n))], 'f64')
      // (a build's append where the local read is the string itself, no conversion's result)
      const join = selfAccum && stringSafe(vtA, a) ? ctx.abi.string.ops.append : ctx.abi.string.ops.concatRaw
      if (cfA && cfB) return typed(join(strOperand(vtA, a), strOperand(vtB, b), ctx), 'f64')
      if (cfA) return typed(join(strOperand(vtA, a), strI64(b), ctx), 'f64')
      if (cfB) return typed(ctx.abi.string.ops.concatRaw(strI64(a), strOperand(vtB, b), ctx), 'f64')
      return typed(ctx.abi.string.ops.cat(strOperand(vtA, a), strOperand(vtB, b), ctx), 'f64')
    }
    // §14 point 4: joint runtime-domain dispatch (see its own doc comment
    // above bigIntDomain) — `allowUnresolved=false`: a fully unresolved
    // operand here could ALSO be a runtime STRING, which must still reach
    // the STRING-coercion dispatch below, not this BigInt-only check.
    if (bigIntDomainsCanMix(a, b, false)) {
      bigintMixReject('+', a, b)
      return bigIntJointDispatch(a, b,
        (ia, ib) => ['i64.add', ia, ib],
        (fa, fb) => typed(['f64.add', fa, fb], 'f64'), computedBoxOf(self), genericAdd)
    }
    if (hasBigintDomain(a) || hasBigintDomain(b)) {
      bigintMixReject('+', a, b)
      return bigintResult(['i64.add', bigIntOperand(a), bigIntOperand(b)], self)
    }
    // A side the summary holds to a number or a missing value is no string and
    // no object: with the other a number the sum is numeric, the missing value
    // converted (null is 0, undefined NaN) behind the self-compare every real
    // number passes.
    if ((vtA == null || vtB == null) && (vtA === VAL.NUMBER || vtA == null && numberOrMissing(a)) &&
        (vtB === VAL.NUMBER || vtB == null && numberOrMissing(b))) {
      // (a number, or an element no null spells whose cell holds a Number or a hole, storedElement, converts as ToNumber reads it: toNumF64)
      // (a side no null reaches is a Number or undefined: the miss alone converts)
      const side = (vt, n) => {
        const absentOnly = (ctx.summary?.at(ctx.func.current)?.kindOfExpr(readOf(n)) & TAGS) === NUMBER_OR_ABSENT
        if (vt === VAL.NUMBER || absentOnly && storedElement(n)) return toNumF64(n, emit(n))
        if (absentOnly) return missToNaN(asF64(emit(n)))
        const t = temp('add'), get = () => typed(['local.get', `$${t}`], 'f64')
        return typed(['if', ['result', 'f64'], ['f64.eq', ['local.tee', `$${t}`, asF64(emit(n))], get()],
          ['then', get()], ['else', coerceNullishToNum(get())]], 'f64')
      }
      const x = side(vtA, a)
      return typed(['f64.add', x, side(vtB, b)], 'f64')
    }
    // Numbers, booleans and missing values on both sides, one of them mixed:
    // the sum is numeric, each mixed side its own number (true 1, false and
    // null 0, undefined NaN) behind the self-compare every real number passes.
    if ((vtA == null || vtB == null) && (vtA === VAL.NUMBER || vtA == null && numericPrimitive(a)) &&
        (vtB === VAL.NUMBER || vtB == null && numericPrimitive(b))) {
      const side = (vt, n) => {
        if (vt === VAL.NUMBER) return toNumF64(n, emit(n))
        const t = temp('add')
        return typed(['block', ['result', 'f64'], ['local.set', `$${t}`, asF64(emit(n))], coerceAtomsToNum(['local.get', `$${t}`])], 'f64')
      }
      const x = side(vtA, a)
      return typed(['f64.add', x, side(vtB, b)], 'f64')
    }
    // Runtime string dispatch when at least one side could be a string. When one side has
    // a known non-STRING vtype, skip its `__is_str_key` (statically false). Common in
    // chained additions `s + a*b + c.d` — left grows as `+` (=NUMBER), only the new right
    // operand needs the runtime check.
    // A side that may join as text takes the string module, then the runtime dispatch.
    if ((vtA == null && mayJoin(a)) || (vtB == null && mayJoin(b))) ctx.module.include('string')
    if ((vtA == null || vtB == null) && ctx.core.stdlib['__str_concat']) {
      const tA = temp('add'), tB = temp('add')
      inc('__is_str_key')
      // A known BOOL side enters as its atom: concat renders "true", the
      // numeric arm converts it, and neither sees a raw 0/1 carrier.
      const dyn = (vt) => vt == null || vt === VAL.BOOL
      const eA = dyn(vtA) ? storedValue(a) : null
      const eB = dyn(vtB) ? storedValue(b) : null
      const checkA = eA ? ['call', '$__is_str_key', ['i64.reinterpret_f64', ['local.tee', `$${tA}`, eA]]] : null
      const checkB = eB ? ['call', '$__is_str_key', ['i64.reinterpret_f64', ['local.tee', `$${tB}`, eB]]] : null
      // A number literal beside the side tested (`x + 1`, `0.5 + x`) joins the
      // string that side is as its digits, its ToString taken at compile time:
      // the concatenation converts nothing at run time.
      const litA = eA ? null : literalNumber(a), litB = eB ? null : literalNumber(b)
      const operand = (t, lit) => lit != null ? asF64(emit(['str', String(lit)])) : typed(['local.get', `$${t}`], 'f64')
      // (the operands are read into temporaries for the tests: a fresh copy, no build's append)
      if (litA == null && litB == null) inc('__str_concat_fresh')
      const concat = litA != null || litB != null ? ctx.abi.string.ops.concatRaw(operand(tA, litA), operand(tB, litB), ctx)
        : ['call', '$__str_concat_fresh', ['i64.reinterpret_f64', ['local.get', `$${tA}`]], ['i64.reinterpret_f64', ['local.get', `$${tB}`]]]
      // Numeric arm: an UNKNOWN operand may still be a non-string NaN-box (a
      // boolean atom, null, undefined, an object) whose `+` is not its raw
      // bits. The self-compare guards the hot path (every non-NaN f64 IS its
      // own ToNumber, two inline ops); the cold arm is the runtime `+`
      // (__add_slow: ToPrimitive both, concat or add). Skipped when the side
      // is known-vt (raw carrier by design) or IR-shape numeric (isNumArm —
      // keeps floatbeat kernels at their box-free ratchet counts).
      // A numeric shape names the kind of a value that is there: an operand the
      // summary lets be missing keeps the guard, and takes the runtime `+` when it is.
      const numCheck = (t, e, node) => !e || (isNumArm(e, node) && !mayBeMissing(node)) ? null : ['f64.eq', ['local.get', `$${t}`], ['local.get', `$${t}`]]
      const cA = numCheck(tA, eA, a), cB = numCheck(tB, eB, b)
      // A side of known kind enters raw, so the concatenation renders it as it
      // is; the sum takes its number: a Number binding a missing element may
      // have reached adds as NaN, not as the payload of its undefined.
      const numSide = (t, e, node) => e ? ['local.get', `$${t}`] : toNumF64(node, typed(['local.get', `$${t}`], 'f64'))
      const fastAdd = ['f64.add', numSide(tA, eA, a), numSide(tB, eB, b)]
      let add = fastAdd
      if (cA || cB) {
        // Beside a Number, a side no object or BigInt reaches is, where it is
        // no string, a Number or an atom: it adds as its number, with no
        // ToPrimitive (module/core.js __add_atoms).
        const atoms = (vtB === VAL.NUMBER && !eB && stringOrNumericPrimitive(a)) || (vtA === VAL.NUMBER && !eA && stringOrNumericPrimitive(b))
        const slow = atoms ? '__add_atoms' : '__add_slow'
        inc(slow)
        add = ['if', ['result', 'f64'], cA && cB ? ['i32.and', cA, cB] : cA || cB,
          ['then', fastAdd],
          ['else', ['call', '$' + slow, ['i64.reinterpret_f64', ['local.get', `$${tA}`]], ['i64.reinterpret_f64', ['local.get', `$${tB}`]]]]]
      }
      if (checkA && checkB) {
        return typed(['if', ['result', 'f64'], ['i32.or', checkA, checkB], ['then', concat], ['else', add]], 'f64')
      }
      // Exactly one side is checked. Both evaluate in source order (the left
      // may write what the right reads: `bump() + a.v`), the branch on the
      // unknown side last; a known right side that commutes with the left
      // (both without effects; a literal; a local the left does not assign,
      // where a call can reach a global or a captured local) is set first, and
      // the check tees the left.
      if (eA) {
        const commutes = (isSideEffectFree(a) && isSideEffectFree(b)) || (Array.isArray(b) && b[0] == null)
          || (typeof b === 'string' && !isGlobal(b) && !ctx.func.boxed?.has(b) && !some(a, n => MUTATE_OPS.has(n[0]) && n[1] === b))
        if (commutes) return block64(['local.set', `$${tB}`, knownSide(vtB, b)], ['if', ['result', 'f64'], checkA, ['then', concat], ['else', add]])
        return block64(
          ['local.set', `$${tA}`, eA],
          ['local.set', `$${tB}`, knownSide(vtB, b)],
          ['if', ['result', 'f64'], ['call', '$__is_str_key', ['i64.reinterpret_f64', ['local.get', `$${tA}`]]], ['then', concat], ['else', add]])
      }
      return block64(
        ['local.set', `$${tA}`, knownSide(vtA, a)],
        ['if', ['result', 'f64'], checkB, ['then', concat], ['else', add]])
    }
    const va = emit(a), vb = emit(b), _f = foldConst(va, vb, (a, b) => a + b)
    if (_f) return _f
    // Neither side is a string here (string paths handled above), but either may
    // still be null/undefined/pointer — numeric `+` performs ToNumber like `-`/`*`.
    // `x + 0` is x for an integer x alone: a float -0 gives +0 (`0.0 + x*(…)`,
    // the constant term of a Horner sum whose product came out -0).
    if (isLit(vb) && litVal(vb) === 0 && isI32Num(va)) return toNumF64(a, va)
    if (isLit(va) && litVal(va) === 0 && isI32Num(vb)) return toNumF64(b, vb)
    // An `.unsigned` operand is a uint32 (range [0, 2^32)); JS `+` is a float
    // op whose result can exceed i32, so `i32.add` would wrap (4294967295+1→0).
    // Widen to f64 — never wrap — matching spec. Only `>>>0`/`|0`/imul wrap.
    if (isI32Num(va) && isI32Num(vb) && !widensUnsigned(va) && !widensUnsigned(vb)
        && (addFitsI32(va, vb) || addBoundedFaithful(va, vb) || addRangeFitsI32(a, b) || addLiteralFitsI32(a, b)))
      return typed(['i32.add', va, vb], 'i32')
    const i32add = tryI32Arith('i32.add', '+', a, b, va, vb); if (i32add) return i32add
    return typed(['f64.add', stripCanon(toNumF64(a, va)), stripCanon(toNumF64(b, vb))], 'f64')
  },
  '-': (a, b, self) => {
    // §14 point 4: joint runtime-domain dispatch (see bigIntDomain's own doc
    // comment) — binary form only; `b === undefined` here is unary minus
    // (reached through this same table entry, see the plain OR-gate below),
    // a single-operand op with no second domain to mix against.
    // `f1c1256b`'s own pinned KNOWN-FAIL (`let x = BigInt(v); return x - w`,
    // `w` a zero-evidence dynamic param) closes here: `valTypeOfWithLocals`
    // (kind.js) already proves `x` BIGINT for the export-lane decode, but the
    // WASM computation below still took `x`'s proof as license to treat `w`'s
    // raw bits as an i64 carrier unconditionally, with no runtime check that
    // `w` genuinely IS one — `bigIntDomainsCanMix`/`bigIntJointDispatch`
    // (allowUnresolved=true — no STRING ambiguity for `-`, unlike `+`) close
    // that gap the same way as the census-vs-census/census-vs-proven shapes.
    if (b !== undefined && bigIntDomainsCanMix(a, b, true)) {
      bigintMixReject('-', a, b)
      return bigIntJointDispatch(a, b,
        (ia, ib) => ['i64.sub', ia, ib],
        (fa, fb) => typed(['f64.sub', fa, fb], 'f64'), computedBoxOf(self))
    }
    if (hasBigintDomain(a) || hasBigintDomain(b)) {
      bigintMixReject('-', a, b)
      // b===undefined here is UNARY minus (0n - a) reached through this same table
      // entry — a single-operand op, so a maybeUndefined `a` decays to NaN in real
      // JS, never a TypeError (see bigIntOperand's doc comment). Leave its asI64
      // untouched; only the genuinely two-operand form below gets the runtime guard.
      return b === undefined
        ? bigintResult(['i64.sub', ['i64.const', 0], readI64(a, emit(a))], self)
        : bigintResult(['i64.sub', bigIntOperand(a), bigIntOperand(b)], self)
    }
    if (b === undefined) return emitNeg(a, self)
    // (a difference whose names cancel: `2 * q - 2 * (q - 1)`, a lagging copy of a counter's)
    const cancelled = cancelledIntExpr(['-', a, b], x => ctx.func.locals?.get(x) === 'i32' && valTypeOf(x) === VAL.NUMBER && !mayBeUndefined(x))
    if (cancelled != null) return emitNum(cancelled)
    const va = emit(a), vb = emit(b), _f = foldConst(va, vb, (a, b) => a - b)
    if (_f) return _f
    // `x - 0` is x; `x - -0` is x for an integer x alone (a float -0 gives +0, as `+` above)
    if (isLit(vb) && (Object.is(litVal(vb), 0) || litVal(vb) === 0 && isI32Num(va))) return toNumF64(a, va)
    // Unsigned uint32 operand: JS `-` is float (can go negative / exceed i32),
    // so avoid the wrapping i32.sub fast-path. See `+` above.
    if (isI32Num(va) && isI32Num(vb) && !widensUnsigned(va) && !widensUnsigned(vb)
        && (addFitsI32(va, vb) || addBoundedFaithful(va, vb) || subRangeFitsI32(a, b) || subLiteralFitsI32(a, b)))
      return typed(['i32.sub', va, vb], 'i32')
    const i32sub = tryI32Arith('i32.sub', '-', a, b, va, vb); if (i32sub) return i32sub
    return typed(['f64.sub', stripCanon(toNumF64(a, va)), stripCanon(toNumF64(b, vb))], 'f64')
  },
  'u+': a => {
    ctx.module.include('number')
    return toNumF64(a, emit(a))
  },
  'u-': (a, self) => emitNeg(a, self),
  '*': (a, b, self) => {
    // §14 point 4: joint runtime-domain dispatch — see '-'s identical comment above.
    if (bigIntDomainsCanMix(a, b, true)) {
      bigintMixReject('*', a, b)
      return bigIntJointDispatch(a, b,
        (ia, ib) => ['i64.mul', ia, ib],
        (fa, fb) => typed(['f64.mul', fa, fb], 'f64'), computedBoxOf(self))
    }
    if (hasBigintDomain(a) || hasBigintDomain(b)) {
      bigintMixReject('*', a, b)
      return bigintResult(['i64.mul', bigIntOperand(a), bigIntOperand(b)], self)
    }
    const va = emit(a), vb = emit(b), _f = foldConst(va, vb, (a, b) => a * b)
    if (_f) return _f
    if (isLit(vb) && litVal(vb) === 1) return toNumF64(a, va)
    if (isLit(va) && litVal(va) === 1) return toNumF64(b, vb)
    // `.unsigned` operand is a uint32 ([0, 2^32)); its product can exceed i32, so
    // `i32.mul` would wrap ((2^32-1)*2 → -2). Widen to f64 — see `+` above.
    if (isI32Num(va) && isI32Num(vb) && !widensUnsigned(va) && !widensUnsigned(vb)
        && (mulFitsI32(va, vb) || mulBoundedFaithful(va, vb) || mulRangeFitsI32(a, b))) return typed(['i32.mul', va, vb], 'i32')
    // Typed-element reads arrive PRE-converted (`.typed:[]` returns
    // f64.convert_i32_{s,u}(loadN)), so the faithful-product gate above never
    // sees them. Peel the convert to expose the bounded integer source: when
    // |a|·|b| ≤ 2^31−1 and zero sign is preserved, the exact product fits signed i32, so
    // f64.mul(convert(x), convert(y)) == convert_s(i32.mul(x, y)) in every
    // consumer context — one int op instead of two converts + f64.mul, and the
    // i32 product chain is lane-vectorizable. Unsigned converts are safe here
    // for the same reason: a magnitude-bounded (< 2^31) uint reads the same
    // signed or unsigned, and the bounded product needs the signed convert.
    const peeled = (v) => Array.isArray(v) && (v[0] === 'f64.convert_i32_s' || v[0] === 'f64.convert_i32_u') && v.length === 2 ? v[1]
      : isI32Num(v) && !widensUnsigned(v) ? v : null
    const pa = peeled(va), pb = peeled(vb)
    if (pa && pb && (mulBoundedFaithful(pa, pb) || mulRangeFitsI32(a, b))) return typed(['i32.mul', pa, pb], 'i32')
    const i32mul = tryI32Arith('i32.mul', '*', a, b, va, vb); if (i32mul) return i32mul
    return typed(['f64.mul', stripCanon(toNumF64(a, va)), stripCanon(toNumF64(b, vb))], 'f64')
  },
  '/': (a, b, self) => {
    // §14 point 4: joint runtime-domain dispatch — see '-'s identical comment above.
    if (bigIntDomainsCanMix(a, b, true)) {
      bigintMixReject('/', a, b)
      return bigIntJointDispatch(a, b,
        (ia, ib) => bigIntDivIR('/', ia, ib),
        (fa, fb) => typed(['f64.div', fa, fb], 'f64'), computedBoxOf(self))
    }
    if (hasBigintDomain(a) || hasBigintDomain(b)) {
      bigintMixReject('/', a, b)
      return bigintResult(bigIntDivIR('/', bigIntOperand(a), bigIntOperand(b)), self)
    }
    const va = emit(a), vb = emit(b), _f = foldConst(va, vb, (a, b) => a / b, b => b !== 0)
    if (_f) return _f
    if (isLit(vb) && litVal(vb) === 1) return toNumF64(a, va)
    // Division by an exact power of two is a BIT-EXACT multiply by its
    // reciprocal (2^-k is representable; per-element scaling is exact for every
    // finite/NaN/±0 input — IEEE 754 multiplication by a power of two only
    // adjusts the exponent). f64.mul is ~4× cheaper than f64.div on every
    // relevant core (the q16 fraction split `(dq - dInt*65536)/65536.0`).
    if (isLit(vb)) {
      const d = litVal(vb)
      const k = Math.log2(Math.abs(d))
      if (Number.isInteger(k) && Number.isFinite(d) && d !== 0 && Math.abs(k) <= 1000)
        return typed(['f64.mul', stripCanon(toNumF64(a, va)), ['f64.const', 1 / d]], 'f64')
    }
    // the hulls a truncation of the quotient reads (ir/numeric.js wordQuotient)
    const out = typed(['f64.div', stripCanon(toNumF64(a, va)), stripCanon(toNumF64(b, vb))], 'f64')
    const divisorRange = intExprRange(b), dividendRange = intExprRange(a)
    if (divisorRange) out.divisorRange = divisorRange
    if (dividendRange) out.dividendRange = dividendRange
    return out
  },
  '%': (a, b, self) => {
    // §14 point 4: joint runtime-domain dispatch — see '-'s identical comment
    // above. Number-domain branch reuses `f64rem` (the SAME `$__rem` call the
    // fully generic '%' path below already uses — exact NaN/±Inf/0 edges).
    if (bigIntDomainsCanMix(a, b, true)) {
      bigintMixReject('%', a, b)
      return bigIntJointDispatch(a, b,
        (ia, ib) => bigIntDivIR('%', ia, ib),
        (fa, fb) => f64rem(fa, fb), computedBoxOf(self))
    }
    if (hasBigintDomain(a) || hasBigintDomain(b)) {
      bigintMixReject('%', a, b)
      return bigintResult(bigIntDivIR('%', bigIntOperand(a), bigIntOperand(b)), self)
    }
    const range = intExprRange(a), va = emit(a), divisorRange = intExprRange(b), vb = emit(b)
    const _f = foldConst(va, vb, (a, b) => a % b, b => b !== 0)
    if (_f) return _f
    // ES remainder by zero is NaN; only the f64 path yields that (a - trunc(a/0)*0).
    // The i32.rem_s fast path traps on a zero divisor, so divert a literal-zero divisor.
    // `va` is ALREADY emitted (above) — an impure dividend (`bump() % 0`) must still run
    // once, in source order, before the NaN fold (re-audit P0, sweep of emitTypeofCmp's
    // static-kind-fold class: this branch used to discard `va` unconditionally).
    if (isLit(vb) && litVal(vb) === 0) {
      const nan = emitNum(NaN)
      return foldOperandPure(a) ? nan : typed(['block', ['result', 'f64'], ['drop', va], nan], 'f64')
    }
    // i32.rem_s is exact for integer operands AND fast, but it TRAPS on a zero
    // divisor where JS yields NaN. Only take it when the divisor is a literal
    // integer (necessarily nonzero — literal 0 is handled above); a runtime i32
    // divisor could be 0, so route it to f64rem (exact for in-range integers,
    // NaN for 0). The dividend may be a bare i32 or a FAITHFUL signed-convert
    // wrapper (f64.convert_i32_s X — the i32 view equals the JS value): peel it.
    // `.unsigned` operand: `i32.rem_s` reads the uint32 as a negative signed value
    // ((2^32-1)%7 → rem_s(-1,7) = -1, not 3). Widen to f64 — see `+` above.
    if (isLit(vb) && Number.isInteger(litVal(vb)) && Math.abs(litVal(vb)) < 2 ** 31 && !vb.unsigned) {
      const pa = isI32Num(va) && !va.unsigned ? va
        : Array.isArray(va) && va[0] === 'f64.convert_i32_s' && !va.unsigned
          ? (Array.isArray(va[1]) ? typed(va[1], 'i32') : va[1])
          : range && range[0] > 0 && range[1] <= 0x7fffffff
            ? typed(['i32.trunc_sat_f64_s', toNumF64(a, va)], 'i32') : null
      if (pa) {
        const divisor = ['i32.const', litVal(vb) | 0]
        // (a dividend no less than zero has no sign to keep: the unsigned remainder by the divisor's
        // magnitude, which an engine takes by a multiply-high and a shift with no correction for a
        // negative quotient; the intervals of the module cannot find a carried dividend's sign again)
        if (range && range[0] >= 0) {
          // (a dividend below the divisor is its own remainder, and one below twice it its difference with the
          // divisor where it reaches it: a ring's step `(p + 1) % M` of a cursor in its ring, a checksum's
          // `(h + byte) % K`. The division, a multiply-high and its correction, stands on the path the value
          // carries from pass to pass. A name stepped by a constant wraps on its own period: a test, predicted,
          // the first two arms of belowDivisorRem (emit/shared.js). A dividend that takes in anything else may wrap as its
          // data will: a select, no branch to miss. Counted with the lowering of a division by a constant.)
          const K = Math.abs(litVal(vb)), o = ctx.transform.optimize
          // (by a power of two, its low bits, whatever the dividend's size)
          if (o && o.intDivLower !== false && (K & (K - 1)) === 0 && range[1] <= 0x7fffffff) return typed(['i32.and', pa, ['i32.const', K - 1]], 'i32')
          if (o && o.intDivLower !== false && range[1] < 2 * K) {
            if (range[1] < K) return pa
            const t = `$${tempI32('rem')}`, constant = (n) => intLiteralValue(n) != null
            const stepped = Array.isArray(a) && a[0] === '+' && a.length === 3 && (typeof a[1] === 'string' && constant(a[2]) || typeof a[2] === 'string' && constant(a[1]))
            return stepped
              ? typed(['if', ['result', 'i32'], ['i32.lt_u', ['local.tee', t, pa], ['i32.const', K]],
                ['then', ['local.get', t]], ['else', ['i32.sub', ['local.get', t], ['i32.const', K]]]], 'i32')
              : typed(['select', ['i32.sub', ['local.tee', t, pa], ['i32.const', K]], ['local.get', t], ['i32.ge_u', ['local.get', t], ['i32.const', K]]], 'i32')
          }
          return typed(['i32.rem_u', pa, ['i32.const', K]], 'i32')
        }
        // An exact negative multiple produces -0 in JS. Preserve the original
        // dividend once, including calls, while computing the remainder in i32.
        const t = `$${tempI32('rem')}`
        return typed(['f64.copysign',
          ['f64.convert_i32_s', ['i32.rem_s', ['local.tee', t, pa], divisor]],
          ['f64.convert_i32_s', ['local.get', t]]], 'f64')
      }
    }
    // A uint32 dividend (`(s >>> 0) % K`, the xorshift draw) by a positive
    // literal is `i32.rem_u` on its bits, exact; the remainder is below K, so
    // it is a plain signed i32 whenever K fits one.
    if (isLit(vb) && Number.isInteger(litVal(vb)) && litVal(vb) > 0 && litVal(vb) < 2 ** 32 && !vb.unsigned) {
      const pa = unsignedWord(a, va)
      if (pa) {
        const r = typed(['i32.rem_u', pa, ['i32.const', litVal(vb) >>> 0 | 0]], 'i32')
        if (litVal(vb) > 2 ** 31) r.unsigned = true
        return r
      }
    }
    // An integer interval excluding zero permits the same hardware remainder
    // for runtime divisors. The operands must already have faithful i32 views;
    // a range alone does not prove a possibly missing read is a number.
    if (!isLit(vb) && divisorRange && divisorRange[0] > 0 && divisorRange[1] <= 0x7fffffff) {
      const pu = unsignedWord(a, va), pa = pu || peelI32(va), pb = peelI32(vb)
      if (pa && pb) {
        if (pu || range && range[0] >= 0) return belowDivisorRem(pu ? 'i32.rem_u' : 'i32.rem_s', pa, pb)
        const t = `$${tempI32('rem')}`
        return typed(['f64.copysign',
          ['f64.convert_i32_s', ['i32.rem_s', ['local.tee', t, pa], pb]],
          ['f64.convert_i32_s', ['local.get', t]]], 'f64')
      }
    }
    // An integral dividend of a bounded hull with no i32 view (a product the
    // word cannot hold, `n * down - k`) by a positive i32 divisor: the i64
    // remainder of the exact integers, exact below 2^63, an i32 below the
    // divisor; a non-negative dividend leaves no sign to keep.
    const magnitude = range ? Math.max(-range[0], range[1]) : i32Magnitude(a)
    // (dividend and divisor both with i32 views take the hardware remainder of words below)
    if (!isLit(vb) && !vb.unsigned && !va.unsigned && !(peelI32(va) && peelI32(vb)) && magnitude != null && magnitude < 2 ** 63 && wholeKey(a) && (!divisorRange || divisorRange[1] <= 0x7fffffff)) {
      // A divisor integral with no i32 view (`seg = Math.floor(len / ch)`) is its saturating
      // i64, whatever its magnitude: past 2^63 or infinite it leaves every dividend below 2^63
      // as the remainder, as the saturated word does, and NaN truncates to the zero the test
      // below answers with NaN.
      const pb = peelI32(vb), pb64 = pb ? ['i64.extend_i32_s', pb] : wholeKey(b) ? ['i64.trunc_sat_f64_s', toNumF64(b, vb)] : null
      const positive = divisorRange && divisorRange[0] > 0
      // (a cursor's sum that may pass the word, `(p + k) % m` of a cursor at the word's top: near its divisor, by the compares)
      if (pb && positive && range && range[0] >= 0) { const wide = ['i64.trunc_sat_f64_s', toNumF64(a, va)]; return typed(['i32.wrap_i64', sumOfNames(a) ? belowDivisorRem('i64.rem_s', wide, pb64) : ['i64.rem_s', wide, pb64]], 'i32') }
      // (a negative dividend's exact zero remainder is -0: the dividend's sign, once)
      if (pb64 && positive) return withTemp(toNumF64(a, va), t => typed(['f64.copysign', ['f64.convert_i64_s', ['i64.rem_s', ['i64.trunc_sat_f64_s', ['local.get', `$${t}`]], pb64]], ['local.get', `$${t}`]], 'f64'), 'rem')
      // a divisor that may be zero: NaN there, as JS answers, the remainder otherwise; both operands run once, in order
      if (pb64) {
        const ta = `$${temp('rem')}`, tb = `$${tempI64('rem')}`
        return typed(['block', ['result', 'f64'],
          ['local.set', ta, toNumF64(a, va)], ['local.set', tb, pb64],
          ['if', ['result', 'f64'], ['i64.eqz', ['local.get', tb]],
            ['then', ['f64.const', 'nan']],
            ['else', ['f64.copysign', ['f64.convert_i64_s', ['i64.rem_s', ['i64.trunc_sat_f64_s', ['local.get', ta]], ['local.get', tb]]], ['local.get', ta]]]]], 'f64')
      }
    }
    // Two faithful i32 views with a divisor that may be zero: the hardware
    // remainder behind a test of the divisor (NaN there, as JS answers), the
    // dividend's sign kept for an exact zero. Both operands run once, in order.
    // (`c % gw` of a queue's cell by a grid width, where a call to fmod ran.)
    // (a uint32 element reaches here as its widening, `u[i] % n`: rem_s read it negative)
    if (!isLit(vb)) {
      const pa = signedWord(va), pb = signedWord(vb)
      if (pa && pb) {
        const ta = '$' + tempI32('rem'), tb = '$' + tempI32('rem')
        return typed(['block', ['result', 'f64'],
          ['local.set', ta, pa], ['local.set', tb, pb],
          ['if', ['result', 'f64'], ['i32.eqz', ['local.get', tb]],
            ['then', ['f64.const', 'nan']],
            ['else', ['f64.copysign', ['f64.convert_i32_s', ['i32.rem_s', ['local.get', ta], ['local.get', tb]]], ['f64.convert_i32_s', ['local.get', ta]]]]]], 'f64')
      }
    }
    // A remainder by one (`phase % 1`, an oscillator's wrap) is the value less its truncation, with the
    // value's sign: exact for every Number (the two share an exponent, or the value is below one; past
    // 2^52 the truncation is the value; an infinity less itself is the NaN `%` answers), so it takes no
    // division and no test of magnitude. The size tier keeps its one call.
    // A remainder written back to a name its dividend adds (`ph = (ph + inc) % 1`, an oscillator's phase; a
    // table's `pos = (pos + step) % 4096`: emit/shared.js wrapsOf) is a wrap, its dividend as near the divisor
    // as a word's is (belowDivisorRem): below it the dividend is its own remainder, below twice it one
    // subtraction away, exact since |b| <= |a| < 2|b| (a negative's taken of its magnitude and negated, so
    // `-4 % 4` is -0; the sign is a test too: its copy is the dearest step of the three on arm64). The
    // compares predict, and the path the phase carries from one round to the next is then its sum alone,
    // where the division, or a truncation and the sign's copy, stood on it. Past them the remainder's own
    // form answers, a NaN and an infinity with it. A remainder of anything else (`v % 1` of what the data
    // holds) keeps that form: no branch to miss.
    const nearDivisor = (t, m, far) => typed(['if', ['result', 'f64'], ['f64.lt', ['f64.abs', t], ['f64.const', m]],
      ['then', t],
      ['else', ['if', ['result', 'f64'], ['f64.lt', ['f64.abs', t], ['f64.const', 2 * m]],
        ['then', ['if', ['result', 'f64'], ['f64.lt', t, ['f64.const', 0]], ['then', ['f64.neg', ['f64.sub', ['f64.neg', t], ['f64.const', m]]]], ['else', ['f64.sub', t, ['f64.const', m]]]]],
        ['else', far]]]], 'f64')
    const near = !!ctx.func._wrap?.includes(a) && !ctx.transform.optimize?.leanRuntime
    if (isLit(vb) && Math.abs(litVal(vb)) === 1 && !ctx.transform.optimize?.leanRuntime) {
      const fa = toNumF64(a, va), frac = t => typed(['f64.copysign', ['f64.sub', t, ['f64.trunc', t]], t], 'f64')
      if (near) return withTemp(fa, t => nearDivisor(['local.get', `$${t}`], 1, frac(['local.get', `$${t}`])), 'rem')
      return isPureIR(fa) ? frac(fa) : withTemp(fa, t => frac(['local.get', `$${t}`]), 'rem')
    }
    // Fast path: a positive integer literal divisor → inline a - trunc(a/b) * b,
    // signed like the dividend: `%` gives a zero remainder the dividend's sign
    // (`-4 % 2` is -0), which the subtraction alone loses. Exact where |a| < 2^53:
    // the quotient's rounding cannot reach the next integer and the product of
    // two integers below a is exact. Past it, or a divisor with a fraction (its
    // product rounds: `9007199254740994 % 3.7`, `1e23 % 7`), the exact __rem
    // answers, as it does NaN and ±Inf; a dividend of known magnitude below 2^53
    // needs no test. The size tier calls __rem alone: one path, not two.
    if (isLit(vb) && litVal(vb) > 0 && Number.isInteger(litVal(vb)) && litVal(vb) < 2 ** 53) {
      const fa = toNumF64(a, va), fb = toNumF64(b, vb)
      const rem = ta => typed(['f64.copysign', ['f64.sub', ta, ['f64.mul', ['f64.trunc', ['f64.div', ta, fb]], fb]], ta], 'f64')
      if (magnitude != null && magnitude < 2 ** 53) return near ? withTemp(fa, t => nearDivisor(['local.get', `$${t}`], litVal(vb), rem(['local.get', `$${t}`])), 'rem')
        : isPureIR(fa) ? rem(fa) : withTemp(fa, t => rem(['local.get', `$${t}`]), 'rem')
      if (ctx.transform.optimize?.leanRuntime) return f64rem(fa, fb)
      const tested = t => typed(['if', ['result', 'f64'], ['f64.lt', ['f64.abs', ['local.get', `$${t}`]], ['f64.const', 2 ** 53]],
        ['then', rem(['local.get', `$${t}`])], ['else', f64rem(['local.get', `$${t}`], fb)]], 'f64')
      return withTemp(fa, t => near ? nearDivisor(['local.get', `$${t}`], litVal(vb), tested(t)) : tested(t), 'rem')
    }
    return f64rem(toNumF64(a, va), toNumF64(b, vb))
  },
}
