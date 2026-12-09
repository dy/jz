/**
 * An array pattern over a value the summary proves an array reads it by
 * index. Prepare lowers every array pattern to the iterator protocol
 * (src/iterator-pattern.js): a cursor opened over the source, a step per
 * element, a rest, a close in a `try` that closes on a throw. Over an array
 * the protocol is the array's own reads (JS iterates a plain array by
 * position; jz has no patched array iterator), so the cursor becomes the
 * array itself, each step its element at the position, a rest the slice
 * from there, a skip nothing, and the closes nothing: the pattern costs no
 * record, no calls, no unwinding, and the frame it is in keeps its
 * allocations to its own (the protocol's record pool is module state, which
 * no rewound frame may touch). The summary reads the positions of a tuple
 * row through both spellings alike. A source that may be nullish reads the
 * same way behind a test that hands a missing one to the protocol's open, which
 * throws the TypeError the protocol would (`let [c, d] = opts.coefs` of a field
 * set on first use). A source of any other kind keeps the protocol (a string is
 * iterated by code point, a collection by its snapshot view).
 *
 * The array iterator is live and finishes once: a default or a nested
 * pattern that runs code between two steps could change the array or
 * exhaust the iterator (`const [x = (a.push(1), 0), y] = a` leaves `y`
 * undefined). The reads by index replace the steps only where every pull is
 * a binding of a name with an expression that runs no code: names, literals,
 * `===`, `!==`, `!`, `typeof`, `??`, `||`, `&&`, `?:`, and the protocol's
 * own calls, a nested pattern's over a proven array. A rest copies the
 * remainder through `slice`, the array's own method: where the program
 * stores a `slice` of its own on an array (jz's dispatch honours it), the
 * rest keeps the protocol, which never calls it.
 *
 * @module compile/plan/index-array-patterns
 */
import { ctx } from '../../ctx.js'
import { K, tagOf, hasTag, core } from '../../summary/kind.js'
import { VAL } from '../../reps.js'
import { CONVERTS_NOTHING, opsBut } from '../../evaluation-effects.js'
import { isReassigned, T } from '../../ast.js'
import { freshId } from '../../ir.js'
import { invalidateProgramFactsCache } from '../program-facts.js'
import { invalidateBodies } from '../analyze.js'
import {
  scanBindingUses, USE, BINDING_USE_DECLS, BINDING_USE_INIT, BINDING_USE_USES,
  BINDING_USE_KIND, BINDING_USE_KEY, BINDING_USE_OP,
} from '../analyze-scans.js'

const OPEN = /\$__it_open$/, STEP = /\$__it_step$/, SKIP = /\$__it_skip$/, REST = /\$__it_rest$/, CLOSE = /\$__it_close$/
const isArr = Array.isArray
/** The callee name of a call node with a string callee, else null. */
const calleeOf = (n) => isArr(n) && n[0] === '()' && typeof n[1] === 'string' ? n[1] : null

/** The summary proves the expression an array that is never nullish. */
const provenArray = (view, e, present) => {
  let k
  try { k = view.kindOfExpr(e) } catch { return false }
  return k != null && tagOf(k) === K.ARRAY && !hasTag(k, K.NULLISH) &&
    (!hasTag(k, K.ABSENT) || present?.has(e))
}

/** The summary proves the expression an array or a missing value. */
const arrayOrMissing = (view, e) => {
  let k
  try { k = view.kindOfExpr(e) } catch { return false }
  return k != null && tagOf(core(k)) === K.ARRAY
}

const PURE_OPS = opsBut(CONVERTS_NOTHING, ['void'])
const PROTOCOL = /\$__it_(open|step|skip|rest|close)$/

/** Whether an expression of the pulls runs no code: a name, a literal, one
 *  of the operators that coerce nothing, or the protocol's own call (an open
 *  over a nested pattern's source only where that source is a proven array:
 *  any other kind's iterator is code). */
const pure = (n, view) => {
  if (!isArr(n)) return true
  const op = n[0]
  if (op == null || op === 'str' || op === 'bool') return true
  if (op === '()') return typeof n[1] === 'string' && PROTOCOL.test(n[1]) && (!OPEN.test(n[1]) || provenArray(view, n[2])) && pure(n[2], view)
  if (!PURE_OPS.has(op) && op !== ',') return false
  for (let j = 1; j < n.length; j++) if (!pure(n[j], view)) return false
  return true
}

/** Whether a statement of the pulls is a binding of a name (or a nested
 *  pattern's own statements) with a pure expression. */
