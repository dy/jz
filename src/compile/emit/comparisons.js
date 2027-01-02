/**
 * emitTypeofCmp (public); char/substring comparison fusion;
 * loose/strict equality and ordered comparison emission.
 *
 * @module compile/emit/comparisons
 */

import { i64Hex, STR_INTERN_BIT } from '../../../layout.js'
import { ACCESSOR_GET, T, TYPEOF, isNullishLit } from '../../ast.js'
import { FORWARDING_MASK, LAYOUT, PTR, ctx, inc, setLinkDemand, ssoBitI64Hex } from '../../ctx.js'
import { mayHoldHostValue } from '../func-exports.js'
import {
  asF64, asI32, asI64, carrierF64, cloneIR, emitNum, freshId, isBoolAtom, isLit, isLiteralStr, isMissing, isNull, isNullish, isPresentBigint, isPureIR, isUndef, litVal, forkBigint, holdBigint, payloadEq, wideBig, wideCall, nullableBoolBoxIR, numberNanIR, ptrTypeEq, boxedPtrTypeEq, readI64, resolveValType, taggedBigint, temp, tempI32, tempI64, throwTypeErrorIR, toNumF64, truthyIR, typed,
} from '../../ir.js'
import { hasAmbiguousBoolMerge, valTypeOf } from '../../kind.js'
import { K, NUMBER, bitOf, core, hasTag, isNullable, tagOf, tagsOf } from '../../summary/kind.js'
import { VAL, lookupValType, intCertainOf } from '../../reps.js'
import { foldIntCompare } from '../../ir/numeric.js'
import { nonNegIntLiteral, intExprRange } from '../../static.js'
import { exprType } from '../../type.js'
import { mayBeBigint, numLiteralNode } from './bigint.js'
import { emit, emitIdentitySafeArms } from './dispatch.js'
import { numberOrMissing } from './arithmetic.js'
import { emitInstanceof } from './instanceof.js'
import { methodTest, typeofOperand } from './method-presence.js'
import { REF_EQ_KINDS, foldOperandPure, nullableOperand, nullableSide, stringOps, typeofKind } from './shared.js'
import { positionArgs } from '../../bridge.js'
import { withRefinements } from '../flow-types.js'

// The kinds whose storage moves as it grows (layout.js FORWARDING_MASK; a
// HASH compares through the dynamic helpers).
const GROWABLE_KINDS = new Set([VAL.ARRAY, VAL.SET, VAL.MAP])
// The kinds a reference's bits tell: their blocks never move, and no two of them are equal by content. Strictly beside
// a value of any kind such a value equals the same bits alone, and so does a missing one.
const FIXED_KINDS = new Set([...REF_EQ_KINDS].filter(k => !GROWABLE_KINDS.has(k)))
const FIXED_TAGS = [K.OBJECT, K.CLOSURE, K.TYPED, K.BUFFER, K.DATE, K.REGEX, K.NULLISH, K.ABSENT].reduce((bits, tag) => bits | bitOf(tag), 0)
const toldByBits = (n, val) => {
  if (val) return FIXED_KINDS.has(val)
  const k = ctx.summary?.at(ctx.func.current)?.kindOfExpr(n), tags = k == null ? 0 : tagsOf(k)
  return tags !== 0 && (tags & ~FIXED_TAGS) === 0
}
// The pointer kinds whose bits do not tell them: equal by content, or moved as they grow. By a pointer's tag, 16 up: the
// low five bits of a boxed pointer above its tag are the tag and the quiet bit of its NaN, and a NaN of a Number has either
// no quiet bit or no tag.
const TOLD_BY_CALL = (FORWARDING_MASK | 1 << PTR.STRING | 1 << PTR.BIGINT) << 16
// An array no reference can hold stale: one the summary proves never
// resized (it never moves), or a binding that always holds its array's live
// pointer and that nothing aliases (analyze-scans.js neverGrown, ownCurrent).
// Beside it, bits are identity.
const liveUnaliased = (n) => {
  const r = typeof n === 'string' ? ctx.func.localReps?.get(n) : null
  return r?.neverGrown === true || r?.ownCurrent === true ||
    (ctx.summary?.at(ctx.func.current)?.fixedLenOfExpr(n) ?? -1) >= 0
}

/** Whether a typeof operand may be a host value, whose callability the host
 *  answers (interop `__ext_callable`): a function where it can call it. */
const hostTypeof = (e) => {
  if (!mayHoldHostValue(ctx.summary?.at(ctx.func.current).kindOfExpr(e))) return false
  setLinkDemand('external'); inc('__ext_callable')
  return true
}
const hostCallableIR = (tag, bits) => ['if', ['result', 'i32'], ['i32.eq', tag, ['i32.const', PTR.EXTERNAL]],
  ['then', ['call', '$__ext_callable', bits]], ['else', ['i32.const', 0]]]

/** Emit typeof comparison: typeof x == typeCode → type-aware check. */
function emitTypeofCmp(a, b, cmpOp) {
  let typeofExpr, code
  if (Array.isArray(a) && a[0] === 'typeof' && typeof b === 'number') { typeofExpr = a[1]; code = b }
  else if (Array.isArray(a) && a[0] === 'typeof' && Array.isArray(b) && b[0] == null) { typeofExpr = a[1]; code = b[1] }
  // a test the compiler writes after prepare folded the program's to codes (ast.js numberGuard)
  else if (Array.isArray(a) && a[0] === 'typeof' && Array.isArray(b) && b[0] === 'str' && TYPEOF[b[1]] != null) { typeofExpr = a[1]; code = TYPEOF[b[1]] }
  else return null
  if (typeof code !== 'number') return null

  const t = temp()
  // Ambiguous BOOL-merge operand (.work/archive/todo.md §deletion-sweep): the
  // collapsed NUMBER kind is unsound for typeof, which must tell a genuine
  // number apart from a coerced-to-0/1 boolean — emitIdentitySafe re-emits
  // the merge with its own BOOL arm boxed to its atom, so the dynamic bit
  // checks below (and the general typeof dispatch, module/core.js $__typeof)
  // read the correct per-branch representation instead of a raw collapsed bit.
  const ambiguous = hasAmbiguousBoolMerge(typeofExpr)
  const vt = typeofKind(typeofExpr)
  const va = asF64(vt === VAL.BIGINT ? emit(typeofExpr) : typeofOperand(typeofExpr))
  const eq = cmpOp === 'eq'
  // Trailing eqz-wrapper for atomic checks: `check` if eq, `!check` if ne.
  const wrap = check => typed(eq ? check : ['i32.eqz', check], 'i32')
  // Full box-prefix/tag test, shared by every pointer-valued typeof branch.
  const isPtrKind = kind => wrap(boxedPtrTypeEq(va, kind))
  // Static fold for known-VAL operands of "boolean"/"bigint" — saves a runtime branch.
  // Never trusted for an ambiguous merge: its collapsed NUMBER kind is exactly
  // the unsound fact this whole design routes around.
  // Effect-preserving constant fold (re-audit P0, twin of effectFoldSeq below):
  // JS evaluates the typeof operand before comparing, so a statically-decided
  // fold must still run that evaluation once. `va` is ALREADY emitted above —
  // re-emitting via emit(typeofExpr)/effectFoldSeq would run it a SECOND time —
  // so an impure operand sequences the existing `va` instead of re-emitting.
  const foldConst = (k) => foldOperandPure(typeofExpr)
    ? typed(['i32.const', k], 'i32')
    : typed(['block', ['result', 'i32'], ['drop', va], ['i32.const', k]], 'i32')
  // Raw Boolean/BigInt carriers can look like Numbers or any pointer tag.
  // Their proven semantic kind decides ALL typeof comparisons, not just the
  // matching one. Keep the already-emitted operand's effects in every fold.
  // (a read the emitter proved present is a Number where the summary's kind joins
  // its miss: a loop's version inside the bounds; its NaN may spell any bits)
  if (!ambiguous && (va.presentNumRead || ctx.summary?.at(ctx.func.current).kindOfExpr(typeofExpr) === NUMBER))
    return foldConst((code === TYPEOF.number) === eq ? 1 : 0)
  if (vt === VAL.BOOL || vt === VAL.BIGINT) {
    const typeCode = vt === VAL.BOOL ? TYPEOF.boolean : TYPEOF.bigint
    return foldConst((code === typeCode) === eq ? 1 : 0)
  }
  const staticFold = target => vt ? foldConst((vt === target) === eq ? 1 : 0) : null

  if (code === TYPEOF.number) {
    // Share the generic dispatch's complete numeric-NaN test.
    const again = ['local.get', `$${t}`]
    return wrap(['i32.or', ['f64.eq', ['local.tee', `$${t}`, va], again], numberNanIR(again)])
  }
  if (code === TYPEOF.string) return isPtrKind(PTR.STRING)
  if (code === TYPEOF.undefined) return wrap(isUndef(va))
  if (code === TYPEOF.boolean) return staticFold(VAL.BOOL) ?? wrap(isBoolAtom(['local.tee', `$${t}`, va]))
  if (code === TYPEOF.object) {
    // typeof null is "object". Other atoms, strings, closures and boxed
    // BigInts are not objects, even though all share the NaN-box carrier.
    // Test null explicitly rather than admitting the whole ATOM family.
    inc('__ptr_type')
    const tt = `${T}${freshId(ctx)}`; ctx.func.locals.set(tt, 'i32')
    const isPtr = ['i32.and', ['f64.ne', ['local.tee', `$${t}`, va], ['local.get', `$${t}`]],
      ['i32.eqz', numberNanIR(['local.get', `$${t}`])]]
    const heapKind = ['i32.and',
      ['i32.and',
        ['i32.ne', ['local.tee', `$${tt}`, ['call', '$__ptr_type', ['i64.reinterpret_f64', ['local.get', `$${t}`]]]], ['i32.const', PTR.STRING]],
        ['i32.ne', ['local.get', `$${tt}`], ['i32.const', PTR.CLOSURE]]],
      ['i32.and',
        ['i32.ne', ['local.get', `$${tt}`], ['i32.const', PTR.ATOM]],
        ['i32.ne', ['local.get', `$${tt}`], ['i32.const', PTR.BIGINT]]]]
    const kind = hostTypeof(typeofExpr)
      ? ['i32.and', heapKind, ['i32.eqz', hostCallableIR(['local.get', `$${tt}`], ['i64.reinterpret_f64', ['local.get', `$${t}`]])]] : heapKind
    return wrap(['i32.and', isPtr, ['i32.or', isNull(['local.get', `$${t}`]), kind]])
  }
  if (code === TYPEOF.function) {
    if (!hostTypeof(typeofExpr)) return isPtrKind(PTR.CLOSURE)
    inc('__ptr_type')
    const bits = ['i64.reinterpret_f64', ['local.get', `$${t}`]]
    return wrap(['i32.or', boxedPtrTypeEq(['local.tee', `$${t}`, va], PTR.CLOSURE),
      ['i32.and', ['f64.ne', ['local.get', `$${t}`], ['local.get', `$${t}`]], hostCallableIR(['call', '$__ptr_type', bits], bits)]])
  }
  if (code === TYPEOF.bigint) {
    const fold = staticFold(VAL.BIGINT); if (fold) return fold
    // A BigInt that reaches an operand the plan could not resolve is a
    // PTR.BIGINT box (the plan tags every dynamic edge; a raw i64 carrier
    // lives on statically proven paths alone, which fold above), so the tag
    // decides, as $__typeof and $__to_num decide. The former magnitude
    // heuristic (finite, nonzero, subnormal) read a genuine subnormal Number
    // as a BigInt: the kernel spelled the literal 5e-324 by its bits.
    // Without BigInt literals, this guard can still admit a host BigInt
    // (jz:hostabi's tag slot). Inline tag extraction preserves the memoryless
    // path. Both branches test the same tag, including boxes
    // originating from typed storage without a BigInt literal.
    return isPtrKind(PTR.BIGINT)
  }
  if (code >= 0) return isPtrKind(code)
  return null
}

