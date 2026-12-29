/** Project settled value and presence facts; derive physical storage constraints. */
import { OPTF, ctx } from '../../ctx.js'
import { ASSIGN_OPS, MUTATE_OPS, callArgs, refsName, REFS_IN_EXPR, nodeEqual, walkAst } from '../../ast.js'
import { VAL, meetRange, updateRep } from '../../reps.js'
import { valTypeOf } from '../../kind.js'
import { intExprRange } from '../../static.js'
import { isCondExpr } from '../../type.js'
import { declaredNames, runsInPlace, walkOf } from '../in-place.js'
import { makeTypedTracker, joinReassignedTypedLens, dropDisagreeingTypedDefs } from './trackers.js'
import { analyzeValueFacts } from './body-facts.js'
import { hasSingleInitializer } from '../analyze-scans.js'
import { K, hasTag, valOf, valBesidePresence, core, ANY } from '../../summary/kind.js'

/** True iff `name` appears in `body` ONLY as the receiver of an indexed read
 *  `name[k]` (the lean-dict idiom) — a bare reference, a `.`-target, or any
 *  other position disqualifies. ITERATIVE (explicit worklist) by necessity:
 *  the original nested self-recursive closure (`verify` capturing `name` +
 *  `body`) MISCOMPILED under the self-compiled kernel into non-termination —
 *  the `h[dk]=v` dict idiom sent the dist kernel leg red (bisected to
 *  83d6add5's analyze.js additions; a depth cap and a `seen` identity-guard
 *  both failed, so the divergence is in the kernel's closure-call ABI, below
 *  JS control flow — a worklist sidesteps the fragile construct entirely).
 *  The kernel two-level-capture-recursion miscompile is ledgered for its own
 *  dissection. Module-scope so no capture, no recursion. */
function dictWalkLean(body, name) {
  const stack = [body]
  let plainRead = false
  while (stack.length) {
    const n = stack.pop()
    if (typeof n === 'string') { if (n === name) return false; continue }
    if (!Array.isArray(n)) continue
    const op = n[0]
    if (op === '=>') { if (refsName(n, name, REFS_IN_EXPR)) return false; continue }
    if (op === 'str') continue
    // WRITE/RMW target `name[k] (op)= v`: the ephemeral-slot upsert serves it.
    // Inside the RHS, the RMW's OWN read (structurally equal to the target —
    // emit-assign's _rmwStructEq fuses exactly that) is part of the same slot
    // op; any OTHER same-name `[]` in the RHS is a plain read → reject below.
    if (ASSIGN_OPS.has(op) && Array.isArray(n[1]) && n[1][0] === '[]' && n[1][1] === name) {
      const tgt = n[1]
      if (n[1][2] != null) stack.push(n[1][2])
      const pushSkippingFused = (m) => {
        if (!Array.isArray(m)) { stack.push(m); return }
        if (m[0] === '[]' && m[1] === name && nodeEqual(m, tgt)) { if (m[2] != null) stack.push(m[2]); return }
        if (m[0] === '[]' && m[1] === name) { stack.push(m); return }   // plain read — rejected by the arm below
        for (let i = 1; i < m.length; i++) pushSkippingFused(m[i])
      }
      for (let i = 2; i < n.length; i++) pushSkippingFused(n[i])
      continue
    }
    // PLAIN READ of the dict: the lean/ephemeral write layout is only sound to
    // read back when the read tolerates a fresh/zero slot — i.e. when EVERY
    // read is immediately bitwise-coerced (the i32-dict rule: missing → 0 is
    // the documented ToInt32 semantics). An uncoerced read (`d[k] === undefined`,
    // `d[k] <= 5`) against eph-written memory got garbage in-bounds or walked
    // OOB (the loop-built-dict trap class). Flag it; the final verdict defers
    // to dictWalkI32, which validates the every-read-coerced property.
    if (op === '[]' && n[1] === name) { plainRead = true; if (n[2] != null) stack.push(n[2]); continue }
    if ((op === ':' || op === '.') && n.length >= 3) { stack.push(n[op === ':' ? 2 : 1]); continue }
    // let/const: the decl values; every other op: all children.
    for (let i = 1; i < n.length; i++) {
      const c = n[i]
      if (op === 'let' || op === 'const') {
        if (Array.isArray(c) && c[0] === '=') { if (c[2] != null) stack.push(c[2]) }
        else stack.push(c)
      } else stack.push(c)
    }
  }
  return !plainRead || dictWalkI32(body, name)
}

