/**
 * A receiver's forward hop, resolved once per loop.
 *
 *   for (let k = from; k < to; k++) dst.push(src[k * 2], src[k * 2 + 1])
 *
 * An element read of an array that may have grown first asks its header
 * whether the block moved (ir/pointers.js fwdOffsetIR, the element readers of
 * module/array.js): a load, a compare and a call the engine must allow for,
 * per read. A block moves only inside a call (every forward word is written
 * by the runtime's relocation, a shift or a compaction), so for a receiver
 * the loop never rebinds the hop answers the same between two calls that may
 * move a block. LICM takes it out of a loop that calls nothing and writes no
 * header (optimize/licm.js); a push in the loop does both (its length store,
 * its growth call), and every other receiver kept its hops: `src` above asked
 * twice a pass.
 *
 * Here the hop is a local of the loop, set before the loop and again right
 * after each call in it that may move a block: a read before that call in
 * evaluation order takes the answer of before, one after it the new one, as
 * the hops did. A hop reads its receiver through the copies a read makes of
 * it (`$av = $poly`, its low word in `$ao`, the forward word LICM hoisted);
 * the walk keeps what each local was last set to, while nothing it reads has
 * changed since, so a hop through them is one of `$poly`. The sets keep the
 * guards of `__ptr_offset_fwd` (an offset below 8 or past the memory is
 * answered as it is): a receiver that holds no array where the loop reads
 * none traps nowhere. A receiver the function never lets be missing
 * (compile/emit-func.js `presentArrays`, which a loop copy's own local of it
 * shares) holds an array ahead of every loop that reads it, and its set reads
 * the forward word bare. The set before the loop tests in line and calls only
 * where the block moved; after a call that may move a block, a call more to
 * the chase is the cheap part.
 *
 * Runs once the loop compaction is in (optimize/loop-compact.js): a compacted
 * loop is re-entered through the block around it, where the set before the
 * loop stands, so a compaction's move is followed as a call's is. A loop with
 * a handler (a throw out of a call that moved a block would skip its set), an
 * indirect call, or a call that may move a block other than the runtime's cold
 * ones (a push's growth, the iteration's release) keeps its hops: a set after
 * each call of the program's own, or of a dynamic read's helper, cost more
 * bytes than it saved time (webaudio's tick loops grew 11 KB).
 *
 * A hop no loop takes is asked once between such calls all the same: the first
 * tees its answer into a local, and a later hop of the receiver, on every path
 * after it with no call that may move a block between, reads the local. Any
 * read of a record then asks once however many fields it reads, in a loop with
 * calls and handlers as well: a job queue's drain reads three slots and a length
 * and hands them to a closure. A receiver a module global holds counts here,
 * `@$name` beside a local's `$name`, until the global is written (`fx.sets`).
 *
 * A call may move a block where it may write a header word (optimize/effects.js
 * `header`: the allocator moves the heap's top, a throw never comes back, an
 * escape's lowering writes its log, a string's hash fills its memo cell, none
 * moves a block).
 *
 * @module optimize/forward-hops
 */
import { walkAst, nodeEqual } from '../ast.js'
import { findBodyStart, nextLocalId, capWord } from '../ir.js'
import { LAYOUT } from '../../layout.js'
import { linear } from './address.js'

const isArr = Array.isArray
const FWD = '$__ptr_offset_fwd'
const LISTS = new Set(['block', 'loop', 'then', 'else'])
const HANDLERS = new Set(['try', 'try_table', 'catch', 'catch_all', 'delegate'])
const LEAVES = new Set(['return_call', 'return_call_indirect', 'return_call_ref'])
const BOX = new Set(['f64', 'i64'])
// The runtime calls that move a block only on a loop's cold paths: a push's or
// an index store's growth (a Number key's too, `__arr_set_num`, which grows the
// array or stores the property the key names, and its read, `__arr_prop`, the property a
// Number no index names), the iteration's release past its budget, a durable array's first
// save of a round.
const COLD = new Set(['$__arr_room', '$__arr_grow', '$__arr_grow_known', '$__arr_set_idx_ptr', '$__arr_set_num', '$__arr_set_num_word', '$__arr_prop', '$__iter_release', '$__iter_take', '$__durable_arr_snap'])
const COPY = new Set(['i32.wrap_i64', 'i64.reinterpret_f64', 'f64.reinterpret_i64'])
const BRANCHES = new Set(['br', 'br_if', 'br_table'])

