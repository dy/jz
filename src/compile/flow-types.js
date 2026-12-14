/**
 * Flow-sensitive type refinement.
 *
 * A `typeof x === 'string'` guard, an `instanceof` check, or an `Array.isArray(x)`
 * call inside an `if` cond proves something about `x` in the then-branch. Encoded
 * here as a `name → {val?, notString?}` Map (the "refinements" set) installed into
 * `ctx.func.refinements` for the duration of the branch.
 *
 * Lifecycle: every emit site that descends into a conditional branch wraps the
 * inner emit() in `withRefinements(refs, body, () => emit(b))`. Saves/restores
 * the prior ctx state and skips refinement for names reassigned inside `body`
 * (refinement would be unsound).
 *
 * Read side: lookupValType (src/reps.js) checks ctx.func.refinements first —
 * see its lookup-priority docs.
 *
 * Every variable write invalidates its earlier flow kind immediately, including assignments nested
 * in expressions. The next operand cannot read a stale kind. Captured mutable cells keep their
 * joined kind because a call can change them between operands.
 *
 * @module compile/flow-types
 */

import { ctx, getFactStore } from '../ctx.js'
import { VAL, lookupValType, repOf } from '../reps.js'
import { isReassigned, TYPEOF, typeofPredicate, isNumberGuard, walkAst, MUTATE_OPS, isBrand, some, collectAssignedNames } from '../ast.js'
import { constIntExpr, intExprRange } from '../static.js'
import { isNullishLit } from '../ir/classify.js'
import { TYPED_ELEM_NAMES } from '../../layout.js'
import { mayHoldHostValue } from './func-exports.js'
import { runsAccessor, runsConversion } from '../evaluation-effects.js'

// `bigint`: BigInt is the one VAL kind with no runtime NaN-box tag (see
// kind.js VT['?:']'s own comment on this), but `typeof x === 'bigint'` still
// has a real (heuristic: finite, nonzero, sub-normal-magnitude f64) runtime
// check — emitTypeofCmp (src/compile/emit.js TYPEOF.bigint arm) — the SAME
// heuristic every other BigInt-carrier consumer in the compiler already
// trusts, and the guard is the idiomatic way a parameter disambiguates
// BigInt-vs-Number (watr's uleb/limits `v => { if (typeof v === 'bigint')
// return v; … return BigInt(str) }`).
const TYPEOF_CODE_TO_VAL = { [TYPEOF.number]: VAL.NUMBER, [TYPEOF.string]: VAL.STRING, [TYPEOF.function]: VAL.CLOSURE, [TYPEOF.bigint]: VAL.BIGINT }
// `typeof x === 'function'` holds for a host function too (module/core.js
// `__ext_callable`), which a closure call cannot reach: the test proves a
// closure only where x, of summary kind `k`, holds no host value.
const typeofVal = (code, k) => code === TYPEOF.function && mayHoldHostValue(k) ? undefined : TYPEOF_CODE_TO_VAL[code]

/** Walk a boolean condition gathering refinements implied for the `sense` branch
 *  (sense=true = then-branch, sense=false = else-branch). `out` is a Map mutated
 *  in place; returns the same Map for chaining. */
// Whether evaluating `n` may run code of the program's own: a call, a construction,
// an accessor, or a conversion that calls a method.
const runsCode = (n, view) => some(n, x => x[0] === '()' || x[0] === '?.()' || x[0] === 'new' || runsAccessor(view, x) || runsConversion(view, x))
const HEAP_VALS = new Set([VAL.ARRAY, VAL.OBJECT, VAL.TYPED, VAL.MAP, VAL.SET, VAL.BUFFER, VAL.CLOSURE, VAL.HASH, VAL.DATE, VAL.REGEX])
const PRESENT = { notNullish: true }
const isParam = (name) => { const ps = ctx.func.current?.params; if (ps) for (const p of ps) if (p.name === name) return true; return false }
/** Whether `name` may change while `code` runs, other than by its own writes:
 *  a captured cell, or a module binding a function assigns, where `code` calls. */
