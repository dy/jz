/**
 * An innermost loop that counts to a bound its entry knows runs in rounds of a few iterations
 * under one test (speed tier).
 *
 * A row's dot product, a gather, a scan over a run: a body of a dozen instructions, and beside it
 * each iteration steps its counter and its pointers, compares and branches. V8 writes such a loop
 * out, but keeps the exit test and every step in each copy (optimize/unroll-trips.js), since it
 * does not ask how many iterations are left. Where the loop's own test says so, ROUND iterations
 * are written out under one test: each copy reads its counter at the copy's place (a constant
 * further) and its arrays off a pointer at the copy's offset (`pointersOf`), the steps are taken
 * once a round, and the loop as written follows for what a round does not hold. LLVM does
 * the same at -O3 (its runtime unrolling), the toolchain jz's code is measured against: a sparse
 * row's sum ran 1.22 times clang's time on a Xeon without it.
 *
 * A loop qualifies where
 *   - it is a bottom-test loop `(loop $l BODY (br_if $l (i32.lt_s K E)))` (or `lt_u`), K the
 *     counter stepped up by a constant, in the test (`(local.tee $k (i32.add (local.get $k)
 *     (i32.const s)))`) or by a statement of the body, E a literal or a local the loop does not
 *     write; or a top-test loop `(loop $l (br_if $out (i32.ge_s K E)) BODY (br $l))`, the form
 *     the lane vectorizer's strips keep (optimize/rotate-loops.js leaves a loop of vectors), K a
 *     read of the counter a statement of the body steps. Or the same counting down: the
 *     counter stepped down by a constant (an add of one below zero, a subtraction) to a bound
 *     it stays above (`gt`) or may reach (`ge`), `for (let i = n - 1; i >= 0; i--)`; or a counter
 *     that stops where it meets the bound (`ne`), the test a pointer takes that tells its loop when
 *     to stop (optimize/pointer-exits.js), stepped either way;
 *   - its body is straight-line work with no call: no loop, no branch, no `if`, no handler, no
 *     result (as optimize/unroll-trips.js asks), of at most MAX_BODY instructions. A strip of
 *     lanes is counted as a round holds a trip of it, an access off a round's pointer its
 *     address as one and the steps the round's: a map of three arrays through temporaries is
 *     49 instructions as written and 30 so. A loop of scalars keeps the count of its body as
 *     written: counted the other way, a box's six extremes over a Float32Array of points went
 *     into rounds and the bench's threegeom ran 8% to 11% slower on three processors;
 *   - the counter is read by no statement after its step;
 *   - it may have a round's trips left: a loop that takes up a counter where one that steps it
 *     further left it, the scalar loop after a strip of lanes, has fewer than the strip holds
 *     (`ran`). A round there is never entered where the strip holds ROUND or fewer.
 * A local the body steps once by a constant, in a statement of its own that nothing after reads
 * it past, is read in copy j as itself and j steps, and stepped once a round; every other local
 * is written by each copy in turn, as the iterations wrote it.
 *
 * Exact. From a counter k the loop as written runs ROUND iterations whole where its first
 * ROUND - 1 tests pass: `k + j*s < E` for j below ROUND, which is `k < E - (ROUND - 1)*s` where
 * that difference does not wrap. The entry asks `k < E` by the test's sign and `E - k > (ROUND -
 * 1)*s` signed: below the bound the difference is the trips left, and one past the word's half
 * reads as none (the loop then runs as written). So the limit, `E - (ROUND - 1)*s`, is no wrap,
 * each later round asks `k < lim`, and no sum of the round passes E. Past the rounds the loop as
 * written runs where its own test still passes, and from the start where no round fits (its first
 * iteration is then its own, as written).
 *
 * Where the test is that the counter has not met the bound, the rounds are entered and go on by the
 * order the steps give the two, read unsigned: short of the bound in every trip of a round, it has met
 * it in none, and past the rounds the loop as written asks its own test.
 *
 * Counting down it is the same turned over: by steps of d the rounds are entered where `k > E`
 * (or `>=`) and `k - E > (ROUND - 1)*d` signed, one less where the counter may reach its bound
 * (a trip more at each distance), the limit is `E + (ROUND - 1)*d`, above the bound and at most
 * the counter, so no wrap, and each later round asks the loop's own relation of it. A sum that
 * moves down a trip reads its pointer from the round's last trip up (`pointersOf`).
 *
 * A round that stores to several arrays writes each array's stores together (`storesOf`), their
 * values held in locals until then. A processor that streams a line it is handed whole takes a
 * round's four stores to one array as a run; handed the arrays in turn, a store each, an Apple M4
 * past its first-level cache spends 5.3 ns a trip whatever the trip holds: a map of two arrays
 * into two ran 1.32 ns an element in rounds where 0.47 as written, and 0.38 with each array's
 * stores together; its two-lane strips 0.66 one at a time and 0.30 in rounds so ordered. Inside
 * the cache the order is all one. A store that waits passes the reads and the other arrays' stores
 * of the trips after it, so the rounds are entered only where none of those can meet it (the
 * pointers' distances, tested once), and where that cannot be asked the loop stays as written:
 * no round is better than one that stores in turns.
 *
 * @module optimize/unroll-rounds
 */

