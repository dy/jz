/**
 * Reuse pure array-element and object-field loads while no intervening write
 * can reach their storage.
 *
 * `re[b] = re[a] - tr;  …;  re[a] = re[a] + tr`  — the fft butterfly loads `re[a]` twice.
 * Cache the first load in a temp and reuse it (eliminating the redundant load) when no
 * intervening store can reach the cached element.
 *
 * A cached `arr[idx]` survives a store `recv[idx2]` only when
 *   - the receiver families have separate storage (plain vs typed arrays, or objects), or
 *   - the settled summary proves two plain arrays belong to disjoint allocation cells, or
 *   - `recv` addresses the same element grid as `arr` and `idx2 ≠ idx` is PROVABLE. The same grid:
 *     the same binding, two plain arrays, or two non-view typed arrays of one constructor. Aliasing non-view typed
 *     arrays share base and element width (`new T(buf)` reinterprets in place); a view
 *     (`subarray`, `new T(buf, off)`) may start mid-buffer, and another element type
 *     (`new Uint8Array(f.buffer)`) splits the bytes differently, so index reasoning fails there.
 *   Any other store invalidates. Reassigning `arr` / any var in `idx`, an impure call, a
 *   loop, an abrupt exit or a try statement also flushes. A conditional retains only prior entries
 *   that both arms leave intact. So `re[a]` (intervening stores to `re`/`im`, both owned
 *   Float64Arrays, at index `b = a+half ≠ a`) is CSE'd, while `im[a]` (the `re[a]` store is at the
 *   same index `a`) correctly is NOT.
 *
 *   provablyDiffer: distinct int constants, or `idx2 = idx ± P` with P provably > 0 — the canonical
 *   P is a loop bound: inside `for (j = C≥0; j < B; …)` the body runs only when `0 ≤ j < B`, so
 *   `B ≥ 1`, hence `a + B ≠ a`. A name index resolves through its single `let X = a + b` def.
 *
 * An `if (C) break|continue|return|throw` with no else keeps C's loads available past it:
 * the statements after it run only when C ran and fell through, and the arm stores nothing.
 * A short-circuit or a conditional runs its first operand always, so a load read there is
 * available after the expression and inside its later operands; a load first read in a later
 * operand is that operand's own, and what any operand invalidated is gone after the expression.
 *
 * A field of an object is cached the same way (`fieldOf`): `e.type` tested against four names
 * by four inlined guards is one load. The receiver is a binding, the field a slot of every
 * layout the summary lists for it (no accessor on any of them). A store of a field of that
 * name reaches it unless the summary proves disjoint construction sites; a computed-key
 * store into a receiver that may be an object reaches every field, and a call that may write
 * outer storage, a user conversion and a reassignment of the receiver flush as for elements.
 * An element store into an array or a typed array leaves fields alone: separate storage.
 * Conditional arms inherit field and plain-array reads from their test; only reads surviving both arms
 * remain available afterwards. This also handles early returns lowered to result assignments.
 *
 * Runs post-analyze (purity known) and pre-emit, mutating the body. Purely conservative.
 */

import { ASSIGN_OPS, walkAst, isReassigned, nodeKey, alwaysLeaves, some } from '../ast.js'
import { NUMERIC_BINARY_OPS, NUMERIC_UNARY_OPS } from '../kind-traits.js'
import { scanBindingUses, USE, BINDING_USE_DECLS, BINDING_USE_INIT, BINDING_USE_USES, BINDING_USE_KIND } from './analyze-scans.js'
import { unitIncVar } from './loop-model.js'
import { counterInit, intExprRange } from '../static.js'
import { typedCtorView } from '../typed-provenance.js'
import { fitting } from './fp-registers.js'

/** Receiver storage families; typed receivers use their constructor name,
 *  or TYPED_ANY for a typed array of a constructor not known. */
export const UNTYPED = 'untyped'
export const ARRAY = 'array'
export const TYPED_ANY = 'typed'

const isArr = (x) => Array.isArray(x)   // arrow, not a bare builtin alias — jz can't self-compile a builtin as a first-class value
// The operators that read a Number's word alone (ToInt32, or ToUint32 of the same bits).
const WORD_OPS = new Set(['|', '&', '^', '<<', '>>', '>>>', '~'])
const isName = (x) => typeof x === 'string'

const stableIdx = (e, runsUserCode) => {
  if (isName(e) || typeof e === 'number') return true
  if (!isArr(e)) return false
  if (runsUserCode?.(e)) return false
  const op = e[0]
  if (op == null) return typeof e[1] === 'number'
  if ((op === '+' || op === '-' || op === '*') && e.length === 3) return stableIdx(e[1], runsUserCode) && stableIdx(e[2], runsUserCode)
  return false
}

// An index's key: a literal by the property key it names (`a[1]`, `a['1']`, `a[-0]` one
// slot), an expression by its node (in `i + '1'` the literal is a value, not a key).
const idxKey = (e) => isName(e) ? e : typeof e === 'number' ? `#${e}` : isArr(e) && e[0] == null ? `#${e[1]}` : nodeKey(e)

const idxVars = (e, out) => {
  if (isName(e)) out.add(e)
  else if (isArr(e)) for (let i = 1; i < e.length; i++) idxVars(e[i], out)
}