// (`code` a function of no arguments: the code, built only where the name can change)
export const assignedOver = (name, code, view = ctx.summary?.at(ctx.func.current)) =>
  (ctx.func.boxed?.has(name) || !ctx.func.locals?.has(name) && !isParam(name) && ctx.scope.globals?.has(name) && view?.fnAssigns?.(name) === true) &&
  runsCode(typeof code === 'function' ? code() : code, view)
/** What a guard's `fact` about `name` is worth over `code`. A captured cell, and a
 *  module binding a function assigns, can change at any call `code` makes: the
 *  fact holds over code that runs none (`if (typeof X === 'number') { w(); X + 1 }`
 *  added a string as a number). That a heap value is present stays: a read through
 *  null is the program's error. Null where nothing of it holds. */
export const heldOver = (name, fact, code, view = ctx.summary?.at(ctx.func.current)) => {
  if (!assignedOver(name, code, view)) return fact
  const k = fact.notNullish ? view?.bindingKindOf?.(name) : null
  return k != null && HEAP_VALS.has(ctx.summary.coreValOfKind(k)) ? PRESENT : null
}
// The name a loose comparison with `null` or `undefined` tests (`x == null`, `undefined != x`)
const nullish = (n) => isNullishLit(n) || n === 'undefined' || n === 'null'
const missingOf = (c) => typeof c[1] === 'string' && nullish(c[2]) ? c[1] : typeof c[2] === 'string' && nullish(c[1]) ? c[2] : null
// a call, a construction, a closure or a write inside a condition
const effectful = (n) => Array.isArray(n) && (n[0] === '()' || n[0] === '?.()' || n[0] === 'new' || n[0] === '=>' || MUTATE_OPS.has(n[0]) || n.slice(1).some(effectful))
// What the later side of a condition writes is no longer what the earlier side tested:
// `i < n && s[i++] !== 0` leaves `i` at n in the body it guards.
const moved = (n, out) => {
  if (!out.size) return
  if (some(n, x => MUTATE_OPS.has(x[0]))) for (const name of collectAssignedNames(n, new Set())) out.delete(name)
  // (and what it runs may assign: `typeof X === 'number' && w() && X + 1`)
  for (const [name, fact] of out) { const held = heldOver(name, fact, n); if (held === null) out.delete(name); else if (held !== fact) out.set(name, held) }
}
export function extractRefinements(cond, out, sense = true) {
  // a name tested for its truth: on the arm it holds neither undefined nor null
  if (typeof cond === 'string') { if (sense) mergeRefinement(out, cond, { notNullish: true }); return out }
  if (!Array.isArray(cond)) return out
  const op = cond[0]
  // ! flips sense
  if (op === '!') return extractRefinements(cond[1], out, !sense)
  // `(d = ops[i++])` as a condition: on the path it guards the assigned name
  // holds a truthy value, so its summary kind reads without its nullish part
  // (lookupValType, reps.js). A loop body whose test assigns its cursor reads
  // the cursor's shape directly, with no nullish guard per member.
  if (op === '=' && typeof cond[1] === 'string') { if (sense) mergeRefinement(out, cond[1], { notNullish: true }); return out }
  // && under positive sense refines with union of both branches.
  // || under negative sense (De Morgan) similarly refines the else-branch.
  if (op === '&&' && !sense) {
    const rejected = numberRangeTest(cond)
    if (rejected) mergeRefinement(out, rejected.name, { excludedNumberRange: rejected.range })
    return out
  }
  // (an eager conjunction or disjunction of comparisons, plan/inline.js: the same truth, both sides
  // evaluated; one with an effect in it refines nothing, as a named guard with an effect proves nothing)
  const eager = (op === '__eager&&' || op === '__eager||') && !effectful(cond)
  if ((op === '&&' || eager && op === '__eager&&') && sense)  { extractRefinements(cond[1], out, true);  moved(cond[2], out); extractRefinements(cond[2], out, true);  return out }
  if ((op === '||' || eager && op === '__eager||') && !sense) { extractRefinements(cond[1], out, false); moved(cond[2], out); extractRefinements(cond[2], out, false); return out }
  // typeof x == 'number' | 'string' | 'function' — sense must be positive for "==", negative for "!="
  // Ordered int compares refine a name's closed integer hull for the guarded
  // arm (`x >= 0 && x < W` → x ∈ [0, W-1] inside the chain — the int twin of
  // the discriminant refinements; trace's dominating bounds conjuncts).
  // Consumers (intExprRange via mul/div/index proofs) are gated on the name
  // being i32-typed, so the int tightening (K−1 for `<`) is sound there.
  if (op === '<' || op === '<=' || op === '>' || op === '>=') {
    refineIntCompareRange(op, cond[1], cond[2], out, sense)
    return out
  }
  if ((op === '==' || op === '===' || op === '!=' || op === '!==')) {
    const positiveEq = (op === '==' || op === '===') ? sense : !sense
    if (positiveEq) refineIntegerDiscriminant(cond[1], cond[2], out)
    else excludeIntegerDiscriminant(cond[1], cond[2], out)
    refineBitField(cond[1], cond[2], out, positiveEq)
    // `x != null` on its arm, `x == null` off it: x is neither undefined nor null
    const missing = !positiveEq && (op === '==' || op === '!=') ? missingOf(cond) : null
    if (missing) mergeRefinement(out, missing, { notNullish: true })
    const tp = typeofPredicate(cond)
    if (tp) {
      const wantPositive = tp.eq ? sense : !sense
      if (wantPositive) {
        const val = typeofVal(tp.code, ctx.summary?.at(ctx.func.current)?.kindOfExpr(tp.name))
        if (val) mergeRefinement(out, tp.name, { val })
      } else if (tp.code === 'string' || tp.code === TYPEOF.string) {
        // Negative branch of typeof-string guard (e.g. post `if (typeof x === 'string') return`)
        // proves the binding is not a primitive string in the suffix scope — feeds B4's
        // length / subscript dispatch elision the same way write-shape evidence does.
        mergeRefinement(out, tp.name, { notString: true })
      }
    }
    return out
  }
  // Type-predicate calls under positive sense — refine by the asserted VAL.
  // Callee may be the flattened string 'Array.isArray' or the raw ['.', 'Array',
  // 'isArray'] pair. jzify passes Array/Map/Set/TypedArray/ArrayBuffer/Error-family
  // `instanceof` straight through as a real `['instanceof', name, rhs]` node (see
  // the case just below), but this arm stays for any other caller still shaped
  // as a direct predicate call.
  if (op === '()' && sense && typeof cond[2] === 'string') {
    const callee = cond[1]
    const val = predicateRefinement(callee)
    if (val != null) { mergeRefinement(out, cond[2], { val }); return out }
  }
  // `x instanceof Array/Map/Set/<TypedCtor>/ArrayBuffer` under positive sense
  // (.work/archive/todo.md §deletion-sweep §4's sound instanceof op — src/prepare/index.js's
  // handler, reached in both strict source and default-mode source since jzify
  // passes these through instead of answering them itself). Same refinement as
  // the predicate-call arm above, keyed off the RHS class name instead of a
  // callee string.
  if (op === 'instanceof' && sense && typeof cond[1] === 'string' && typeof cond[2] === 'string') {
    const val = instanceofRefinement(cond[2])
    if (val != null) { mergeRefinement(out, cond[1], { val }); return out }
    // `x instanceof C` of a class lowered to a schema: x carries C's schema id or
    // a deriving class's (class-dispatch.js classInstanceof). A class no other
    // derives from is one layout: x reads as an instance of it, its members
    // direct calls, its fields slots.
    const sid = classLayout(cond[2])
    if (sid != null) mergeRefinement(out, cond[1], { val: VAL.OBJECT, schemaId: sid, notNullish: true })
  }
  return out
}