const pureBinding = (n, view) => {
  if (!isArr(n)) return true
  const op = n[0]
  if (op === ';' || op === '{}') return n.slice(1).every(c => pureBinding(c, view))
  if (op === 'let') return n.slice(1).every(c => typeof c === 'string' || (isArr(c) && c[0] === '=' && typeof c[1] === 'string' && pure(c[2], view)))
  if (op === '=') return typeof n[1] === 'string' && pure(n[2], view)
  if (op === 'catch') return pureBinding(n[1], view) && typeof n[2] === 'string' && pureBinding(n[3], view)
  if (op === 'throw') return typeof n[1] === 'string'
  if (op === '()') return pure(n, view)   // a skip, or a close on a throw
  return false
}

/** Whether some array of the program may carry a `slice` of its own, which the array's dispatch would call. */
const sliceMayBeOwn = () => ctx.summary?.memberMayBeOwnOn?.('slice', VAL.ARRAY) === true || ctx.summary?.memberMayBeOwn?.('slice') === true

/** Rewrite the pulls of a cursor (the statements of the protocol's `try`)
 *  in place: steps and rests to reads of `src` by position, skips away.
 *  Returns false when a pull is not one of the protocol's over this cursor,
 *  or runs code between two steps (the statements then stay as they are). */
const indexPulls = (stmts, it, src, view, test = null) => {
  if (!stmts.slice(1).every(n => pureBinding(n, view))) return false
  const edits = [], skips = []
  // Under a test (a source the summary does not prove an array), each pull
  // reads by position where the test finds an array and takes the protocol's
  // step otherwise.
  const read = (value, pull) => test ? ['?:', test(), value, pull] : value
  let i = 0
  const pull = (n) => {
    if (!isArr(n)) return true
    if (n[0] === '()' && n[2] === it) {
      if (SKIP.test(n[1])) return true
      return false   // a step or rest as a statement, its value unused: never the lowering's spelling
    }
    for (let j = 1; j < n.length; j++) {
      const c = n[j]
      if (isArr(c) && c[0] === '()' && c[2] === it && typeof c[1] === 'string') {
        if (STEP.test(c[1])) edits.push([n, j, read(['[]', src, [null, i++]], c)])
        else if (REST.test(c[1])) { if (sliceMayBeOwn()) return false; edits.push([n, j, read(['()', ['.', src, 'slice'], [null, i]], c)]) }
        else if (CLOSE.test(c[1]) || OPEN.test(c[1])) return false
      } else if (!pull(c)) return false
    }
    return true
  }
  for (let s = 1; s < stmts.length; s++) {
    const n = stmts[s], callee = calleeOf(n)
    if (callee !== null && SKIP.test(callee) && n[2] === it) { i++; skips.push(s); continue }
    if (!pull(n)) return false
  }
  // Commit only after every pull qualifies: the caller's copy shares its children.
  for (const [node, at, value] of edits) node[at] = value
  for (let s = skips.length - 1; s >= 0; s--)
    if (test) stmts[skips[s]] = ['||', test(), stmts[skips[s]]]
    else stmts.splice(skips[s], 1)
  return true
}

/** Whether a statement binds or assigns `name`. */
const assigns = (n, name) => isArr(n) && (((n[0] === '=' || n[0] === 'let' || n[0] === 'const') && (n[1] === name || isArr(n[1]) && n[1][0] === '=' && n[1][1] === name)) ||
  n.some((c, j) => j > 0 && assigns(c, name)))

/** The protocol's statements at `list[at]` (its open) rewritten in place, or nothing. */
const indexPattern = (list, at, view, present) => {
  const open = list[at], init = isArr(open) && open[0] === 'let' && isArr(open[1]) && open[1][0] === '=' && typeof open[1][1] === 'string' ? open[1][2] : null
  const opener = calleeOf(init)
  if (opener === null || !OPEN.test(opener)) return false
  const it = open[1][1], src = init[2]
  // the pulls guarded by the close on a throw: prepare's `catch` spelling of the lowering's `try`
  const guard = list[at + 1], pulls = isArr(guard) && guard[0] === 'catch' && isArr(guard[1]) && guard[1][0] === '{}' && isArr(guard[1][1]) && guard[1][1][0] === ';' ? guard[1][1] : null
  const closeAt = pulls ? at + 2 : at + 1, close = list[closeAt], closer = calleeOf(close)
  if (closer === null || !CLOSE.test(closer) || !isArr(close[2]) || close[2][1] !== it) return false
  if (!provenArray(view, src, present) && !arrayOrMissing(view, src))
    return ctx.transform.optimize?.versionArrayPatterns !== false && versionPattern(list, at, view, guard, pulls, close)
  const missing = !provenArray(view, src, present)
  // A source held in a name the pulls leave alone is read through that name:
  // the cursor would be one more name for it, which hides the array's uses.
  const own = typeof src === 'string' && !missing && !assigns(pulls, src)
  if (pulls) {
    const copy = pulls.slice()
    if (!indexPulls(copy, it, own ? src : it, view)) return false
    list.splice(at + 1, 2, ...copy.slice(1))
  } else list.splice(at + 1, 1)
  if (own) { list.splice(at, 1); return true }
  open[1][2] = src
  // a missing source still meets the open, which throws for it; as a test
  // the summary narrows (a statement list can sit in an expression), only a
  // missing value reaches the protocol
  if (missing) list.splice(at + 1, 0, ['&&', ['==', it, [null, null]], ['()', opener, it]])
  return true
}