const isConst = (n, op, v) => isArr(n) && n.length === 2 && n[0] === op && String(n[1]) === String(v)
const isMask = (n) => isConst(n, 'i64.const', LAYOUT.OFFSET_MASK)
const isGet = (n) => isArr(n) && n.length === 2 && n[0] === 'local.get' && typeof n[1] === 'string'
const isSet = (n) => isArr(n) && (n[0] === 'local.set' || n[0] === 'local.tee') && typeof n[1] === 'string'
// A value a local's copy is kept of: a local read under the box's reinterpret
// and low-word steps, or the forward word below such a low word.
const copyOf = (v) => isArr(v) && (isGet(v) ||
  v.length === 2 && COPY.has(v[0]) && copyOf(v[1]) ||
  v.length === 3 && v[0] === 'i64.and' && isMask(v[2]) && copyOf(v[1]) ||
  v.length === 3 && v[0] === 'i32.sub' && isConst(v[2], 'i32.const', 4) && copyOf(v[1]))
const reads = (v, name) => {
  if (!isArr(v)) return false
  if (isGet(v)) return v[1] === name
  for (let i = 1; i < v.length; i++) if (reads(v[i], name)) return true
  return false
}

// A compaction's forward of a local into itself (optimize/loop-compact.js):
// `$x = __gc_fwd($x)`, through the box's reinterprets, or `__gc_fwd_raw`.
const FORWARDS = new Set(['$__gc_fwd', '$__gc_fwd_raw'])
const unbox = (v) => isArr(v) && v.length === 2 && (v[0] === 'f64.reinterpret_i64' || v[0] === 'i64.reinterpret_f64') ? unbox(v[1]) : v
const forwards = (set) => {
  const v = unbox(set[2])
  return isArr(v) && v.length === 3 && v[0] === 'call' && FORWARDS.has(v[1]) && isGet(unbox(v[2])) && unbox(v[2])[1] === set[1]
}

// A growing store hands its receiver back (module/array.js `__arr_set_idx_ptr`: the box it was
// given, or the one its growth made of the same array; module/collection.js `__arr_set_num`, the
// store under a Number no proof makes an index: that hand-back, or the box as given where the
// key names a property), and the emitter writes that to the copy the store held its receiver in
// (`$t = __arr_set_idx_ptr($t, i, v)`), then the copy to the receiver's binding (`$a = $t`).
// Each names the array it named: no write of it where a hop is asked, and the call's own
// re-resolve follows the block if it moved.
const HANDS_BACK = new Set(['$__arr_set_idx_ptr', '$__arr_set_num', '$__arr_set_num_word'])
/** The local a hand-back's call reads its receiver from, where `set` writes one; else null. */
const handBackFrom = (set) => {
  let v = unbox(set[2])
  if (isArr(v) && v[0] === 'local.tee') v = unbox(v[2])
  if (!isArr(v) || v[0] !== 'call' || !HANDS_BACK.has(v[1])) return null
  const from = unbox(v[2])
  return isGet(from) ? from[1] : null
}

/** Hoist the forward hops of each loop's unrebound receivers in `fn`, asking `fx` (the
 *  module's effects) what a call does; a module global is a receiver where it holds a box
 *  (`globalTypes`, its wasm type by name). */