/** The one layout a class brand's instances have, or null: the class has a schema and no class derives from it. */
function classLayout(brand) {
  const entry = isBrand(brand) ? ctx.transform.classes?.get(brand) : null
  if (!entry || entry.nominal) return null
  for (const e of ctx.transform.classes.values()) if (e.base === brand) return null
  return ctx.schema.sidOfBrand(brand)
}

/** The kinds the type tests of a condition assert on its `sense` arm (`typeof
 *  x === 'string'`, `Array.isArray(x)`, `x instanceof Map`), through `!`, a
 *  conjunction's then arm and a disjunction's else arm: `name → VAL` into
 *  `out`. Unlike extractRefinements it reads no fact of the function being
 *  emitted, so an analysis of any function may ask it. */
export function typeTests(cond, out, sense = true) {
  if (!Array.isArray(cond)) return out
  const op = cond[0]
  if (op === '!') return typeTests(cond[1], out, !sense)
  if (op === '&&' && sense || op === '||' && !sense) { typeTests(cond[1], out, sense); typeTests(cond[2], out, sense); return out }
  const tp = typeofPredicate(cond)
  if (tp) { const val = (tp.eq ? sense : !sense) ? typeofVal(tp.code, null) : undefined; if (val) out.set(tp.name, val); return out }
  if (!sense) return out
  const val = op === '()' && typeof cond[2] === 'string' ? predicateRefinement(cond[1])
    : op === 'instanceof' && typeof cond[1] === 'string' && typeof cond[2] === 'string' ? instanceofRefinement(cond[2]) : null
  if (val != null) out.set(op === '()' ? cond[2] : cond[1], val)
  return out
}