/** Whether some array of the program may carry an iterator of its own, which the protocol would call. */
const iteratorMayBeOwn = () => ctx.summary?.memberMayBeOwnOn?.('@@iterator', VAL.ARRAY) === true || ctx.summary?.memberMayBeOwn?.('@@iterator') === true

/**
 * An array pattern over a value the summary admits an array among others
 * (an element of a tree of strings and arrays, a parameter of every kind)
 * reads by position where `Array.isArray` finds one, and keeps the protocol
 * for every other value: the cursor opens only where the test fails, each
 * step and rest reads the array or pulls the cursor by the same test, the
 * closes run only where it opened. The source is held once, in a name the
 * pulls leave alone; the test narrows it to an array in the arm that reads.
 */
const versionPattern = (list, at, view, guard, pulls, close) => {
  const open = list[at], it = open[1][1], src = open[1][2][2], opener = open[1][2][1]
  let k
  try { k = view.kindOfExpr(src) } catch { return false }
  if (k == null || !hasTag(k, K.ARRAY) || iteratorMayBeOwn() || sliceMayBeOwn()) return false
  const own = typeof src === 'string' && src !== it && !assigns(pulls, src)
  const name = own ? src : `${T}ps${freshId(ctx)}`
  const test = () => ['()', 'Array.isArray', name]
  let copy = null
  if (pulls) {
    copy = pulls.slice()
    if (!indexPulls(copy, it, name, view, test)) return false
  }
  // a close on a throw, in the handler, runs where the cursor opened
  const guardClose = (n) => {
    if (!isArr(n)) return
    for (let j = 1; j < n.length; j++) {
      const c = n[j], callee = calleeOf(c)
      if (callee !== null && CLOSE.test(callee) && isArr(c[2]) && c[2][1] === it) n[j] = ['||', test(), c]
      else guardClose(c)
    }
  }
  if (pulls) { guard[1][1] = copy; guardClose(guard[3]) }
  const closeAt = list.indexOf(close)
  list[closeAt] = ['||', test(), close]
  open[1][2] = ['?:', test(), [null, undefined], ['()', opener, name]]
  if (!own) list.splice(at, 0, ['let', ['=', name, src]])
  return true
}