// C5b hardening: the `[null, string]` fallback arm is deleted. That shape is
// the RAW parser's own literal-node encoding (it yields `[undefined, "x"]`
// for every quoted/template-segment string), but prepare/index.js's generic
// op==null handler (~:1356) converts every one to the canonical `['str', x]`
// tag before analyze/compile ever runs — no producer past that point emits
// `[null, string]` (audited: the one that did, inline.js's hoisted-temp
// wrapper, was C5's own fix — 7068ae8e/accb21d0 — the wrapper now returns the
// bare name). A `[null, string]` node reaching here would mean a NEW producer
// reintroduced the ambiguity this class of bug keeps coming from (a name and
// a string literal are indistinguishable through this shape); returning null
// (no match) is the fail-closed answer, not a silent reinterpretation.
function stringLiteral(node) {
  return Array.isArray(node) && node[0] === 'str' && typeof node[1] === 'string' ? node[1] : null
}

// Index expressions where peepholing `s[k] === 'X'` to char-byte compare is
// semantics-preserving: must be a *number* whose word the unsigned test
// `__str_length u> k` reads as the index JS reads: a word, or an integer below
// 2^32 (its word's unsigned value). Out-of-range (negative or ≥ len) falls into
// the `else 0` arm, as `undefined === 'X'` does. An integer past those, an
// infinity or NaN would wrap to an element, and a Boolean names none (`s[true]`).
function intIndexIR(key) {
  const lit = nonNegIntLiteral(key)
  if (lit != null) return ['i32.const', lit]
  if (core(ctx.summary?.at(ctx.func.current)?.kindOfExpr(key) ?? K.NONE) !== NUMBER) return null
  // a word local (a counter) or a name whose integers the test reads exactly
  if (typeof key === 'string' && (exprType(key, ctx.func.locals) === 'i32' || indexHull(intExprRange(key)))) return asI32(emit(key))
  // an integral name of no such bound (a counter under a length of no known
  // receiver): its word below 2^31, else -1, which names no element (NaN, an
  // infinity and an integer past it read none)
  if (typeof key === 'string' && intCertainOf(key)) {
    const t = temp('ik'), k = ['local.get', `$${t}`]
    return typed(['block', ['result', 'i32'], ['local.set', `$${t}`, asF64(emit(key))],
      ['select', asI32(typed(k, 'f64')), ['i32.const', -1],
        ['i32.and', ['f64.ge', k, ['f64.const', 0]], ['f64.lt', k, ['f64.const', 2147483648]]]]], 'i32')
  }
  // a schema slot every store of which is a word
  if (Array.isArray(key) && key[0] === '.' && typeof key[1] === 'string' && typeof key[2] === 'string' &&
      ctx.schema.slotI32CertainAt?.(key[1], key[2])) return asI32(emit(key))
  return null
}
const indexHull = (r) => !!r && r[0] >= -0x80000000 && r[1] <= 0xffffffff

function emitSingleCharIndexCmp(a, b, negate = false) {
  const leftLit = stringLiteral(a)
  const rightLit = stringLiteral(b)
  const aIdx = Array.isArray(a) && a[0] === '[]'
  const bIdx = Array.isArray(b) && b[0] === '[]'
  let indexed, lit
  if (bIdx && leftLit != null) { indexed = b; lit = leftLit }
  else if (aIdx && rightLit != null) { indexed = a; lit = rightLit }
  else return null

  if (lit.length === 0) return null
  if ([...lit].some(c => c.charCodeAt(0) > 0x7F)) return null

  const [, obj, key] = indexed
  const idxIR = intIndexIR(key)
  if (idxIR == null) return null

  const vt = typeof obj === 'string' ? lookupValType(obj) : valTypeOf(obj)
  if (vt && vt !== VAL.STRING) return null

  const finish = expr => negate ? ['i32.eqz', expr] : expr

  // Known STRING: s[i] always returns 1-char SSO. Multi-char literal → always false.
  // `obj` hasn't been emitted yet at this point — sequence it (effectFoldSeq) so a
  // receiver with runtime effects (`getStr()[i] === 'ab'`) still runs once (re-audit
  // P0, sweep of emitTypeofCmp's static-kind-fold class — see effectFoldSeq's doc).
  if (vt === VAL.STRING && lit.length > 1) return effectFoldSeq([obj], emitNum(negate ? 1 : 0))

  // Single-char literal: compare byte directly, skipping __str_idx allocation.
  if (lit.length !== 1 || !ctx.core.stdlib['__char_at'] || !ctx.core.stdlib['__str_length']) return null

  // Stash the index in a local when it isn't a constant — bounds + load both reference it.
  const isConstIdx = Array.isArray(idxIR) && idxIR[0] === 'i32.const'
  let idxRefIR = idxIR, idxBindIR = null
  if (!isConstIdx) {
    const idxTmp = tempI32('si')
    idxBindIR = ['local.set', `$${idxTmp}`, idxIR]
    idxRefIR = ['local.get', `$${idxTmp}`]
  }

  // A unit read answers 0 past either end, which no other literal than NUL
  // equals: the read is the whole test, inline (the charCodeAt lowering,
  // without its NaN arm) or, at the size tier, one call.
  const ptr = temp('sc')
  const code = lit.charCodeAt(0)
  let charEq
  if (code !== 0 && !ctx.transform.optimize?.leanRuntime) {
    charEq = ['i32.eq', ctx.abi.string.ops.charCodeAt(['local.get', `$${ptr}`], idxRefIR, ctx, false), ['i32.const', code]]
  } else if (code !== 0) {
    inc('__char_at')
    charEq = ['i32.eq', ['call', '$__char_at', ['i64.reinterpret_f64', ['local.get', `$${ptr}`]], idxRefIR], ['i32.const', code]]
  } else {
    inc('__str_length', '__char_at')
    charEq = ['if', ['result', 'i32'],
      ['i32.gt_u', ['call', '$__str_length', ['i64.reinterpret_f64', ['local.get', `$${ptr}`]]], idxRefIR],
      ['then', ['i32.eq', ['call', '$__char_at', ['i64.reinterpret_f64', ['local.get', `$${ptr}`]], idxRefIR], ['i32.const', code]]],
      ['else', ['i32.const', 0]]]
  }

  const prelude = idxBindIR ? [['local.set', `$${ptr}`, asF64(emit(obj))], idxBindIR] : [['local.set', `$${ptr}`, asF64(emit(obj))]]

  if (vt === VAL.STRING) {
    return typed(['block', ['result', 'i32'], ...prelude, finish(charEq)], 'i32')
  }

  inc('__ptr_type', '__typed_idx', '__eq')
  const genericEq = ['call', '$__eq',
    ['i64.reinterpret_f64', ['call', '$__typed_idx', ['i64.reinterpret_f64', ['local.get', `$${ptr}`]], idxRefIR]],
    asI64(emit(['str', lit]))]
  const cmp = ['if', ['result', 'i32'],
    ptrTypeEq(['local.get', `$${ptr}`], PTR.STRING),
    ['then', charEq],
    ['else', genericEq]]
  return typed(['block', ['result', 'i32'], ...prelude, finish(cmp)], 'i32')
}