// A failed closed Number test excludes its interval, including fractional
// values. Keep the whole predicate: one failed conjunct alone says nothing.
// Only a single binding and literal bounds qualify; no calls or assignments.
function numberRangeTest(cond) {
  let first = cond
  while (first?.[0] === '&&') first = first[1]
  const tp = typeofPredicate(first)
  const name = isNumberGuard(first) ? first[1][1] : tp?.eq && tp.code === TYPEOF.number ? tp.name : null
  if (typeof name !== 'string') return null
  let lo = -Infinity, hi = Infinity
  const pending = [cond]
  while (pending.length) {
    const n = pending.pop()
    if (n === first) continue
    if (!Array.isArray(n)) return null
    if (n[0] === '&&') { pending.push(n[2], n[1]); continue }
    const rhs = n[2], value = Array.isArray(rhs) && rhs[0] == null ? rhs[1]
      : rhs?.[0] === '-' && rhs.length === 2 && Array.isArray(rhs[1]) && rhs[1][0] == null ? -rhs[1][1] : NaN
    if ((n[0] !== '>=' && n[0] !== '<=') || n[1] !== name || !Number.isFinite(value)) return null
    if (n[0] === '>=') lo = Math.max(lo, value); else hi = Math.min(hi, value)
  }
  return Number.isFinite(lo) && Number.isFinite(hi) && lo <= hi ? { name, range: [lo, hi] } : null
}

/** When an exact integer comparison uses an immutable `obj.tag` alias,
 * select the matching censused schema as a guarded fast-path hint. The runtime
 * sid guard remains the proof; the census only orders speculation. */
// The discriminant of `tag === C`: an immutable `const k = o.k` alias, or the
// read `o.k` itself, either way {obj, prop}.
const discriminantOf = (a, b) => {
  const lit = n => typeof n === 'number' && Number.isInteger(n) ? n
    : Array.isArray(n) && n[0] == null && Number.isInteger(n[1]) ? n[1]
    : null
  const readOf = n => typeof n === 'string' ? constPropAliases().get(n)
    : Array.isArray(n) && n[0] === '.' && n.length === 3 && typeof n[1] === 'string' && typeof n[2] === 'string'
      ? { obj: n[1], prop: n[2] } : null
  const bv = lit(b), av = lit(a)
  const alias = bv != null ? readOf(a) : av != null ? readOf(b) : null
  if (!alias || ctx.module.writtenProps?.has(alias.prop)) return null
  return { alias, value: bv != null ? bv : av }
}