// A normalized Map loop traverses a fresh, dense snapshot of entry pairs.
// Its private index is below the snapshot's length, so the pair read cannot
// be absent. Keep the proof local to that loop and refuse escaped snapshots,
// writes to their storage, changed bounds, or rebound pair bindings.
// `collectionLoop` reads the prepared shape (prepare/handlers.js: `for (let a =
// __iter_arr(src), i = 0; i < (a.length | 0); ++i)`) over a source whose tag
// is one of `tags`, or over its `keys()`, `values()` or `entries()` (`view`):
// the snapshot, its counter, the collection and its tag, whether an element is
// a [key, value] pair, and the bindings declared once from `a[i]`, or null.
const collectionLoop = (loop, view, getBindings, tags) => {
  const init = loop[1], cond = loop[2], step = loop[3], body = loop[4]
  if (init?.[0] !== 'let' || init.length !== 3 || cond?.[0] !== '<' || step?.[0] !== '++') return null
  const [snapshot, counter] = init.slice(1)
  if (snapshot?.[0] !== '=' || counter?.[0] !== '=') return null
  const arr = snapshot[1], idx = counter[1], source = snapshot[2], length = cond[2]
  if (typeof arr !== 'string' || typeof idx !== 'string' ||
      calleeOf(source) !== '__iter_arr' || counter[2]?.[0] != null || counter[2]?.[1] !== 0 ||
      length?.[0] !== '|' || length[1]?.[0] !== '.' || length[1][1] !== arr || length[1][2] !== 'length' || length[2]?.[0] != null || length[2]?.[1] !== 0 ||
      cond[1] !== idx || step[1] !== idx || isReassigned(body, idx)) return null
  // (a source that may be missing iterates as its kind; it throws as it opens)
  let coll = source[2], mode = null
  if (isArr(coll) && coll[0] === '()' && coll[2] == null && isArr(coll[1]) && coll[1][0] === '.' && VIEWS.has(coll[1][2])) {
    const t = tagOf(core(view.kindOfExpr(coll[1][1])))
    if ((t === K.MAP || t === K.SET) && !ctx.summary.memberMayBeOwnOn(coll[1][2], t === K.MAP ? VAL.MAP : VAL.SET)) { mode = coll[1][2]; coll = coll[1][1] }
  }
  const tag = tagOf(core(view.kindOfExpr(coll)))
  if (!tags.includes(tag)) return null
  // a Map's own elements and any `entries()` are pairs; a Set's, `keys()` and `values()` are scalars
  const pair = mode === 'entries' || mode === null && tag === K.MAP
  // a scalar element reads the key, but a Map's `values()` the value
  const column = mode === 'values' && tag === K.MAP ? 1 : 0
  const bindings = getBindings(), use = bindings.get(arr)
  if (use?.[BINDING_USE_DECLS] !== 1 || !use[BINDING_USE_USES].every(u =>
    u[BINDING_USE_KIND] === USE.MEMBER_R && (u[BINDING_USE_OP] === '[]' || u[BINDING_USE_KEY] === 'length'))) return null
  const present = new Set()
  for (const [name, binding] of bindings) {
    const value = binding[BINDING_USE_INIT]
    if (binding[BINDING_USE_DECLS] === 1 && value?.[0] === '[]' && value[1] === arr && value[2] === idx &&
        !binding[BINDING_USE_USES].some(u => u[BINDING_USE_KIND] === USE.REASSIGN || u[BINDING_USE_KIND] === USE.CAPTURE)) present.add(name)
  }
  return present.size ? { arr, idx, source: coll, tag, pair, column, present } : null
}
const VIEWS = new Set(['keys', 'values', 'entries'])
// a Map's pairs, or any collection's `entries()` (a dense snapshot of fresh pairs)
const presentMapPairs = (loop, view, getBindings) => {
  const found = collectionLoop(loop, view, getBindings, [K.MAP, K.SET])
  return found?.pair ? found.present : null
}

/** Every array pattern over a proven array in the program's functions reads by index. */
export const indexArrayPatterns = () => {
  let changed = false
  let body, bindings
  const getBindings = () => bindings ||= scanBindingUses(body)
  const walk = (n, view, present) => {
    if (!isArr(n)) return
    if (n[0] === '=>') { walk(n[2], ctx.summary.at(n[1])); return }
    if (n[0] === 'for') {
      const pairs = presentMapPairs(n, view, getBindings)
      for (let j = 1; j < n.length; j++) walk(n[j], view, j === 4 && pairs ? pairs : present)
      return
    }
    if (n[0] === ';' || n[0] === ',') for (let s = 1; s < n.length; s++) if (indexPattern(n, s, view, present)) changed = true
    for (let j = 1; j < n.length; j++) walk(n[j], view, present)
  }
  for (const f of ctx.funcs.list) if (f.body && !f.raw) {
    body = f.body
    bindings = null
    const before = changed
    changed = false
    walk(f.body, ctx.summary.at(f.sig))
    // The body changed in place: its cached walks name the protocol's calls.
    if (changed) { invalidateProgramFactsCache(f.body); invalidateBodies([f.body]) }
    changed ||= before
  }
  return changed
}


