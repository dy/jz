/**
 * Cross-family emitter helpers with ≥2 real consumers (verified by the property-level dependency scan in .work/emit-split.md, not proximity): stringOps/isI32Num/isNumArm (Arithmetic + Bitwise + Logical), CMP_SET/isCmp/BOOL_EXPR_OPS/isCanonicalBoolExpr (dispatch's toBool + Logical's &&/||), eagerSelectOK/selectOK/boolEagerBody (same dual use), REF_EQ_KINDS (Comparisons' emitLooseEq + Logical's ?:), isLit1/foldOperandPure (Arithmetic's % + Comparisons' emitTypeofCmp/effectFoldSeq).
 *
 * @module compile/emit/shared
 */

import { MUTATE_OPS, REFS_THROUGH_ARROWS, some, walkAst } from '../../ast.js'
import { jsstring } from '../../abi/string.js'
import { ctx, getFactStore, holds } from '../../ctx.js'
import { pureMath } from '../../evaluation-effects.js'
import { dataDependentFlag, hasExpensiveOp, isPureIR, mintsBigint, resolveValType, tempI32, tempI64, typed } from '../../ir.js'
import { censusMaybeUndefined, hasAmbiguousBoolMerge, valTypeOf } from '../../kind.js'
import { VAL, lookupValType, repOf, repOfGlobal } from '../../reps.js'
import { plannedTypedStorageCtor } from '../typed-storage-plan.js'
import { typedIdxProven } from '../../type.js'
import { K, core, hasTag, isNullable, valOf } from '../../summary/kind.js'
import { inBoundsElemKind } from '../../type/canonical-bounds.js'

/** An in-bounds read is present only if the array's elements are too. */
export function isPresentArrayElement(source) {
  const elem = inBoundsElemKind(ctx, source)
  return elem != null && !isNullable(elem)
}

/** What the flow records of a value of type `vt` and kind `k`: the kind, where it says the type and beside it whether the
 *  value may be missing. A BigInt that may be missing, or a Number (an operation's absent arm), is what its kind says: it
 *  has no type. */
export const flowFact = (vt, k) => k != null && (vt === VAL.BIGINT || valOf(vt === VAL.NUMBER ? core(k) : k) === vt) ? k : vt

/** Captured receivers retain the facts their builtin emitter consumes. */
export function copyReceiverFacts(source, target) {
  holds(target, source)
  const kind = valTypeOf(source), ctor = plannedTypedStorageCtor(ctx, source)
  if (kind) ctx.func.localValTypesOverlay.set(target, kind)
  mintsBigint(target, true)
  if (ctor) (ctx.func.localTypedElemsOverlay ||= new Map()).set(target, ctor)
  // what a guard proved of the name holds of its value (`n instanceof N && n.make(h())`: a call of N's `make`)
  const proven = typeof source === 'string' ? ctx.func.refinements?.get(source) : null
  if (proven) ctx.func.refinements.set(target, proven)
  // (of this function's temporary alone: another's of the same name holds what it holds)
  const regex = ctx.runtime.regex?.literalOf(source)
  if (regex) (ctx.func.heldRegexes ??= new Map()).set(target, regex)
}

// Presence is independent of payload kind. Bounds, array holes and census
// nullish facts keep sentinel equality live even when present values are numeric.
export const nullableOperand = (n) => {
  if (typeof n === 'string' && (repOf(n)?.nullable || repOfGlobal(n)?.nullable)) return true
  // A construct-then-fill numeric array (`new Array(n)`, `a[i] = expr`): an unwritten
  // slot is a hole that reads undefined, whatever the element claim.
  if (Array.isArray(n) && n[0] === '[]' && typeof n[1] === 'string' && repOf(n[1])?.arrayHoles) return true
  if (Array.isArray(n) && n[0] === '[]' && n.length === 3
      && typeof n[1] === 'string' && lookupValType(n[1]) === VAL.TYPED) {
    // A statically in-range OUTER access can still miss when its direct index
    // is itself a checked typed read (`out[count[d]]`, d OOB). Keep identity
    // tests live so the propagated miss bit can produce `undefined`.
    if (Array.isArray(n[2]) && n[2][0] === '[]' && typeof n[2][1] === 'string' &&
        lookupValType(n[2][1]) === VAL.TYPED && !typedIdxProven(n[2][1], n[2][2], n[2])) return true
    return !typedIdxProven(n[1], n[2], n)
  }
  if (censusMaybeUndefined(n)) return true
  // The summary carries presence beside the kind: an element or slot read
  // whose producers include a nullish (`xs.map(v => bits(v))`, bits
  // returning null or a string) is nullable whatever its present kind.
  return ctx.summary?.at(ctx.func.current)?.mayBeNullishExpr(n) === true
}