function refineIntegerDiscriminant(a, b, out) {
  const d = discriminantOf(a, b)
  if (!d) return
  const { alias, value } = d

  // CLOSED-UNION PROOF channel: the receiver provably holds one of a closed
  // schema set (`const o = rows[i]` over a censused heterogeneous stream —
  // rep.schemaIdSet, or an enclosing refinement's narrowed set). Inside
  // `tag === C`, members whose censused const tag differs from C cannot reach
  // this branch, and members LACKING the tag prop read `undefined` (≠ C) — both
  // excluded. A member whose tag isn't censused-const stays in (superset-sound).
  // The result is a PROOF — schemaId/schemaIds refinement, raw slot reads, NO
  // runtime guard — because the union's closure already excludes host/foreign
  // objects. Without a closed set, fall back to the speculation hint below.
  const closedSet = ctx.func.refinements?.get(alias.obj)?.schemaIdSet
    ?? ctx.func.localReps?.get(alias.obj)?.schemaIdSet
  if (closedSet?.length) {
    const matches = []
    for (const sid of closedSet) {
      const slot = ctx.schema.list[sid]?.indexOf(alias.prop) ?? -1
      if (slot < 0) continue
      const cv = ctx.schema.slotConstant(sid, slot)
      if (cv === value || cv == null) matches.push(sid)
    }
    if (matches.length) {
      // Agreeing-slot map across the narrowed members: singleton → the full
      // schema; union → every prop laid at one shared slot in all members.
      const schemaSlots = new Map()
      for (const prop of ctx.schema.list[matches[0]] || []) {
        let slot = ctx.schema.list[matches[0]].indexOf(prop)
        for (let i = 1; i < matches.length && slot >= 0; i++)
          if (ctx.schema.list[matches[i]]?.indexOf(prop) !== slot) slot = -1
        if (slot >= 0) schemaSlots.set(prop, slot)
      }
      const fact = { val: VAL.OBJECT, schemaIds: matches, schemaIdSet: matches, schemaSlots }
      if (matches.length === 1) fact.schemaId = matches[0]
      mergeRefinement(out, alias.obj, fact)
      return
    }
    return
  }

  const matches = []
  for (let sid = 0; sid < ctx.schema.list.length; sid++) {
    if (ctx.schema.externSlotSids?.has(sid)) continue
    const slot = ctx.schema.list[sid]?.indexOf(alias.prop) ?? -1
    if (slot >= 0 && ctx.schema.slotConstant(sid, slot) === value) matches.push(sid)
  }
  // This is a speculation hint, never a proof: host/external objects or a
  // construction site with a dynamic tag may share the same runtime value.
  // emitBranch must retain an exact-sid guard and the original dynamic fallback.
  if (matches.length === 1) mergeRefinement(out, alias.obj, { schemaHint: matches[0] })
}

/** Negative-sense twin: inside the ELSE of `tag === C` (or the then of !==),
 *  a CLOSED-union receiver excludes the members whose censused tag const IS C
 *  — the chained else-if ladder then narrows level by level until the trailing
 *  else holds a singleton (the verifier's exclusion mirror; unknown-const
 *  members are kept — superset-sound). Open receivers get nothing (a hint
 *  would be speculation with no guard to back it). */