import { linear, termsKey, memop } from './address.js'
import { wordOf } from './address.js'
import { readLoop, stepOf } from './vectorize/addr-model.js'
import { liveSeq } from './liveness.js'
import { quiet, scalarOp, traps } from './op-sets.js'

const isArr = Array.isArray
export const ROUND = 4, MAX_BODY = 48
const LISTS = new Set(['func', 'block', 'loop', 'then', 'else'])
const HEADER = new Set(['param', 'result', 'local', 'export', 'type'])
const LABELLED = new Set(['block', 'loop', 'if', 'try', 'try_table'])
const WRAPPER = new Set(['then', 'else', 'result', 'param', 'type', 'local', 'export'])
// what a body written out may not hold: it is straight-line work that calls nothing
const STRAIGHT_OUT = new Set(['loop', 'if', 'br', 'br_if', 'br_table', 'return', 'throw', 'throw_ref', 'rethrow', 'try', 'try_table',
  'call', 'call_indirect', 'call_ref', 'return_call', 'return_call_indirect', 'return_call_ref', 'unreachable', 'memory.grow'])
const MEMOP = /^(?:i32|i64|f32|f64|v128)\.(?:load|store)/
// the test a loop leaves by, for the one it goes round by, and back
const LEAVES = { 'i32.lt_s': 'i32.ge_s', 'i32.ge_s': 'i32.lt_s', 'i32.gt_s': 'i32.le_s', 'i32.le_s': 'i32.gt_s',
  'i32.lt_u': 'i32.ge_u', 'i32.ge_u': 'i32.lt_u', 'i32.gt_u': 'i32.le_u', 'i32.le_u': 'i32.gt_u', 'i32.eq': 'i32.ne', 'i32.ne': 'i32.eq' }

// `(i32.add (local.get $k) (i32.const s))`: s, and `(i32.sub (local.get $k) (i32.const d))`: -d; else null (stepOf's i32 forms, the local first)
const stepBy = (k, v) => { const s = stepOf(k, v); return s && s.type === 'i32' && !s.swapped && s.by != null ? s.by : null }
const size = (n) => { if (!isArr(n)) return 0; let s = typeof n[0] === 'string' && !WRAPPER.has(n[0]) ? 1 : 0; for (let i = 1; i < n.length; i++) s += size(n[i]); return s }
const some = (n, f) => isArr(n) && (f(n) || n.some((c, i) => i > 0 && some(c, f)))
const writes = (n, k) => some(n, m => (m[0] === 'local.set' || m[0] === 'local.tee') && m[1] === k)
const reads = (n, k) => some(n, m => m[0] === 'local.get' && m[1] === k)

// (the literals this pass writes are numbers, as the loop's own are: the inspection that bounds a
// function's work by its loops reads no spelled immediate, compile/func-inspect.js)
/** Trip `tag` of a round: `n` with each read of a stepped local a constant further (`ahead`: local →
 *  its distance, or the word it holds there), each access `at` holds read off its pointer at the trip's
 *  offset, each label a block declares named afresh, and a tee of `unread` (a local no trip of a round
 *  reads) its value. */