export function hoistForwardHops(fn, fx, globalTypes = null) {
  if (!isArr(fn) || fn[0] !== 'func') return
  const start = findBodyStart(fn)
  if (start < 0) return
  const types = new Map()
  for (let i = 2; i < start; i++) {
    const c = fn[i]
    if (isArr(c) && (c[0] === 'param' || c[0] === 'local') && typeof c[1] === 'string') types.set(c[1], c[2])
  }
  let id = nextLocalId(fn, 'fh')
  const locals = []
  const fresh = (type) => { const name = `$__fh${id++}`; locals.push(['local', name, type]); return name }
  const temps = new Map()   // a result type → the local a followed call parks its result in
  const temp = (type) => { if (!temps.has(type)) temps.set(type, fresh(type)); return temps.get(type) }
  const moves = (callee) => typeof callee !== 'string' || fx.header(callee)
  // What a loop writes. A compaction site's forward of a root (optimize/
  // loop-compact.js, `$x = __gc_fwd($x)`) is no write: a root the loop it
  // stands outside never writes holds what it held before that loop began,
  // below the floor, which no compaction moves, so the forward hands it back
  // as it was, and a copy of it stays one. A hop of such a root is then the
  // loop's to hoist, set again as the compaction re-enters the loop.
  const writtenOf = new Map(), reboundOf = new Map(), handed = new Set()
  const setsOf = (n, cache, back) => {
    let out = cache.get(n)
    if (!out) { out = new Set(); walkAst(n, { enter: c => { if (isSet(c) && !forwards(c) && !(back && handed.has(c))) out.add(c[1]) } }); cache.set(n, out) }
    return out
  }
  // What a loop rebinds: its writes but a hand-back of the receiver to its own binding and the
  // binding's own box written back to it (`handed`: the sets the first walks found so, by the
  // copies standing at each). Those leave the binding its array, and its hop is the loop's.
  const rebound = (n) => setsOf(n, reboundOf, true)
  // What a node writes, hand-backs among it: along a path a hand-back is a set like any other,
  // the binding's copies gone and what was asked of it asked again. (Read past one, an answer
  // saved the cold arm of a matrix kernel a test, and the kernel ran 9% longer on an M4: the
  // engine's code for the function, by no cause found. The hoist is the loop's alone.) The first
  // walks read what is rebound in its place, to follow a copy across a hand-back.
  const written = (n) => proving ? rebound(n) : setsOf(n, writtenOf, false)
  // Whether `name` holds the box `root` holds, through the copies `env` keeps.
  const boxOf = (env, name, root) => {
    for (let k = 0; k < 4 && name !== root; k++) { const v = unbox(env.get(name)); if (!isGet(v)) return false; name = v[1] }
    return name === root
  }

  // The receiver whose pointer `e` reads, `k` bytes from it (0: the pointer, -4: its forward
  // word), as one sum (optimize/address.js) through the copies `env` holds: the box local,
  // `@$g` for a box global, or null.
  const lookIn = (env) => { const look = (n) => isGet(n) && env.get(n[1]) ? { e: env.get(n[1]), look } : undefined; return look }
  const rootAt = (e, env, k) => {
    const lin = linear(e, lookIn(env))
    if (!lin || lin.k !== k || lin.terms.size !== 1) return null
    const [key, t] = [...lin.terms][0]
    if (t.scale !== 1 || !key.startsWith('p:') && !key.startsWith('q:')) return null
    const r = key.slice(2)
    return r.startsWith('l:') ? (BOX.has(types.get(r.slice(2))) ? r.slice(2) : null)
      : r.startsWith('g:') && globalTypes?.get(r.slice(3)) === 'f64' ? '@' + r.slice(2) : null
  }
  const offsetRoot = (e, env) => rootAt(e, env, 0)
  const wordRoot = (e, env) => rootAt(e, env, -4)
  // The word test of a hop, `(i32.eq (i32.load A) (i32.const -1))`: A, or null.
  const testOf = (c) => {
    if (!isArr(c) || c.length !== 3 || c[0] !== 'i32.eq' || !isConst(c[2], 'i32.const', -1)) return null
    const load = c[1]
    return isArr(load) && load.length === 2 && load[0] === 'i32.load' ? load[1] : null
  }
  const isFwdOf = (call, arg) => isArr(call) && call.length === 3 && call[0] === 'call' && call[1] === FWD && nodeEqual(call[2], arg)
  /** A hop at `n` and the receiver it resolves: { root } for the value form
   *  `(if (result i32) T (then (call fwd RAW)) (else RAW))`, { root, into } for
   *  the statement form `(if T (then (local.set $o (call fwd (local.get $o)))))`
   *  whose test tees `$o` the receiver's low word (or reads one set before). */
  const hopAt = (n, env) => {
    if (!isArr(n) || n[0] !== 'if') return null
    if (n.length === 5 && isConst(n[1], 'result', 'i32')) {
      const a = testOf(n[2]), then = n[3], els = n[4]
      if (!a || !isArr(then) || then.length !== 2 || then[0] !== 'then' || !isArr(els) || els.length !== 2 || els[0] !== 'else') return null
      if (!isFwdOf(then[1], els[1])) return null
      const root = offsetRoot(els[1], env)
      return root && wordRoot(a, env) === root ? { root, into: null } : null
    }
    if (n.length !== 3) return null
    const a = testOf(n[1]), then = n[2]
    if (!isArr(a) || a.length !== 3 || a[0] !== 'i32.sub' || !isConst(a[2], 'i32.const', 4)) return null
    if (!isArr(then) || then.length !== 2 || then[0] !== 'then') return null
    const set = then[1]
    if (!isArr(set) || set.length !== 3 || set[0] !== 'local.set' || typeof set[1] !== 'string') return null
    const o = set[1]
    if (!isFwdOf(set[2], ['local.get', o])) return null
    const t = a[1]
    const root = isArr(t) && t.length === 3 && t[0] === 'local.tee' && t[1] === o ? offsetRoot(t[2], env)
      : isConst(t, 'local.get', o) ? offsetRoot(t, env) : null
    return root ? { root, into: o } : null
  }

  // A local written: its copy and every copy that reads it go.
  const kill = (env, name) => {
    env.delete(name)
    const gone = []
    for (const [k, v] of env) if (reads(v, name)) gone.push(k)
    for (const k of gone) env.delete(k)
  }
  const killAll = (env, names) => { for (const name of names) kill(env, name) }

  // Whether the loop's hops pay to hoist: no handler, and every call that may
  // move a block one of the runtime's cold ones (COLD), so a set after a call
  // runs where the loop already paid a call it rarely makes. A loop that calls
  // the program's own code or reads through a dynamic helper keeps its hops:
  // there each set would follow a call of the pass, in bytes and in time.
  const followable = (loop) => {
    let ok = true
    walkAst(loop, { enter: n => {
      if (!ok) return false
      const op = n[0]
      if (HANDLERS.has(op) || op === 'call_indirect' || op === 'call_ref') ok = false
      else if (op === 'call' && moves(n[1]) && (!COLD.has(n[1]) || (fx.results(n[1])?.length ?? 2) > 1)) ok = false
    } })
    return ok
  }

  const raw = (root) => ['i32.wrap_i64', types.get(root) === 'f64' ? ['i64.reinterpret_f64', ['local.get', root]] : ['local.get', root]]
  // After a call that may move a block: the chase, guards and all.
  const resolve = (root) => ['call', FWD, raw(root)]
  // Before a loop, entered as often as the code around it runs: the forward
  // word in line (layout.js followForwardingWat), the chase called only where
  // the block moved, and the guards where the receiver may hold no array there.
  // A binding the function never lets be missing (compile/emit-func.js
  // `presentArrays`) holds one ahead of every loop that reads it: its word is
  // read bare, one test as each read of the loop made (a scan that stops within
  // a few elements, entered once a pass of the loop around it, pays the set
  // each pass: bench/quicksort's partition ran in 0.985 of its time on an M4
  // without the guards).
  const present = fn.presentArrays ?? null
  const enter = (root) => {
    const hop = ['if', ['result', 'i32'], ['i32.eq', capWord(raw(root)), ['i32.const', -1]],
      ['then', resolve(root)], ['else', raw(root)]]
    return present?.has(root) ? hop : ['if', ['result', 'i32'],
      ['i32.and', ['i32.ge_u', raw(root), ['i32.const', 8]], ['i64.le_u', ['i64.extend_i32_u', raw(root)], ['global.get', '$__heap_end64']]],
      ['then', hop], ['else', raw(root)]]
  }

  /**
   * The walk, in evaluation order. `env`: what each local holds a copy of
   * here. `active`: the hop locals of the loops around, { root, r }.
   * `found`: where set, the walk only collects the receivers of hops it meets.
   * Returns how many statements it put before parent[i].
   */
  const visit = (parent, i, env, active, found) => {
    const n = parent[i]
    if (!isArr(n)) return 0
    const hop = hopAt(n, env)
    if (hop) {
      if (found) { found.add(hop.root); if (hop.into) kill(env, hop.into); return 0 }
      const r = active.find(g => g.root === hop.root)?.r ?? asked.get(hop.root)
      if (r) {
        if (hop.into) { parent[i] = ['local.set', hop.into, ['local.get', r]]; kill(env, hop.into) }
        else parent[i] = ['local.get', r]
        return 0
      }
      // the first of the receiver's hops on this path: the later ones read its answer
      const t = held(hop.root)
      parent[i] = hop.into ? ['block', n, ['local.set', t, ['local.get', hop.into]]] : ['local.tee', t, n]
      if (hop.into) kill(env, hop.into)
      asked.set(hop.root, t)
      return 0
    }
    const op = n[0]
    if (op === 'loop') {
      // (what it asks does not hold through its back edge, and what is asked here not past a call in it)
      const after = found ? null : stillAsked(n)
      if (!found) asked = new Map()
      const inner = new Map(env)
      killAll(inner, written(n))
      const groups = []
      if (!found && (parent === fn || LISTS.has(parent[0])) && followable(n)) {
        const roots = new Set()
        visitList(n, 1, new Map(inner), [], roots)
        const w = rebound(n)
        for (const root of roots) if (root[0] !== '@' && !w.has(root) && !active.some(g => g.root === root)) groups.push({ root, r: fresh('i32') })
      }
      visitList(n, 1, inner, groups.length ? [...active, ...groups] : active, found)
      killAll(env, written(n))
      if (!found) asked = after
      if (!groups.length) return 0
      parent.splice(i, 0, ...groups.map(g => ['local.set', g.r, enter(g.root)]))
      return groups.length
    }
    // A label's arrival may come from any point inside: past its block stands
    // what was asked before it, where nothing inside undoes it, and the copies
    // every arrival holds (the walk's own past its end, each branch's to its label).
    if (op === 'block' || HANDLERS.has(op)) {
      const after = found ? null : stillAsked(n)
      const label = op === 'block' && typeof n[1] === 'string' ? n[1] : null
      const outer = label && exits.get(label)
      if (label) exits.delete(label)
      visitList(n, 1, env, active, found)
      if (op !== 'block' || !meets) killAll(env, written(n))
      else if (label) {
        const there = exits.get(label)
        if (there) for (const [k, v] of [...env]) if (!nodeEqual(there.get(k), v)) env.delete(k)
        if (outer) exits.set(label, outer); else exits.delete(label)
      }
      if (!found) asked = after
      return 0
    }
    if (op === 'if') {
      let j = 1
      for (; j < n.length && !(isArr(n[j]) && (n[j][0] === 'then' || n[j][0] === 'else')); j++) visit(n, j, env, active, found)
      const after = found ? null : stillAsked(n), here = asked
      for (; j < n.length; j++) if (isArr(n[j])) { if (!found) asked = new Map(here); visitList(n[j], 1, new Map(env), active, found) }
      killAll(env, written(n))
      if (!found) asked = after
      return 0
    }
    // (a hand-back's receiver is read before its call: what the copies hold as the set is reached;
    // the copy written back to the binding it was taken from gives the binding the box it holds)
    if (proving && isSet(n)) {
      const from = handBackFrom(n) ?? (isGet(unbox(n[2])) ? unbox(n[2])[1] : null)
      if (from != null && boxOf(env, from, n[1])) handed.add(n)
    }
    for (let j = 1; j < n.length; j++) visit(n, j, env, active, found)
    if (meets && BRANCHES.has(op)) for (let j = 1; j < n.length; j++) if (typeof n[j] === 'string') {
      const at = exits.get(n[j])
      if (!at) exits.set(n[j], new Map(env))
      else for (const [k, v] of [...at]) if (!nodeEqual(env.get(k), v)) at.delete(k)
    }
    if (isSet(n) && !(proving && handed.has(n))) {
      kill(env, n[1])
      if (!found) dropAsked(n[1])
      if (copyOf(n[2]) && !reads(n[2], n[1])) env.set(n[1], n[2])
    }
    if (!found) {
      if (op === 'global.set') asked.delete('@' + n[1])
      else if (op === 'call_indirect' || op === 'call_ref' || LEAVES.has(op) || op === 'call' && moves(n[1])) asked.clear()
      else if (op === 'call' && asked.size) for (const root of [...asked.keys()]) if (root[0] === '@' && fx.sets(n[1], root.slice(1))) asked.delete(root)
    }
    if (!found && active.length && op === 'call' && moves(n[1])) {
      const t = fx.results(n[1]) ?? []
      const sets = active.map(g => ['local.set', g.r, resolve(g.root)])
      for (const s of sets) resets.add(s)
      const w = t.length === 0 ? ['block', n, ...sets]
        : ['block', ['result', t[0]], ['local.set', temp(t[0]), n], ...sets, ['local.get', temp(t[0])]]
      parent[i] = w
      wrappers.push([parent, w, n])
    }
    return 0
  }
  const visitList = (n, from, env, active, found) => {
    for (let j = from; j < n.length; j++) j += visit(n, j, env, active, found)
  }
  // The copies standing at the branches to each label the walk has met, met into one (a
  // label → what every such branch holds). Past a block stand the copies of its every
  // arrival, the copy a loop's specialized copy takes of a receiver before it among them,
  // so the copy written back where the copy leaves to its label is the receiver's own box
  // (optimize/specialize.js, a loop's copy and its exits). Where a handler or a branch
  // by depth may arrive at a label unseen, a block's writes all go past it, as before.
  const exits = new Map()
  let meets = true
  walkAst(fn, { enter: c => {
    if (!meets) return false
    if (HANDLERS.has(c[0]) || c[0] === 'rethrow' || typeof c[0] === 'string' && c[0].startsWith('br') && !BRANCHES.has(c[0])) meets = false
    else if (BRANCHES.has(c[0])) for (let j = 1; j < c.length; j++) if (!isArr(c[j]) && !(typeof c[j] === 'string' && c[j][0] === '$')) meets = false
  } })
  // The hops answered on every path to here: receiver → the local holding the answer.
  let asked = new Map()
  const answers = new Map()
  const held = (root) => answers.get(root) ?? answers.set(root, fresh('i32')).get(root)
  const dropAsked = (name) => { for (const [root, r] of [...asked]) if (root === name || r === name) asked.delete(root) }
  // What a node leaves asked: nothing past a call in it that may move a block,
  // the rest but for the receivers it writes.
  const stillAsked = (node) => {
    let moved = false
    const w = new Set(written(node)), out = new Map()
    walkAst(node, { enter: c => {
      if (moved) return false
      if (c[0] === 'call_indirect' || c[0] === 'call_ref' || LEAVES.has(c[0]) || c[0] === 'call' && moves(c[1])) moved = true
      else if (c[0] === 'global.set') w.add('@' + c[1])
      else if (c[0] === 'call' && [...asked.keys()].some(root => root[0] === '@' && fx.sets(c[1], root.slice(1)))) moved = true
    } })
    if (!moved) for (const [root, r] of asked) if (!w.has(root) && !w.has(r)) out.set(root, r)
    return out
  }
  const resets = new Set(), wrappers = []
  // The hand-backs first, each by the copies standing where it is written: a walk with every
  // write a write but those the walks before it found, until one finds none (a copy carried
  // across an inner loop that hands it back stands only once that loop's hand-back is known).
  // The last walk found none, so what it kept of each loop's rebindings is what the hoist reads.
  let proving = false
  walkAst(fn, { enter: c => { if (proving) return false; if (c[0] === 'call' && HANDS_BACK.has(c[1])) proving = true } })
  for (let known = -1; proving && handed.size !== known;) { known = handed.size; reboundOf.clear(); exits.clear(); visitList(fn, start, new Map(), [], new Set()) }
  proving = false
  exits.clear()
  visitList(fn, start, new Map(), [], null)
  if (!locals.length) return
  // A re-resolve no read of its local follows (the arm a loop breaks out of
  // after its splits) goes; a call left with none is the call again.
  const track = new Set(locals.map(l => l[1]))
  const dead = deadResets(fn, start, track, resets)
  for (const [parent, w, call] of wrappers) {
    const keep = w.filter(c => !dead.has(c))
    if (keep.length === w.length) continue
    const left = keep.some(c => resets.has(c))
    const at = parent.indexOf(w)
    if (at < 0) continue
    parent[at] = left ? keep : call
  }
  fn.splice(start, 0, ...locals)
}