// `<str>.{substr,substring,slice}(...) === <other>` whose substring is consumed
// only by the equality: materialising it (an __alloc + byte copy) is pure waste.
// Fuse to __str_{substring,slice}_eq, which clamp the range like the method then
// byte-compare it against `other` in place. Sibling to emitSingleCharIndexCmp,
// tried at the same `==`/`!=` sites. Motivating hot path: the parser keyword
// scan, `cur.substr(i,l) === keyword`.
function emitSubstringEqCmp(a, b, negate = false) {
  // Post-prepare a multi-arg call keeps its args as one comma list; a single
  // arg sits bare. Normalise either (and a flat tail, defensively) to a list.
  const callInfo = node => {
    if (!Array.isArray(node) || node[0] !== '()') return null
    const callee = node[1]
    if (!Array.isArray(callee) || callee[0] !== '.') return null
    const method = callee[2]
    if (method !== 'substr' && method !== 'substring' && method !== 'slice') return null
    let args = node.slice(2)
    if (args.length === 1 && Array.isArray(args[0]) && args[0][0] === ',') args = args[0].slice(1)
    while (args.length && args[args.length - 1] == null) args = args.slice(0, -1)
    return { recv: callee[1], method, args }
  }

  let info = callInfo(a), other = b, callIsLeft = true
  if (!info) { info = callInfo(b); other = a; callIsLeft = false }
  if (!info) return null
  const { recv, method, args } = info
  if (args.length > 2) return null
  if (!ctx.core.stdlib['__char_at'] || !ctx.core.stdlib['__str_length']) return null

  // The receiver must be a string. `substr`/`substring` name string-only methods,
  // so an unknown receiver is safe — the normal `.substr`/`.substring` emitter
  // assumes a string too. `slice` is also Array.prototype.slice — require a
  // statically-known STRING there. A known non-string receiver bails always.
  const vt = resolveValType(recv, valTypeOf, lookupValType)
  if (vt && vt !== VAL.STRING) return null
  if (method === 'slice' && vt !== VAL.STRING) return null

  const helper = method === 'slice' ? '__str_slice_eq' : method === 'substr' ? '__str_substr_eq' : '__str_substring_eq'
  inc(helper)

  // Absent end → byteLen: pass i32 max — every clamp arm floors it to the length.
  // ToIntegerOrInfinity position args — asI32Sat, not asI32 (see asI32Sat's doc, src/
  // ir.js, and sliceEmitter's matching comment in module/string.js): __str_slice_eq/
  // __str_substring_eq clamp through __clamp_idx exactly like the materializing
  // .slice/.substring/.substr emitters this fuses, so this fused `===`/`!==` path needs
  // the identical fix or it silently disagrees with its own non-fused twin (confirmed
  // live: this was the actual reason `new String(x).slice(NaN, Infinity) !== "…"`
  // still mis-evaluated after fixing sliceEmitter alone — a `.slice(...) !== other`
  // comparison compiles through fusion here, never reaching sliceEmitter at all).
  const TO_END = ['i32.const', 0x7FFFFFFF]
  const positions = positionArgs(args)
  let startIR, endIR
  if (method === 'substr') {
    // substr's 2nd arg is a length, its helper counts a negative start from the end
    startIR = positions.index(0)
    endIR = positions.index(1, TO_END)
  } else {
    startIR = positions.index(0)
    endIR = positions.index(1, TO_END)
  }

  const finish = expr => negate ? ['i32.eqz', expr] : expr

  // Evaluate the receiver and all arguments before position coercion, just as
  // the materializing method does. The comparison's left operand stays first.
  const r = tempI64('subR'), o = callIsLeft ? null : tempI64('subO')
  return typed(['block', ['result', 'i32'],
    ...(callIsLeft ? [] : [['local.set', `$${o}`, asI64(emit(other))]]),
    ['local.set', `$${r}`, asI64(emit(recv))], ...positions.setup,
    finish(['call', `$${helper}`, ['local.get', `$${r}`], startIR, endIR,
      callIsLeft ? asI64(emit(other)) : ['local.get', `$${o}`]])], 'i32')
}

// A VAL.BOOL value can ride either the cheap 0/1 numeric carrier or, after it has
// escaped into an object slot, a boxed boolean atom. `ToNumber(bool)` normalizes
// both to 0/1, so for relational / loose-equality coercion a boolean behaves
// identically to a number. Normalize it before the type-directed compare dispatch
// (the BOOL fact still drives typeof / String / boundary boxing).
export const numericVal = vt => vt === VAL.BOOL ? VAL.NUMBER : vt

// Primitive value-type classes for strict-equality type-mismatch folding. Two
// operands of different known classes — when at least one is a primitive — can
// never be `===` (number/boolean/string/bigint don't cross-coerce under `===`).
// Two *reference* kinds (array vs object, …) fall through to the shared ref-eq
// path instead, which already resolves distinct pointers to `false`.
const STRICT_PRIM = new Set([VAL.NUMBER, VAL.BOOL, VAL.STRING, VAL.BIGINT])

// A boolean that may be nullish is not statically boolean: its nullish member
// equals no boolean and no number, so the exact-kind arms must not claim it.
// Its carrier (the atom or the sentinel) keeps the identity for `===`; loose
// `==` converts the present boolean and rejects the nullish (looseNumberEq).
const boolOrNullish = (n) => resolveValType(n, valTypeOf, lookupValType) === VAL.BOOL && nullableOperand(n)
// The kind equality may hold `n` to: strictly, none where it is a choice of a Boolean beside a Number, typed the
// Number its Boolean converts to, which `===` does not.
const equalityKind = (n, strict) => boolOrNullish(n) || strict && hasAmbiguousBoolMerge(n) ? null : resolveValType(n, valTypeOf, lookupValType)
// `n` as strict equality reads it, a Boolean apart from the Number 0 or 1 of its raw bits: in a choice that holds one, or
// beside a missing value, it is its atom.
const identityOf = (n) => mayCarryRawBool(n) ? emitIdentitySafeArms(n) : boolOrNullish(n) ? nullableBoolBoxIR(emit(n)) : emit(n)

// Equality with a BigInt on at least one side, by the operands' types; null where neither is one. Two BigInts compare their
// bits, and one that is missing equals what is missing alone. Beside a partner of another kind, loosely (IsLooselyEqual
// steps 8-14): a Number or a boolean mathematically, a string through StringToBigInt, one of no known kind through
// __bigint_eq's own dispatch; strictly, only a BigInt of the same bits. Both operands evaluate once, in source order.
function emitBigintEq(a, b, va, vb, vta, vtb, negate, strict) {
  const bigA = vta === VAL.BIGINT, bigB = vtb === VAL.BIGINT
  if (!bigA && !bigB) return null
  const answer = (sets, r) => {
    const v = negate ? ['i32.eqz', r] : r
    return typed(sets.length ? ['block', ['result', 'i32'], ...sets, v] : v, 'i32')
  }
  const missA = nullableOperand(a), missB = nullableOperand(b)
  const eq = (x, y) => typed(payloadEq(x, y), 'i32'), no = () => typed(['i32.const', 0], 'i32')
  const choose = (test, then, other) => ['if', ['result', 'i32'], test, ['then', then], ['else', other]]
  if (bigA && bigB && !missA && !missB) return answer([], eq(readI64(a, va), readI64(b, vb)))
  const alike = bigA && bigB || strict
  // (a BigInt that is there, free to be read where its partner is one too)
  if (alike && bigB && !missB && isPureIR(vb)) return answer([], forkBigint(va, (bits) => eq(bits, readI64(b, vb)), no, 'i32'))
  if (alike && bigA && !missA && isPureIR(va)) return answer([], forkBigint(vb, (bits) => eq(readI64(a, va), bits), no, 'i32'))
  // Each side kept: a BigInt that is there by its bits, any other told, or, loosely beside a BigInt, as a value of any kind.
  const hold = (n, v, big, miss) => {
    if (big ? miss : strict) return holdBigint(v)
    const t = big ? tempI64('beq') : temp('beq'), get = typed(['local.get', `$${t}`], big ? 'i64' : 'f64')
    return { steps: [['local.set', `$${t}`, big ? readI64(n, v) : asF64(taggedBigint(v))]], big: null, bits: get, value: get }
  }
  const x = hold(a, va, bigA, missA), y = hold(b, vb, bigB, missB), steps = [...x.steps, ...y.steps]
  if (alike) return answer(steps, !x.big || !y.big ? choose(x.big ?? y.big, eq(x.bits, y.bits), no())
    : choose(['i32.eq', x.big, y.big], choose(x.big, eq(x.bits, y.bits), strict ? ['i64.eq', asI64(x.value), asI64(y.value)] : ['i32.const', 1]), no()))
  const one = bigA ? x : y, o = (bigA ? y : x).value, other = bigA ? b : a, vt = bigA ? vtb : vta
  const present = () => {
    if (vt === VAL.NUMBER || vt === VAL.BOOL) { inc('__bigint_eq_num'); return ['call', '$__bigint_eq_num', one.bits, toNumF64(other, o)] }
    if (vt === VAL.STRING) { inc('__bigint_eq_str'); return ['call', '$__bigint_eq_str', one.bits, ['i64.reinterpret_f64', o]] }
    ctx.module.include('string')
    inc('__bigint_eq')
    return ['call', '$__bigint_eq', one.bits, ['i64.reinterpret_f64', o]]
  }
  const missing = bigA ? missB : missA, beside = missing ? choose(isNullish(o), no(), present()) : present()
  return answer(steps, one.big ? choose(one.big, beside, missing ? isNullish(o) : no()) : beside)
}

function effectFoldSeq(operands, constIR) {
  const stmts = []
  for (const o of operands) if (o != null && !foldOperandPure(o)) stmts.push(['drop', emit(o)])
  if (!stmts.length) return constIR
  return typed(['block', ['result', 'i32'], ...stmts, constIR], 'i32')
}