// (a try statement among them, `['catch', body, name, handler]` and `['finally', inner, cleanup]`:
// its handler and its finalizer run from wherever the body throws, past a read the body made
// or before it, so nothing read inside holds after it, and its parts are lists of their own)
const CONTROL = new Set(['for', 'while', 'if', 'loop', 'block', '=>', '&&', '||', '??', '?:',
  'br', 'br_if', 'br_table', 'return', 'continue', 'break', 'throw', 'unreachable', 'try', 'catch', 'finally'])
const ASSIGN = new Set([...ASSIGN_OPS, '++', '--'])
const BIT_OPS = new Set(['&', '|', '^', '<<', '>>', '>>>'])
const stableBinding = b => b && !b[BINDING_USE_USES].some(u => u[BINDING_USE_KIND] === USE.REASSIGN || u[BINDING_USE_KIND] === USE.CAPTURE)

// The counter a loop's step advances by one: the step itself, or the one part of
// a comma step that writes the tested name (`j++, k += step` beside `j < half`).
const stepCounter = (step, cond) => {
  if (!isArr(step) || step[0] !== ',') return unitIncVar(step)
  const name = isArr(cond) && isName(cond[1]) ? cond[1] : null
  if (name == null) return null
  let units = 0
  for (let i = 1; i < step.length; i++) {
    if (unitIncVar(step[i]) === name) units++
    else if (isReassigned(step[i], name)) return null
  }
  return units === 1 ? name : null
}

/** Stable definitions from the binding census; positive bounds belong only to the guarded body. */
export function indexFacts(body) {
  const bindings = scanBindingUses(body), def = new Map(), positive = new Map()
  const stable = name => stableBinding(bindings.get(name))
  for (const [name, b] of bindings) if (b[BINDING_USE_DECLS] === 1 && stable(name)) {
    const rhs = b[BINDING_USE_INIT], names = new Set()
    idxVars(rhs, names)
    if ([...names].every(stable)) def.set(name, rhs)
  }
  const guards = new Map(), stack = []
  let active = new Set()
  walkAst(body, { enter: n => {
    if (n[0] === '=>') return false
    if (guards.has(n)) { stack.push(active); active = new Set(active); active.add(guards.get(n)) }
    if (n[0] === ';') positive.set(n, active)
    if (n[0] === 'for') {
      const [, init, cond, step, loopBody] = n
      const iv = stepCounter(step, cond)
      const lo = iv && cval(counterInit(init, iv))
      if (lo != null && lo >= 0 && cond?.[0] === '<' && cond[1] === iv && isName(cond[2]) && stable(cond[2]) && !isReassigned(loopBody, iv))
        guards.set(loopBody, cond[2])
    }
  }, exit: n => { if (guards.has(n)) active = stack.pop() } })
  return { def, positive, bindings }
}

const cval = (e) => typeof e === 'number' ? e : (isArr(e) && e[0] == null ? e[1] : null)

const isPositive = (e, F, scope) => {
  const c = cval(e); if (c != null) return c > 0
  if (isName(e)) return F.positive.get(scope)?.has(e) === true
  if (isArr(e) && (e[0] === '+' || e[0] === '*') && e.length === 3) return isPositive(e[1], F, scope) && isPositive(e[2], F, scope)
  return false
}

// Positive alone does not separate word indices: a displacement of 2^32
// wraps onto the same element. Reuse the shared integer range proof.
const positiveWordOffset = (off, F, scope) => {
  const binding = isName(off) ? F.bindings.get(off) : null
  if (isName(off) && (binding?.[BINDING_USE_DECLS] !== 1 || !stableBinding(binding))) return false
  const range = intExprRange(binding ? binding[BINDING_USE_INIT] : off)
  return range && range[1] < 0x100000000 && (range[0] > 0 || isPositive(off, F, scope))
}

const asBasePlus = (e, F) => {
  if (isName(e) && F.def.has(e)) e = F.def.get(e)
  if (isArr(e) && e[0] === '+' && e.length === 3) return { base: e[1], off: e[2] }
  return null
}

/** Whether indexes `idx` and `idx2` can never be equal (`F` from indexFacts). */
export function provablyDiffer(idx, idx2, F, scope) {
  const ka = idxKey(idx), kb = idxKey(idx2)
  if (ka === kb) return false
  const va = cval(idx), vb = cval(idx2)
  if (va != null && vb != null) return Number.isInteger(va) && Number.isInteger(vb) && (va | 0) !== (vb | 0)
  const bp2 = asBasePlus(idx2, F); if (bp2 && idxKey(bp2.base) === ka && positiveWordOffset(bp2.off, F, scope)) return true
  const bp1 = asBasePlus(idx, F);  if (bp1 && idxKey(bp1.base) === kb && positiveWordOffset(bp1.off, F, scope)) return true
  return false
}

