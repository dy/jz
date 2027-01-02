/**
 * A receiver's forward hop, asked once where no block may have moved since.
 *
 *   for (let k = from; k < to; k++) dst.push(src[k * 2], src[k * 2 + 1])
 *
 * An element read of an array that may have grown first asks its header whether the block moved
 * (ir/pointers.js hopIR; the size tier calls `__ptr_offset`, which asks the same): a load, a
 * compare and a call the engine must allow for, per read. A block moves only inside a call
 * (optimize/effects.js `header`: every forward word is written by the runtime's relocation, a shift
 * or a compaction), so the answer is a value of the receiver that ends at a call which may move a
 * block, and a use of the one numbering (optimize/numbering.js), whose walk asks here what each
 * hop, write, call, join and loop does to two states: what each local holds, by name, and the runs
 * of hops open at a point.
 *
 * Names. A receiver is named by the value its local holds: `l:$x` what it held as the function
 * opened, `l:$x@7` what the seventh write left in it, a copy (the read's own `$t = $x`, its low
 * word, its forward word's address) by what it copies (optimize/address.js `linear`). A growing
 * store hands its receiver back, the box it was given or the one its growth made of the same array
 * (HANDS_BACK), and the emitter writes that to a copy and the copy to the binding: each names the
 * array it named. Past an `if`, a block and a loop a local keeps the name every way there gives it.
 *
 * Runs. The first hop of a receiver tees its answer into a local; each later one, until a call that
 * may move a block, reads it, whatever arms and loops stand between. Past an `if` whose two arms
 * both asked, either answer stands.
 *
 * Loops. A loop that calls nothing that may move a block takes the answer of each receiver it never
 * rebinds ahead of itself. One whose such calls are the runtime's cold ones alone (COLD) takes it
 * ahead and again after each of them: a read before the call has the answer of before, one after it
 * the new one (`holds`: a set and a call at each, which the size tier does not buy). The set ahead
 * keeps the guards of `__ptr_offset_fwd` (an offset below 8 or past the memory is answered as it
 * is): a receiver that holds no array where the loop reads none traps nowhere. One the function
 * never lets be missing (compile/emit-func.js `presentArrays`) has its forward word read bare. A
 * loop with a handler (a throw out of a call that moved a block would skip its set), an indirect
 * call or a call of the program's own that may move a block keeps its hops: a set after each cost
 * more bytes than it saved time (webaudio's tick loops grew 11 KB). So does a receiver a module
 * global holds and no local: its set ahead, guards and all, was 40 bytes a loop of stdlib-gamma and
 * no operator fewer.
 *
 * Runs once the loop compaction is in (optimize/loop-compact.js): a compacted loop is re-entered
 * through the block around it, where the set ahead of the loop stands, so a compaction's move is
 * followed as a call's is.
 *
 * @module optimize/forward-hops
 */
import { walkAst, nodeEqual } from '../ast.js'
import { nextLocalId, capWord } from '../ir.js'
import { linear, keyOf } from './address.js'
import { numberValues, loopWrites } from './numbering.js'

const isArr = Array.isArray
const FWD = '$__ptr_offset_fwd'
const LISTS = new Set(['func', 'block', 'loop', 'then', 'else'])
// The runtime calls that move a block only on a loop's cold paths: a push's or an index store's
// growth (a Number key's too, `__arr_set_num`, which grows the array or stores the property the key
// names, and its read, `__arr_prop`, the property a Number no index names), the loop's release past
// what it is due at, a durable array's first save of a round.
const COLD = new Set(['$__arr_room', '$__arr_grow', '$__arr_grow_known', '$__arr_set_idx_ptr', '$__arr_set_num', '$__arr_set_num_word', '$__arr_prop', '$__loop_due', '$__durable_arr_snap'])
// What answers the array it was given: a growing store (module/array.js `__arr_set_idx_ptr`,
// module/collection.js `__arr_set_num`), and a compaction's forward of a root (optimize/loop-compact.js
// `$x = __gc_fwd($x)`): a root its loop never writes lies below the floor, which no compaction moves.
const HANDS_BACK = new Set(['$__arr_set_idx_ptr', '$__arr_set_num', '$__arr_set_num_word', '$__gc_fwd', '$__gc_fwd_raw'])