const HEAP_EQ_KINDS = new Set([VAL.ARRAY, VAL.OBJECT, VAL.TYPED, VAL.MAP, VAL.SET, VAL.HASH, VAL.DATE, VAL.CLOSURE, VAL.BUFFER])
const PRIM_EQ_KINDS = new Set([VAL.NUMBER, VAL.STRING, VAL.BOOL])
// `o.p === 'lit'` where each object `o` may hold is of a construction site
// whose slot `p` only ever took literals (summary slotLiteralsOfExpr): a
// discriminated union's tag test. A layout whose sites stored only 'lit'
// answers true and one that never stored it false, by the schema id the
// pointer carries; a layout that stored 'lit' beside others keeps the
// comparison, its slot read direct, and so does a layout that stored an
// integer where the test is loose (`1 == '1'`: two strings compare the same
// loosely as strictly). The read of a nullish `o` still throws; a cached read
// (compile/cse-load.js) threw where it was loaded.
let tagFoldOff = false
// The member read a tag test compares (`o.p`, or the field cache that holds it), or null.
const tagRead = (operand) => {
  const cached = typeof operand === 'string' ? ctx.func.fieldCaches?.get(operand) : null
  const read = cached ?? operand
  return Array.isArray(read) && read[0] === '.' && typeof read[1] === 'string' && typeof read[2] === 'string' ? { read, cached } : null
}
function emitSlotLiteralEq(a, b, negate, strict) {
  const [operand, lit] = isLiteralStr(b) ? [a, b] : isLiteralStr(a) ? [b, a] : []
  return lit ? slotLiteralTest(operand, [lit[1]], negate, strict, () => emitLooseEq(a, b, negate, strict)) : null
}
// `o.p === 'a' || o.p === 'b'`, an `||` of tag tests of one read (after
// inlining, a guard of guards: `isA(e) || isB(e)`), or an `&&` of their
// negations: one test of the set, so a layout that stored only literals of
// the set answers true, one that stored none of them false.
export function emitTagSet(node, or) {
  if (tagFoldOff) return null
  const tests = []
  let strict = true
  const walk = (n) => {
    if (Array.isArray(n) && n[0] === (or ? '||' : '&&')) return walk(n[1]) && walk(n[2])
    if (!Array.isArray(n) || !(or ? n[0] === '===' || n[0] === '==' : n[0] === '!==' || n[0] === '!=')) return false
    if (n[0].length === 2) strict = false
    const [x, l] = isLiteralStr(n[2]) ? [n[1], n[2]] : isLiteralStr(n[1]) ? [n[2], n[1]] : []
    if (!l) return false
    tests.push([x, l[1]])
    return true
  }
  if (!walk(node) || tests.length < 2) return null
  const first = tagRead(tests[0][0])
  if (!first || !tests.every(([x]) => { const r = tagRead(x); return r && r.read[1] === first.read[1] && r.read[2] === first.read[2] && !r.cached === !first.cached })) return null
  // the layouts that keep a compare test the chain as written (a boolean: two compares joined)
  const asWritten = () => { const r = emit(node); return r?.type === 'i32' ? r : null }
  return slotLiteralTest(tests[0][0], tests.map(([, l]) => l), !or, strict, asWritten)
}
// The test of `operand` (a tag read) against the literals `lits` (true where it
// is one of them, or the reverse under `negate`); `compare` emits the test as
// written for the layouts that stored one of them beside other strings.
function slotLiteralTest(operand, lits, negate, strict, compare) {
  if (tagFoldOff) return null
  const at = tagRead(operand)
  if (!at) return null
  const { read, cached } = at, [, recv, prop] = read
  // (an object taken apart into locals has no layout to ask: its field is one of them)
  if (ctx.transform.dynamicAccessorNames?.has(prop) || ctx.func.flatObjects?.has(recv)) return null
  const view = ctx.summary?.at(ctx.func.current), byLayout = view?.slotLiteralsOfExpr(recv, prop)
  if (!byLayout?.size) return null
  // a layout that holds a getter of the name reads through it (core.js accessorRead)
  const getter = prop + ACCESSOR_GET
  for (const layout of byLayout.keys())
    if (ctx.schema.list[layout]?.includes(getter) || ctx.transform.classes?.get(ctx.schema.brandOf?.(layout))?.methods.has(getter)) return null
  const yes = [], no = [], test = []
  for (const [layout, stored] of byLayout)
    (!stored || !strict && [...stored].some(l => typeof l !== 'string') ? test : !lits.some(l => stored.has(l)) ? no : [...stored].every(l => lits.includes(l)) ? yes : test).push(layout)
  // no layout answers: the compare as it was, one for all
  if (!yes.length && !no.length) return null
  const v = emit(recv)
  if (v?.type !== 'f64' || v.ptrKind != null || v.cellI32) return null
  const k = view.kindOfExpr(recv), setup = []
  if (!cached && isNullable(k) && !ctx.func.refinements?.get(recv)?.notNullish)
    setup.push(['if', (hasTag(k, K.NULLISH) ? isNullish : isUndef)(typed(emit(recv), 'f64')), ['then', ['drop', throwTypeErrorIR()]]])
  const answer = r => typed(['i32.const', r === negate ? 0 : 1], 'i32')
  const done = r => setup.length ? typed(['block', ['result', 'i32'], ...setup, r], 'i32') : r
  if (!test.length && (!yes.length || !no.length)) return done(answer(yes.length > 0))
  const sid = tempI32('lsid')
  setup.push(['local.set', `$${sid}`, ['i32.and', ['i32.wrap_i64', ['i64.shr_u', asI64(v), ['i64.const', LAYOUT.AUX_SHIFT]]], ['i32.const', LAYOUT.AUX_MASK]]])
  const among = ids => ids.map(id => ['i32.eq', ['local.get', `$${sid}`], ['i32.const', id]]).reduce((x, y) => ['i32.or', x, y])
  // The closed union's remaining layouts take the larger constant class: the test is of the other's.
  const [rest, other] = no.length >= yes.length ? [false, yes] : [true, no]
  let chain = !other.length ? answer(rest) : rest === negate ? among(other) : ['i32.eqz', among(other)]
  if (test.length) {
    // one compare for the layouts that hold the literal beside others; one such layout's slot reads direct
    const one = test.length === 1 && !cached ? test[0] : null
    const fact = one == null ? null : { val: VAL.OBJECT, schemaId: one, schemaIds: [one], schemaIdSet: [one], schemaSlots: new Map([[prop, ctx.schema.list[one].indexOf(prop)]]), notNullish: true }
    tagFoldOff = true
    let cmp
    try { cmp = fact ? withRefinements(new Map([[recv, fact]]), read, compare) : compare() }
    finally { tagFoldOff = false }
    if (!cmp) return null
    chain = ['if', ['result', 'i32'], among(test), ['then', cmp], ['else', chain]]
  }
  return done(typed(chain, 'i32'))
}