// A side of a relational comparison that may be null or undefined where it
// stands: one a guard proves present or of a kind (`typeof n === 'bigint' &&
// n > 0x7fffffffffffffffn`) is neither.
export const nullableSide = (n) => {
  const r = typeof n === 'string' ? ctx.func.refinements?.get(n) : null
  return !(r?.notNullish || r?.val != null) && nullableOperand(n)
}

/** What `typeof e` answers without the run: a BigInt or a Boolean that is there, whose raw carrier spells
 *  any tag, or another kind the operand's type names. Null where it may be missing. */
export const typeofKind = (e) => {
  if (hasAmbiguousBoolMerge(e)) return null
  const vt = resolveValType(e, valTypeOf, lookupValType)
  if (vt !== VAL.BIGINT && vt !== VAL.BOOL) return vt
  // (`-x` is typed the BigInt x is, and is a Number where x is missing)
  return nullableSide(e) || vt === VAL.BIGINT && Array.isArray(e) && hasTag(ctx.summary?.at(ctx.func.current)?.kindOfExpr(e) ?? K.NONE, K.NUMBER) ? null : vt
}

export const stringOps = (node) => {
  const rep = typeof node === 'string' ? repOf(node) : null
  return rep?.carrier === 'jsstring' ? jsstring.ops : ctx.abi.string.ops
}


// === Emitter state & operand classification ===

// Current emission "expect" mode ('void' or null); set by emit(), read by
// compound-assignment emitters (here and in emit-assign.js — shared via ctx so
// the module graph stays acyclic) to decide between value-returning and
// side-effect-only forms. Transient: meaningful only within one dispatch.

// A genuine i32 *number* — safe for the i32 fast path in arithmetic/bitwise
// operators. An unboxed pointer (object/array/string/closure local kept as a
// raw i32 handle) is *also* i32-typed but carries `.ptrKind`; treating it as a
// number would compute on raw pointer bits. A ptrKind-carrying operand must
// instead route through ToNumber (`toNumF64`), which performs ToPrimitive.
export const isI32Num = (v) => v.type === 'i32' && v.ptrKind == null

// Is an emitted arm `v` (AST `node`) a plain NUMBER? The predicate the two-arm merges
// (?:, ??) share to decide canon: an i32 number, NUMBER-tagged IR, or a NUMBER
// value-type qualifies; a pointer/opaque arm does not. `vt` is the node's resolved
// value-type — pass it when already computed to avoid the re-resolve.
export const isNumArm = (v, node, vt = resolveValType(node, valTypeOf, lookupValType)) =>
  isI32Num(v) || v.valKind === VAL.NUMBER || vt === VAL.NUMBER

export const CMP_SET = new Set(['>', '<', '>=', '<=', '==', '!=', '!'])
export const isCmp = n => Array.isArray(n) && CMP_SET.has(n[0])
const BOOL_EXPR_OPS = new Set(['>', '<', '>=', '<=', '==', '!=', '===', '!==', '!'])
export const isCanonicalBoolExpr = n => Array.isArray(n) &&
  (BOOL_EXPR_OPS.has(n[0]) ||
    ((n[0] === '&&' || n[0] === '||' || n[0] === '__eager&&' || n[0] === '__eager||') &&
      isCanonicalBoolExpr(n[1]) && isCanonicalBoolExpr(n[2])))
