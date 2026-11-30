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
 *     write;
 *   - its body is straight-line work with no call: no loop, no branch, no `if`, no handler, no
 *     result (as optimize/unroll-trips.js asks), of at most MAX_BODY instructions;
 *   - the counter is read by no statement after its step.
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
 * @module optimize/unroll-rounds
 */

import { linear, termsKey } from './address.js'
import { liveSeq } from './liveness.js'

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

const i32 = (n) => isArr(n) && n[0] === 'i32.const' && n.length === 2 && /^[-+]?(0x[0-9a-f]+|\d+)$/i.test(String(n[1])) ? Number(n[1]) | 0 : null
const get = (n, k) => isArr(n) && n[0] === 'local.get' && n[1] === k && n.length === 2
// `(i32.add (local.get $k) (i32.const s))`: s, else null
const stepOf = (n, k) => isArr(n) && n[0] === 'i32.add' && n.length === 3 && get(n[1], k) ? i32(n[2]) : null
const size = (n) => { if (!isArr(n)) return 0; let s = typeof n[0] === 'string' && !WRAPPER.has(n[0]) ? 1 : 0; for (let i = 1; i < n.length; i++) s += size(n[i]); return s }
const some = (n, f) => isArr(n) && (f(n) || n.some((c, i) => i > 0 && some(c, f)))
const writes = (n, k) => some(n, m => (m[0] === 'local.set' || m[0] === 'local.tee') && m[1] === k)
const reads = (n, k) => some(n, m => m[0] === 'local.get' && m[1] === k)

// (the literals this pass writes are numbers, as the loop's own are: the inspection that bounds a
// function's work by its loops reads no spelled immediate, compile/func-inspect.js)
/** Trip `tag` of a round: `n` with each read of a stepped local a constant further (`ahead`: local →
 *  its distance), each access `at` holds read off its pointer at the trip's offset, and each label
 *  a block declares named afresh. */
const copyOf = (n, ahead, tag, taken, at, names = new Map()) => {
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
    if (far(m)) return ['i32.add', ['local.get', m[1]], ['i32.const', far(m)]]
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
 * pointers: `{ at, inits, bumps }`.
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
 * that moves down a trip keeps its arithmetic, and so does an address a word's half from the
 * lowest of its sum.
 *
 * A tee inside an address that goes is run by no trip of a round: its local may be read in such
 * addresses alone, and by nothing past the loop (`outside(name)`: whether it is live there).
 */
const SPAN = 0x3fffffff
const pointersOf = (work, stride, outside, fresh) => {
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
  const moves = (m) => some(m, x => x[0] === 'local.get' && (stride.has(x[1]) || wrote.has('l:' + x[1])) || x[0] === 'global.get' && wrote.has('g:' + x[1]))

  let sites = []
  const lows = new Map()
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
      else if (!leaf && moves(t.node)) return
    }
    if (!(c > 0)) return
    const tees = [], key = termsKey(lin)
    some(m[a], x => { if (x[0] === 'local.tee') tees.push(x[1]); return false })
    sites.push({ node: m, a, off, k: lin.k, c, key, tees })
    lows.set(key, Math.min(lows.get(key) ?? lin.k, lin.k))
  }
  for (const st of work) find(st)
  sites = sites.filter(x => x.k - lows.get(x.key) + x.off + ROUND * x.c <= SPAN)
  for (;;) {
    const gone = new Set(sites.map(x => x.node[x.a])), kept = new Set()
    const reads = (m) => { if (!isArr(m) || gone.has(m)) return; if (m[0] === 'local.get') kept.add(m[1]); for (let i = 1; i < m.length; i++) reads(m[i]) }
    for (const st of work) reads(st)
    const left = sites.filter(x => !x.tees.some(t => kept.has(t) || outside(t)))
    if (left.length === sites.length) break
    sites = left
  }

  // an address as the rounds are entered: a local the trip wrote read as the value written
  const entry = (m) => !isArr(m) ? m : m[0] === 'local.get' && held.has(m) ? entry(held.get(m)) : m.map(entry)
  const groups = new Map(), at = new Map(), inits = [], bumps = []
  for (const x of sites) { let g = groups.get(x.key); if (!g) groups.set(x.key, g = []); g.push(x) }
  for (const g of groups.values()) {
    let low = g[0]
    for (const x of g) if (x.k < low.k) low = x
    const addr = low.node[low.a], own = addr[0] === 'local.get' && stride.has(addr[1])
    const p = own ? addr[1] : fresh()
    if (!own) { inits.push(['local.set', p, entry(addr)]); bumps.push(['local.set', p, ['i32.add', ['local.get', p], ['i32.const', ROUND * low.c]]]) }
    for (const x of g) at.set(x.node, { p, a: x.a, at: x.k - low.k + x.off, c: x.c })
  }
  return { at, inits, bumps }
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
    liveSeq(['func', ...fn.slice(at)], new Set(), new Map(), new Map(), past)
    const visit = (n) => {
      for (let i = 1; i < n.length; i++) {
        const c = n[i]
        if (!isArr(c)) continue
        visit(c)
        if (c[0] !== 'loop' || !LISTS.has(n[0])) continue
        const lim = fresh('lim', locals), made = []
        const pointer = () => { const p = fresh('rp', locals); made.push(p); return p }
        const live = past.get(c), outside = (name) => !live || live.has(name)
        const out = roundsOf(c, lim, fresh('rounds', taken), fresh('round', taken), taken, pointer, outside)
        if (out) n[i] = out[0]
        if (out && out[1]) decls.push(['local', lim, 'i32']); else locals.delete(lim)
        if (out) for (const p of made) decls.push(['local', p, 'i32']); else for (const p of made) locals.delete(p)
      }
    }
    visit(fn)
    if (decls.length) fn.splice(at, 0, ...decls)
  }
  return module
}