function excludeIntegerDiscriminant(a, b, out) {
  const d = discriminantOf(a, b)
  if (!d) return
  const { alias, value } = d
  const closedSet = out.get(alias.obj)?.schemaIdSet
    ?? ctx.func.refinements?.get(alias.obj)?.schemaIdSet
    ?? ctx.func.localReps?.get(alias.obj)?.schemaIdSet
  if (!closedSet?.length) return
  const rest = closedSet.filter(sid => {
    const slot = ctx.schema.list[sid]?.indexOf(alias.prop) ?? -1
    if (slot < 0) return true                       // missing prop reads undefined ≠ C — stays
    const cv = ctx.schema.slotConstant(sid, slot)
    return cv == null || cv !== value
  })
  if (!rest.length || rest.length === closedSet.length) return
  const schemaSlots = new Map()
  for (const prop of ctx.schema.list[rest[0]] || []) {
    let slot = ctx.schema.list[rest[0]].indexOf(prop)
    for (let i = 1; i < rest.length && slot >= 0; i++)
      if (ctx.schema.list[rest[i]]?.indexOf(prop) !== slot) slot = -1
    if (slot >= 0) schemaSlots.set(prop, slot)
  }
  const fact = { val: VAL.OBJECT, schemaIds: rest, schemaIdSet: rest, schemaSlots }
  if (rest.length === 1) fact.schemaId = rest[0]
  mergeRefinement(out, alias.obj, fact)
}

/** Map immutable `const tag = obj.kind` aliases in the current function.
 *  Memoised per body (AdHocMemo retirement — .work/archive/ctxfunc-survey.md §2/§5: WeakMap
 *  on body identity, getFactStore().constPropAliases, same idiom as
 *  type.js's inBoundsCharCodeAt). A non-array body (no active function) can't
 *  be a WeakMap key and can't contain any alias anyway — returns a fresh
 *  empty Map, uncached, matching the walk's own no-op on a non-array root. */
function constPropAliases() {
  const body = ctx.func.body
  if (!Array.isArray(body)) return new Map()
  const cache = getFactStore().constPropAliases
  const hit = cache.get(body)
  if (hit) return hit
  const out = new Map()
  walkAst(body, { enter: (n, parent) => {
    if (parent !== null && n[0] === '=>') return false
    if (n[0] === 'const') for (let i = 1; i < n.length; i++) {
      const d = n[i]
      if (Array.isArray(d) && d[0] === '=' && typeof d[1] === 'string' &&
          Array.isArray(d[2]) && d[2][0] === '.' &&
          typeof d[2][1] === 'string' && typeof d[2][2] === 'string')
        out.set(d[1], { obj: d[2][1], prop: d[2][2] })
    }
  } })
  cache.set(body, out)
  return out
}

/** Map a call-callee shape to the VAL kind it asserts under positive sense, or null. */
function predicateRefinement(callee) {
  if (callee === 'Array.isArray') return VAL.ARRAY
  if (Array.isArray(callee) && callee[0] === '.' && callee[1] === 'Array' && callee[2] === 'isArray')
    return VAL.ARRAY
  return null
}

/** Map an `instanceof` RHS class name to the VAL kind it asserts under positive
 *  sense, or null. Mirrors predicateRefinement above for the real `instanceof`
 *  op (.work/archive/todo.md §deletion-sweep §4) — every TYPED_ELEM_NAMES ctor narrows to the
 *  same generic VAL.TYPED tier __is_typed used to (element-type precision isn't
 *  a refinement fact this pass tracks). Error-family RHS names are deliberately
 *  NOT mapped: their LHS can be a real Error OBJECT or an internal NUMBER code
 *  (.work/archive/todo.md §deletion-sweep §3(b)) — a positive `instanceof` here proves OBJECT,
 *  but that's not new information a generic OBJECT-kind receiver didn't already
 *  have, so there's no refinement value in adding it. */
function instanceofRefinement(rhs) {
  if (rhs === 'Array') return VAL.ARRAY
  if (rhs === 'Map') return VAL.MAP
  if (rhs === 'Set') return VAL.SET
  if (rhs === 'ArrayBuffer') return VAL.BUFFER
  if (TYPED_ELEM_NAMES.includes(rhs)) return VAL.TYPED
  return null
}