// A for…of over a Set or a Map whose entries never escape walks the table
// where it stands (module/collection/ordered.js): a cursor takes each live
// entry in insertion order as the loop reaches it, so an entry the body
// deletes before its turn is skipped and one it adds is reached, as JS's live
// iteration does, and nothing is copied. The key and the value are read into
// locals as the body starts, where JS makes the entry's pair; a Map's pair is
// those two (its reads by position, its length 2), a Set's element the key.
// A source that may be missing throws as it opens, as `__iter_arr` does.
const cursorLoop = (loop, body, view, bindings) => {
  const found = collectionLoop(loop, view, () => bindings, [K.MAP, K.SET])
  if (!found) return false
  const { arr, idx, source, tag, pair } = found, pairs = found.present
  // The snapshot has only its bound read and the element initializers.
  if (bindings.get(arr)[BINDING_USE_USES].length !== pairs.size + 1) return false
  const id = freshId(ctx), es = tag === K.SET ? 16 : 24
  const coll = `${T}coll${id}`, columns = [null, null], edits = []
  // a Set's pair (its `entries()`) is the key twice
  const column = i => columns[tag === K.SET ? 0 : i] ||= `${T}${i && tag !== K.SET ? 'cval' : 'ckey'}${id}`
  if (!pair) {
    // The element is the key (a Map's `values()`: the value): its initializers read the cursor's.
    const walk = (n, parent, at) => {
      if (!isArr(n) || n[0] == null || n[0] === 'str') return
      if (n[0] === '[]' && n[1] === arr && n[2] === idx) { edits.push([parent, at, column(found.column)]); return }
      for (let i = 1; i < n.length; i++) walk(n[i], n, i)
    }
    walk(loop[4], loop, 4)
  } else {
    for (let again = true; again;) {
      again = false
      for (const [name, b] of bindings) if (!pairs.has(name) && b[BINDING_USE_DECLS] === 1 && pairs.has(b[BINDING_USE_INIT])) {
        pairs.add(name); again = true
      }
    }
    for (const name of pairs) if (bindings.get(name)[BINDING_USE_USES].some(u => u[BINDING_USE_KIND] !== USE.MEMBER_R && u[BINDING_USE_KIND] !== USE.BARE)) return false
    const outside = n => {
      if (n === loop) return false
      if (typeof n === 'string') return pairs.has(n)
      if (!isArr(n) || n[0] == null || n[0] === 'str') return false
      for (let i = 1; i < n.length; i++) if (outside(n[i])) return true
      return false
    }
    if (outside(body)) return false
    // Keep edits private until every occurrence has passed the identity proof.
    const walk = (n, parent, at, discarded = false) => {
      if (typeof n === 'string') {
        if (!pairs.has(n)) return n !== arr
        if (!discarded) return false
        edits.push([parent, at, [null, 0]])
        return true
      }
      if (!isArr(n) || n[0] == null || n[0] === 'str') return true
      const op = n[0]
      if (op === 'let' || op === 'const') {
        const kept = []
        for (let i = 1; i < n.length; i++) {
          const d = n[i]
          if (d?.[0] === '=' && pairs.has(d[1])) continue
          if (d?.[0] === '=' && !walk(d[2], d, 2)) return false
          kept.push(d)
        }
        if (kept.length !== n.length - 1) edits.push([parent, at, kept.length ? [op, ...kept] : [';']])
        return true
      }
      if ((op === '[]' || op === '.') && pairs.has(n[1])) {
        const key = op === '.' ? n[2] : isArr(n[2]) && (n[2][0] == null || n[2][0] === 'str') ? n[2][1] : null
        if (key === 'length') edits.push([parent, at, [null, 2]])
        else if (key === 0 || key === '0' || key === 1 || key === '1') edits.push([parent, at, column(Number(key))])
        else return false
        return true
      }
      if (op === '.' || op === '?.') return walk(n[1], n, 1)
      if (op === ':') return walk(n[2], n, 2)
      for (let i = 1; i < n.length; i++) {
        const unused = op === ';' || op === '{}' || op === ',' && (i < n.length - 1 || discarded)
        if (!walk(n[i], n, i, unused)) return false
      }
      return true
    }
    if (!walk(loop[4], loop, 4, true)) return false
  }
  for (const [n, at, value] of edits) n[at] = value
  const call = (name, recv) => ['()', name, [',', recv, [null, id], [null, es]]]
  const reads = []
  if (columns[0]) reads.push(['=', columns[0], call('__coll_key', coll)])
  if (columns[1]) reads.push(['=', columns[1], call('__coll_val', coll)])
  loop[1] = ['let', ['=', coll, call('__coll_start', source)]]
  loop[2] = call('__coll_next', coll)
  loop[3] = null
  if (reads.length) loop[4] = [';', ['let', ...reads], loop[4]]
  return true
}

/** A for…of over a Set or a Map whose entries never escape walks its table. */
export const splitMapPairs = () => {
  let changed = false
  for (const f of ctx.funcs.list) if (f.body && !f.raw) {
    const bindings = scanBindingUses(f.body), view = ctx.summary.at(f.sig)
    let edited = false
    const walk = n => {
      if (!isArr(n) || n[0] === '=>') return
      if (n[0] === 'for' && cursorLoop(n, f.body, view, bindings)) edited = true
      for (let i = 1; i < n.length; i++) walk(n[i])
    }
    walk(f.body)
    if (edited) { invalidateProgramFactsCache(f.body); invalidateBodies([f.body]); changed = true }
  }
  return changed
}