const I32_DICT_BITWISE = new Set(['&', '|', '^', '<<', '>>', '>>>'])
/** Count/histogram dict test: `name` used only as `name[k]`, every READ
 *  immediately bitwise-coerced and every WRITE a discarded statement (so the
 *  slot may keep only ToInt32 bits). ITERATIVE for the same reason as
 *  dictWalkLean — the original nested self-recursive `walk` (four captured
 *  params + mutated outer state) is the exact shape the self-compiled kernel
 *  miscompiled into non-termination (bisected culprit of the 83d6add5
 *  kernel-leg red). Module-scope, worklist of (node,parent,pos,grand). */
function dictWalkI32(body, name) {
  let reads = 0, writes = 0
  const stack = [[body, null, -1, null]]
  while (stack.length) {
    const [n, parent, pos, grand] = stack.pop()
    if (!Array.isArray(n) || n[0] === '=>') continue
    if (n[0] === '[]' && n[1] === name) {
      if (parent && ASSIGN_OPS.has(parent[0]) && pos === 1) {
        writes++
        // Only an expression statement discards the value; in a
        // condition/update replacing the boxed result with ToInt32 is observable.
        if (!(grand && (grand[0] === ';' || grand[0] === '{}'))) return false
      } else {
        reads++
        if (!(parent && I32_DICT_BITWISE.has(parent[0]))) return false
      }
      if (n[2] != null) stack.push([n[2], n, 2, parent])
      continue
    }
    for (let i = 1; i < n.length; i++) stack.push([n[i], n, i, parent])
  }
  return reads > 0 && writes > 0
}

/** Preallocation-hint domain for a computed-key dict `name`: the single array
 *  `dom` such that every `name[k] = …` uses a key `k = dom[i]` (a missed/wrong
 *  alias only costs a resize, never semantics). ITERATIVE for the same reason
 *  as dictWalkLean/dictWalkI32 — the original TWO nested self-recursive
 *  closures (`collect`, `scan`, both capturing outer state) are the kernel-
 *  fragile shape (83d6add5 leg red). Module-scope, two worklist passes. */
function dictDomainOf(body, name) {
  // Pass 1: single-def `let/const x = value` map (clashing names dropped).
  const defs = new Map(), clashes = new Set()
  let stack = [body]
  while (stack.length) {
    const n = stack.pop()
    if (!Array.isArray(n) || n[0] === '=>') continue
    if (n[0] === 'let' || n[0] === 'const') for (let i = 1; i < n.length; i++) {
      const d = n[i]
      if (Array.isArray(d) && d[0] === '=' && typeof d[1] === 'string') {
        if (defs.has(d[1])) clashes.add(d[1]); else defs.set(d[1], d[2])
      }
    }
    for (let i = 1; i < n.length; i++) stack.push(n[i])
  }
  for (const n of clashes) defs.delete(n)
  const sourceOf = (idx) => {
    const e = typeof idx === 'string' ? defs.get(idx) : idx
    return Array.isArray(e) && e[0] === '[]' && typeof e[1] === 'string' ? e[1] : null
  }
  // Pass 2: every `name[k] = …` must draw k from one shared domain array.
  let domain = null, bad = false, writes = 0
  stack = [body]
  while (stack.length) {
    const n = stack.pop()
    if (!Array.isArray(n) || n[0] === '=>') continue
    if (ASSIGN_OPS.has(n[0]) && Array.isArray(n[1]) && n[1][0] === '[]' && n[1][1] === name) {
      writes++
      const dom = sourceOf(n[1][2])
      if (!dom || (domain && domain !== dom)) bad = true
      else domain = dom
    }
    for (let i = 1; i < n.length; i++) stack.push(n[i])
  }
  return writes && !bad ? domain : null
}

/**
 * Analyze all local value types from declarations and assignments.
 * Writes the per-name `val` field of `ctx.func.localReps` for method dispatch
 * and schema resolution.
 */