// The field reads a statement evaluates before it applies any operation: the
// reads its first steps make, in order, of names, literals and fields (the
// first operand of an `if`, a condition or an operator, then an operator's
// other operands, a declaration's or an assignment's value, an element read's
// or store's receiver and index). No store, call, conversion or throw comes
// before them, so each is read by a `const` declared before the statement,
// in the same order, with the value it reads in place.
const LAZY_OPS = new Set(['if', '?:', '||', '&&', '??', '__eager||', '__eager&&', 'return', 'throw', 'in', 'instanceof'])
const EAGER_OPS = new Set(['!', 'typeof', 'u-', 'u+', '~',
  '===', '!==', '==', '!=', '<', '>', '<=', '>=', '+', '-', '*', '/', '%', '**', '&', '|', '^', '<<', '>>', '>>>'])
const pureHeads = (stmt) => {
  const out = new Set()
  // true while the statement has only read names, literals and fields
  const walk = (n) => {
    if (!isArr(n)) return true
    const op = n[0]
    if (op == null || op === 'str') return true
    if (op === '.' && isName(n[1]) && isName(n[2])) { out.add(n); return true }
    if (op === '()' && n.length === 2) return walk(n[1])   // a grouping
    if (op === '.') walk(n[1])
    else if (op === '[]' && n.length === 3) walk(n[1]) && walk(n[2])
    else if (op === 'let' || op === 'const') { if (isArr(n[1]) && n[1][0] === '=' && isName(n[1][1])) walk(n[1][2]) }
    else if (op === '=') {
      const lhs = n[1]
      const target = isName(lhs) || isArr(lhs) && (lhs[0] === '[]' && lhs.length === 3 ? walk(lhs[1]) && walk(lhs[2]) : lhs[0] === '.' && (isName(lhs[1]) || walk(lhs[1])))
      if (target) walk(n[2])
    }
    else if (LAZY_OPS.has(op)) walk(n[1])
    else if (EAGER_OPS.has(op)) { for (let i = 1; i < n.length; i++) if (!walk(n[i])) break }
    return false
  }
  walk(stmt)
  return out
}

/** Whether a store `recv[idx2]` leaves a cached element `e` ({ arr, ctor, idxNode })
 *  intact (see the soundness note): `recv` holds an object, or storage of the
 *  other family, or an array the summary proves apart, or the same grid at an
 *  index provably unequal. */
const storeLeaves = (storageOf, disjointArrays, F) => {
  const typedCtor = (name) => { const s = storageOf(name); return s != null && s !== UNTYPED ? s : null }
  return (e, recv, idx2, scope) => isName(recv) && (storageOf(recv) === UNTYPED ||
    disjointArrays?.(e.arr, recv) ||
    (typedCtor(recv) != null && (typedCtor(recv) === ARRAY) !== (e.ctor === ARRAY)) ||
    (recv === e.arr || typedCtorView(e.ctor) === false && typedCtor(recv) === e.ctor) && provablyDiffer(e.idxNode, idx2, F, scope))
}

/**
 * @param body        function-body AST (mutated in place)
 * @param storageOf   (name, read?) => the receiver's typed constructor (`new.Float64Array`, a
 *                    `….view` suffix for a view), ARRAY, UNTYPED, or null when unknown.
 *                    With a read node, null also rejects a value its temp cannot represent.
 * @param freshName   (value, closure) => string — unique temp local name for the cached value, bound in
 *                    the body of `closure`, the nearest arrow the statements stand in (undefined: `body`'s own)
 * @param isNumeric   (node) => boolean — payload is Number, possibly absent
 * @param isReadonlyCall (callNode) => boolean — the callee writes no storage that exists before
 *                    the call (frame-effects.js), so cached loads survive it
 * @param runsUserCode (node) => boolean — evaluating the node itself, past its operands, may
 *                    run user code (a toString/valueOf conversion, frame-effects.js)
 * @param fieldOf     (node) => boolean: the member read `x.p` loads a slot of an object: no
 *                    accessor, no length, a receiver the summary holds to objects. Such a
 *                    read is cached like an element: a second `e.type` with no store of a
 *                    `type` and no writing call between reads the first one's value. The
 *                    first read is one its statement evaluates before any change (pureHeads),
 *                    so the cache is a `const` declared before that statement.
 * @param mayStoreField (recv) => boolean: a computed-key store into `recv` may write a field
 * @param disjointArrays (a, b) => boolean: the summary proves the arrays cannot alias
 * @param objectsDisjoint (a, b) => boolean: no construction site can reach both receivers
 * @returns number of loads eliminated
 */
