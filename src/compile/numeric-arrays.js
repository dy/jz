/**
 * Numeric arrays: an Array the program proves holds only Numbers keeps its
 * elements as raw f64, the way a Float64Array does.
 *
 * A generic array stores NaN-boxed values, so a Number entering it is
 * normalized (ir/sentinels.js canonicalNumberIR: a NaN of any other bits
 * becomes the canonical one, which no box spells), and a read of it tests for
 * the hole and for the boxes of undefined and null. Where every element is a
 * Number and none is a hole, nothing of that is needed: a NaN stored as a
 * Number is read back as a Number because the array, not the bits, says what
 * it holds. The store keeps the bits; the read is the load.
 *
 * What a cell (the summary's allocation class of arrays) needs for that:
 * - its kind is NUMBER alone, so no store puts another value there and none
 *   leaves a hole (src/summary/query.js `numericArrayCandidates`);
 * - every array of it is made where the emitter tags it: a literal of no hole
 *   (a spread in it copies Numbers), `new Array()`, `new Array(n)`,
 *   `Array.from(…)`, an array's `map`. The pointer carries
 *   ARRAY_RAW in its aux (layout.js), set there (`numericConstruction`), kept
 *   by growth (module/array.js arrGrow): every pointer to the array has it.
 *   What such a construction stores is a Number's bits either way, canonical
 *   or as read: the array a copy or a callback fills is the cell's as one a
 *   literal fills. A `map` makes an array only of an array: its receiver is
 *   one on every run;
 *   A literal a function returns as lanes (a multi-value result) is made
 *   where a call builds the array of them, tagged by the function's result
 *   cell (`numericLanes`), so that cell must be the literal's;
 * - no array of it reaches the host;
 * - no code reads its elements but the emitter's own element paths: an index
 *   read or store under a Number key, `.length`, `.push`, `.fill`, a call of
 *   the program's own functions, the tests of identity, presence and truth.
 *   Any other use of the array, or of a value holding it at any depth (an
 *   object, an array of arrays), is a generic reader (a join, a spread, a copy,
 *   a sort, `in`, a builtin): the cells it may reach keep the boxed layout.
 *   That census is this module's.
 *
 * The census reads a use by the kind of what it uses. Every value holding an
 * array of a candidate has a kind naming the cell: a join that loses a cell
 * escapes it, and an escaped cell's elements are ANY, no candidate's. That is
 * the solver's property; the census asks the query, which answers a builtin
 * method's call by its result's type: it names the receiver for `fill`
 * (summary/query.js methodResult) and no array for a method that hands on an
 * element (`at`, `pop`, `shift`). A read of such a call's result is read
 * through to the receiver (`handsOn`).
 *
 * The runtime reads the aux where it walks: compaction (core/compact.js) and
 * the release walk (core/reach.js) take no element of such an array for a
 * pointer, and its durable snapshot is a raw record (core/durable-log.js). A
 * read of an element is raw ingress (kind/payload.js): a value that leaves for
 * a generic slot is normalized there, as a Float64Array element is.
 *
 * @module compile/numeric-arrays
 */
import { ctx } from '../ctx.js'
import { PTR, ARRAY_RAW, LAYOUT } from '../../layout.js'
import { K, tagOf, hasTag, bitOf, paramOf, NULL_BITS, TAGS, UNKNOWN } from '../summary/kind.js'
import { typed } from '../ir/tag.js'
import { mkPtrIR } from '../ir/pointers.js'
import { frameRoots } from '../function.js'
import { BIND, eachAnswer, isSpread, returnExprs } from '../ast.js'
import { wordArrayExpr, wordCellsOf } from './word-elements.js'