export const copyOf = (n, ahead, tag, taken, at, unread, names = new Map()) => {
  const declare = (m) => {
    if (!isArr(m)) return
    if (LABELLED.has(m[0]) && typeof m[1] === 'string' && m[1][0] === '$' && !names.has(m[1])) {
      let name = `${m[1]}_r${tag}`
      while (taken.has(name)) name += '_'
      taken.add(name)
      names.set(m[1], name)
    }
    for (let j = 1; j < m.length; j++) declare(m[j])
  }
  declare(n)
  const far = (m) => isArr(m) && m[0] === 'local.get' && m.length === 2 && ahead.get(m[1]) ? ahead.get(m[1]) : 0
  const copy = (m) => {
    if (!isArr(m)) return m
    if (far(m)) return isArr(far(m)) ? [...far(m)] : ['i32.add', ['local.get', m[1]], ['i32.const', far(m)]]
    if (m[0] === 'local.tee' && m[1] === unread) return copy(m[2])
    const site = at.get(m)
    if (site) {
      const offset = site.at + tag * site.c, memargs = m.slice(1, site.a).filter(x => !x.startsWith('offset='))
      return [m[0], ...(offset ? [`offset=${offset}`] : []), ...memargs, ['local.get', site.p], ...m.slice(site.a + 1).map(copy)]
    }
    const out = m.map((c, j) => j === 0 ? c : copy(c))
    if (LABELLED.has(m[0]) && names.has(m[1])) out[1] = names.get(m[1])
    return out
  }
  return copy(n)
}

/**
 * The accesses of a trip whose address moves a constant number of bytes a trip, as reads off
 * pointers: `{ at, inits, bumps, still, idle }`.
 *
 * `work` is the trip's statements but its steps, `stride` each stepped local's step. An address
 * reads as a sum (optimize/address.js `linear`): the stepped locals and what the loop leaves alone
 * its atoms, a local the trip has written by then read as the value written (a tee the optimizer
 * shared an index through, `(local.tee $c (i32.shl (local.get $i) (i32.const 3)))`). Where the
 * stepped locals move the sum up by c bytes a trip, trip j's address is trip 0's and j*c: the
 * access reads a pointer at that offset, and the trips compute no address. Accesses of one sum
 * but its constant share a pointer, set where the rounds are entered to the lowest of their
 * addresses and moved once a round; one whose lowest address is a stepped local itself reads that
 * local (a pointer the loop came with).
 *
 * An offset adds without wrapping, so the pointer has to be an address inside memory: every
 * access of a straight-line trip runs every trip, the lowest among them too, and an access
 * addresses its own array (the ground the memarg fold stands on, optimize/peephole.js). A sum
 * that moves down a trip is lowest in the round's last trip, which a round entered runs: its
 * pointer stands at that trip's lowest address and the trips before it read above. An address a
 * word's half from the lowest of its sum keeps its arithmetic.
 *
 * A tee inside an address that goes is run by no trip of a round: its local may be read in such
 * addresses alone, and by nothing past the loop (`outside(name)`: whether it is live there). So
 * is a statement that sets such a local to arithmetic (`idle`: the address a strip's loads share),
 * never one whose value stores or calls on its way.
 *
 * `trips`: the trips of the round (all of them, of a loop written out whole: optimize/unroll-trips.js).
 */