export function cseLoads(body, storageOf, freshName, isNumeric, isReadonlyCall = null, runsUserCode = null, fieldOf = null, mayStoreField = null, disjointArrays = null, objectsDisjoint = null) {
  if (!isArr(body)) return 0
  const F = indexFacts(body)
  let eliminated = 0
  const typedCtor = (name, read) => { const s = storageOf(name, read); return s != null && s !== UNTYPED ? s : null }
  const survives = storeLeaves(storageOf, disjointArrays, F)

  // Process the statement list of a `[';', …]` node (children [1..]).
  const runSeq = (seq, closure) => {
    // key → { arr, ctor, idxNode, read (the first occurrence's node), idxVars, firstStmt, occ: [{ parent, idx, numeric }] }
    const avail = new Map()
    // A bound-once receiver can hold an already available array element.
    // Two such bindings read the same pointer, even if later writes change
    // the containing slot. Keep that snapshot's identity on their reads.
    const receivers = new Map()
    const slotKey = (arr, idx) => `${receivers.get(arr) ?? arr}|${idxKey(idx)}`
    const shared = []   // entries a second read joined: one load at the first occurrence
    const inserts = []   // { at: stmtIdx, binding }

    let heads = null   // the field reads the statement being read evaluates before any operation
    let order = 0      // the order of the field reads that start a cache
    let skipTyped = false   // preserve typed reduction idioms across conditional statements
    // The label around the read: what stood at each way out of it (none for a way the walk did not follow).
    let exits = null
    const breaks = (n) => some(n, c => c[0] === 'break' && c[1] != null)
    const flush = () => avail.clear()
    const restore = (from) => { avail.clear(); for (const [k, e] of from) avail.set(k, e) }
    const invalidateVar = (name) => { for (const [k, e] of avail) if (e.arr === name || e.idxVars.has(name)) avail.delete(k) }
    // Equal field names may share storage unless the summary proves distinct
    // construction sites. A computed key can reach any field of that receiver.
    const invalidateField = (prop, recv) => {
      for (const [k, e] of avail) if (e.field != null && (prop == null || e.field === prop) &&
        !objectsDisjoint?.(e.arr, recv)) avail.delete(k)
    }
    // A named store can truncate a plain array through .length (or write a
    // numeric property). Typed-array elements have no corresponding alias.
    const invalidateArrays = () => { for (const [k, e] of avail) if (e.ctor === ARRAY) avail.delete(k) }

    const reads = (node, parent, pi, si, noCseKey = null) => {
      if (!isArr(node) || node[0] === 'str') return
      if (node[0] === 'if') {
        // Extending field availability through branches must not rewrite
        // conditional typed-element reductions: their checked-load/value conversion
        // remains the vectorizer's canonical input.
        const outerSkipTyped = skipTyped
        skipTyped = true
        for (const [k, e] of avail) if (e.field == null && e.ctor !== ARRAY) avail.delete(k)
        reads(node[1], node, 1, si, noCseKey)
        if (avail.size) { // each arm's own sequence is also visited separately
          const before = new Map(avail)
          reads(node[2], node, 2, si, noCseKey)
          const then = new Map(avail)
          restore(before)
          if (node.length > 3) reads(node[3], node, 3, si, noCseKey)
          // Only the same dominating read surviving both arms is available
          // afterwards, or the one arm that comes here. Branch-local first reads
          // remain in their own arm.
          if (node.length > 3 && alwaysLeaves(node[3])) restore(then)
          else if (!alwaysLeaves(node[2])) for (const [k, e] of avail) if (then.get(k) !== e) avail.delete(k)
          for (const [k, e] of avail) if (before.get(k) !== e) avail.delete(k)
        } else if (exits !== null && breaks(node)) exits.push(new Map())
        skipTyped = outerSkipTyped
        return
      }
      if (node[0] === 'delete') {
        for (let i = 1; i < node.length; i++) reads(node[i], node, i, si)
        flush()
        return
      }
      if (node[0] === 'const' || node[0] === 'let') {
        for (let i = 1; i < node.length; i++) {
          const d = node[i]
          if (!isArr(d) || d[0] !== '=' || !isName(d[1])) { reads(d, node, i, si); continue }
          reads(d[2], d, 2, si)
          invalidateVar(d[1])
          receivers.delete(d[1])
          const b = F.bindings.get(d[1])
          if (b?.[BINDING_USE_DECLS] !== 1 || !stableBinding(b) || storageOf(d[1]) !== ARRAY) continue
          const rhs = d[2]
          if (isName(rhs) && stableBinding(F.bindings.get(rhs))) receivers.set(d[1], receivers.get(rhs) ?? rhs)
          else if (rhs?.[0] === '[]' && isName(rhs[1])) {
            const e = avail.get(slotKey(rhs[1], rhs[2]))
            if (e) receivers.set(d[1], e.receiver ??= d[1])
          }
        }
        return
      }
      // A CONTROL boundary nested INSIDE a statement (a while inside a `{}`
      // block, an if arm): its body re-executes / conditionally executes, so an
      // element read in there is NOT the same value as a textual twin outside —
      // `while (…) { s ^= a[i]; i++ }  s ^= a[i]` must not CSE across the loop
      // (the pair+tail unroll shape exposed this: the tail's a[i] fused with
      // the loop body's and hoisted a loop-VARYING load above the while).
      // descend() gives each nested sequence its own table; here we stop and
      // flush — nothing cached before a control edge survives it.
      // A short-circuit or a conditional runs its first operand always: a load
      // read there is available after the expression, and its later operands
      // read what was available before them. A load first read in an operand
      // that may not run is that operand's own; what an operand invalidated is
      // gone after the expression whichever operand ran.
      if ((node[0] === '||' || node[0] === '&&' || node[0] === '??' || node[0] === '?:') && node.length >= 3) {
        reads(node[1], node, 1, si, noCseKey)
        const before = new Map(avail)
        for (let i = 2; i < node.length; i++) {
          reads(node[i], node, i, si, noCseKey)
          for (const [k, e] of before) if (avail.get(k) !== e) before.delete(k)
          restore(before)
        }
        return
      }
      // Past a label stands what each way out of it left: a read behind a `break` of its
      // statement was not made on the way of that break, and what the break's arm wrote
      // the statement does not say.
      if (node[0] === 'label') {
        const outer = exits
        exits = []
        reads(node[2], node, 2, si, noCseKey)
        for (const [k, e] of avail) if (exits.some(way => way.get(k) !== e)) avail.delete(k)
        if (outer !== null) for (const way of exits) outer.push(way)
        exits = outer
        return
      }
      if (CONTROL.has(node[0])) {
        if (exits !== null && breaks(node)) exits.push(node[0] === 'break' ? new Map(avail) : new Map())
        flush()
        return
      }
      // Element/member assignment targets must stay targets. Plain `=` does not
      // read the slot; compound/update ops do, but rewriting the LHS node itself
      // turns the eventual store into a temp assignment. Only inspect receiver /
      // index subexpressions here, then let the RHS participate in load CSE.
      if (ASSIGN.has(node[0]) && isArr(node[1]) && (node[1][0] === '[]' || node[1][0] === '.')) {
        const lhs = node[1]
        reads(lhs[1], lhs, 1, si)
        if (lhs[0] === '[]') reads(lhs[2], lhs, 2, si)
        if (runsUserCode?.(lhs)) flush()
        // Leave same-slot i32 RMW reads intact for typedarray.js's stronger
        // one-guard fusion. Turning `a[i] ^ (a[i] >>> k)` into a pre-statement
        // temp forces the first checked load back outside that guard.
        const rhs = node[2]
        const i32Rmw = node[0] === '=' && lhs[0] === '[]' && isName(lhs[1]) && stableIdx(lhs[2]) && isArr(rhs) &&
          (BIT_OPS.has(rhs[0]) ||
           (rhs[0] === '()' && rhs.length > 2 && (rhs[1] === 'math.imul' ||
             (isArr(rhs[1]) && rhs[1][0] === '.' && rhs[1][1] === 'Math' && rhs[1][2] === 'imul'))))
        const ownKey = i32Rmw ? slotKey(lhs[1], lhs[2]) : null
        for (let i = 2; i < node.length; i++) reads(node[i], node, i, si, ownKey)    // rhs value
        if (runsUserCode?.(node)) flush()
        if (lhs[0] === '[]') {
          for (const [k, e] of avail) if (e.field == null && !survives(e, lhs[1], lhs[2], seq)) avail.delete(k)
          if (!mayStoreField || mayStoreField(lhs[1])) invalidateField(isArr(lhs[2]) && lhs[2][0] === 'str' ? lhs[2][1] : null, lhs[1])
        } else { invalidateField(isName(lhs[2]) ? lhs[2] : null, lhs[1]); invalidateArrays() }
        return
      }
      if ((node[0] === '++' || node[0] === '--' || node[0] === 'delete') && isArr(node[1]) && (node[1][0] === '.' || node[1][0] === '[]')) {
        const lhs = node[1]
        reads(lhs[1], lhs, 1, si)
        if (lhs[0] === '[]') { reads(lhs[2], lhs, 2, si); flush() }
        else { invalidateField(isName(lhs[2]) ? lhs[2] : null, lhs[1]); invalidateArrays(); if (runsUserCode?.(lhs)) flush() }
        return
      }
      // A field of an object: cached like an element, its receiver the binding.
      if (node[0] === '.' && fieldOf && isName(node[1]) && isName(node[2]) && !(parent[0] === '()' && pi === 1) && fieldOf(node)) {
        const key = `${node[1]}.${node[2]}`
        const numeric = isNumeric(node) && (NUMERIC_BINARY_OPS.includes(parent[0]) ||
          NUMERIC_UNARY_OPS.has(parent[0]) || parent[0] === '+' && isNumeric(parent))
        const e = avail.get(key)
        if (e) {
          if (e.occ.length === 1) shared.push(e)
          e.occ.push({ parent, idx: pi, numeric })
          eliminated++
          return
        }
        if (heads.has(node)) avail.set(key, { arr: node[1], field: node[2], read: node, idxVars: new Set(), firstStmt: si, order: order++, occ: [{ parent, idx: pi, numeric }] })
        return
      }
      const ctor = node[0] === '[]' && isName(node[1]) && stableIdx(node[2], runsUserCode) && !runsUserCode?.(node) ? typedCtor(node[1], node) : null
      if (ctor && (ctor !== ARRAY || isNumeric(node[2]))) {
        if (skipTyped && ctor !== ARRAY) return
        const arr = node[1], key = slotKey(arr, node[2])
        if (key === noCseKey) return
        // A Number|undefined read consumed arithmetically normalizes its miss
        // (`u+`); an identity-observing use keeps the value. One load serves
        // both: the temp holds the value, a numeric use normalizes it (a
        // read every use of which is numeric normalizes once, at the binding).
        const numeric = isNumeric(node) && (NUMERIC_BINARY_OPS.includes(parent[0]) ||
          NUMERIC_UNARY_OPS.has(parent[0]) || parent[0] === '+' && isNumeric(parent))
        // (an operand of a bitwise operator: what it reads of the Number is its word)
        const word = numeric && WORD_OPS.has(parent[0])
        const e = avail.get(key)
        if (e) {
          // The same place read again is one read: an update's target is its operand too, one
          // node (`a[k]++` is `a[k] = a[k] + 1` over one `a[k]`), and the cache written into
          // that place twice left the temp alone there, the load nowhere.
          if (e.occ.some(o => o.parent === parent && o.idx === pi)) return
          if (e.occ.length === 1) shared.push(e)
          e.occ.push({ parent, idx: pi, numeric, word })
          eliminated++
          return
        }
        const vars = new Set(); idxVars(node[2], vars)
        avail.set(key, { arr, ctor, idxNode: node[2], read: node, idxVars: vars, firstStmt: si, occ: [{ parent, idx: pi, numeric, word }] })
        return                                            // don't descend into a stable index
      }
      // A call or a user conversion runs after its operands: loads read in them are cached
      // before it and do not survive it.
      if (node[0] === '()' || node[0] === 'call') {
        for (let i = 1; i < node.length; i++) reads(node[i], node, i, si, noCseKey)
        if (!(isReadonlyCall && isReadonlyCall(node))) flush()
        return
      }
      for (let i = 1; i < node.length; i++) reads(node[i], node, i, si, noCseKey)
      if (runsUserCode && runsUserCode(node)) flush()
      if (ASSIGN.has(node[0]) && isName(node[1])) invalidateVar(node[1])
    }

    for (let si = 1; si < seq.length; si++) {
      const s = seq[si]
      if (!isArr(s)) continue
      heads = pureHeads(s)
      if (CONTROL.has(s[0])) {
        // `if (C) break`: C runs on every path to the next statement, and what
        // the arm runs none does, so C's loads stay available (the sift loop's
        // `if (a[i] >= a[child]) break` then swaps without reloading either).
        // The arm reads what stands before it, a typed element apart (as above).
        if (s[0] === 'if' && s.length === 3 && alwaysLeaves(s[2])) {
          reads(s[1], s, 1, si)
          const before = new Map(avail)
          skipTyped = true
          reads(s[2], s, 2, si)
          skipTyped = false
          restore(before)
          continue
        }
        if (s[0] === 'if') { reads(s, seq, si, si); continue }
        flush(); continue   // nesting handled by the outer `descend`
      }
      reads(s, seq, si, si)
    }
    for (const e of shared) {
      if (e.field != null) {
        // The statement evaluates this read first: a declaration before it holds the value.
        const read = ['.', e.arr, e.field], temp = freshName(read, closure)
        inserts.push({ at: e.firstStmt, order: e.order, binding: ['const', ['=', temp, read]] })
        for (const o of e.occ) o.parent[o.idx] = temp
        continue
      }
      // (the first read's own node, moved: what the summary holds of it by node, that it is inside its array's length, goes with it)
      const read = e.read, allNumeric = e.occ.every(o => o.numeric)
      // A load every use of which is a bitwise operand holds its word: ToInt32 of
      // ToInt32 is the one, so the uses read it as they read the Number, converted once.
      const cached = e.occ.every(o => o.word) ? ['|', read, [null, 0]] : allNumeric ? ['u+', read] : read, temp = freshName(cached, closure)
      // Declare storage before the statement, but evaluate the load exactly at
      // its first occurrence, after preceding operands and their effects.
      // The first load dominates every use; the initializer is unobservable.
      // A numeric zero avoids introducing an artificial absent value into
      // otherwise numeric storage. A checked load still preserves its miss.
      inserts.push({ at: e.firstStmt, order: -1, binding: allNumeric || isNumeric(read) ? ['let', ['=', temp, [null, 0]]] : ['let', temp] })
      for (let i = 0; i < e.occ.length; i++) {
        const o = e.occ[i]
        const value = i ? temp : ['=', temp, cached]
        o.parent[o.idx] = o.numeric && !allNumeric ? ['u+', value] : value
      }
    }
    // Last position first; at one position the last read first, so the field
    // reads before a statement keep the order the statement read them in.
    inserts.sort((a, b) => b.at - a.at || b.order - a.order)
    for (const ins of inserts) seq.splice(ins.at, 0, ins.binding)
  }

  // Walk to every `[';', …]` sequence; run CSE on each, then recurse into its (now-rewritten) stmts.
  const closures = []
  walkAst(body, {
    enter: n => { if (n[0] === '=>') closures.push(n); else if (n[0] === ';') runSeq(n, closures[closures.length - 1]) },
    exit: n => { if (n[0] === '=>') closures.pop() },
  })
  return eliminated
}