// The operators an array can be the value of: a name, a member, a call, a
// choice, an assignment, a sequence, a construction. Any other answers a primitive.
const HOLDS = new Set(['[]', '.', '()', '?:', '&&', '||', '??', '=', ',', '(', '[', '{}'])
const holds = (n) => typeof n === 'string' || Array.isArray(n) && HOLDS.has(n[0])
// Statements and value flows: what they hold is discarded, tested, bound or passed on, never read.
const FLOWS = new Set([';', ',', '(', '?:', '&&', '||', '??', 'return', 'if', 'while', 'for', 'do', 'block', '{', '{}', '[', 'void', '!', 'typeof', 'label', 'export', 'catch', 'finally', 'let', 'const', '===', '!=='])
// Names that are no value: a member's name, a label, a catch's binding, a key.
const nameAt = (op, i) => op === '.' && i === 2 || op === 'label' && i === 1 || op === 'break' || op === 'continue' || op === 'catch' && i === 2 || op === ':' && i === 1
// An array's methods the emitter's own paths serve: stores that read no element.
const STORE_METHODS = new Set(['push', 'fill'])
// An array's methods that copy, move, compare or hand on its elements, reading
// none inside: the receiver's own cell is read, not one an element holds (a
// callback is the program's, walked; `concat` copies its arguments' elements the same way).
const SHALLOW_METHODS = new Set(['slice', 'concat', 'splice', 'reverse', 'shift', 'pop', 'unshift', 'indexOf', 'lastIndexOf', 'includes', 'at',
  'toReversed', 'toSpliced', 'with', 'copyWithin', 'map', 'filter', 'forEach', 'reduce', 'reduceRight', 'some', 'every', 'find', 'findIndex',
  'findLast', 'findLastIndex', 'keys', 'values', 'entries'])
const CALLBACK_METHODS = new Set(['map', 'filter', 'forEach', 'reduce', 'reduceRight', 'some', 'every', 'find', 'findIndex', 'findLast', 'findLastIndex'])
// A value that is one of the program's functions: a closure the summary names, or a function's name.
const ownCallee = (view, f) => f != null && (Array.isArray(f) && f[0] === '=>' || (k => tagOf(k) === K.CLOSURE && paramOf(k) !== UNKNOWN)(view.kindOfExpr(f)))
// A Map's and a Set's methods that store, find or hand on a value without reading inside it.
const COLLECTION_METHODS = new Set(['get', 'set', 'has', 'delete', 'add', 'clear'])
// (`__present` hands on the receiver it tests: plan/scope.js devirtClassCalls)
const BUILTINS_SERVED = new Set(['Array.isArray', 'new.Array', '__present'])
const args = (a) => a == null ? [] : Array.isArray(a) && a[0] === ',' ? a.slice(1) : [a]
const member = (n) => Array.isArray(n) && n[0] === '.'
const NUMBER_TAG = bitOf(K.NUMBER)
// The literals a function returns as lanes: each answer of each return, or of an expression body; a closure's returns are its own.
const laneLiterals = (body) => {
  const out = []
  for (const e of returnExprs(body)) eachAnswer(e, (v) => { if (Array.isArray(v) && v[0] === '[') out.push(v) })
  return out
}
// JZ_NUMERIC_WHY=1: each cell's first generic use, on ctx.runtime.numericWhy (a diagnostic)
const WHY = typeof process !== 'undefined' && process.env?.JZ_NUMERIC_WHY === '1'

/** Decide the program's numeric cells after the last summary (compile/index.js):
 *  `moduleRoots` the module-scope statements, `funcs` the functions emitted. */