const SPAN = 0x3fffffff
// what may trap, or touch memory, beside the accesses: an operation that traps (op-sets.js), a memory or table operation
const mayTrap = (n) => n[0].startsWith('memory.') || n[0].startsWith('table.') || n[0].includes('.atomic.') || traps(n)
/** The locals `n` reads outside the nodes of `gone`, put in `kept`. */
const readsOf = (n, gone, kept) => {
  if (!isArr(n) || gone.has(n)) return
  if (n[0] === 'local.get') kept.add(n[1])
  for (let i = 1; i < n.length; i++) readsOf(n[i], gone, kept)
}
export const pointersOf = (work, stride, outside, fresh, trips = ROUND) => {
  // what a trip writes, and the value a read of a local holds where the trip wrote it before the read
  const wrote = new Set(), held = new Map(), last = new Map()
  const order = (m) => {
    if (!isArr(m)) return
    if (m[0] === 'local.get') { if (last.has(m[1])) held.set(m, last.get(m[1])); return }
    for (let i = 1; i < m.length; i++) order(m[i])
    if (m[0] === 'local.set' || m[0] === 'local.tee') { wrote.add('l:' + m[1]); last.set(m[1], m[2]) }
    else if (m[0] === 'global.set') wrote.add('g:' + m[1])
  }
  for (const st of work) order(st)
  // (a local read ahead of the trip's write of it holds the trip before's: no one can say)
  const look = (n) => n[0] === 'global.get' ? (wrote.has('g:' + n[1]) ? null : undefined)
    : stride.has(n[1]) ? undefined : held.has(n) ? { e: held.get(n), look } : wrote.has('l:' + n[1]) ? null : undefined
  // whether an operation of a sum is one number over the trips: of what none of them writes, no memory read and nothing
  // done beside (`linear` has an atom for a number of operands it cannot say, a float loaded or a block that stores)
  const fixed = (m) => !isArr(m) ? typeof m === 'number' || typeof m === 'string'
    : m[0] === 'local.get' ? !stride.has(m[1]) && !wrote.has('l:' + m[1]) : m[0] === 'global.get' ? !wrote.has('g:' + m[1])
      : (m[0] === 'local.tee' || scalarOp(m[0], false)) && m.every((x, i) => i === 0 || fixed(x))

  let sites = []
  const lows = new Map(), still = new Set()
  const find = (m) => {
    if (!isArr(m)) return
    for (let i = 1; i < m.length; i++) find(m[i])
    if (typeof m[0] !== 'string' || !MEMOP.test(m[0])) return
    let a = 1, off = 0
    for (; a < m.length && typeof m[a] === 'string'; a++) if (m[a].startsWith('offset=')) off = Number(m[a].slice(7))
    const lin = isArr(m[a]) ? linear(m[a], look) : null
    if (!lin) return
    // the bytes the sum moves a trip: its stepped locals by their steps (an atom of an operation holds none of them)
    let c = 0
    for (const [key, t] of lin.terms) {
      const leaf = t.node[0] === 'local.get' || t.node[0] === 'global.get'
      if (leaf && key === 'l:' + t.node[1] && stride.has(t.node[1])) c += t.scale * stride.get(t.node[1])
      else if (!leaf && !fixed(t.node)) return
    }
    // (an address no trip moves is one cell: `still`)
    if (c === 0) { still.add(m); return }
    const tees = [], key = termsKey(lin)
    some(m[a], x => { if (x[0] === 'local.tee') tees.push(x[1]); return false })
    sites.push({ node: m, a, off, k: lin.k, c, key, tees })
    lows.set(key, Math.min(lows.get(key) ?? lin.k, lin.k))
  }
  for (const st of work) find(st)
  sites = sites.filter(x => x.k - lows.get(x.key) + x.off + trips * Math.abs(x.c) <= SPAN)
  for (;;) {
    const gone = new Set(sites.map(x => x.node[x.a])), kept = new Set()
    for (const st of work) readsOf(st, gone, kept)
    const left = sites.filter(x => !x.tees.some(t => kept.has(t) || outside(t)))
    if (left.length === sites.length) break
    sites = left
  }

  const gone = new Set(sites.map(x => x.node[x.a]))
  const idle = new Set(work.filter(st => st[0] === 'local.set' && !outside(st[1]) && quiet(st[2]) && !some(st[2], m => MEMOP.test(m[0]) || mayTrap(m))))
  for (;;) {
    const kept = new Set()
    for (const st of work) if (!idle.has(st)) readsOf(st, gone, kept)
    const read = [...idle].filter(st => kept.has(st[1]))
    if (!read.length) break
    for (const st of read) idle.delete(st)
  }

  // an address as the rounds are entered: a local the trip wrote read as the value written
  const entry = (m) => !isArr(m) ? m : m[0] === 'local.get' && held.has(m) ? entry(held.get(m)) : m.map(entry)
  const groups = new Map(), at = new Map(), inits = [], bumps = []
  for (const x of sites) { let g = groups.get(x.key); if (!g) groups.set(x.key, g = []); g.push(x) }
  for (const g of groups.values()) {
    let low = g[0]
    for (const x of g) if (x.k < low.k) low = x
    // (a sum that moves down a trip is lowest in the round's last trip: the pointer stands there, and the trips
    // before it read above it)
    const addr = low.node[low.a], back = low.c < 0 ? (trips - 1) * low.c : 0, own = !back && addr[0] === 'local.get' && stride.has(addr[1])
    const p = own ? addr[1] : fresh()
    if (!own) {
      inits.push(['local.set', p, back ? ['i32.add', entry(addr), ['i32.const', back]] : entry(addr)])
      bumps.push(['local.set', p, ['i32.add', ['local.get', p], ['i32.const', trips * low.c]]])
    }
    for (const x of g) at.set(x.node, { p, a: x.a, at: x.k - low.k + x.off - back, c: x.c })
  }
  return { at, inits, bumps, still, idle }
}