function emitLooseEq(a, b, negate, strict) {
  const eqOp = negate ? 'ne' : 'eq'
  const sentinel = emitNum(negate ? 1 : 0)
  const charCmp = emitSingleCharIndexCmp(a, b, negate); if (charCmp) return charCmp
  const subCmp = emitSubstringEqCmp(a, b, negate); if (subCmp) return subCmp
  const tagCmp = emitSlotLiteralEq(a, b, negate, strict); if (tagCmp) return tagCmp
  // A name beside itself is one value, unequal only as a NaN (`x !== x`):
  // any NaN of a present Number, a numeric NaN of any other carrier, none of
  // a BigInt's own bits (a negative one's spell one).
  if (typeof a === 'string' && a === b) {
    const v = emit(a), kind = resolveValType(a, valTypeOf, lookupValType)
    if (v.type === 'i32' || v.type === 'i64' || isPresentBigint(a)) return typed(['i32.const', negate ? 0 : 1], 'i32')
    if (v.type === 'f64') {
      const leaf = Array.isArray(v) && v.length === 2 && (v[0] === 'local.get' || v[0] === 'global.get')
      const t = leaf ? null : temp('self'), get = leaf ? v : ['local.get', `$${t}`]
      const number = kind === VAL.NUMBER && !nullableOperand(a)
      const nan = number ? ['f64.ne', get, get] : numberNanIR(get), r = negate ? nan : ['i32.eqz', nan]
      return typed(leaf ? r : ['block', ['result', 'i32'], ['local.set', `$${t}`, v], r], 'i32')
    }
  }
  // JS loose nullish equality: x == null / x == undefined.
  // If the non-literal side has a known non-null VAL type, fold to the sentinel.
  const nullishOf = (other) => {
    if (valTypeOf(other) && !nullableOperand(other)) return effectFoldSeq([other], sentinel)
    const chk = methodTest(other, () => ['i32.const', 0], v => isNullish(v)) ?? isNullish(asF64(emit(other)), other)
    return negate ? typed(['i32.eqz', chk], 'i32') : chk
  }
  if (isNullishLit(a)) return nullishOf(b)
  if (isNullishLit(b)) return nullishOf(a)
  // typeof x == 'string' → compile-time type check (prepare rewrites string to type code)
  const tc = emitTypeofCmp(a, b, eqOp); if (tc) return tc
  const va = strict ? identityOf(a) : emit(a), vb = strict ? identityOf(b) : emit(b)
  const intCmp = foldIntCompare(eqOp, va, vb)
  if (intCmp) return intCmp
  // Keep semantic kinds separate from numeric Boolean coercion.
  const rawA = equalityKind(a, strict), rawB = equalityKind(b, strict)
  const vta = numericVal(rawA)
  const vtb = numericVal(rawB)
  const numA = () => rawA === VAL.BOOL ? toNumF64(a, va) : asF64(va)
  const numB = () => rawB === VAL.BOOL ? toNumF64(b, vb) : asF64(vb)
  // A nullable numeric read may carry undefined. Only a present Number
  // permits direct numeric equality against an otherwise untyped carrier.
  const bigCmp = emitBigintEq(a, b, va, vb, rawA, rawB, negate, strict)
  if (bigCmp) return bigCmp
  const aSafe = vta === VAL.NUMBER && !nullableOperand(a)
  const bSafe = vtb === VAL.NUMBER && !nullableOperand(b)
  // Loose `==` of a certain number against a partner of no static kind (a
  // boolean atom, a boxed BigInt, a string: each converts) or a static
  // string: looseNumberEq. Every other known kind is a raw f64 compare: a
  // nullable number's sentinel and a heap kind's NaN-box equal no number.
  // Strict `===` converts nothing: every one of those is a NaN-box on the
  // unknown side, so `f64.eq` against the carrier as it is answers (`b[1]
  // === 0` with `b[1]` holding '0' is false).
  // A heap kind beside a primitive kind converts the object (IsLooselyEqual
  // steps 10-11): the dynamic compare, whose ToPrimitive arm needs the
  // string module.
  if (!strict && (HEAP_EQ_KINDS.has(rawA) && PRIM_EQ_KINDS.has(rawB) || HEAP_EQ_KINDS.has(rawB) && PRIM_EQ_KINDS.has(rawA))) {
    ctx.module.include('string')
    inc('__eq')
    const call = typed(['call', '$__eq', asI64(numA()), asI64(numB())], 'i32')
    return negate ? typed(['i32.eqz', call], 'i32') : call
  }
  if (!strict) {
    if (aSafe && (rawB == null || rawB === VAL.STRING)) return looseNumberEq(numA(), b, vb, rawB, negate, true)
    if (bSafe && (rawA == null || rawA === VAL.STRING)) return looseNumberEq(numB(), a, va, rawA, negate, false)
  }
  if (aSafe || bSafe) return typed([`f64.${eqOp}`, numA(), numB()], 'i32')
  // Both sides proven VAL.NUMBER but NEITHER individually "safe" above (both
  // nullable — the maybeUndefined gap this function's own Slice-5 fix closed
  // generically by falling all the way to the fully-dynamic __eq below). A
  // NUMBER-typed slot's only two possible runtime shapes are "a real number"
  // or a nullish sentinel (UNDEF_NAN from an unproven OOB/absent-key read,
  // rarely NULL_NAN from a nullish-literal producer) — never a string/
  // object/bigint — so it needs none of __eq's string-content/pointer-kind
  // dispatch (what pulls __str_eq/__is_str_key/__char_at/__str_length into
  // a module with no string at all, e.g. a pure Uint8Array match loop:
  // `src[j+len] === src[ip+len]` — bisected live to this exact gap,
  // .work/archive/todo.md "lz/glyfparse __eq bloat"). f64.eq alone is unsound only
  // when BOTH sides are nullish (IEEE-754: f64.eq is false for any NaN
  // operand, even a bit-identical one) — NOT a blind i64 bit-eq (a genuine
  // NaN payload, e.g. a literal `NaN` stored through the same slot, can
  // collide bit-for-bit with itself and would wrongly read equal — caught
  // live by a differential probe against real Float64Array NaN storage
  // before landing). isUndef/isNull/isNullish (ir.js) test the EXACT
  // reserved sentinel bit patterns, not "any matching NaN" — loose folds
  // null/undefined together (`null == undefined` is JS-true); strict needs
  // the same exact atom on both sides (`null === undefined` is JS-false).
  // An operand of no static kind that the summary holds to a number or a
  // missing value (an element read past a parameter array's end) is the same
  // two shapes: `vertices[k] === vertices[j]` in a scan compares inline too.
  // Strictly, one such side answers for any other: no value but a Number equals a
  // Number, and none but its own atom a missing one (a search's `a[i] !== m` of a
  // value nobody kinds asked the helper at every element).
  const numLike = (vt, raw, n) => vt === VAL.NUMBER || raw == null && numberOrMissing(n)
  const likeA = numLike(vta, rawA, a), likeB = numLike(vtb, rawB, b)
  if (likeA && likeB || strict && (likeA || likeB)) {
    const fa = temp('numeq'), fb = temp('numeq')
    const faG = ['local.get', `$${fa}`], fbG = ['local.get', `$${fb}`]
    const numEq = typed(['f64.eq', faG, fbG], 'i32')
    // ABSENT adds undefined only. Numeric element reads cannot produce null;
    // explicit nullish joins and unknown summaries retain both atom checks.
    const absentOnly = n => {
      const k = ctx.summary?.at(ctx.func.current)?.kindOfExpr(n)
      return k != null && tagOf(core(k)) === K.NUMBER && !hasTag(k, K.NULLISH)
    }
    const absentA = absentOnly(a), absentB = absentOnly(b)
    const undefEq = typed(['i32.and', isUndef(faG), isUndef(fbG)], 'i32')
    const sentinelEq = strict
      ? absentA || absentB ? undefEq : typed(['i32.or', undefEq,
          typed(['i32.and', isNull(faG), isNull(fbG)], 'i32')], 'i32')
      : typed(['i32.and', (absentA ? isUndef : isNullish)(faG), (absentB ? isUndef : isNullish)(fbG)], 'i32')
    const eqExpr = typed(['i32.or', numEq, sentinelEq], 'i32')
    return typed(['block', ['result', 'i32'],
      ['local.set', `$${fa}`, asF64(va)],
      ['local.set', `$${fb}`, asF64(vb)],
      negate ? typed(['i32.eqz', eqExpr], 'i32') : eqExpr], 'i32')
  }
  // Loosely, a present Number on the other side: any other value converts, in the helper.
  if (!strict && (likeA && rawB == null || likeB && rawA == null)) {
    inc('__eq')
    const fa = temp('numeq'), fb = temp('numeq'), aG = ['local.get', `$${fa}`], bG = ['local.get', `$${fb}`], o = likeA ? bG : aG
    const cmp = typed(['if', ['result', 'i32'], ['f64.eq', o, o], ['then', ['f64.eq', aG, bG]],
      ['else', ['call', '$__eq', ['i64.reinterpret_f64', aG], ['i64.reinterpret_f64', bG]]]], 'i32')
    return typed(['block', ['result', 'i32'], ['local.set', `$${fa}`, asF64(va)], ['local.set', `$${fb}`, asF64(vb)], negate ? typed(['i32.eqz', cmp], 'i32') : cmp], 'i32')
  }
  // Reference-equal pointer kinds (same kind, non-STRING, non-BIGINT): i64 bit equality.
  // JS `==` on objects/arrays/sets/maps/etc. is pure reference equality — no content path.
  // STRING needs __eq (heap strings can be equal by content but different pointers).
  // BIGINT needs __eq (heap-allocated, content compare).
  if (vta && vta === vtb && REF_EQ_KINDS.has(vta)) {
    if (!GROWABLE_KINDS.has(vta) || liveUnaliased(a) || liveUnaliased(b) || typeof a === 'string' && a === b)
      return typed([`i64.${eqOp}`, ['i64.reinterpret_f64', asF64(va)], ['i64.reinterpret_f64', asF64(vb)]], 'i32')
    // An array, set or map moves as it grows: a reference taken before holds
    // the old offset, forwarding to the new (__same_ref, asked where the bits differ).
    // (the size tier asks two present values of one kind for their live offsets alone)
    const view = ctx.summary?.at(ctx.func.current)
    if (ctx.transform.optimize?.leanRuntime && view?.mayBeNullishExpr(a) === false && view.mayBeNullishExpr(b) === false) {
      inc('__ptr_offset_fwd')
      const live = (v) => ['call', '$__ptr_offset_fwd', ['i32.wrap_i64', asI64(v)]]
      return typed([`i32.${eqOp}`, live(va), live(vb)], 'i32')
    }
    inc('__same_ref')
    const ia = tempI64('req'), ib = tempI64('req'), aG = ['local.get', `$${ia}`], bG = ['local.get', `$${ib}`]
    const same = typed(['block', ['result', 'i32'],
      ['local.set', `$${ia}`, asI64(va)], ['local.set', `$${ib}`, asI64(vb)],
      ['if', ['result', 'i32'], ['i64.eq', aG, bG], ['then', ['i32.const', 1]], ['else', ['call', '$__same_ref', aG, bG]]]], 'i32')
    return negate ? typed(['i32.eqz', same], 'i32') : same
  }
  if (strict && (toldByBits(a, vta) || toldByBits(b, vtb)))
    return typed([`i64.${eqOp}`, ['i64.reinterpret_f64', asF64(va)], ['i64.reinterpret_f64', asF64(vb)]], 'i32')
  // String content compares by bits first, then by content for heap strings.
  // Loose unknown partners take the shared conversion path before these
  // shortcuts; strict comparisons need only a string tag and content check.
  const strEqResult = (r) => negate ? typed(['i32.eqz', r], 'i32') : r
  const aStr = rawA === VAL.STRING, bStr = rawB === VAL.STRING
  // A loose unknown partner may be a Number, Boolean, BigInt or object.
  // The shared comparison owns their conversions; string-only shortcuts
  // require strict equality or proof that both operands are strings.
  if (!strict && (aStr && rawB == null || bStr && rawA == null)) {
    ctx.module.include('string')
    inc('__eq')
    return strEqResult(typed(['call', '$__eq', asI64(va), asI64(vb)], 'i32'))
  }
  // SSO literal (≤6 ASCII — its NaN-box IS its content, see module/string.js codec):
  // under the ≤6-ASCII⇒SSO producer invariant, content equality ⟺ bit equality
  // against ANY operand — an equal string must be the same SSO pattern, a heap
  // string can't hold ≤6-ASCII content, and a non-string never equals a string
  // (bit-aliasing NaNs behave identically to the pre-existing bit-eq fast path).
  // So the whole compare collapses to ONE i64.eq/ne — no call, no fallback.
  const ssoLit = (n) => ctx.features.sso && isLiteralStr(n) && n[1].length <= 6 && /^[\x00-\x7f]*$/.test(n[1])
  if ((aStr || bStr) && (rawA == null || aStr) && (rawB == null || bStr) && (ssoLit(a) || ssoLit(b))) {
    return typed([`i64.${negate ? 'ne' : 'eq'}`, asI64(va), asI64(vb)], 'i32')
  }
  // A long literal is a canonical static under the intern index (module/string.js
  // `str`, layout.js STR_INTERN_BIT): another canonical string equals it only by
  // its bits, so a token the index resolved, or a literal, is answered without
  // the call (an operator or opcode name against its tags, a compiler's own loop).
  const canonLit = (n) => isLiteralStr(n) && !ssoLit(n) && !!ctx.transform.optimize?.internStrings && !ctx.memory.shared
  const internSlice = ['i64.const', i64Hex((BigInt(STR_INTERN_BIT) | BigInt(LAYOUT.SLICE_BIT)) << BigInt(LAYOUT.AUX_SHIFT))]
  const internBit = ['i64.const', i64Hex(BigInt(STR_INTERN_BIT) << BigInt(LAYOUT.AUX_SHIFT))]
  const canonical = (g) => ['i64.eq', ['i64.and', g, internSlice], internBit]
  const plainRead = (ir) => Array.isArray(ir) && (ir[0] === 'local.get' || ir[0] === 'global.get' || ir[0] === 'i64.const' ||
    (ir[0] === 'i64.reinterpret_f64' || ir[0] === 'f64.reinterpret_i64') && plainRead(ir[1]) || ir[0] === 'f64.const')
  if (aStr && bStr && (canonLit(a) || canonLit(b))) {
    inc('__str_eq')
    const [ui, li] = canonLit(b) ? [asI64(va), asI64(vb)] : [asI64(vb), asI64(va)]
    const guard = (uG, lG) => ['if', ['result', 'i32'], ['i64.eq', uG, lG], ['then', ['i32.const', 1]],
      ['else', ['if', ['result', 'i32'], canonical(cloneIR(uG)), ['then', ['i32.const', 0]],
        ['else', ['call', '$__str_eq', cloneIR(uG), cloneIR(lG)]]]]]
    // operands read where they stand (a local, a constant) keep the call's
    // arguments the reads a loop-invariant hoist sees (optimize/licm.js)
    if (plainRead(ui) && plainRead(li)) return strEqResult(typed(guard(ui, li), 'i32'))
    const u = tempI64('seq'), l = tempI64('seq'), uG = ['local.get', `$${u}`], lG = ['local.get', `$${l}`]
    const sets = canonLit(b)
      ? [['local.set', `$${u}`, ui], ['local.set', `$${l}`, li]]
      : [['local.set', `$${l}`, li], ['local.set', `$${u}`, ui]]
    return strEqResult(typed(['block', ['result', 'i32'], ...sets, guard(uG, lG)], 'i32'))
  }
  if (aStr && bStr) {
    inc('__str_eq')
    return strEqResult(typed(['call', '$__str_eq', asI64(va), asI64(vb)], 'i32'))
  }
  if ((bStr && rawA == null) || (aStr && rawB == null)) {
    const uVal = bStr ? va : vb, lVal = bStr ? vb : va   // u: unknown side, l: known string
    inc('__is_str_key', '__str_eq')
    const u = tempI64('seq'), l = tempI64('seq'), uG = ['local.get', `$${u}`], lG = ['local.get', `$${l}`]
    // On bit-mismatch, an SSO operand can't content-match anything (invariant
    // above) — one inline bit test skips the __is_str_key/__str_eq tail. Sound
    // for a non-string u too: the test only ever short-circuits to "not equal",
    // and a non-string never equals a string.
    // a canonical-looking other side against a canonical literal differs by its
    // bits from it, a string or not (a non-string never equals a string)
    const probe = ['if', ['result', 'i32'], ['call', '$__is_str_key', uG],
      ['then', ['call', '$__str_eq', uG, lG]],
      ['else', ['i32.const', 0]]]
    const strTail = canonLit(bStr ? b : a) ? ['if', ['result', 'i32'], canonical(uG), ['then', ['i32.const', 0]], ['else', probe]] : probe
    const tail = ctx.features.sso
      ? ['if', ['result', 'i32'],
          ['i64.ne', ['i64.and', ['i64.or', uG, lG], ['i64.const', ssoBitI64Hex()]], ['i64.const', 0]],
          ['then', ['i32.const', 0]],
          ['else', strTail]]
      : ['if', ['result', 'i32'], ['call', '$__is_str_key', uG],
          ['then', ['call', '$__str_eq', uG, lG]],
          ['else', ['i32.const', 0]]]
    // Source order: the unknown side is stored first only when it is the left operand.
    const sets = bStr
      ? [['local.set', `$${u}`, asI64(uVal)], ['local.set', `$${l}`, asI64(lVal)]]
      : [['local.set', `$${l}`, asI64(lVal)], ['local.set', `$${u}`, asI64(uVal)]]
    return strEqResult(typed(['block', ['result', 'i32'], ...sets,
      ['if', ['result', 'i32'], ['i64.eq', uG, lG],
        ['then', ['i32.const', 1]],
        ['else', tail]]], 'i32'))
  }
  // Fully dynamic operands retain their tagged kinds. Only loose equality
  // converts primitives and treats null and undefined as equal.
  inc(strict ? '__eq_strict' : '__eq')
  if (!strict) {
    const call = typed(['call', '$__eq', asI64(va), asI64(vb)], 'i32')
    return negate ? typed(['i32.eqz', call], 'i32') : call
  }
  // (one call of the helper, where nothing is laid out at the site)
  if (!ctx.transform.optimize?.inlineDynCalls) {
    const call = typed(['call', '$__eq_strict', asI64(va), asI64(vb)], 'i32')
    return negate ? typed(['i32.eqz', call], 'i32') : call
  }
  // Strict equality inline for the answers the operands' bits settle: equal bits are equal values (a NaN's own bits
  // excepted); a Number equals a Number of its value alone (0 and -0 differ by bits); two values of other bits, one an
  // object, a function or an atom, differ; and so do two packed strings (an AST walker compares its operator names this
  // way). A heap string, a BigInt and a value that may have moved are the helper's.
  const ia = tempI64('seq'), ib = tempI64('seq'), aG = ['local.get', `$${ia}`], bG = ['local.get', `$${ib}`]
  const ssoMask = i64Hex(LAYOUT.NAN_PREFIX_BITS | (BigInt(LAYOUT.TAG_MASK) << BigInt(LAYOUT.TAG_SHIFT)) | (BigInt(LAYOUT.SSO_BIT) << BigInt(LAYOUT.AUX_SHIFT)))
  const ssoString = i64Hex(LAYOUT.NAN_PREFIX_BITS | (BigInt(PTR.STRING) << BigInt(LAYOUT.TAG_SHIFT)) | (BigInt(LAYOUT.SSO_BIT) << BigInt(LAYOUT.AUX_SHIFT)))
  const isSso = g => ['i64.eq', ['i64.and', g, ['i64.const', ssoMask]], ['i64.const', ssoString]]
  const aF = ['f64.reinterpret_i64', aG], bF = ['f64.reinterpret_i64', bG]
  const byCall = ['i32.and', ['i32.shr_u', ['i32.const', TOLD_BY_CALL], ['i32.wrap_i64', ['i64.shr_u', aG, ['i64.const', LAYOUT.TAG_SHIFT]]]], ['i32.const', 1]]
  const eq = typed(['block', ['result', 'i32'],
    ['local.set', `$${ia}`, asI64(va)], ['local.set', `$${ib}`, asI64(vb)],
    ['if', ['result', 'i32'], ['i64.eq', aG, bG],
      ['then', ['i32.eqz', numberNanIR(['f64.reinterpret_i64', aG])]],
      ['else', ['if', ['result', 'i32'], ['f64.eq', aF, aF],
        ['then', ['f64.eq', aF, bF]],
        ['else', ['if', ['result', 'i32'], ['i32.or', ['i32.eqz', byCall], ['i32.and', isSso(aG), isSso(bG)]],
          ['then', ['i32.const', 0]],
          ['else', ['call', '$__eq_strict', aG, bG]]]]]]]], 'i32')
  return negate ? typed(['i32.eqz', eq], 'i32') : eq
}