export function planNumericArrays(moduleRoots, funcs) {
  ctx.runtime.numericCells = null
  ctx.runtime.numericConstructions = null
  ctx.runtime.wordCells = null
  ctx.runtime.wordConstructions = null
  const s = ctx.summary
  if (!s?.numericArrayCandidates || ctx.transform.optimize?.numericArrays === false) return
  const made = s.numericArrayCandidates()
  // (those that may keep words: word-elements.js)
  const wide = ctx.transform.optimize?.wordElements === true ? s.numericArrayCandidates(true) : null
  if (!made.size && !wide?.size) return
  const generic = new Set()
  // The cells an index read or store reaches through a receiver that may be another value, or a copy of another
  // array's elements: a word is read and stored by the element path of its own array alone.
  const loose = new Set()
  const views = new Map()
  const scoped = (key) => { let v = views.get(key); if (!v) views.set(key, v = s.at(key)); return v }
  const why = WHY ? [] : null
  // A call of an array's method that may hand an array on where the query names none for it: the
  // query answers a method by its result's type, and `at`, `pop` and `shift` return one of the
  // receiver's elements (the solver knows, summary/index.js). Whatever reads such a result reads
  // it generically, the emitter too, which asks the query which array a value is: the receiver
  // and what it holds keep the boxed layout. → the receiver, or null.
  const handsOn = (view, e) => {
    if (!Array.isArray(e) || e[0] !== '()' || !member(e[1]) || typeof e[1][2] !== 'string' || view.arrayCellOf(e) != null) return null
    const k = view.kindOfExpr(e), r = e[1][1]
    if (tagOf(k) !== K.ANY && !(tagOf(k) === K.ARRAY && paramOf(k) === UNKNOWN)) return null
    return tagOf(view.kindOfExpr(r)) === K.ARRAY ? r : null
  }
  const readBy = (view, e, n) => {
    if (!holds(e)) return
    const from = handsOn(view, e)
    if (from != null) readBy(view, from, n)
    for (const c of view.arrayCellsReachedByExpr(e)) {
      if (why && made.size && !generic.has(c)) why.push([c, JSON.stringify(e).slice(0, 80), JSON.stringify(n)?.slice(0, 120)])
      generic.add(c)
    }
  }
  // a use that reads the array `e` itself holds, not an array one of its elements holds
  const readOwn = (view, e) => {
    if (!holds(e)) return
    if (handsOn(view, e) != null) { readBy(view, e, 'own'); return }
    const c = view.arrayCellOf(e)
    if (c != null && !generic.has(c)) { if (why) why.push([c, JSON.stringify(e).slice(0, 80), 'own']); generic.add(c) }
  }
  const primitive = (view, e) => { const k = view.kindOfExpr(e); return tagOf(k) === K.ANY || hasTag(k, K.NUMBER) || hasTag(k, K.STRING) || hasTag(k, K.BOOL) || hasTag(k, K.BIGINT) }

  // Whether child `i` of `n`, a value, is used the way the emitter's own paths serve.
  const served = (view, n, i) => {
    const op = n[0]
    if (FLOWS.has(op)) return true
    // an index read or store under a Number key: the element path; a key holding an array converts it
    if (op === '[]') {
      const key = i === 1 ? view.kindOfExpr(n[2]) & TAGS : 0
      if (key === NUMBER_TAG && wide === null) return true
      // (a key that may be missing beside its Numbers: the property its text names, no element, which these
      // paths tell as they do NaN)
      if (wide === null || (key & NUMBER_TAG) === 0 || (key & ~(NUMBER_TAG | NULL_BITS)) !== 0) return false
      if (holds(n[1]) && view.arrayCellOf(n[1]) === null) for (const c of view.arrayCellsReachedByExpr(n[1])) loose.add(c)
      return true
    }
    // a field read passes the field's value on; of an array, only its length is the emitter's
    if (op === '.') return i === 1 && (n[2] === 'length' || !hasTag(view.kindOfExpr(n[1]), K.ARRAY))
    // a binding or a member written, the value bound; a pattern reads the elements
    if (op === '=') return i === 1 ? typeof n[1] === 'string' || n[1][0] === '[]' || member(n[1]) : !(Array.isArray(n[1]) && (n[1][0] === '[' || n[1][0] === '{}'))
    if (op === ':') return i === 2
    if (op === '==' || op === '!=') return !primitive(view, n[3 - i])
    if (op === 'instanceof') return i === 1
    return false
  }

  // A value read from a name the summary tracks and no value ever reached, a member of one at
  // any depth: a parameter of a function no call binds (a class member nothing calls, walked for
  // its value: Euler's `setFromQuaternion`, Plane's `applyMatrix4` reading `this.normal`). Not
  // in a function emitted code calls past the summary's sight, a class dispatcher or a binder,
  // whose parameters it leaves unbound: what they forward is the summary's at the calls it models.
  let synthesized = false
  const unbound = (view, e) => {
    if (synthesized) return false
    while (Array.isArray(e) && (e[0] === '.' || e[0] === '[]')) e = e[1]
    return typeof e === 'string' && view.keyOfName(e) !== null && tagOf(view.kindOfExpr(e)) === K.NONE
  }
  const visitCall = (n, view) => {
    const callee = n[1]
    // a `map` that makes a candidate's arrays: of an array on every run, or the cell keeps the boxed layout
    const makes = member(callee) ? made.get(n) : undefined
    if (makes !== undefined && !generic.has(makes) && tagOf(view.kindOfExpr(callee[1])) !== K.ARRAY) {
      if (why) why.push([makes, JSON.stringify(callee[1]).slice(0, 80), 'a map of no array'])
      generic.add(makes)
    }
    // a call through a receiver or a callee no value reaches never runs: it reads nothing
    // (its arguments would hold `_matrix`, whose elements every call that runs reads as Numbers)
    if (unbound(view, member(callee) ? callee[1] : callee)) return
    // the program's own function, closure or method: its parameters hold what it is passed, and its uses are walked
    const own = view.calleeOf(n) != null
    let argsServed = own || BUILTINS_SERVED.has(callee), argsOwn = false
    if (member(callee)) {
      const recv = callee[1], m = callee[2], t = own ? K.NONE : tagOf(view.kindOfExpr(recv))
      if (own) {}
      else if (t === K.ARRAY && STORE_METHODS.has(m)) {
        argsServed = true
        // (a spread's elements are copied as they are)
        if (wide !== null && args(n[2]).some(isSpread)) for (const c of view.arrayCellsReachedByExpr(recv)) loose.add(c)
      }
      // (a callback the program's own: what it is handed, it reads by the uses walked in it)
      else if (t === K.ARRAY && SHALLOW_METHODS.has(m) && (!CALLBACK_METHODS.has(m) || ownCallee(view, args(n[2])[0]))) {
        readOwn(view, recv)
        if (m === 'concat') argsOwn = true; else argsServed = true
      }
      else if ((t === K.MAP || t === K.SET) && COLLECTION_METHODS.has(m)) argsServed = true
      else readBy(view, recv, n)
      visit(recv, view)
    } else if (typeof callee !== 'string') { if (!own) readBy(view, callee, n); visit(callee, view) }
    for (let i = 2; i < n.length; i++) for (const a of args(n[i])) {
      if (argsOwn) readOwn(view, a)
      else if (!argsServed) readBy(view, a, n)
      visit(a, view)
    }
  }

  const visit = (n, view) => {
    if (!Array.isArray(n)) return
    const op = n[0]
    if (op === '=>') {
      // a closure's body in its own scope; the body is its result, the parameters bind
      const body = n[2]
      if (!Array.isArray(body)) return
      if (s.closureIdOfBody?.(body) === undefined) { unscoped(body, view); return }
      visit(body, scoped(body))
      return
    }
    if (op === '()') { visitCall(n, view); return }
    // a literal stores its elements; one spreading an array copies the array's, reading none inside
    if (op === '[') {
      for (let i = 1; i < n.length; i++) {
        const c = n[i]
        if (Array.isArray(c) && c[0] === '...') { readOwn(view, c[1]); visit(c[1], view) }
        else visit(c, view)
      }
      return
    }
    for (let i = 1; i < n.length; i++) {
      const c = n[i]
      if (c == null || typeof c === 'string' && nameAt(op, i)) continue
      // (an element path over what a call hands on is the emitter's generic one: it cannot name the array)
      if (!served(view, n, i) || i === 1 && (op === '[]' || op === '.') && handsOn(view, c) != null) readBy(view, c, n)
      visit(c, view)
    }
  }
  // A body the summary keeps no scope for: every value in it is read generically.
  const unscoped = (n, view) => {
    for (let i = 1; i < n.length; i++) { const c = n[i]; readBy(view, c, n); if (Array.isArray(c)) unscoped(c, view) }
  }

  const top = scoped('')
  for (const root of moduleRoots) visit(root, top)
  for (const f of funcs) {
    synthesized = f.sig?.dispatcher === true || f.name.endsWith(BIND)
    const view = scoped(f.body)
    for (const root of frameRoots(f)) visit(root, view)
  }
  synthesized = false
  // A function whose result is lanes (prepare/handlers.js detectResults: each
  // return a literal of two to eight elements) makes no array where it
  // returns: a call builds one of the lanes (emit/call-args.js
  // materializeMultiIR, the closure trampoline) or binds them (bindTuple). A
  // lane keeps its bits where its literal's cell keeps raw Numbers
  // (emit/statements.js `return`), the array built of the lanes is tagged by
  // the function's result cell: a literal of another cell keeps the boxed layout, and so does that cell.
  for (const f of funcs) if (f.sig.results.length > 1) {
    const rc = s.resultCellOf(f.name), view = scoped(f.body)
    for (const lit of laneLiterals(f.body)) {
      const c = view.arrayCellOf(lit)
      if (c === rc) continue
      for (const d of [c, rc]) if (d != null && !generic.has(d)) { if (why) why.push([d, JSON.stringify(lit).slice(0, 80), `lanes of ${f.name}`]); generic.add(d) }
    }
  }

  if (why) ctx.runtime.numericWhy = why
  const nodes = new WeakSet()
  if (wide?.size) {
    // (a function's lanes are stored by the call that builds an array of them)
    for (const f of funcs) if (f.sig.results.length > 1) { const c = s.resultCellOf(f.name); if (c != null) loose.add(c) }
    const kept = new Set([...wide.values()].filter((c) => !generic.has(c) && !loose.has(c)))
    const words = kept.size ? wordCellsOf(kept, moduleRoots, funcs, scoped) : kept
    if (words.size) {
      ctx.runtime.wordCells = words
      ctx.runtime.wordConstructions = new WeakSet()
      for (const [node, c] of wide) if (words.has(c)) { ctx.runtime.wordConstructions.add(node); nodes.add(node) }
    }
  }
  const cells = new Set()
  for (const [node, c] of made) if (!generic.has(c) && !ctx.runtime.wordCells?.has(c)) { cells.add(c); nodes.add(node) }
  if (cells.size) ctx.runtime.numericCells = cells
  if (cells.size || ctx.runtime.wordCells) ctx.runtime.numericConstructions = nodes
}