// Eager-select gate: pure (no trap/effect) AND cheap. isPureIR alone admits f64.div/
// f64.sqrt — correct for `select` (no trap), but eagerly computing a division/sqrt-
// bearing arm that a branch would have skipped can cost more than a mispredict. Every
// select-gate call site (below, and the post-watr if→select fold in optimize/index.js)
// uses this instead of a bare isPureIR check.
export const eagerSelectOK = (...ns) => ns.every(n => isPureIR(n) && !hasExpensiveOp(n))
// May two i32 operands share one i32 `if`/`select` join? Both plain (numbers,
// bools), or both one pointer kind and aux. A pointer beside a plain value, or
// two pointer kinds, must box each arm by its own kind instead: the single
// widening downstream of a joined i32 converts a pointer's offset numerically
// (`typeof` → "number", a store through it traps). Returns the tagger that
// carries the shared pointer kind onto the joined node, or null.
export const i32JoinRep = (a, b) => {
  const bothPlain = a.ptrKind == null && b.ptrKind == null
  const samePtr = a.type === 'i32' && b.type === 'i32' && a.ptrKind != null && a.ptrKind === b.ptrKind && (a.ptrAux ?? null) === (b.ptrAux ?? null)
  if (!bothPlain && !samePtr) return null
  return (n) => {
    if (samePtr) { n.ptrKind = a.ptrKind; if (a.ptrAux != null) n.ptrAux = a.ptrAux }
    return n
  }
}
// A `select` evaluates BOTH ARMS BEFORE its condition (wasm operand order), so a
// condition that writes what an arm reads would hand that arm the old value:
// `(t = h + n - 1) >= D ? t - D : t`. Arms admitted by eagerSelectOK read only
// locals and globals (no loads, no calls), so those writes are the ones that
// matter; a call in the condition may write any global.
export const condWritesArmReads = (cond, ...arms) => {
  const written = new Set()
  let calls = false
  some(cond, n => {
    const op = n[0]
    if (op === 'local.set' || op === 'local.tee' || op === 'global.set') written.add(n[1])
    else if (op === 'call' || op === 'call_indirect' || op === 'return_call') calls = true
    return false
  }, REFS_THROUGH_ARROWS)
  if (!written.size && !calls) return false
  return arms.some(arm => some(arm, n => (n[0] === 'local.get' && written.has(n[1]))
    || (n[0] === 'global.get' && (calls || written.has(n[1]))), REFS_THROUGH_ARROWS))
}
// May `cond ? b : c` be a `select`? Its arms must be eager-safe (eagerSelectOK),
// the condition must write nothing they read (above), and the condition is a cost
// axis of its own: one that lowers to a nested value-`if` over a memory load
// (dataDependentFlag, ir.js: the short-circuit `&&`/`||` shape) pays load latency
// unconditionally when fed eagerly into `select`, where the lazy if/else it came
// from would only pay it when the fast clause passed. Every `?:` select site
// goes through this gate before choosing `select` over `if`.
export const selectOK = (cond, ...arms) => eagerSelectOK(...arms) && !dataDependentFlag(cond) && !condWritesArmReads(cond, ...arms)
// Eager boolean chains win in leaf numeric kernels but regress orchestration/
// compiler code whose first guard usually rejects before a costly RHS. Keep
// the latency trade in call-free bodies; nested closures are separate bodies.
// Memoised per body (AdHocMemo retirement — ctxfunc-survey.md §2/§5: WeakMap
// on body identity, getFactStore().boolEager, same idiom as type.js's
// inBoundsCharCodeAt). The cached value is a boolean, so the lookup uses
// `.has()`, not truthiness — `false` is a valid cached result. A non-array
// body can't be a WeakMap key; `walk` itself no-ops on one (never sets
// `calls`), so the vacuous answer is `true`, returned uncached.
export const boolEagerBody = () => {
  const body = ctx.func.body
  if (!Array.isArray(body)) return true
  const cache = getFactStore().boolEager
  if (cache.has(body)) return cache.get(body)
  let calls = false
  // body itself may be an arrow (curried fn value: `a => b => …`) — the root
  // is still probed for its own children; only a NESTED arrow is a boundary.
  walkAst(body, { enter: (n, parent) => {
    if (calls) return false
    if (parent !== null && n[0] === '=>') return false
    if (n[0] === '()' || n[0] === 'new') { calls = true; return false }
  } })
  const result = !calls
  cache.set(body, result)
  return result
}