// Whether `node` is a choice one side of which is a Boolean, whatever the others are (`true || x` of a name nothing kinds):
// emitted plainly, that side may be a raw 0 or 1.
function mayCarryRawBool(node) {
  if (!Array.isArray(node)) return false
  const op = node[0]
  if (op === '?:') return valTypeOf(node[2]) === VAL.BOOL || valTypeOf(node[3]) === VAL.BOOL ||
    mayCarryRawBool(node[2]) || mayCarryRawBool(node[3])
  if (op === '&&' || op === '||' || op === '??') return valTypeOf(node[1]) === VAL.BOOL || valTypeOf(node[2]) === VAL.BOOL ||
    mayCarryRawBool(node[1]) || mayCarryRawBool(node[2])
  return false
}

function emitStrictEq(a, b, negate) {
  // `typeof x === 'type'` (prepare rewrote the literal to a numeric code) — typeof
  // always yields a string, so strict and loose agree; reuse the loose lowering.
  const tc = emitTypeofCmp(a, b, negate ? 'ne' : 'eq'); if (tc) return tc
  // Strict equality against a `null` or `undefined` literal must match ONLY that
  // exact sentinel — `undefined === null` is false, unlike loose `==`. prepare
  // normalizes both to the value-wrapper form `[, v]` (op==null) where the *strict*
  // value of node[1] is the discriminator (=== null vs === undefined); the loose
  // isNullLit/isUndefLit predicates use `== null` and can't tell them apart, so key
  // off node[1] here — exactly as emit()'s literal value path does. A statically
  // non-nullish operand (known VAL) is neither sentinel, so fold to a constant.
  const sentinelOf = (n) => {
    if (!Array.isArray(n) || n[0] != null) return null
    if (n.length < 2 || n[1] === undefined) return 'undef'
    if (n[1] === null) return 'null'
    return null  // numeric / string literal value — not a nullish sentinel
  }
  const strictSentinel = (other, undef) => {
    if (valTypeOf(other) && !nullableOperand(other)) return effectFoldSeq([other], emitNum(negate ? 1 : 0))
    const test = undef ? isUndef : isNull, chk = methodTest(other, () => ['i32.const', 0], test) ?? test(asF64(emit(other)))
    return negate ? typed(['i32.eqz', chk], 'i32') : chk
  }
  const sa = sentinelOf(a), sb = sentinelOf(b)
  if (sb) return strictSentinel(a, sb === 'undef')
  if (sa) return strictSentinel(b, sa === 'undef')
  // Known, differing primitive classes can never be strictly equal — but the
  // operands still evaluate, in order (effectFoldSeq).
  const strictA = equalityKind(a, true), strictB = equalityKind(b, true)
  if (strictA && strictB && strictA !== strictB && (STRICT_PRIM.has(strictA) || STRICT_PRIM.has(strictB)))
    return effectFoldSeq([a, b], emitNum(negate ? 1 : 0))
  // Both sides statically BOOL: compare TRUTH VALUES, not raw bits — a boolean's
  // carrier varies by source (raw 0/1 from locals/comparisons, TRUE/FALSE atom out
  // of slots/hashes/JSON) and truthyIR normalizes both representations.
  if (strictA === VAL.BOOL && strictB === VAL.BOOL) {
    const cmp = typed(['i32.eq', truthyIR(emit(a)), truthyIR(emit(b))], 'i32')
    return negate ? typed(['i32.eqz', cmp], 'i32') : cmp
  }
  // One side statically BOOL, other side dynamic-unknown: strict equality is
  // IDENTITY. An unknown operand carries booleans as their TRUE/FALSE atom
  // (carrierF64 ingress) while numbers are raw — so `1 === true` must be false
  // even though the loose lowering's ToNumber would equate them. Compare bits:
  // the BOOL side boxes to its atom, the unknown side is compared verbatim.
  if ((strictA === VAL.BOOL) !== (strictB === VAL.BOOL) && (strictA == null || strictB == null)) {
    const bitsOf = (n, vt) => vt === VAL.BOOL ? carrierF64(n, emit(n)) : asF64(identityOf(n))
    const va = bitsOf(a, strictA), vb = bitsOf(b, strictB)
    const cmp = typed(['i64.eq', ['i64.reinterpret_f64', va], ['i64.reinterpret_f64', vb]], 'i32')
    return negate ? typed(['i32.eqz', cmp], 'i32') : cmp
  }
  // Same type (or dynamic-unknown): identical to loose `==`/`!=` EXCEPT the
  // conversions loose alone performs (null == undefined, a boolean beside a
  // number, a BigInt beside a number or string): emitLooseEq's `strict` flag
  // keeps a proven BigInt beside an unkinded partner on the box-identity
  // form (emitBigintEq) and routes the fully-dynamic fallback through
  // $__eq_strict instead of $__eq; every other fast path inside it already
  // agrees bit-for-bit with strict semantics.
  return emitLooseEq(a, b, negate, true)
}