/**
 * The re-resolves (`resets`, sets of the `track` locals) after which no read
 * of their local comes before it is set again or the function ends: a
 * backward liveness over the structured code for those locals alone
 * (optimize/loop-compact.js liveIn, the general one). A branch carries what
 * is live at its target, a loop its own live-in as a fixed point; an
 * unconditional branch, a return and a trap end what follows them.
 */
function deadResets(fn, start, track, resets) {
  const dead = new Set()
  const EMPTY = new Set()
  const add = (a, b) => { let out = null; for (const x of b) if (!a.has(x)) (out ??= new Set(a)).add(x); return out ?? a }
  const label = (labels, name) => labels.get(name) ?? EMPTY
  const liveIn = (n, out, labels) => {
    if (!isArr(n)) return out
    const op = n[0]
    if (op === 'local.get') {
      if (!track.has(n[1]) || out.has(n[1])) return out
      const live = new Set(out)
      live.add(n[1])
      return live
    }
    if (op === 'local.set' || op === 'local.tee') {
      let live = out
      if (track.has(n[1])) {
        if (resets.has(n)) { if (out.has(n[1])) dead.delete(n); else dead.add(n) }
        if (out.has(n[1])) { live = new Set(out); live.delete(n[1]) }
      }
      return liveIn(n[2], live, labels)
    }
    if (op === 'br' || op === 'br_if' || op === 'br_table') {
      let live = op === 'br_if' ? out : EMPTY
      for (let i = 1; i < n.length; i++) if (typeof n[i] === 'string') live = add(live, label(labels, n[i]))
      for (let i = n.length - 1; i >= 1; i--) if (isArr(n[i])) live = liveIn(n[i], live, labels)
      return live
    }
    if (op === 'return' || op === 'unreachable' || op === 'throw' || op === 'throw_ref' || op === 'return_call' || op === 'return_call_indirect' || op === 'return_call_ref')
      return seq(n, EMPTY, labels)
    if (op === 'block') return seq(n, out, typeof n[1] === 'string' ? new Map(labels).set(n[1], out) : labels)
    if (op === 'loop') {
      if (typeof n[1] !== 'string') return seq(n, out, labels)
      let live = out
      for (;;) {
        const next = seq(n, out, new Map(labels).set(n[1], live))
        let grew = false
        for (const x of next) if (!live.has(x)) { grew = true; break }
        if (!grew) return next
        live = add(live, next)
      }
    }
    if (op === 'if') {
      const inner = typeof n[1] === 'string' ? new Map(labels).set(n[1], out) : labels
      let arms = null, other = false
      for (let i = n.length - 1; i >= 1; i--) {
        const c = n[i]
        if (!isArr(c) || (c[0] !== 'then' && c[0] !== 'else')) continue
        if (c[0] === 'else') other = true
        arms = add(arms ?? EMPTY, seq(c, out, inner))
      }
      let live = arms ? (other ? arms : add(arms, out)) : out
      for (let i = n.length - 1; i >= 1; i--) {
        const c = n[i]
        if (isArr(c) && c[0] !== 'then' && c[0] !== 'else' && c[0] !== 'result' && c[0] !== 'param') live = liveIn(c, live, labels)
      }
      return live
    }
    return seq(n, out, labels)
  }
  const seq = (n, out, labels) => {
    let live = out
    for (let i = n.length - 1; i >= 1; i--) if (isArr(n[i]) && n[i][0] !== 'result' && n[i][0] !== 'param') live = liveIn(n[i], live, labels)
    return live
  }
  let live = EMPTY
  for (let i = fn.length - 1; i >= start; i--) live = liveIn(fn[i], live, new Map())
  return dead
}