export function analyzeValTypes(body) {
  // The statements walked, their summary, and the names that are theirs: the body's, or, inside a
  // callback a walk of the emitter runs in place (compile/in-place.js), whose statements are this
  // function's, the callback's, by the names it declares (null: every name).
  let scope = body, summary = ctx.summary?.at(body), own = null
  const setVal = name => {
    const k = summary?.kindOf(name) || ANY
    const nullable = hasTag(k, K.ABSENT) || hasTag(k, K.NULLISH)
    updateRep(name, {
      val: valBesidePresence(k) ?? undefined,
      presentVal: nullable ? valOf(core(k)) ?? undefined : undefined,
      nullable, mayBeUndefined: nullable,
      presence: nullable ? 'maybe-undef' : 'present',
      schemaId: summary?.sidOf(name) ?? undefined,
    })
  }
  const getVal = name => ctx.func.localReps?.get(name)?.val
  // The element facts of each array the body declares, on its rep: its layout, its kind.
  // The element kind, holes and typed constructor are the program summary's
  // cell, read by analyzeValueFacts at each array's declaration: rep.arrayElemValType
  // lets valTypeOf's `arr[i]` rule elide __to_num and route method dispatch on
  // `arr[i].method()`; an unwritten slot of `Array(n)` is a hole reading
  // undefined, a NaN through every numeric path (`arrayHoles`: toNumF64
  // canonicalizes it, an identity compare stays live); an array of typed
  // arrays names their ctor so `arr[i][j]` / `let o = arr[i]; o[j]` inline.
  const facts = analyzeValueFacts(body)
  const arrElems = facts.arrElemSchemas
  for (const [name, vt] of facts.arrElemValTypes) {
    if (vt != null) updateRep(name, { arrayElemValType: vt })
  }
  for (const name of facts.arrayHoles) updateRep(name, { arrayHoles: true })
  for (const [name, ctor] of facts.arrElemTypedCtors) {
    if (ctor != null) updateRep(name, { arrayElemTypedCtor: ctor })
  }
  // Propagate body-observed array-elem schemas to localReps so unboxPointers's
  // `let p = arr[i]` rule (which only consults rep) sees the schema and can unbox `p`
  // to an i32 offset. Without this, `arr.push({x,y,z})` followed by `arr[i].x` reads
  // pay an i64.reinterpret/i32.wrap on every slot access (no aliasing → CSE can't fold).
  for (const [name, sid] of arrElems) {
    if (sid != null) updateRep(name, { arrayElemSchema: sid })
  }
  // Closed heterogeneous unions (≥2 sids, no unknown source) ride to reps the
  // same way — size-1 sets are exactly the singular fact and stay off the rep.
  for (const [name, set] of facts.arrElemSchemaSets || []) {
    if (set != null && set.size >= 2) updateRep(name, { arrayElemSchemaSet: [...set].sort((a, b) => a - b) })
  }
  // The layouts of a name's elements where they are several: a parameter's from its callers first.
  const arrElemSchemaSetOf = (name) => {
    if (typeof name !== 'string') return null
    const repSet = ctx.func.localReps?.get(name)?.arrayElemSchemaSet
    if (repSet != null) return repSet
    const s = facts.arrElemSchemaSets?.get(name)
    return s != null && s.size >= 2 ? [...s].sort((a, b) => a - b) : null
  }
  let heldRegexes = null
  function trackRegex(name, rhs) {
    const re = typeof rhs === 'string' ? ctx.runtime.regex?.vars.get(rhs) : rhs
    if (!ctx.runtime.regex || !Array.isArray(re) || re[0] !== '//') return false
    ctx.runtime.regex.hold(name, re)
    ;(heldRegexes ??= new Set()).add(name)
    return true
  }
  // ctx.func.typedElem slice (lazily created on first write, as before — readers
  // tolerate null). Disagreeing decls poison the name (jz hoists `let` to function
  // scope, so sibling-scope decls share a name and must not lock in a wrong width).
  const trackTyped = makeTypedTracker(
    (n) => ctx.func.typedElem?.get(n),
    (n, c) => (ctx.func.typedElem ??= new Map()).set(n, c),
    (n) => ctx.func.typedElem?.delete(n),
    (n) => ctx.func.typedLen?.get(n),
    (n, l) => (ctx.func.typedLen ??= new Map()).set(n, l),
    (n) => ctx.func.typedLen?.delete(n), body,
  )
  // A parameter's entry constructor, as its callers proved it, before the body's
  // own writes reach the tracker (dropDisagreeingTypedDefs reads it as the
  // parameter's first definition).
  const paramSeeds = new Map((ctx.func.current?.params || []).map(p => [p.name, ctx.func.typedElem?.get(p.name) ?? null]))
  // How often `name` is written in the whole body, its nested closures' stores counted, a
  // declaration's initializer not: 0, 1, or 2 for more.
  function writeCount(node, name, n) {
    if (n > 1 || !Array.isArray(node)) return n
    const o = node[0]
    if (MUTATE_OPS.has(o) && node[1] === name) n++
    if (o === 'let' || o === 'const') {
      for (let i = 1; i < node.length && n <= 1; i++) {
        const d = node[i]
        if (Array.isArray(d) && d[0] === '=' && d[2] != null) n = writeCount(d[2], name, n)
      }
      return n
    }
    for (let i = 1; i < node.length && n <= 1; i++) n = writeCount(node[i], name, n)
    return n
  }
  // Non-escaping computed-key dictionary: every use of `name` is exactly the
  // receiver of `name[key]` (read or write), apart from its declaration. Such
  // a fresh HASH never deletes/enumerates/escapes, so its upsert may use the
  // lean no-tombstone/no-order/no-durable-log probe.
  const leanDictUse = (name) => dictWalkLean(scope, name)
  // Count/histogram dictionaries: if every read is immediately bitwise-
  // coerced and every write is a statement, the slot may retain only the
  // observable ToInt32 bits. Missing `undefined|0` and a zero slot are equal.
  const i32DictUse = (name) => dictWalkI32(scope, name)
  // Upper bound on distinct keys: `const k = domain[index]; dict[k] = …`
  // cannot insert more unique keys than domain.length. Capacity planning uses
  // this only as a preallocation hint (the table still grows), so a missed
  // alias costs speed while an over/underestimate cannot affect semantics.
  const dictDomain = (name) => dictDomainOf(scope, name)
  function walk(node) {
    if (!Array.isArray(node)) return
    const op = node[0]
    if (op === '=>') return  // don't leak inner-closure val types
    const run = op === '()' ? walkOf(node, summary) : null
    if (run !== null) { const fn = callArgs(node)[run.at]; if (runsInPlace(fn)) within(fn) }
    if (op === 'let' || op === 'const') {
      for (let i = 1; i < node.length; i++) {
        const a = node[i]
        if (!Array.isArray(a) || a[0] !== '=' || typeof a[1] !== 'string') continue
        // A receiver past its member read's test (plan/scope.js devirtClassCalls) is the
        // receiver: a method's spliced `self` binds what the element or field read gives.
        const rhs = Array.isArray(a[2]) && a[2][0] === '()' && a[2][1] === '__present' && a[2].length === 3 ? a[2][2] : a[2]
        // A direct empty-object initializer with property writes but no
        // materialized schema is represented as HASH by object.js. Stamp the
        // same kind before emission so allocation, reads, and writes agree.
        const merged = ctx.schema.resolve?.(a[1])
        const emptyLit = Array.isArray(rhs) && rhs[0] === '{}' && rhs.length === 1
        const hasPropertyWrites = ctx.types.dynWriteVars?.has(a[1]) || ctx.types.literalWriteKeys?.get(a[1])?.size
        const dict = emptyLit && hasPropertyWrites && !merged?.length
        const vt = dict ? VAL.HASH : valTypeOf(rhs)
        setVal(a[1])
        // a lean layout only for a dictionary the plan reads as one (module/object.js allocates it so)
        const leanDict = dict && getVal(a[1]) === VAL.HASH && (ctx.transform.optFlags & OPTF.hashRmwFusion) && leanDictUse(a[1])
        if (leanDict) {
          (ctx.func.leanHashLocals ??= new Set()).add(a[1])
          if (i32DictUse(a[1])) (ctx.func.i32HashLocals ??= new Set()).add(a[1])
          const domain = dictDomain(a[1])
          if (domain) (ctx.func.leanHashDomains ??= new Map()).set(a[1], domain)
        }
        // A single initializer bounds its binding for the whole body. Unrolling
        // can copy a declaration under one name; no individual copy owns its
        // range. Share the same lifetime proof with the early body walk: the
        // body walk proved the binding under its loop tests (`let v = i` where
        // `i < 5` holds), the initializer's range reads the durable hulls
        // alone (`i` over its whole life), and installed typed lengths refine
        // the early width-based hull. The proofs meet; none widens another.
        const declRange = intExprRange(rhs)
        if (declRange && Number.isFinite(declRange[0]) && Number.isFinite(declRange[1]) && hasSingleInitializer(body, a[1]))
          meetRange(a[1], declRange)
        if (vt === VAL.REGEX) trackRegex(a[1], rhs)
        // VAL gate covers definite-typed RHS; `?:`/`&&`/`||` slip through valTypeOf
        // returning null but may still need ctor unification (or poisoning when
        // branches disagree, since jz hoists `let` to function scope).
        if (vt === VAL.TYPED || vt === VAL.BUFFER || isCondExpr(rhs)) trackTyped(a[1], rhs)
        // `const o = rows[i]` over an array whose elements are of a few layouts, each
        // known: o is one of them, where nothing writes it again (a store could carry
        // a layout the set does not hold). The branch a tag test guards narrows it
        // (flow-types.js); a slot every member lays alike is read without a test
        // (module/schema.js slotOf).
        if (vt === VAL.OBJECT && Array.isArray(rhs) && rhs[0] === '[]' && typeof rhs[1] === 'string') {
          const elemSet = arrElemSchemaSetOf(rhs[1])
          if (elemSet != null && writeCount(body, a[1], 0) === 0) updateRep(a[1], { schemaIdSet: elemSet })
        }
      }
    }
    if (op === '=' && typeof node[1] === 'string' && (own === null || own.has(node[1]))) {
      walk(node[2])
      const merged = ctx.schema.resolve?.(node[1])
      const hasPropertyWrites = ctx.types.dynWriteVars?.has(node[1]) || ctx.types.literalWriteKeys?.get(node[1])?.size
      const dict = Array.isArray(node[2]) && node[2][0] === '{}' && node[2].length === 1 &&
        hasPropertyWrites && !merged?.length
      const vt = dict ? VAL.HASH : valTypeOf(node[2])
      setVal(node[1])
      if (dict && getVal(node[1]) === VAL.HASH && (ctx.transform.optFlags & OPTF.hashRmwFusion) && leanDictUse(node[1])) {
        (ctx.func.leanHashLocals ??= new Set()).add(node[1])
        if (i32DictUse(node[1])) (ctx.func.i32HashLocals ??= new Set()).add(node[1])
        const domain = dictDomain(node[1])
        if (domain) (ctx.func.leanHashDomains ??= new Map()).set(node[1], domain)
      }
      if (vt === VAL.REGEX) trackRegex(node[1], node[2])
      if (vt === VAL.TYPED || vt === VAL.BUFFER || isCondExpr(node[2])) trackTyped(node[1], node[2])
      return
    }
    for (let i = 1; i < node.length; i++) walk(node[i])
  }
  function within(fn) {
    const was = scope, seen = summary, names = own
    scope = fn[2]; summary = ctx.summary?.at(fn[1] ?? fn[2]); own = declaredNames(scope)
    walk(scope)
    scope = was; summary = seen; own = names
  }
  walk(body)
  // (a closure's store, which the walk does not meet, of anything but the literal the name holds)
  const stores = (n) => {
    if (!Array.isArray(n)) return
    if (MUTATE_OPS.has(n[0]) && heldRegexes.has(n[1]) && !(n[0] === '=' && trackRegex(n[1], n[2]))) ctx.runtime.regex.leave(n[1])
    for (let i = 1; i < n.length; i++) stores(n[i])
  }
  if (heldRegexes) walkAst(body, { enter: n => { if (n[0] !== '=>') return; stores(n); return false } })
  dropDisagreeingTypedDefs(body, n => ctx.func.typedElem?.get(n), n => ctx.func.typedElem?.delete(n),
    n => ctx.func.typedLen?.delete(n), n => paramSeeds.get(n) ?? null)
  joinReassignedTypedLens(body, n => ctx.func.typedElem?.has(n) ?? false,
    n => ctx.func.typedLen?.get(n) ?? ctx.scope.globalTypedLen?.get(n) ?? null,
    (n, l) => (ctx.func.typedLen ??= new Map()).set(n, l))
}