/**
 * The stores of a round that goes to several arrays, each array's together: `{ hold, order, tests }`,
 * `hold` 0 where a round stores to one array or to none (its stores stay where they are); null
 * where it stores to several and they cannot stand together. A store to a cell no trip moves
 * (`still`: a state's field, a counter in memory) is no array's: it is the same line every trip.
 *
 * The stores of `hold` trips wait for the last of them: a store statement leaves its value in a
 * local where it stood and is written after that trip's work, an array at a time (`order`: the
 * pointers, by their first store). What a waiting store is passed by that ran after it before: the
 * reads of the trips after its own, the reads of its own trip's later statements, and the stores
 * to the arrays written ahead of its array. None may touch its bytes. An access `x` bytes wide at
 * `p + a` that passes a store `y` wide at `q + b` of m trips before meets it where `-x < (p + a +
 * c*m) - (q + b) < y`, c the bytes both move a trip: off one pointer the offsets say so here; off
 * two, p - q may not lie in the hull of those intervals, one unsigned compare where the rounds are
 * entered (`tests`). Two arrays that move unlike a trip (a record's fields beside a plain run) are
 * apart over all the trips left, `trips()` of them: the runs they cover do not meet.
 *
 * Asked of a body whose every access reads off a round's pointer, whose stores are statements of
 * their own, and that holds nothing else that may trap (`mayTrap`): a store that waited behind a
 * trap would be missing from memory where the loop as written had made it.
 *
 * Two arrays hold a round's four stores each, three and four hold two trips': HELD values wait in
 * registers, what the narrower engine has past the work's own.
 */
const HELD = 8
const storedAs = (op) => op === 'v128.store' ? 'v128' : op.startsWith('v128') ? null
  : op.endsWith('.store') || op.endsWith('.store8') || op.endsWith('.store16') || op.endsWith('.store32') ? op.slice(0, 3) : null
const storesOf = (work, at, still, trips) => {
  const acc = []
  let plain = true
  work.forEach((st, i) => some(st, (m) => {
    if (typeof m[0] !== 'string') return false
    if (mayTrap(m)) plain = false
    if (!MEMOP.test(m[0])) return false
    const site = at.get(m), mo = memop(m)
    acc.push({ p: site ? site.p : null, o: site ? site.at : 0, c: site ? site.c : 0, w: mo.bytes, store: mo.store, i, kind: m === st ? storedAs(m[0]) : null, still: still.has(m) })
    return false
  }))
  const stores = acc.filter(a => a.store), order = []
  for (const a of stores) if (a.p == null ? !a.still : !order.includes(a.p)) order.push(a.p)
  if (order.length < 2) return { hold: 0, order: [], tests: [] }
  const hold = order.length === 2 ? ROUND : 2
  if (!plain || order.length * hold > HELD || acc.some(a => a.p == null) || stores.some(a => !a.kind)) return null
  // `first` runs ahead of the store `second` of m trips before it, m from m0: the distances at which their bytes meet
  const hulls = new Map(), unlike = new Map()
  const passes = (first, second, m0) => {
    if (first.c !== second.c) { if (!unlike.has(second.p + ' ' + first.p)) unlike.set(first.p + ' ' + second.p, [first.p, second.p]); return true }
    for (let m = m0; m < hold; m++) {
      const lo = 1 - first.w - (first.o - second.o) - first.c * m, hi = second.w - 1 - (first.o - second.o) - first.c * m
      if (first.p === second.p) { if (lo <= 0 && hi >= 0) return false; continue }
      const key = first.p + ' ' + second.p, h = hulls.get(key)
      if (h) { h.lo = Math.min(h.lo, lo); h.hi = Math.max(h.hi, hi) } else hulls.set(key, { p: first.p, q: second.p, lo, hi })
    }
    return true
  }
  for (const y of stores) for (const x of acc) {
    if (x.store && (x.p === y.p || order.indexOf(x.p) > order.indexOf(y.p))) continue
    if (!passes(x, y, y.i < x.i ? 0 : 1)) return null
  }
  const tests = []
  for (const h of hulls.values())
    tests.push(['i32.gt_u', ['i32.sub', ['i32.sub', ['local.get', h.p], ['local.get', h.q]], ['i32.const', h.lo]], ['i32.const', h.hi - h.lo]])
  // the bytes an array's accesses cover over the trips left: from its lowest to its highest's end, the last trip's
  const ext = new Map()
  for (const a of acc) {
    const e = ext.get(a.p)
    if (e) { e.lo = Math.min(e.lo, a.o); e.hi = Math.max(e.hi, a.o + a.w) } else ext.set(a.p, { lo: a.o, hi: a.o + a.w, c: a.c })
  }
  // (the trips after the first move an array's accesses on by its step, up or down: its run grows that way)
  const far = (p) => ['i64.mul', ['i64.extend_i32_u', ['i32.sub', trips(), ['i32.const', 1]]], ['i64.const', Math.abs(ext.get(p).c)]]
  const edge = (p, off) => ['i64.add', ['i64.extend_i32_u', ['local.get', p]], ['i64.const', off]]
  const start = (p) => ext.get(p).c < 0 ? ['i64.sub', edge(p, ext.get(p).lo), far(p)] : edge(p, ext.get(p).lo)
  const end = (p) => ext.get(p).c < 0 ? edge(p, ext.get(p).hi) : ['i64.add', edge(p, ext.get(p).hi), far(p)]
  for (const [p, q] of unlike.values()) tests.push(['i32.or', ['i64.le_u', end(p), start(q)], ['i64.le_u', end(q), start(p)]])
  return { hold, order, tests }
}