const isConst = (n, v) => isArr(n) && n.length === 2 && n[0] === 'i32.const' && Number(n[1]) === v
const isGet = (n) => isArr(n) && (n[0] === 'local.get' || n[0] === 'global.get') && typeof n[1] === 'string'
const isSet = (n) => (n[0] === 'local.set' || n[0] === 'local.tee' || n[0] === 'global.set') && typeof n[1] === 'string'
// a local's name, a global's under an `@`
const nameOf = (n) => n[0] === 'global.get' || n[0] === 'global.set' ? '@' + n[1] : n[1]
/** Whether `n` writes the local `name`, or any. */
const writes = (n, name = null) => { let w = false; walkAst(n, { enter: (c) => { if (w) return false; if (isSet(c) && (name === null || nameOf(c) === name)) w = true } }); return w }
// the local a pointer is read from, through the casts a box takes; null where it is a global's or a sum
const localOf = (n) => n[0] === 'local.get' ? n[1] : n.length === 2 && isArr(n[1]) ? localOf(n[1]) : null
// a box's bits, whichever type holds them
const bits = (v) => isArr(v) && v.length === 2 && (v[0] === 'f64.reinterpret_i64' || v[0] === 'i64.reinterpret_f64') ? bits(v[1]) : v
/** What a written value is a copy of: itself; the local a tee in it wrote; what a hand-back was given, where its call
 *  writes that no more. */
const source = (value) => {
  const v = bits(value)
  if (!isArr(v)) return null
  if (v[0] === 'local.tee') return ['local.get', v[1]]
  if (v[0] !== 'call' || !HANDS_BACK.has(v[1])) return v
  const from = bits(v[2])
  return isGet(from) && !writes(v, nameOf(from)) ? from : null
}

/** The hop at `n`, `(if (result i32) T (then fwd RAW) (else RAW))`, T the test of RAW's forward word, or of a local T tees
 *  the pointer into and the arms read, or `(call $__ptr_offset BOX)`: { raw: the pointer asked, at: its forward word's
 *  address, into: the local T tees }, null where the hop has none; or null. */
const hopAt = (n) => {
  if (n[0] === 'call') return n[1] === '$__ptr_offset' && n.length === 3 && !writes(n[2]) ? { raw: ['i32.wrap_i64', n[2]], at: null, into: null, call: true } : null
  if (n[0] !== 'if' || n.length !== 5 || !isArr(n[1]) || n[1][0] !== 'result' || n[1][1] !== 'i32') return null
  const [, , test, then, other] = n, load = isArr(test) && test[0] === 'i32.eq' && isConst(test[2], -1) ? test[1] : null
  if (!isArr(load) || load[0] !== 'i32.load' || load.length !== 2 || then.length !== 2 || other.length !== 2) return null
  const chase = then[1], at = load[1]
  if (!isArr(chase) || chase[0] !== 'call' || chase[1] !== FWD || !nodeEqual(chase[2], other[1]) || writes(chase)) return null
  if (!writes(at)) return { raw: chase[2], at, into: null }
  const tee = at[0] === 'i32.sub' ? at[1] : null
  return isArr(tee) && tee[0] === 'local.tee' && !writes(tee[2]) && nodeEqual(chase[2], ['local.get', tee[1]]) ? { raw: tee[2], at: ['i32.sub', tee[2], at[2]], into: tee[1] } : null
}

/** Ask each receiver's hop once in `fn`, `fx` the module's effects; `holds`, ahead of a loop that cold calls move blocks in too. Whether one was. */
export const hoistForwardHops = (fn, fx, holds = true) =>
  isArr(fn) && fn[0] === 'func' && numberValues(fn, { site: () => null, state: (start) => hops(fn, start, fx, holds) }, fx)