// Pointer kinds for which JS `==` / `!=` is pure reference equality — i.e. i64 bit
// compare of the NaN-box is equivalent to __eq. Excludes STRING (content compare for
// heap strings) and BIGINT (content compare).
export const REF_EQ_KINDS = new Set([
  VAL.ARRAY, VAL.OBJECT, VAL.SET, VAL.MAP,
  VAL.BUFFER, VAL.TYPED, VAL.CLOSURE, VAL.REGEX, VAL.DATE,
])

export const isLit1 = (n) => Array.isArray(n) && n[0] == null && n[1] === 1

// Effect-preserving constant fold (re-audit P0): a statically-decided
// comparison still evaluates its operands exactly once, in source order —
// JS sequences operand evaluation before comparing, so a fold that skips
// an effectful operand erases `(n++, 0n)`-class effects and thrown
// exceptions. Pure operands — bare names and literal nodes (jz has no
// getters; locals and literals cannot observe evaluation) — keep the
// zero-cost direct constant.
export const foldOperandPure = (n) => typeof n === 'string' || !Array.isArray(n) ||
  n[0] == null || n[0] === 'str' || n[0] === 'bigint'

// No writes, calls, closures or explicit throw. Loads, member reads and arithmetic
// may still trap, so this does not prove an expression safe to speculate.
const SIDE_EFFECT_OPS = new Set([...MUTATE_OPS, '()', '=>', 'throw', 'new', 'await', 'yield'])
const effectFree = (n, math) => {
  if (!Array.isArray(n)) return true
  if (typeof n[0] === 'string' && SIDE_EFFECT_OPS.has(n[0]) && !(math && n[0] === '()' && pureMath(n[1]))) return false
  for (let i = 1; i < n.length; i++) if (!effectFree(n[i], math)) return false
  return true
}
export const isSideEffectFree = (n) => effectFree(n, false)
// The same, a call of Math's pure functions let through: its value costs a call to repeat, and
// evaluating it writes nothing (the conversions of its arguments are evaluation-effects.js runsConversion's).
export const writesNothing = (n) => effectFree(n, true)

// The remainder of a non-negative word by a positive runtime word `m`: a dividend
// below m is its own remainder, one below 2m its difference with m, and only
// the others divide. A ring's step `(p + 1) % m` stays below m but at its wrap,
// which is m itself; a counter `i % seg` over two segments stays below 2m. The
// hardware division is 20 to 40 cycles on the loop's carried path; the tests are
// a compare each, predicted. (Unsigned tests: a dividend at or past 2^31 is no
// word of a non-negative value, and m is positive, so `t <u m` is `0 <= t < m`.
// A dividend below zero fails both and divides, where `t - m` stays in the word:
// a ring's tap behind its cursor, emit/dispatch.js tryI32Index.) `op` names the
// width: a dividend with no word, `(p + k) % m` of a cursor that may stand at the
// word's top, takes the same compares of its 64-bit integers.
export const belowDivisorRem = (op, pa, pb) => {
  const w = op.slice(0, 3), tmp = () => `$${w === 'i64' ? tempI64('rem') : tempI32('rem')}`
  const t = tmp(), m = Array.isArray(pb) && (pb[0] === 'local.get' || pb[0] === 'global.get' || pb[0] === w + '.const') ? null : tmp()
  const mGet = m ? ['local.get', m] : pb, s = tmp()
  return typed(['if', ['result', w], [w + '.lt_u', ['local.tee', t, pa], m ? ['local.tee', m, pb] : pb],
    ['then', ['local.get', t]],
    ['else', ['if', ['result', w], [w + '.lt_u', ['local.tee', s, [w + '.sub', ['local.get', t], mGet]], mGet],
      ['then', ['local.get', s]],
      ['else', [op, ['local.get', t], mGet]]]]], w)
}