/** The locals `body` steps once by a constant, each in a statement nothing after reads it past: name →
 *  [the step, the statement's place]. */
export const stepsOf = (body) => {
  const steps = new Map()
  for (let i = 0; i < body.length; i++) {
    const s = body[i]
    if (s[0] !== 'local.set' || s.length !== 3 || typeof s[1] !== 'string') continue
    const d = stepBy(s[1], s[2])
    if (d == null || d === 0) continue
    if (body.some((o, j) => j !== i && writes(o, s[1])) || body.some((o, j) => j > i && reads(o, s[1]))) continue
    steps.set(s[1], [d, i])
  }
  return steps
}

/** Write the qualifying loops of every function in `module` out in rounds. */
export function unrollRounds(module) {
  if (!isArr(module)) return module
  for (const fn of module) {
    if (!isArr(fn) || fn[0] !== 'func' || !some(fn, n => n[0] === 'loop')) continue
    const taken = new Set(), locals = new Set()
    some(fn, n => { if (LABELLED.has(n[0]) && typeof n[1] === 'string') taken.add(n[1]); return false })
    for (const d of fn) if (isArr(d) && (d[0] === 'local' || d[0] === 'param') && typeof d[1] === 'string') locals.add(d[1])
    const decls = []
    let id = 0
    const fresh = (stem, set) => { let name = `$__${stem}${id++}`; while (set.has(name)) name = `$__${stem}${id++}`; set.add(name); return name }
    // what is live past each loop of the function as it came (optimize/liveness.js)
    const past = new Map()
    some(fn, n => { if (n[0] === 'loop') past.set(n, null); return false })
    let at = 1
    for (let i = 1; i < fn.length; i++) if (isArr(fn[i]) && HEADER.has(fn[i][0])) at = i + 1
    liveSeq(fn, { past })
    // `ran`: a counter some loop stepped and nothing has written since → the step it took
    const visit = (n, ran) => {
      const before = n[0] === 'if' && new Map(ran)
      for (let i = 1; i < n.length; i++) {
        const c = n[i]
        if (!isArr(c)) continue
        const by = c[0] === 'loop' ? new Map(ran) : null
        visit(c, c[0] === 'else' && before ? before : ran)
        if (c[0] === 'local.set' || c[0] === 'local.tee') ran.delete(c[1])
        if (!by) continue
        const step = readLoop(c, 'left')
        if (step?.step && typeof step.step.by === 'number') ran.set(step.test.counter, Math.abs(step.step.by))
        if (!LISTS.has(n[0])) continue
        const lim = fresh('lim', locals), made = []
        // (a round's own locals: its pointers `rp`, the values its stores wait in `rv`)
        const local = (stem, type) => { const p = fresh(stem, locals); made.push([p, type]); return p }
        const live = past.get(c), outside = (name) => !live || live.has(name)
        const out = roundsOf(c, lim, fresh('rounds', taken), fresh('round', taken), taken, local, outside, by)
        if (out) n[i] = out[0]
        if (out && out[1]) decls.push(['local', lim, 'i32']); else locals.delete(lim)
        if (out) for (const [p, type] of made) decls.push(['local', p, type]); else for (const [p] of made) locals.delete(p)
      }
    }
    visit(fn, new Map())
    if (decls.length) fn.splice(at, 0, ...decls)
  }
  return module
}