const hops = (fn, start, fx, holds) => {
  // The names a receiver's may come through (`seen`): what each hop reads, and what those copy. `copied`: those a whole
  // copy or a hand-back writes, which a loop may leave holding what it found there.
  const seen = new Set(), copied = new Set(), todo = [], values = new Map()
  const reads = (e) => walkAst(e, { enter: (c) => { if (isGet(c) && !seen.has(nameOf(c))) { seen.add(nameOf(c)); todo.push(nameOf(c)) } } })
  for (let i = start; i < fn.length; i++) walkAst(fn[i], { enter: (n) => {
    if (isSet(n)) { const l = values.get(nameOf(n)); if (l) l.push(n[2]); else values.set(nameOf(n), [n[2]]); return }
    const h = hopAt(n)
    if (h) { reads(h.raw); if (h.at) reads(h.at) }
  } })
  if (!seen.size) return null
  while (todo.length) {
    const name = todo.pop()
    for (const value of values.get(name) ?? []) { const s = source(value); if (s && linear(s)) { reads(s); if (isGet(s)) copied.add(name) } }
  }
  const globals = [...seen].filter(name => name[0] === '@').map(name => name.slice(1))

  // ---- what each of `seen` holds: the sum its value reads as, `first(name)` where nothing wrote it yet ----
  let env = new Map(), count = 0
  const atom = (key) => ({ k: 0, terms: new Map([[key, { scale: 1, node: null }]]) })
  const first = (name) => name[0] === '@' ? 'g:' + name.slice(1) : 'l:' + name
  const on = (way, name) => way.get(name) ?? atom(first(name))
  const look = (n) => { const sum = env.get(nameOf(n)); return sum && { sum } }
  const fresh = (name) => { env.set(name, atom(`${first(name)}@${++count}`)) }
  const write = (name, value) => {
    if (!seen.has(name)) return
    const s = value && source(value), sum = s && linear(s, look)
    if (sum) env.set(name, sum); else fresh(name)
  }
  // the one value a sum is, `k` bytes on, a box and its pointer one; or null
  const one = (sum, k = 0) => {
    if (!sum || sum.k !== k || sum.terms.size !== 1) return null
    const [[key, { scale }]] = sum.terms
    return scale !== 1 ? null : key.startsWith('p:') || key.startsWith('q:') ? key.slice(2) : key
  }
  const same = (a, b) => a === b || keyOf(a) === keyOf(b)
  // where several ways come together
  const meet = (ways) => {
    env = ways[0]
    for (const name of seen) { const sum = on(env, name); if (ways.some(w => w !== env && !same(on(w, name), sum))) fresh(name) }
  }
  // (a global as a call that may write it returns)
  const called = (callee) => { for (const g of globals) if (typeof callee !== 'string' || fx.sets(callee, g)) fresh('@' + g) }

  // ---- the runs open here: a receiver → { name, firsts: the hops that asked, later: those that read the answer } ----
  let open = new Map(), moved = 0, sites = [], runs = []
  const run = (name, firsts) => { const r = { name, firsts, later: [] }; runs.push(r); open.set(name, r); return r }
  const moves = () => { moved++; open = new Map() }

  // ---- the loops and labels around ----
  let loops = [], top = null
  // a label → the loop it heads; what each branch to its block's end held; null where one is not seen
  const labels = new Map(), blocks = [], nests = new WeakMap()
  const unseen = () => { for (const l of blocks) labels.set(l, null) }
  const keepsHops = () => { for (let l = top; l; l = l.up) l.holds = false }
  // A loop takes each local it copies to for one it leaves as it was (`kept`, what that held ahead of it), asked at each
  // round's end and as each cold call returns. One that fails is the loop's own, and the function is walked again.
  const rebound = new Map()
  let failed = false
  const check = (l) => { for (const [name, sum] of l.kept) if (!same(on(env, name), sum)) {
    failed = true
    l.kept.delete(name)
    rebound.set(l.node, (rebound.get(l.node) ?? new Set()).add(name))
  } }

  return {
    site: (n, parent, idx, shared) => {
      const h = shared ? null : hopAt(n), name = h && one(linear(h.raw, look))
      if (!name || h.at && one(linear(h.at, look), -4) !== name) return false
      const s = { at: sites.length, parent, idx, name, local: localOf(h.raw), into: h.into, call: h.call, run: open.get(name), from: null }
      sites.push(s)
      if (s.run) s.run.later.push(s); else s.run = run(name, [s])
      if (h.into) write(h.into, null)
      return true
    },
    wrote: (n, shared) => write(n[1], shared ? null : n[2]),
    op: (n, parent, idx, shared) => {
      const op = n[0]
      if (op === 'global.set') write(nameOf(n), shared ? null : n[2])
      else if (op === 'call' || op === 'call_indirect' || op === 'call_ref') {
        const callee = op === 'call' ? n[1] : null
        called(callee)
        if (callee && !fx.header(callee)) return
        if (!callee || shared || !COLD.has(callee) || (fx.results(callee)?.length ?? 2) > 1) keepsHops()
        else if (top) { top.calls.push({ parent, idx, node: n, sets: [] }); for (let l = top; l; l = l.up) check(l) }
        moves()
      } else if (op === 'br' || op === 'br_if' || op === 'br_table') for (let i = 1; i < n.length && !isArr(n[i]); i++) {
        const to = labels.get(n[i])
        if (isArr(to)) to.push(new Map(env)); else if (to) check(to)
      }
    },
    // an `if`: each arm from what stood ahead of it, then what both leave
    save: () => ({ env, open }),
    arm: (b) => { env = new Map(b.env); open = new Map(b.open) },
    meet: (a, b) => {
      if (!a || !b) { ({ env, open } = a ?? b ?? { env, open }); return }
      meet([a.env, b.env])
      open = new Map()
      for (const [name, r] of a.open) { const q = b.open.get(name); if (q === r) open.set(name, r); else if (q) run(name, [...r.firsts, ...q.firsts]) }
    },
    guard: () => null, choice: () => {}, at: () => null,
    open: (n) => {
      if (typeof n[1] !== 'string') return null
      const b = { label: n[1], outer: labels.get(n[1]), open: new Map(open), moved }
      labels.set(b.label, [])
      blocks.push(b.label)
      return b
    },
    shut: (b) => { blocks.pop(); labels.set(b.label, b.outer) },
    head: (n, changed, parent) => {
      // (`own`: what it writes; `calls`: its cold ones; `held`: a receiver → its local and the one its answer takes; its sites)
      const l = { node: n, parent, up: top, label: typeof n[1] === 'string' ? n[1] : null, outer: null, holds: LISTS.has(parent[0]),
        kept: new Map(), own: new Set(), calls: [], held: new Map(), first: sites.length, last: 0 }
      const names = new Set(changed)
      for (const g of globals) walkAst(n, { enter: (c) => { if (c[0] === 'global.set' ? c[1] === g : c[0] === 'call' ? fx.sets(c[1], g) : c[0] === 'call_indirect' || c[0] === 'call_ref') names.add('@' + g) } })
      for (const name of names) if (seen.has(name)) {
        if (copied.has(name) && !rebound.get(n)?.has(name)) l.kept.set(name, on(env, name)); else { l.own.add(name); fresh(name) }
      }
      if (l.label) { l.outer = labels.get(l.label); labels.set(l.label, l) }
      if (loopWrites(n, fx, nests).header) open = new Map()
      loops.push(l)
      top = l
    },
    // past a loop, a block a branch leaves (`b`), a handler, an `if` one leaves
    clear: (changed, b, n, falls) => {
      if (n[0] === 'loop') {
        const l = top
        top = l.up
        if (l.label) labels.set(l.label, l.outer)
        l.last = sites.length
        // the receivers it asks that a local holds as it opens and throughout: the one the name is of, or the site's own
        if (l.holds && (holds || !l.calls.length)) for (const { name, local, call } of sites.slice(l.first)) if (!l.held.has(name)) {
          const v = name.lastIndexOf('@'), of = name.startsWith('l:') ? name.slice(2, v < 0 ? name.length : v) : null
          const root = [of, local].find(x => x && !l.own.has(x) && one(l.kept.get(x) ?? on(env, x)) === name)
          if (root) l.held.set(name, { root, call, answer: null })
        }
        if (top) top.calls.push(...l.calls)
        return
      }
      const ways = b && labels.get(b.label)
      if (b) { blocks.pop(); labels.set(b.label, b.outer) }
      if (ways) {
        if (falls) ways.push(env)
        if (ways.length) meet(ways)
        open = moved === b.moved ? b.open : new Map()
        return
      }
      if (!b && n[0] !== 'if') { keepsHops(); unseen() }
      for (const name of changed) write(name, null)
      called(null)
      moves()
    },
    again: () => {
      if (!failed) return false
      failed = false
      env = new Map(); open = new Map(); moved = 0; sites = []; runs = []; loops = []
      return true
    },
    end: () => {
      const types = new Map(), locals = []
      for (let i = 2; i < start; i++) if (isArr(fn[i]) && (fn[i][0] === 'param' || fn[i][0] === 'local')) types.set(fn[i][1], fn[i][2])
      let id = nextLocalId(fn, 'fh')
      const local = (type) => { const name = `$__fh${id++}`; locals.push(['local', name, type]); return name }
      const box = (root) => types.get(root) === 'f64' ? ['i64.reinterpret_f64', ['local.get', root]] : ['local.get', root]
      const raw = (root) => types.get(root) === 'i32' ? ['local.get', root] : ['i32.wrap_i64', box(root)]
      const chase = (root) => ['call', FWD, raw(root)]
      // Ahead of a loop, entered as often as the code around it runs: the forward word in line (layout.js
      // followForwardingWat), the chase called only where the block moved, and the guards where the receiver may hold no
      // array there. (A scan that stops within a few elements, entered once a pass of the loop around it, pays the set
      // each pass: bench/quicksort's partition ran in 0.985 of its time on an M4 without the guards.)
      const ahead = ({ root, call }) => {
        if (call) return types.get(root) === 'i32' ? chase(root) : ['call', '$__ptr_offset', box(root)]
        const hop = ['if', ['result', 'i32'], ['i32.eq', capWord(raw(root)), ['i32.const', -1]], ['then', chase(root)], ['else', raw(root)]]
        return fn.presentArrays?.has(root) ? hop : ['if', ['result', 'i32'],
          ['i32.and', ['i32.ge_u', raw(root), ['i32.const', 8]], ['i64.le_u', ['i64.extend_i32_u', raw(root)], ['global.get', '$__heap_end64']]],
          ['then', hop], ['else', raw(root)]]
      }
      const read = (s, answer) => { s.from = answer; s.parent[s.idx] = s.into ? ['local.tee', s.into, ['local.get', answer]] : ['local.get', answer] }

      // the loops, outermost first: each hop of a receiver it holds, but for those that read one ahead of it
      for (const l of loops) for (let i = l.first; l.held.size && i < l.last; i++) {
        const s = sites[i], h = s.from ? null : l.held.get(s.name)
        if (h && !s.run.firsts.every(f => !f.from && (f.at < l.first || f.at >= l.last))) read(s, h.answer ??= local('i32'))
      }
      // the runs: the first hop's answer in the receiver's local, where a later hop reads it
      const answers = new Map(), teed = new Set()
      for (const { name, firsts, later } of runs) {
        const left = later.filter(s => !s.from)
        if (!left.length) continue
        if (!answers.has(name)) answers.set(name, local('i32'))
        const answer = answers.get(name)
        for (const s of firsts) if (!teed.has(s)) { teed.add(s); s.parent[s.idx] = ['local.tee', answer, s.parent[s.idx]] }
        for (const s of left) read(s, answer)
      }
      // the loops' answers: again after each cold call, its own results over the sets, then ahead of the loop
      const cold = new Set(), results = new Map()
      for (const l of loops) for (const { root, answer } of l.held.values()) if (answer) for (const c of l.calls) { cold.add(c); c.sets.push(['local.set', answer, chase(root)]) }
      for (const { parent, idx, node, sets } of cold) {
        const [type] = fx.results(node[1]) ?? []
        if (type && !results.has(type)) results.set(type, local(type))
        parent[idx] = type ? ['block', ['result', type], ['local.set', results.get(type), node], ...sets, ['local.get', results.get(type)]] : ['block', node, ...sets]
      }
      for (const l of loops) for (const h of l.held.values()) if (h.answer) l.parent.splice(l.parent.indexOf(l.node), 0, ['local.set', h.answer, ahead(h)])
      if (!locals.length) return false
      fn.splice(start, 0, ...locals)
      return true
    },
  }
}