// `a op b` where a side is a BigInt and the other one too, or a Number for certain (ES2024 7.2.13): two compare as words, a
// Number's integer literal among them, one with any other Number exactly. A side past its array's end is undefined, which
// orders with nothing: its read tells it, and no box is made. Null for any other partner, or a side that may be null: the
// shared helper takes the two as values of any kind.
function bigintOrder(a, b, va, vb, vta, vtb, i32op, f64op) {
  const bigA = vta === VAL.BIGINT, bigB = vtb === VAL.BIGINT, view = ctx.summary?.at(ctx.func.current)
  if (!bigA && !bigB) return null
  const kind = (n) => view?.kindOfExpr(n) ?? K.NONE
  const number = (n) => numLiteralNode(n) || tagOf(core(kind(n))) === K.NUMBER && !isNullable(kind(n))
  const lateA = bigA && nullableSide(a), lateB = bigB && nullableSide(b)
  if (!bigA && !number(a) || !bigB && !number(b) || lateA && hasTag(kind(a), K.NULLISH) || lateB && hasTag(kind(b), K.NULLISH)) return null
  const integer = (v) => isLit(v) && !v.unsigned && Number.isSafeInteger(litVal(v)) ? typed(['i64.const', litVal(v) || 0], 'i64') : null
  const wordA = bigA ? null : integer(va), wordB = bigB ? null : integer(vb), words = (bigA || wordA !== null) && (bigB || wordB !== null)
  const wide = words && wideBig(), op = !wide && (bigintUnsignedBound(a) || bigintUnsignedBound(b)) ? i32op.replace('_s', '_u') : i32op
  if (!words) { ctx.module.include('number'); inc('__cmp_i64_num') }
  const order = (x, y) => typed(wide ? [`i32.${op}`, wideCall('__big_cmp', 'i32', x, y), ['i32.const', 0]] : words ? [`i64.${op}`, x, y]
    : [`f64.${f64op}`, bigA ? ['call', '$__cmp_i64_num', x, y] : ['f64.neg', ['call', '$__cmp_i64_num', y, x]], ['f64.const', 0]], 'i32')
  const plain = (n, v, big, word) => big ? readI64(n, v) : word ?? asF64(v), never = () => typed(['i32.const', 0], 'i32')
  const left = () => plain(a, va, bigA, wordA), right = () => plain(b, vb, bigB, wordB)
  if (!lateA && !lateB && (words || bigA || isPureIR(va))) return order(left(), right())
  // (a read that may miss, beside a side free to be read where it hits)
  if (lateA && !lateB && isPureIR(vb)) return forkBigint(va, (bits) => order(bits, right()), never, 'i32')
  if (lateB && !lateA && isPureIR(va)) return forkBigint(vb, (bits) => order(left(), bits), never, 'i32')
  const keep = (n, v, big, word, late) => {
    if (late) { const h = holdBigint(v); return { steps: h.steps, big: h.big, value: h.bits } }
    if (word !== null) return { steps: [], big: null, value: word }
    const t = big ? tempI64('cmp') : temp('cmp')
    return { steps: [['local.set', `$${t}`, plain(n, v, big, null)]], big: null, value: typed(['local.get', `$${t}`], big ? 'i64' : 'f64') }
  }
  const x = keep(a, va, bigA, wordA, lateA), y = keep(b, vb, bigB, wordB, lateB), there = x.big && y.big ? ['i32.and', x.big, y.big] : x.big ?? y.big
  const cmp = order(x.value, y.value)
  return typed(['block', ['result', 'i32'], ...x.steps, ...y.steps,
    there === null ? cmp : ['if', ['result', 'i32'], there, ['then', cmp], ['else', ['i32.const', 0]]]], 'i32')
}

// `a op b` of a Number (the left one where `numA`) and a value of no type that may be a BigInt: a Number compares as it is;
// a BigInt the run tells, exactly; any other value as its number. One its box tells is asked for by a call, which answers
// the number that stands to the Number beside it as the BigInt does.
function besideNumber(va, vb, numA, f64op) {
  const v = numA ? vb : va, num = numA ? va : vb, t = temp('cmp'), held = isLit(num) ? null : temp('cmp')
  const y = held === null ? asF64(num) : typed(['local.get', `$${held}`], 'f64'), x = typed(['local.get', `$${t}`], 'f64')
  const order = (x, y) => typed([`f64.${f64op}`, ...(numA ? [y, x] : [x, y])], 'i32')
  const kept = held === null ? [] : [['local.set', `$${held}`, asF64(num)]]
  ctx.module.include('string')
  ctx.module.include('number')
  if (v.bigintRaw === true || typeof v.bigintFork === 'function') {
    const { steps, big, bits, value } = holdBigint(v)
    inc('__cmp_i64_num')
    return typed(['block', ['result', 'i32'], ...(numA ? [...kept, ...steps] : [...steps, ...kept]),
      ['if', ['result', 'i32'], big, ['then', order(['call', '$__cmp_i64_num', bits, y], ['f64.const', 0])], ['else', order(toNumF64(null, value), y)]]], 'i32')
  }
  inc('__num_beside')
  const set = ['local.set', `$${t}`, asF64(v)]
  return typed(['block', ['result', 'i32'], ...(numA ? [...kept, set] : [set, ...kept]),
    order(typed(['if', ['result', 'f64'], ['f64.eq', x, x], ['then', x], ['else', ['call', '$__num_beside', asI64(x), y]]], 'f64'), y)], 'i32')
}

// `a op b` of two texts, the order of their units (ES2024 7.2.13). Where one may be missing its bits are asked first: undefined
// orders with nothing, and null is the number 0, beside which the shared helper reads the other side as one.
function textOrder(a, b, va, vb, i32op, f64op) {
  const order = (x, y) => typed([`i32.${i32op}`, stringOps(a).cmp(x, y, ctx), ['i32.const', 0]], 'i32')
  const late = [a, b].map(nullableSide)
  if (!late[0] && !late[1]) return order(asF64(va), asF64(vb))
  const held = [temp('cmp'), temp('cmp')], at = (i) => typed(['local.get', `$${held[i]}`], 'f64')
  let missing = null, none = true
  for (let i = 0; i < 2; i++) if (late[i]) {
    const kind = ctx.summary?.at(ctx.func.current).kindOfExpr(i ? b : a) ?? K.NONE, test = isMissing(at(i), kind)
    missing = missing ? ['i32.or', missing, test] : test
    if (tagsOf(kind) === 0 || hasTag(kind, K.NULLISH)) none = false
  }
  if (!none) { ctx.module.include('string'); ctx.module.include('number'); inc('__cmp') }
  return typed(['block', ['result', 'i32'], ['local.set', `$${held[0]}`, asF64(va)], ['local.set', `$${held[1]}`, asF64(vb)],
    ['if', ['result', 'i32'], missing,
      ['then', none ? ['i32.const', 0] : [`f64.${f64op}`, ['call', '$__cmp', asI64(at(0)), asI64(at(1))], ['f64.const', 0]]],
      ['else', order(at(0), at(1))]]], 'i32')
}