/** Whether the program keeps any array's elements raw, or as words: the runtime's walks and snapshots then read the aux. */
export const numericArraysOn = () => ctx.runtime.numericConstructions != null
/** Whether the array expression `e` is tagged ARRAY_RAW: its elements no walk of memory reads. */
export const taggedArrayExpr = (e) => numericArrayExpr(e) || wordArrayExpr(e)

/** Whether the lanes a multi-value function `name` returns are a numeric cell's elements:
 *  each keeps its bits, and an array a call builds of them is tagged ARRAY_RAW. */
export const numericLanes = (name) => {
  const cells = ctx.runtime.numericCells
  if (!cells) return false
  const c = ctx.summary?.resultCellOf(name)
  return c != null && cells.has(c)
}

/** Whether the array expression `e` names a numeric cell (its elements raw Numbers). */
export const numericArrayExpr = (e) => {
  const cells = ctx.runtime.numericCells
  if (!cells || e == null) return false
  const c = ctx.summary?.at(ctx.func.current)?.arrayCellOf(e)
  return c != null && cells.has(c)
}

/** The length the array of the builder `name` is made at, or null: a build whose array keeps raw
 *  Numbers is made at its built length, the summary's exact count (summary/query.js buildCapOf),
 *  so the loop that builds reads and writes no header: its pushes store at a counter of the
 *  function's own (module/array.js), its fill stores in place (compile/emit-assign.js). No walk
 *  of memory reads a raw array's cells, so none meets a cell not yet stored (a boxed array made
 *  so would hand a walk whatever its block held before), and nothing else names the array until
 *  it is whole (summary/index.js buildsAlone, staysIn). Under the reserve's pass
 *  (`reserveBuilds`): off, a builder a function returns keeps the room the plan gave it and
 *  its header's count. */