/** `a OP b` under `sense` → the tightest closed int bound of each side that is a name.
 *  Against a constant (constIntExpr: literals + module const-ints, so a named W/H/MASK
 *  proves like a literal); or, where both sides are signed words, against the other
 *  name's end as the test finds it: under `i < n` with `i` no less than 0, `n` is 1 or
 *  more, so the remainder by a loop's own bound has a divisor that is no zero.
 *  Repeated conjuncts intersect. */
function refineIntCompareRange(op, a, b, out, sense) {
  if (!sense) op = op === '<' ? '>=' : op === '<=' ? '>' : op === '>' ? '<=' : '<'
  // a ≤ b + d on the arm, or a ≥ b + d: one off for a strict test
  const below = op === '<' || op === '<=', d = op === '<' ? -1 : op === '>' ? 1 : 0
  const names = signedWord(a) && signedWord(b)
  boundBy(a, b, below, d, names, out)
  boundBy(b, a, !below, -d, names, out)
}
const signedWord = (e) => typeof e === 'string' && ctx.func.locals?.get(e) === 'i32' && lookupValType(e) === VAL.NUMBER && !repOf(e)?.unsigned

/** `(x & M) === V` on the arm where it holds (`eq`) or fails: the signed word `x` takes the least and
 *  the greatest values of its hull that come out so, at most 65,536 of them enumerated. A counter's
 *  `(i & 7) === 0 ? root : list[i - 1]` reads `list[i - 1]` with `i` at 1 or more, in bounds. */
function refineBitField(a, b, out, eq) {
  let and = a, v = constIntExpr(b)
  if (v == null) { and = b; v = constIntExpr(a) }
  if (v == null || !Array.isArray(and) || and[0] !== '&' || and.length !== 3) return
  const m = constIntExpr(and[2]) ?? constIntExpr(and[1]), x = typeof and[1] === 'string' ? and[1] : typeof and[2] === 'string' ? and[2] : null
  if (m == null || m < 0 || !signedWord(x)) return
  const hull = intExprRange(x), held = out.get(x)
  if (!hull) return
  const lo = Math.max(hull[0], held?.rlo ?? -Infinity), hi = Math.min(hull[1], held?.rhi ?? Infinity)
  if (!(hi - lo <= 65536)) return
  let least = null, most = null
  for (let k = lo; k <= hi; k++) if (((k & m) === v) === eq) { if (least == null) least = k; most = k }
  if (least != null) mergeRefinement(out, x, { rlo: least, rhi: most })
}
// `name` is no more (`upper`) or no less than `other + d`: by the constant `other` is, or by the end of its hull
function boundBy(name, other, upper, d, names, out) {
  if (typeof name !== 'string') return
  let k = constIntExpr(other)
  if (k == null && names) {
    const hull = intExprRange(other), held = out.get(other), end = upper ? held?.rhi : held?.rlo
    k = hull ? hull[upper ? 1 : 0] : null
    if (end != null && (k == null || (upper ? end < k : end > k))) k = end
  }
  if (k == null || !Number.isInteger(k)) return
  k += d
  const cur = out.get(name)
  if (upper) mergeRefinement(out, name, { rhi: cur?.rhi != null ? Math.min(cur.rhi, k) : k })
  else mergeRefinement(out, name, { rlo: cur?.rlo != null ? Math.max(cur.rlo, k) : k })
}

/** Merge a refinement fact into the per-name slot. Later facts override; non-overlapping
 *  fields union. Keeps the call-side simple (always assign through this). */
export function mergeRefinement(out, name, fact) {
  const cur = out.get(name)
  out.set(name, cur ? { ...cur, ...fact } : fact)
}