/** How many Numbers of the function `loop` names, declared outside it: the values it holds
 *  through itself, carried or only read. */
const numbersThrough = (loop, isNumeric) => {
  const inner = new Set(), named = new Set()
  const walk = (n) => {
    if (isName(n)) { named.add(n); return }
    if (!isArr(n) || n[0] == null || n[0] === 'str' || n[0] === '=>') return
    if (n[0] === 'let' || n[0] === 'const') for (let i = 1; i < n.length; i++) { const d = n[i]; if (isName(d)) inner.add(d); else if (isArr(d) && isName(d[1])) inner.add(d[1]) }
    if (n[0] === '.' && isName(n[2])) { walk(n[1]); return }
    if (n[0] === ':') { walk(n[2]); return }
    for (let i = 1; i < n.length; i++) walk(n[i])
  }
  walk(loop)
  let count = 0
  for (const name of named) if (!inner.has(name) && isNumeric(name)) count++
  return count
}

/**
 * A field or an element a loop reads and nothing in it can write is read
 * once, before it.
 *
 * `for (…) s += at(chain, i)` with `at` spliced in reads `chain.bones` every
 * iteration: a load, then the array's forwarding and length words, all of it
 * on the path to the element. Read once before the loop the array is a local,
 * and the words it guards hoist with it (optimize/licm.js).
 *
 * The field read is the one `cseLoads` caches: a slot of every layout the summary
 * lists for its receiver, no accessor (`fieldOf`). It holds through the loop
 * on the same terms a cached read holds through a statement list: the loop
 * (its head and step with its body) stores no field of that name into an
 * object that may share a construction site with the receiver, stores
 * through no computed key into what may be an object, reassigns no part of
 * the read, calls nothing that may write storage older than the call, runs
 * no user conversion, and deletes, suspends and constructs nothing. Read
 * ahead, the field is read even where the loop would not run or would not
 * reach the read: a read of a slot runs no code, and the receiver must be
 * present (a missing one throws where the loop first reads it).
 *
 * So is an element at a constant index (`e[3]` of a matrix's sixteen, a
 * vertex transform's coefficients; an index the counter of an outer loop
 * names is the emitter's to hoist, typed by then): an array or a typed array
 * `storageOf` names, read through the binding or a `const` of the loop that
 * copies it (a spliced method's `const e = m.elements`), where no element
 * store of the loop reaches it (`cseLoads`' rule: storage of the other family,
 * an array of another construction cell, the same grid at another constant
 * index) and, for an array, no store of a `length` may resize it. A read
 * past the end is undefined ahead of the loop as in it.
 *
 * Inner loops go first, so a read hoisted out of one is again a read of the
 * loop around it.
 *
 * @param body        function-body AST (mutated in place)
 * @param freshName   (read) => string — a fresh local for the read's value
 * @param fieldOf, isReadonlyCall, runsUserCode, mayStoreField, objectsDisjoint — as for `cseLoads`
 * @param present     (name) => boolean: the binding never holds null or undefined
 * @param storageOf, disjointArrays, isNumeric — as for `cseLoads`; without `storageOf` no element moves
 * @param loadAlone   (read) => boolean: the field read is one load (a slot of the receiver's one
 *                    layout); such a Number moves only while the loop's registers hold it
 *                    (compile/fp-registers.js), the rest stay where the loop reads them
 * @returns number of reads hoisted
 */