/** Comparison op factory with constant folding. */
const cmpOp = (i32op, f64op, fn) => (a, b) => {
  // Number/Boolean payload kinds can still carry nullish atoms. Compare
  // their numeric values; ToNumber elides conversion for present carriers.
  const scalarNum = (n, v) => {
    const kind = resolveValType(n, valTypeOf, lookupValType)
    return v.type === 'f64' && (kind === VAL.NUMBER || kind === VAL.BOOL) ? toNumF64(n, v) : v
  }
  const va = scalarNum(a, emit(a)), vb = scalarNum(b, emit(b))
  // Skip the const-fold for `.unsigned` operands: `litVal` is the signed bit pattern
  // (-1, not 4294967295), so folding the order would be wrong. Fall through to the
  // f64 widen path below, which converts each operand by its own signedness.
  if (isLit(va) && isLit(vb) && !va.unsigned && !vb.unsigned) return emitNum(fn(litVal(va), litVal(vb)) ? 1 : 0)
  // String compare: NaN-boxed string pointers compare as NaN under f64.lt/gt
  // (always false), so without this the spec-correct `"a" < "b"` returns 0.
  // Route both-STRING operands through __str_cmp's three-way result, then apply
  // the same i32 sign op as numeric (lt_s/gt_s/le_s/ge_s vs 0).
  const vta = numericVal(resolveValType(a, valTypeOf, lookupValType))
  const vtb = numericVal(resolveValType(b, valTypeOf, lookupValType))
  // Date conversion may run own hooks and return either numeric domain.
  // Keep its number hint in the shared primitive comparator, before selecting
  // a BigInt payload or the timestamp-only fast path.
  // There a BigInt meets any other partner too (ES2024 7.2.13): null is 0, undefined
  // NaN, and a string goes through StringToBigInt (`10n < '1e1'` is false).
  const bigint = vta === VAL.BIGINT || vtb === VAL.BIGINT, date = vta === VAL.DATE || vtb === VAL.DATE
  const words = date ? null : bigintOrder(a, b, va, vb, vta, vtb, i32op, f64op)
  if (words) return words
  if (bigint || date && ctx.funcs.runtimeRoots.has('__jz_tp_num')) {
    ctx.module.include('string')
    ctx.module.include('number')
    inc('__cmp')
    return typed([`f64.${f64op}`, ['call', '$__cmp',
      asI64(carrierF64(a, taggedBigint(va))), asI64(carrierF64(b, taggedBigint(vb)))], ['f64.const', 0]], 'i32')
  }
  if (vta === VAL.STRING && vtb === VAL.STRING) return textOrder(a, b, va, vb, i32op, f64op)
  if (vta === VAL.DATE || vtb === VAL.DATE) return typed([`f64.${f64op}`, toNumF64(a, va), toNumF64(b, vb)], 'i32')
  // A numeric partner rules out lexicographic comparison. Coercion belongs
  // to the value contract, regardless of whether it came from a parameter,
  // call, or property read. toNumF64 already elides proven numeric carriers.
  const numA = vta === VAL.NUMBER || (vta == null && va.type === 'i32' && va.ptrKind == null)
  const numB = vtb === VAL.NUMBER || (vtb == null && vb.type === 'i32' && vb.ptrKind == null)
  if (numA !== numB) {
    // A side of no type that may be a BigInt orders with a Number mathematically (ES2024 7.2.13 step 4), which ToNumber
    // would refuse.
    if (mayBeBigint(numA ? b : a)) return besideNumber(va, vb, numA, f64op)
    // Both sides are evaluated before either is converted (ES2024 13.10.1, 7.2.13):
    // beside a Number on its left, or a literal on its right, a side converts where it
    // stands, by the reads its own node offers (ir/coerce.js toNumF64).
    if (numA) return typed([`f64.${f64op}`, asF64(va), toNumF64(b, vb)], 'i32')
    if (isLit(vb)) return typed([`f64.${f64op}`, toNumF64(a, va), asF64(vb)], 'i32')
    const ta = temp('cmp'), tb = temp('cmp')
    return typed(['block', ['result', 'i32'],
      ['local.set', `$${ta}`, asF64(va)], ['local.set', `$${tb}`, asF64(vb)],
      [`f64.${f64op}`, toNumF64(a, typed(['local.get', `$${ta}`], 'f64')),
        toNumF64(b, typed(['local.get', `$${tb}`], 'f64'))]], 'i32')
  }
  if (numA && numB) {
    const intCmp = foldIntCompare(f64op, va, vb)
    if (intCmp) return intCmp
  }
  // Every remaining non-numeric pair may compare as strings after
  // ToPrimitive. Keep the common two-number check inline; share coercion,
  // string dispatch and unordered handling across all four operators.
  if (!numA && !numB) {
    ctx.module.include('string')
    ctx.module.include('number')
    const ta = temp('cmp'), tb = temp('cmp')
    inc('__cmp')
    const getA = ['local.get', `$${ta}`], getB = ['local.get', `$${tb}`]
    const slow = [`f64.${f64op}`, ['call', '$__cmp',
      ['i64.reinterpret_f64', getA], ['i64.reinterpret_f64', getB]], ['f64.const', 0]]
    const result = vta == null && vtb == null
      ? ['if', ['result', 'i32'], ['i32.and', ['f64.eq', getA, getA], ['f64.eq', getB, getB]],
        ['then', [`f64.${f64op}`, getA, getB]], ['else', slow]] : slow
    return typed(['block', ['result', 'i32'],
      ['local.set', `$${ta}`, asF64(taggedBigint(va))],
      ['local.set', `$${tb}`, asF64(taggedBigint(vb))], result], 'i32')
  }
  return typed([`f64.${f64op}`, asF64(va), asF64(vb)], 'i32')
}

// Loose `==` of a certain number `num` against `other`. A static string is
// its ToNumber. A partner of no static kind is compared inline when it is a
// genuine number; the NaN-boxed remainder (a boolean atom, a boxed BigInt, a
// string, a sentinel, a heap kind) goes to $__eq_num. Both operands evaluate
// once, in source order (`numLeft`).
function looseNumberEq(num, other, otherIR, otherVt, negate, numLeft) {
  const fin = cmp => negate ? typed(['i32.eqz', cmp], 'i32') : cmp
  if (otherVt === VAL.STRING && !nullableOperand(other)) {
    const n = asF64(num), o = toNumF64(other, asF64(otherIR))
    return fin(typed(['f64.eq', ...(numLeft ? [n, o] : [o, n])], 'i32'))
  }
  inc('__eq_num')
  const lit = isLit(num)
  const n = lit ? null : temp('eqn'), o = temp('eqo')
  const nG = () => lit ? asF64(num) : ['local.get', `$${n}`], oG = ['local.get', `$${o}`]
  const setN = lit ? [] : [['local.set', `$${n}`, asF64(num)]]
  const setO = [['local.set', `$${o}`, asF64(otherIR)]]
  const cmp = typed(['if', ['result', 'i32'], ['f64.eq', oG, oG],
    ['then', ['f64.eq', nG(), oG]],
    ['else', ['call', '$__eq_num', nG(), ['i64.reinterpret_f64', oG]]]], 'i32')
  return typed(['block', ['result', 'i32'], ...(numLeft ? [...setN, ...setO] : [...setO, ...setN]), fin(cmp)], 'i32')
}

function bigintUnsignedBound(expr) {
  // Self-describing literal carries the unsigned-64 decimal (`BigInt.asUintN(64,…)`,
  // so 1–20 digits, always ≤ 2^64-1). Detect the high-unsigned range (> 2^63-1) by
  // decimal magnitude — the kernel can't parse large decimals back to BigInt.
  if (Array.isArray(expr) && expr[0] === 'bigint') {
    const s = expr[1]
    return s.length > 19 || (s.length === 19 && s > '9223372036854775807')
  }
  const n = bigintConstValue(expr)
  return n != null && n > 0x7fffffffffffffffn && n <= 0xffffffffffffffffn
}

function bigintConstValue(expr) {
  if (typeof expr === 'bigint') return expr
  if (!Array.isArray(expr)) return null
  if (expr[0] == null && typeof expr[1] === 'bigint') return expr[1]
  if (expr[0] === 'u-') {
    const n = bigintConstValue(expr[1])
    return n == null ? null : -n
  }
  return null
}
export const comparisonOps = {
  // === Comparisons (always i32 result) ===

  '==': (a, b) => emitLooseEq(a, b, false),
  '!=': (a, b) => emitLooseEq(a, b, true),
  'instanceof': (a, rhs) => emitInstanceof(a, rhs),
  '===': (a, b) => emitStrictEq(a, b, false),
  '!==': (a, b) => emitStrictEq(a, b, true),
  '<':  cmpOp('lt_s', 'lt', (a, b) => a < b),
  '>':  cmpOp('gt_s', 'gt', (a, b) => a > b),
  '<=': cmpOp('le_s', 'le', (a, b) => a <= b),
  '>=': cmpOp('ge_s', 'ge', (a, b) => a >= b),

}