/**
 * Find a profitable branch-local schema speculation.
 *
 * A branch that reads several fields from one unresolved receiver often narrows
 * to exactly one registered schema even when ordinary value-flow cannot prove
 * it (tagged unions are the canonical shape). The emitter can guard that schema
 * once, emit a direct-slot fast body, and retain the original dynamic body as
 * the fallback. The runtime guard, not this census, is the soundness proof.
 *
 * Returns the best `{ name, schemaIds, schemaSlots, accesses }`, or null. Nested closures are
 * excluded: they may run after the guarded branch and outlive its refinement.
 */
export function inferSchemaBranch(body) {
  const schemas = ctx.schema?.list
  if (!schemas?.length) return null
  const byName = new Map()
  walkAst(body, { enter: n => {
    const op = n[0]
    if (op === '=>') return false
    if (op === '.' && typeof n[1] === 'string' && typeof n[2] === 'string') {
      let row = byName.get(n[1])
      if (!row) byName.set(n[1], row = { props: new Set(), accesses: 0 })
      row.props.add(n[2]); row.accesses++
    }
  } })

  let best = null
  for (const [name, row] of byName) {
    // One read already has the ordinary guarded-slot/devirt path. Version only
    // when a single guard amortizes over multiple dynamic accesses.
    if (row.accesses < 2 || isReassigned(body, name)) continue
    if (ctx.schema.idOf?.(name) != null) continue
    const candidates = []
    for (let sid = 0; sid < schemas.length; sid++) {
      const schema = schemas[sid]
      let carriesAll = true
      for (const prop of row.props) if (schema.indexOf(prop) < 0) { carriesAll = false; break }
      if (carriesAll) candidates.push(sid)
    }
    if (!candidates.length) continue
    // A bounded schema UNION is just as direct when every candidate lays each
    // accessed field at the same slot. Guard membership once, then all reads
    // share fixed offsets (e.g. {r} and {r,s}, or {w,h} and {w,h,d}).
    const schemaSlots = new Map()
    let compatible = true
    for (const prop of row.props) {
      const slot = schemas[candidates[0]].indexOf(prop)
      for (let i = 1; i < candidates.length; i++)
        if (schemas[candidates[i]].indexOf(prop) !== slot) { compatible = false; break }
      if (!compatible) break
      schemaSlots.set(prop, slot)
    }
    if (!compatible) continue
    const candidate = {
      name, schemaIds: candidates, schemaId: candidates.length === 1 ? candidates[0] : null,
      schemaSlots, accesses: row.accesses,
    }
    if (!best || candidate.accesses > best.accesses) best = candidate
  }
  return best
}

/** Apply refinements for the duration of `fn()`. Restores prior state on return/throw. */
export function withRefinements(refs, body, fn) {
  if (!refs || refs.size === 0) return fn()
  const cur = ctx.func.refinements ??= new Map()
  // Drop names that are reassigned in the body — refinement would be unsound.
  const saved = [], aliased = []
  const view = ctx.summary?.at(ctx.func.current)
  for (let [name, val] of refs) {
    if (isReassigned(body, name)) continue
    val = heldOver(name, val, body, view)
    if (val == null) continue
    // The negative fact must still describe this binding when a nested loop
    // reads it. Captured cells and module names can change through calls.
    if (val.excludedNumberRange) {
      let local = ctx.func.locals?.has(name)
      if (!local && ctx.func.current?.params)
        for (const param of ctx.func.current.params) if (param.name === name) { local = true; break }
      if (!local || ctx.scope.globals?.has(name) || ctx.func.boxed?.has(name)) continue
    }
    saved.push([name, cur.get(name)])
    cur.set(name, val)
    // A name a guard proved present reads, for every summary consumer, as its
    // kind without the nullish part (the query layer's `present` mark).
    if (val.notNullish && view?.present && !view.isPresent?.(name)) { view.present(name); aliased.push(name) }
  }
  try { return fn() }
  finally {
    for (const name of aliased) view.unpresent(name)
    for (const [name, prev] of saved) {
      if (prev === undefined) cur.delete(name); else cur.set(name, prev)
    }
  }
}