export function hoistLoopFields(body, freshName, fieldOf, present, isReadonlyCall = null, runsUserCode = null, mayStoreField = null, objectsDisjoint = null, storageOf = null, disjointArrays = null, isNumeric = null, loadAlone = null) {
  if (!isArr(body) || !fieldOf && !storageOf) return 0
  const loops = []   // [statement list, loop], outer loops before the loops they hold
  walkAst(body, { enter: n => {
    if (n[0] === '=>') return false
    if (n[0] === ';') for (let i = 1; i < n.length; i++) if (isArr(n[i]) && (n[i][0] === 'for' || n[i][0] === 'do')) loops.push([n, n[i]])
  } })
  const F = storageOf ? indexFacts(body) : null
  const leaves = storageOf ? storeLeaves(storageOf, disjointArrays, F) : null
  const pinned = new Set()   // reads a loop keeps where they are, for want of registers
  let hoisted = 0
  for (let k = loops.length - 1; k >= 0; k--) {
    const [seq, loop] = loops[k]
    const at = seq.indexOf(loop)
    if (at < 0) continue
    const reads = new Map()     // `recv.field` → occurrences [{ parent, idx }]
    const elems = new Map()     // `recv|index` → { recv, idx, occ: [{ parent, idx }] }
    const written = new Set()   // names the loop declares or assigns
    const assigned = new Set()  // names the loop assigns past their declaration
    const copies = new Map()    // `const a = b` of the loop: a → b
    const stores = []           // [receiver, field name | null for any]: field stores of the loop
    const elemStores = []       // [receiver, index]: element stores of the loop
    let opaque = false, resizes = false   // a store of a length into what may be an array
    const scan = (n, parent, pi) => {
      if (opaque || !isArr(n) || n[0] == null || n[0] === 'str') return
      const op = n[0]
      if (op === '=>') return
      if (op === 'yield' || op === 'await' || op === 'delete' || op === 'new' || op === 'for-in' || op === 'for-of') { opaque = true; return }
      if (op === 'let' || op === 'const') {
        for (let i = 1; i < n.length; i++) {
          const d = n[i]
          if (isName(d)) written.add(d)
          else if (isArr(d) && d[0] === '=' && isName(d[1])) {
            written.add(d[1])
            if (op === 'const' && isName(d[2])) copies.set(d[1], d[2])
            scan(d[2], d, 2)
          }
          else { opaque = true; return }
        }
        return
      }
      if (ASSIGN.has(op)) {
        const lhs = n[1]
        if (isName(lhs)) { written.add(lhs); assigned.add(lhs) }
        else if (isArr(lhs) && lhs[0] === '.' && isName(lhs[2])) {
          stores.push([lhs[1], lhs[2]]); scan(lhs[1], lhs, 1)
          if (lhs[2] === 'length' && storageOf?.(lhs[1]) !== UNTYPED) resizes = true
        }
        else if (isArr(lhs) && lhs[0] === '[]') {
          scan(lhs[1], lhs, 1); scan(lhs[2], lhs, 2)
          elemStores.push([lhs[1], lhs[2]])
          if (!mayStoreField || mayStoreField(lhs[1])) stores.push([lhs[1], isArr(lhs[2]) && lhs[2][0] === 'str' ? lhs[2][1] : null])
        }
        else { opaque = true; return }
        if (runsUserCode?.(n) || isArr(lhs) && runsUserCode?.(lhs)) { opaque = true; return }
        for (let i = 2; i < n.length; i++) scan(n[i], n, i)
        return
      }
      if (pinned.has(n)) return
      if (fieldOf && op === '.' && isName(n[1]) && isName(n[2]) && !(parent[0] === '()' && pi === 1) && fieldOf(n)) {
        const key = `${n[1]}.${n[2]}`
        const occ = reads.get(key) ?? []
        occ.push({ parent, idx: pi })
        reads.set(key, occ)
        return
      }
      if (storageOf && op === '[]' && n.length === 3 && isName(n[1]) && cval(n[2]) != null && !runsUserCode?.(n)) {
        const key = `${n[1]}|${idxKey(n[2])}`
        const e = elems.get(key) ?? { recv: n[1], idx: n[2], occ: [] }
        e.occ.push({ parent, idx: pi })
        elems.set(key, e)
        return
      }
      for (let i = 1; i < n.length; i++) scan(n[i], n, i)
      if ((op === '()' || op === 'call') && !isReadonlyCall?.(n)) opaque = true
      else if (runsUserCode?.(n)) opaque = true
    }
    for (let i = 1; i < loop.length; i++) scan(loop[i], loop, i)
    if (opaque || !reads.size && !elems.size) continue
    // the binding a name of the loop copies, where the loop writes it nowhere else
    const source = (name) => { while (copies.has(name) && !assigned.has(name)) name = copies.get(name); return name }
    const decls = []
    const fields = []
    for (const [key, occ] of reads) {
      const dot = key.indexOf('.'), recv = key.slice(0, dot), field = key.slice(dot + 1)
      if (written.has(recv) || !present(recv)) continue
      if (stores.some(([r, f]) => (f == null || f === field) && !objectsDisjoint?.(recv, r))) continue
      const read = ['.', recv, field]
      const number = !!isNumeric?.(read)
      fields.push({ occ, number, load: number && !!loadAlone?.(read), hoist: () => {
        const temp = freshName(read)
        decls.push(['const', ['=', temp, read]])
        // (a name of the loop the read initialized copies the temp: `const e = m.elements`)
        for (const o of occ) { o.parent[o.idx] = temp; if (o.parent[0] === '=' && o.idx === 2 && isName(o.parent[1])) copies.set(o.parent[1], temp) }
        hoisted += occ.length
      } })
    }
    // A Number held for the loop takes a register through it, beside the function's own Numbers
    // the loop names (compile/fp-registers.js). A field read that is one load moves while the
    // registers hold it, the most read first; the rest stay where the loop reads them, and stay
    // there for the loops around it too. A read that is more than a load (another layout's
    // dispatch, an element's test of its cell) moves whatever the registers hold.
    const live = (isNumeric ? numbersThrough(loop, isNumeric) : 0) + fields.filter(c => c.number && !c.load).length
    const kept = fitting(fields.filter(c => c.load), live, c => c.occ.length)
    for (const c of fields) {
      if (c.load && !kept.has(c)) for (const o of c.occ) pinned.add(o.parent[o.idx])
      else c.hoist()
    }
    for (const e of elems.values()) {
      const recv = source(e.recv)
      if (written.has(recv) || !present(recv)) continue
      const read = ['[]', recv, e.idx], ctor = storageOf(recv, read)
      if (ctor == null || ctor === UNTYPED || ctor === ARRAY && resizes) continue
      const entry = { arr: recv, ctor, idxNode: e.idx }
      if (!elemStores.every(([r, idx2]) => isName(r) && leaves(entry, source(r), idx2, null))) continue
      // read once as the number every use of it converts it to (a missing cell
      // is NaN to each), the read's own test once before the loop
      const numeric = e.occ.every(o => NUMERIC_BINARY_OPS.includes(o.parent[0]) || NUMERIC_UNARY_OPS.has(o.parent[0]) || o.parent[0] === '+' && isNumeric?.(o.parent))
      const value = numeric ? ['u+', read] : read, temp = freshName(value)
      decls.push(['const', ['=', temp, value]])
      for (const o of e.occ) o.parent[o.idx] = temp
      hoisted += e.occ.length
    }
    if (decls.length) seq.splice(at, 0, ...decls)
  }
  return hoisted
}