// `[the block that replaces `loop`, whether it reads the local `lim`]`, or null: the rounds, then the loop as written.
function roundsOf(loop, lim, done, round, taken, local, outside, ran) {
  const label = typeof loop[1] === 'string' && loop[1][0] === '$' ? loop[1] : null
  if (!label) return null
  const stmts = loop.slice(2)
  if (stmts.some(s => isArr(s) && (s[0] === 'result' || s[0] === 'param' || s[0] === 'type'))) return null
  // the test, at the bottom (the loop goes round while it holds) or at the top (it leaves where it fails), the
  // counter on its left (addr-model.js readLoop)
  const r = readLoop(loop, 'left'), top = r?.form === 'top', t = r?.test
  if (!r) return null
  const body = top ? stmts.slice(1, -1) : stmts.slice(0, -1)
  if (!body.length || body.some(s => !isArr(s) || some(s, m => STRAIGHT_OUT.has(m[0])))) return null
  // (a strip of lanes is counted below, as a round holds it)
  if (body.reduce((s, x) => s + size(x), 0) > (top ? 4 * MAX_BODY : MAX_BODY)) return null
  // the counter below a bound the loop leaves alone, or above one, which it may reach (`ge`) where it
  // counts down: `for (let i = n - 1; i >= 0; i--)`; or on its way to one it meets
  // (the forms of readTest's this pass takes: no `i32.eqz`, no shift, a tee at the bottom alone)
  if (t.flips || t.shift || t.tee && top) return null
  const rel = top ? LEAVES[t.op] : t.op, meets = rel === 'i32.ne'
  if (!meets && rel !== 'i32.lt_s' && rel !== 'i32.lt_u' && rel !== 'i32.gt_s' && rel !== 'i32.gt_u' && rel !== 'i32.ge_s' && rel !== 'i32.ge_u') return null
  const reach = !meets && rel[5] === 'e'
  const k = t.counter, E = t.bound
  if (wordOf(E) == null && !(isArr(E) && E[0] === 'local.get' && E.length === 2 && typeof E[1] === 'string' && E[1] !== k && !writes(loop, E[1]))) return null
  const steps = stepsOf(body)
  // the counter's step: the test's own (the step it tees, or the copy of it the trip took), or the body's
  let s, unread = null
  if (t.tee) {
    const st = r.step
    s = st && typeof st.at === 'string' && st.type === 'i32' && !st.swapped ? st.by : null
    if (s == null || body.some(o => writes(o, k))) return null
    // (a copy the test alone reads: a round runs no test, the loop after the rounds writes it before its own,
    // and where it is live past the loop each trip of a round writes it as the trip written did)
    if (st.at === 'copy' && !outside(st.via) && !body.some(o => reads(o, st.via))) unread = st.via
  } else {
    if (!steps.has(k)) return null
    s = steps.get(k)[0]
  }
  // (a counter that steps the way its test looks)
  const d = Math.abs(s), down = s < 0, short = !meets ? rel : down ? 'i32.gt_u' : 'i32.lt_u'
  if (s === 0 || down !== (short[4] === 'g') || (ROUND - 1) * d > 0x3fffffff) return null
  // (what is left of a strip of lanes)
  if (ran.get(k) > d && ran.get(k) <= ROUND * d) return null
  // a trip's statements but its steps, and its accesses off pointers
  const stride = new Map(), work = body.filter((st, i) => !(steps.has(st[1]) && steps.get(st[1])[1] === i))
  for (const [name, [d]] of steps) stride.set(name, d)
  if (t.tee) stride.set(k, s)
  const { at, inits, bumps, still, idle } = pointersOf(work, stride, outside, () => local('rp', 'i32'))
  // a trip as a round holds it: an access off a pointer has no address of its own to compute
  const lean = (n) => {
    if (!isArr(n)) return 0
    const site = at.get(n)
    let sum = typeof n[0] === 'string' && !WRAPPER.has(n[0]) ? 1 : 0
    for (let i = 1; i < n.length; i++) sum += site && i === site.a ? 1 : lean(n[i])
    return sum
  }
  if (top && work.reduce((sum, x) => idle.has(x) ? sum : sum + lean(x), 0) > MAX_BODY) return null
  const bound = () => isArr(E) ? [...E] : E
  // the counter's distance from its bound, the way it runs; where the rounds are entered, the trips left: the
  // distance rounded up, one more where the counter may reach the bound
  const span = () => down ? ['i32.sub', ['local.get', k], bound()] : ['i32.sub', bound(), ['local.get', k]]
  const left = () => ['i32.div_u', ['i32.add', span(), ['i32.const', d - 1 + (reach ? 1 : 0)]], ['i32.const', d]]
  const stores = storesOf(work, at, still, left)
  if (!stores) return null
  // trip j of each run of `hold` trips: its work where it stood, its stores after the run's last, an array at a time
  const copies = [], hold = stores.hold || ROUND, held = new Map()
  for (let h = 0; h < ROUND; h += hold) {
    const late = new Map()
    for (let j = h; j < h + hold; j++) {
      const ahead = new Map()
      for (const [name, d] of stride) ahead.set(name, j * d)
      work.forEach((st, i) => {
        if (idle.has(st)) return
        const c = copyOf(st, ahead, j, taken, at, unread), site = stores.hold ? at.get(st) : null
        if (!site || !memop(st).store) return copies.push(c)
        const value = c[c.length - 1], key = i + ' ' + (j - h)
        if (!(isArr(value) && value.length === 2 && typeof value[0] === 'string' && value[0].endsWith('.const'))) {
          if (!held.has(key)) held.set(key, local('rv', storedAs(st[0])))
          copies.push(['local.set', held.get(key), value])
          c[c.length - 1] = ['local.get', held.get(key)]
        }
        if (!late.has(site.p)) late.set(site.p, [])
        late.get(site.p).push(c)
      })
    }
    for (const p of stores.order) copies.push(...(late.get(p) || []))
  }
  const stepped = [...steps].map(([name, [d]]) => ['local.set', name, ['i32.add', ['local.get', name], ['i32.const', ROUND * d]]])
  const next = t.tee ? ['local.tee', k, ['i32.add', ['local.get', k], ['i32.const', ROUND * s]]] : ['local.get', k]
  // the rounds' limit: a literal where the bound is one (the round loop then counts to a literal, as the loop
  // written did, for whoever bounds a function's work by its loops), a local set where they are entered
  // (the tests a round skips: the bound moved that far toward the counter is the rounds' limit)
  const lit = wordOf(E), skipped = (ROUND - 1) * d, toward = down ? skipped : -skipped
  const limit = () => lit != null ? ['i32.const', (lit + toward) | 0] : ['local.get', lim]
  const rounds = ['loop', round, ...copies, ...stepped, ...bumps, ['br_if', round, [short, next, limit()]]]
  const apart = stores.tests.reduce((a, b) => a ? ['i32.and', a, b] : b, null)
  return [['block', done,
    // (short of the bound, the distance is the trips left: read signed, so one past the word's half reads as none;
    // a counter that may reach its bound has a trip more at each distance)
    ['if', ['i32.and', [short, ['local.get', k], bound()], ['i32.gt_s', span(), ['i32.const', skipped - (reach ? 1 : 0)]]],
      ['then',
        ...(lit != null ? [] : [['local.set', lim, [down ? 'i32.add' : 'i32.sub', bound(), ['i32.const', skipped]]]]),
        ...inits,
        apart ? ['if', apart, ['then', rounds]] : rounds,
        // (a top-test loop asks its own test first)
        ...(top ? [] : [['br_if', done, [LEAVES[rel], ['local.get', k], bound()]]])]],
    loop], lit == null]
}