// `[the block that replaces `loop`, whether it reads the local `lim`]`, or null: the rounds, then the loop as written.
function roundsOf(loop, lim, done, round, taken, pointer, outside) {
  const label = typeof loop[1] === 'string' && loop[1][0] === '$' ? loop[1] : null
  if (!label) return null
  const stmts = loop.slice(2)
  if (stmts.some(s => isArr(s) && (s[0] === 'result' || s[0] === 'param' || s[0] === 'type'))) return null
  const last = stmts[stmts.length - 1]
  if (!isArr(last) || last[0] !== 'br_if' || last[1] !== label || last.length !== 3) return null
  const body = stmts.slice(0, -1), cond = last[2]
  if (!body.length || body.some(s => !isArr(s) || some(s, m => STRAIGHT_OUT.has(m[0])))) return null
  if (body.reduce((s, x) => s + size(x), 0) > MAX_BODY) return null
  // the test: the counter below a bound the loop leaves alone
  if (!isArr(cond) || (cond[0] !== 'i32.lt_s' && cond[0] !== 'i32.lt_u') || cond.length !== 3) return null
  const [rel, K, E] = cond
  const k = isArr(K) && (K[0] === 'local.get' && K.length === 2 || K[0] === 'local.tee' && K.length === 3) && typeof K[1] === 'string' ? K[1] : null
  if (!k) return null
  if (i32(E) == null && !(isArr(E) && E[0] === 'local.get' && E.length === 2 && typeof E[1] === 'string' && E[1] !== k && !writes(loop, E[1]))) return null
  // the locals the body steps once by a constant, each in a statement nothing after reads it past
  const steps = new Map()
  for (let i = 0; i < body.length; i++) {
    const s = body[i]
    if (s[0] !== 'local.set' || s.length !== 3 || typeof s[1] !== 'string') continue
    const d = stepOf(s[2], s[1])
    if (d == null || d === 0) continue
    if (body.some((o, j) => j !== i && writes(o, s[1])) || body.some((o, j) => j > i && reads(o, s[1]))) continue
    steps.set(s[1], [d, i])
  }
  // the counter's step: the test's own, or the body's
  let s
  if (K[0] === 'local.tee') {
    s = stepOf(K[2], k)
    if (s == null || body.some(o => writes(o, k))) return null
  } else {
    if (!steps.has(k)) return null
    s = steps.get(k)[0]
  }
  if (!(s > 0) || (ROUND - 1) * s > 0x3fffffff) return null
  // a trip's statements but its steps, and its accesses off pointers
  const stride = new Map(), work = body.filter((st, i) => !(steps.has(st[1]) && steps.get(st[1])[1] === i))
  for (const [name, [d]] of steps) stride.set(name, d)
  if (K[0] === 'local.tee') stride.set(k, s)
  const { at, inits, bumps } = pointersOf(work, stride, outside, pointer)
  const copies = []
  for (let j = 0; j < ROUND; j++) {
    const ahead = new Map()
    for (const [name, d] of stride) ahead.set(name, j * d)
    for (const st of work) copies.push(copyOf(st, ahead, j, taken, at))
  }
  const stepped = [...steps].map(([name, [d]]) => ['local.set', name, ['i32.add', ['local.get', name], ['i32.const', ROUND * d]]])
  const next = K[0] === 'local.tee' ? ['local.tee', k, ['i32.add', ['local.get', k], ['i32.const', ROUND * s]]] : ['local.get', k]
  const bound = () => isArr(E) ? [...E] : E
  // the rounds' limit: a literal where the bound is one (the round loop then counts to a literal, as the loop
  // written did, for whoever bounds a function's work by its loops), a local set where they are entered
  const lit = i32(E), skipped = (ROUND - 1) * s
  const limit = () => lit != null ? ['i32.const', (lit - skipped) | 0] : ['local.get', lim]
  return [['block', done,
    // (below the bound, the difference is the trips left: read signed, so one past the word's half reads as none)
    ['if', ['i32.and', [rel, ['local.get', k], bound()], ['i32.gt_s', ['i32.sub', bound(), ['local.get', k]], ['i32.const', skipped]]],
      ['then',
        ...(lit != null ? [] : [['local.set', lim, ['i32.sub', bound(), ['i32.const', skipped]]]]),
        ...inits,
        ['loop', round, ...copies, ...stepped, ...bumps, ['br_if', round, [rel, next, limit()]]],
        ['br_if', done, [rel.replace('lt', 'ge'), ['local.get', k], bound()]]]],
    loop], lit == null]
}