// A dividend made of names and literals by sums and differences alone (a ring's cursor and its
// offsets, `w + len - d`) stays near its divisor, where the compares above answer; one with a
// product or anything else in it ranges over its quotients, and divides.
export const sumOfNames = (e) => typeof e === 'string' || Array.isArray(e) && (e[0] == null && typeof e[1] === 'number' ||
  e[0] === '()' && e.length === 2 && sumOfNames(e[1]) || (e[0] === '+' || e[0] === '-') && e.length === 3 && sumOfNames(e[1]) && sumOfNames(e[2]))

// The dividends of the remainders a value written to `name` wraps it by, round after round of a loop:
// `ph = (ph + inc) % 1`, and both of `ph = ((ph + inc) % 1 + 1) % 1`, the remainder that is never negative.
// What a remainder left is below its divisor, so the next dividend is as near it as the step is small. The
// value's sums, differences and remainders are walked down to the name; a product, a call or an element
// ends the walk. The loop carries the name: one its body declares is a value of its own each round, the
// data's (`let v = x[i] * 3; v = v % 1`), and no loop about the write carries nothing.
const adds = (e, name, out) => {
  if (e === name) return true
  if (!Array.isArray(e)) return false
  if (e[0] === '()' && e.length === 2) return adds(e[1], name, out)
  if ((e[0] === '+' || e[0] === '-') && e.length === 3) { const l = adds(e[1], name, out), r = adds(e[2], name, out); return l || r }
  if (e[0] !== '%' || e.length !== 3 || !adds(e[1], name, out)) return false
  out.push(e[1])
  return true
}
// A name the round declares and hands to a carried name as the one read of it (`const next = (ph + inc) % 1;
// ph = next`) is that name's next value: its initializer wraps the carried name as the write would.
// (`seen`: the name's occurrences, its declaration's and the handing's, two where nothing else reads it)
const handedTo = (body, name) => {
  let to = null, seen = 0
  const walk = (n) => {
    if (n === name) { seen++; return }
    if (!Array.isArray(n) || n[0] == null || n[0] === 'str') return
    if (n[0] === '=' && n.length === 3 && n[2] === name && typeof n[1] === 'string' && n[1] !== name) to = to === null ? n[1] : undefined
    for (let i = 1; i < n.length; i++) walk(n[i])
  }
  walk(body)
  return seen === 2 && typeof to === 'string' ? to : null
}
// Whether a remainder heads the value or one of its sums: the one shape `adds` collects, tested
// before the loop's body is walked for the names it declares.
const remIn = (e) => Array.isArray(e) && (e[0] === '%' && e.length === 3 ||
  (e[0] === '+' || e[0] === '-') && e.length === 3 && (remIn(e[1]) || remIn(e[2])) || e[0] === '()' && e.length === 2 && remIn(e[1]))
export const wrapsOf = (name, val) => {
  if (typeof name !== 'string' || !remIn(val)) return null
  const loop = ctx.func.stack.findLastIndex(f => f.loop)
  if (loop < 0) return null
  const body = ctx.func.stack[loop].bodyNode
  const declared = (x) => some(body, n => (n[0] === 'let' || n[0] === 'const') && n.some(d => d === x || Array.isArray(d) && d[0] === '=' && d[1] === x))
  const target = declared(name) ? handedTo(body, name) : name
  if (target == null || target !== name && declared(target)) return null
  const out = []
  adds(val, target, out)
  return out.length ? out : null
}