export const builtCount = (name) => typeof name === 'string' && ctx.transform.optimize?.reserveBuilds !== false && taggedArrayExpr(name)
  ? ctx.summary?.at(ctx.func.current)?.buildCapOf?.(name) ?? null : null

// ARRAY_RAW in the pointer's high word
const RAW_BITS = '0x' + (ARRAY_RAW << (LAYOUT.AUX_SHIFT - 32)).toString(16).padStart(8, '0') + '00000000'

/** The pointer `ir` a construction `node` made, tagged ARRAY_RAW where it makes a numeric cell's array. */
export const numericConstruction = (node, ir) => {
  if (!ctx.runtime.numericConstructions?.has(node)) return ir
  if (ir?.type !== 'f64') throw new Error(`internal: a numeric array's construction emitted no pointer (${ir?.type})`)
  // a module literal laid out as static data keeps its offset and count for the constant reads
  if (ir?.staticOff != null) {
    const out = mkPtrIR(PTR.ARRAY, ARRAY_RAW, ir.staticOff)
    out.staticOff = ir.staticOff
    out.staticLen = ir.staticLen
    return out
  }
  return typed(['f64.reinterpret_i64', ['i64.or', ['i64.reinterpret_f64', ir], ['i64.const', RAW_BITS]]], 'f64')
}
