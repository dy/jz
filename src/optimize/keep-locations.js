/**
 * A location a loop stores at an address the loop does not change, which no other
 * access of the loop can overlap, lives in a local across the loop: read where the
 * loop opens, written back where it leaves (the default level and the speed tier: over
 * the bench corpus it moves no byte of the default's code and takes 0.2% of its time).
 *
 *   (block $B … (loop $L (br_if $B C)        (block $B … (block $k (br_if $k C)
 *     …(f64.load S)…                    →       (local.set $s (f64.load S))
 *     (f64.store S V)                           (block $b (loop $L (br_if $b C) …(local.get $s)… (local.set $s V) … (br $L)))
 *     … (br $L)))                               (f64.store S (local.get $s))))
 *
 * A filter whose state sits in a typed array or an object's fields carries its
 * recurrence through a store and a load every sample, and V8 forwards no value across
 * a wasm loop's back edge. The plan holds such state where the source names it at
 * literal indices or through one receiver (compile/loop-cells.js, plan/loop-fields.js);
 * this pass holds what is fixed only once the plan has written a loop out and the
 * optimizer has folded its addresses: a cascade's sections over a count its caller
 * passes, a field a specialized copy reads at a constant offset. Measured
 * (bench/_loops/promote.mjs, ns a sample, the state in arrays against in locals):
 * one section 4.03 / 2.52 on a Xeon 8573C, 5.68 / 2.80 on an EPYC 7763, 5.2 / 2.48 on
 * an Apple M4 Max. How many a loop keeps is compile/fp-registers.js's CARRIED_ALL and
 * CARRIED_FIRST, floats and integers counted apart.
 *
 * Exact up to memory after a trap (optimize/rules.js AFTER_TRAP): the local holds what
 * the memory would hold at every point of the loop, and every way out writes it back.
 *  - The loop calls nothing, runs no bulk memory operation, no atomic, no handler and
 *    no throw, and the memory is the module's own (another thread may write a shared
 *    one between two rounds). A trap inside the loop leaves a kept location as the
 *    loop found it or as an earlier exit wrote it back, which jz promises nothing of
 *    (a merged store, a packed pair leave the same).
 *  - A location: one address, a sum of literals, locals and globals the loop does not
 *    write (optimize/address.js `linear`, the memarg's offset in it), read through a
 *    temporary the loop writes once with such a sum ahead of the access (an access's base,
 *    staged: `(local.tee $b (local.get $p))`); accessed at one full width and one type (i32, i64, f32, f64: no
 *    narrow access, no lane); stored at least once; reached by every round before
 *    anything can leave it (the statements up to the first that may branch, of an
 *    `if` its test), so the read ahead reads where the first round would have, and the
 *    write back writes what the memory would hold. A loop that tests its exit first,
 *    the last statement of the block it leaves to (`(block $B … (loop $L (br_if $B C)
 *    …))`, the emitter's form) with C a quiet test, runs the test once more ahead of
 *    it: no round, nothing read or written; a round, its rounds reach the location
 *    past that test. A location only stored is read nowhere ahead.
 *  - No overlap: every other access of the loop is disjoint from it. One sum but its
 *    constant: by the bytes; marks that cannot meet (src/ir/mem-alias.js); two roots
 *    the program proves distinct allocations, each access inside its own (optimize/
 *    address.js `roots`: typed-array parameters every caller passes fresh and module
 *    bindings holding buffers of their own, a root through pure arithmetic and locals
 *    written once), a local the loop steps by a literal read as
 *    the root every other write of it shares (a counter its literal writes start, no
 *    root: a number). Anything else, a moving access on the same root, an access
 *    of no root, keeps the location in memory.
 *  - Every way out writes back: the end of the block the head test leaves to (the
 *    loop's branches to it renamed to a block of the pass's own, whose end the writes
 *    follow), the loop's end where it falls through, and each branch further out and
 *    each `return`, a statement each, before it leaves: at most four. A `br_table` out,
 *    a branch carrying a value, a branch by depth, a return whose value stores decline.
 * Inner loops first: what a kept inner loop reads ahead of it and writes after it are
 * accesses of the loop around it, which may keep them in turn.
 *
 * It runs on each function after the loop passes (the lane lift, the specialized copies,
 * the integer registers) while the emitter's marks and the program's distinct buffers
 * are known; the tail has neither. A helper watr inlines later, a loop the tail writes
 * out (optimize/unroll-trips.js), is not seen.
 *
 * @module optimize/keep-locations
 */
import { findBodyStart, nextLocalId, buildRefcount, carry, cloneIR } from '../ir.js'
import { memop, linear, resolve, accessAt, mayAlias, roots } from './address.js'
import { quiet, scalarOp, LISTS } from './op-sets.js'
import { localGetCounts } from './vectorize/access.js'
import { CARRIED_ALL, CARRIED_FIRST } from '../compile/fp-registers.js'

const isArr = Array.isArray
const FULL = new Set(['i32.load', 'i64.load', 'f32.load', 'f64.load', 'i32.store', 'i64.store', 'f32.store', 'f64.store'])
// what a kept loop may not hold: a call, a handler, a throw
const OPAQUE = new Set(['call', 'call_indirect', 'call_ref', 'return_call', 'return_call_indirect', 'return_call_ref',
  'try', 'try_table', 'catch', 'catch_all', 'catch_ref', 'catch_all_ref', 'delegate', 'throw', 'throw_ref', 'rethrow'])
const BRANCHES = new Set(['br', 'br_if', 'br_table', 'return', 'unreachable'])
const LABELLED = new Set(['block', 'loop', 'if', 'try', 'try_table'])
const EXITS = 4
const NUMBER = '#'

const some = (n, f) => isArr(n) && (f(n) || n.some((c, i) => i > 0 && some(c, f)))
const label = (n) => typeof n[1] === 'string' && n[1][0] === '$' ? n[1] : null
const typed = (n) => n.some((c, i) => i > 0 && isArr(c) && (c[0] === 'result' || c[0] === 'param' || c[0] === 'type'))
const writesMemory = (n) => some(n, m => typeof m[0] === 'string' && (m[0].includes('.store') || m[0].startsWith('memory.') || m[0].includes('.atomic')))
const isWrite = (n) => (n[0] === 'local.set' || n[0] === 'local.tee') && typeof n[1] === 'string'

/** Keep the fixed locations of every loop of `fn` in locals: `freshTypedGlobals` the module
 *  bindings that hold typed arrays of their own, `shared` whether other threads write the memory.
 *  Answers the locals of doubles every round of their loop writes before it can leave, each to the value it is
 *  read as ahead of the loop, which nothing past the loop reads; null for none. */
export function keepLocations(fn, { freshTypedGlobals = null, shared = false } = {}) {
  if (shared || !isArr(fn) || fn[0] !== 'func' || !some(fn, n => n[0] === 'loop')) return
  const bodyStart = findBodyStart(fn)
  const { distinct, rootOf: rootIn } = roots(fn, freshTypedGlobals)
  const decls = []
  let id = nextLocalId(fn, 'kp'), blocks = 0
  const types = new Map()
  for (let i = 2; i < bodyStart; i++) if (isArr(fn[i]) && (fn[i][0] === 'local' || fn[i][0] === 'param') && typeof fn[i][1] === 'string') types.set(fn[i][1], fn[i][2])
  const ctx = {
    fn, distinct, types, rootOf: rootIn, refs: buildRefcount(fn), stepped: new Map(), passed: new Map(),
    fresh: (t) => { const name = `$__kp${id++}`; decls.push(['local', name, t]); return name },
    label: () => `$__kpb${blocks++}`,
  }
  const walk = (n) => {
    for (let i = 1; i < n.length; i++) {
      const c = n[i]
      if (!isArr(c)) continue
      walk(c)
      if (c[0] === 'loop' && LISTS.has(n[0])) i += keepLoop(c, n, i, ctx)
    }
  }
  walk(fn)
  if (decls.length) fn.splice(bodyStart, 0, ...decls)
  return ctx.passed.size ? ctx.passed : null
}

/** Keep the locations of `loop`, child `at` of the statement list `list`: the statements the
 *  rewrite added to `list` past `at`. */
function keepLoop(loop, list, at, ctx) {
  const L = label(loop)
  if (!L || typed(loop)) return 0
  if (some(loop, n => typeof n[0] === 'string' && (OPAQUE.has(n[0]) || n[0].startsWith('memory.') || n[0].includes('.atomic')))) return 0
  // the labels inside, the locals and globals the loop writes; a branch by depth declines
  const inner = new Set(), written = new Map(), set = new Set()
  let byDepth = false
  some(loop, n => {
    if (LABELLED.has(n[0]) && label(n)) inner.add(n[1])
    if (isWrite(n)) written.set(n[1], (written.get(n[1]) ?? 0) + 1)
    if (n[0] === 'global.set') set.add(n[1])
    if ((n[0] === 'br' || n[0] === 'br_if' || n[0] === 'br_table') && n.some((c, i) => i > 0 && !isArr(c) && !(typeof c === 'string' && c[0] === '$'))) byDepth = true
    return false
  })
  if (byDepth) return 0
  // (`held`: a local the loop writes once, with a sum fixed over the loop → that sum, where the write has run)
  const held = new Map()
  const look = (n) => n[0] !== 'local.get' ? (set.has(n[1]) ? null : undefined) : held.has(n[1]) ? { e: held.get(n[1]), look } : written.has(n[1]) ? null : undefined
  // the head test, the loop the last statement of the block it leaves to (no label inside shadows it)
  const B = list[0] === 'block' && at === list.length - 1 && !typed(list) ? label(list) : null
  const head = loop[2]
  const guard = B && !inner.has(B) && isArr(head) && head[0] === 'br_if' && head[1] === B && head.length === 3 && quiet(head[2]) ? head[2] : null
  // the accesses every round makes before anything can leave it: the statements up to the first
  // that may branch, of an `if` its test, of a loop nothing
  const every = new Set()
  const always = (e) => {
    if (!isArr(e)) return
    if (memop(e)) every.add(e)
    if (e[0] === 'loop') return
    if (e[0] === 'if') { let t = label(e) ? 2 : 1; while (isArr(e[t]) && (e[t][0] === 'result' || e[t][0] === 'type' || e[t][0] === 'param')) t++; always(e[t]); return }
    for (let k = 1; k < e.length; k++) always(e[k])
  }
  for (let k = guard ? 3 : 2; k < loop.length && !some(loop[k], m => BRANCHES.has(m[0])); k++) always(loop[k])
  if (!every.size) return 0
  // every access, in the order the body reaches it
  // (an address is fixed where it reads nothing the loop writes but what `held` answers: `linear` answers
  // a sum for a number of unknown operands too, a truncation of the counter an atom of its own)
  const still = (e) => !isArr(e) ? typeof e === 'number' || typeof e === 'string'
    : e[0] === 'local.get' ? held.has(e[1]) || !written.has(e[1])
      : e[0] === 'global.get' ? !set.has(e[1])
        : e[0] === 'local.tee' ? held.has(e[1])
          : scalarOp(e[0], false) && e.every((x, i) => i === 0 || still(x))
  const sites = [], order = []
  const site = (n, m) => {
    const lin = still(m.addr) ? linear(m.addr, look) : null, staged = lin && some(m.addr, x => x[0] === 'local.tee' || x[0] === 'local.get' && held.has(x[1]))
    sites.push({ node: n, m, acc: accessAt(m, lin, n.mem), fixed: !!lin, at: staged ? resolve(m.addr, look) : m.addr, root: undefined })
  }
  const visit = (n) => {
    if (!isArr(n)) return
    // (what an arm, a round of an inner loop or a block a branch leaves wrote holds inside it alone)
    const scope = n[0] === 'then' || n[0] === 'else' || LABELLED.has(n[0]) && label(n) ? order.length : -1
    // (a store's address is what it is before the store's value is evaluated, whatever that writes)
    const m = memop(n)
    for (let k = 1; k < n.length; k++) { visit(n[k]); if (m && k === m.ai) site(n, m) }
    if (isWrite(n) && written.get(n[1]) === 1 && ctx.types.get(n[1]) === 'i32' && still(n[2])) { held.set(n[1], n[2]); order.push(n[1]) }
    if (scope >= 0) while (order.length > scope) held.delete(order.pop())
  }
  for (let k = 2; k < loop.length; k++) visit(loop[k])
  // the locations: fixed full-width accesses of one sum, of one type
  const slots = new Map()
  for (const s of sites) {
    if (!s.fixed || !FULL.has(s.m.op)) continue
    const k = s.acc.key + '@' + s.acc.at
    if (!slots.has(k)) slots.set(k, { type: s.m.op.slice(0, 3), sites: [], store: false, load: false, every: false, ok: true })
    const g = slots.get(k)
    // (one type; an access of a shape the rewrite cannot take, or shared with code outside the loop, keeps it in memory)
    if (g.type !== s.m.op.slice(0, 3) || s.node.length !== s.m.ai + (s.m.store ? 2 : 1) || (ctx.refs.get(s.node) ?? 0) > 1 || !s.at) g.ok = false
    g.sites.push(s)
    if (s.m.store) g.store = true; else g.load = true
    if (every.has(s.node)) g.every = true
  }
  const kept = []
  // (the accesses of a location are of the same bytes: what tells one of them apart, a mark the others lost, tells all)
  for (const g of slots.values())
    if (g.ok && g.store && g.every && sites.every(o => g.sites.includes(o) || g.sites.some(s => apart(s, o, loop, ctx)))) kept.push(g)
  if (!kept.length) return 0
  // What the loop carries already counts against the same registers: a local it writes whose
  // first access a round is a read (state the source or the plan holds in locals: loop-cells.js
  // keeps twelve of a cascade's cells, and twelve more kept here ran six sections written out
  // 1.08 times their time on an EPYC 7763, as all twenty-four in locals do).
  const carried = { f: 0, i: 0 }, met = new Set()
  const first = (n) => {
    if (!isArr(n)) return
    if (isWrite(n)) { for (let k = 2; k < n.length; k++) first(n[k]); met.add(n[1]); return }
    if (n[0] === 'local.get' && written.has(n[1]) && !met.has(n[1])) { met.add(n[1]); const t = ctx.types.get(n[1]); if (t) carried[t[0]]++ }
    for (let k = 1; k < n.length; k++) first(n[k])
  }
  first(loop)
  const chosen = []
  for (const float of [true, false]) {
    const same = kept.filter(g => (g.type[0] === 'f') === float), has = carried[float ? 'f' : 'i']
    const taken = same.length + has > CARRIED_ALL ? same.slice(0, Math.max(0, CARRIED_FIRST - has)) : same
    for (const g of taken) chosen.push(g)
  }
  if (!chosen.length) return 0
  // the ways out: each branch further out and each return, a statement each
  const exits = []
  let bad = false
  const scan = (n, parent) => {
    if (bad || !isArr(n)) return
    const op = n[0]
    if (op === 'br' || op === 'br_if' || op === 'br_table' || op === 'return') {
      const out = op === 'return' || n.some((c, k) => k > 0 && typeof c === 'string' && !inner.has(c) && !(guard && c === B))
      if (out) {
        if (op === 'br_table' || !LISTS.has(parent[0]) || op === 'br' && n.length !== 2 || op === 'br_if' && n.length !== 3 ||
          op === 'return' && n.length > 1 && writesMemory(n[1])) bad = true
        else exits.push({ n, parent })
      }
    }
    for (let k = 1; k < n.length; k++) scan(n[k], n)
  }
  for (let k = 2; k < loop.length; k++) scan(loop[k], loop)
  const last = loop[loop.length - 1]
  const falls = !(isArr(last) && last[0] === 'br' && last[1] === L && last.length === 2)
  if (bad || exits.length + (guard || falls ? 1 : 0) > EXITS) return 0
  // the rewrite: each access of a kept location a read or a write of its local (the test ahead of
  // the loop copied first: it reads the memory a kept location of the head test holds there)
  const test = guard && cloneIR(guard)
  ctx.read ??= localGetCounts(ctx.fn)
  const reads = [], backs = []
  for (const g of chosen) {
    // (the read and the writes carry the mark of a site that has one: what they replace)
    const rep = g.sites.find(x => x.node.mem != null) ?? g.sites[0]
    const local = ctx.fresh(g.type), n = rep.node, addr = rep.at
    const memarg = n.slice(1, rep.m.ai)
    if (g.load) {
      const ahead = carry(n, [g.type + '.load', ...memarg, cloneIR(addr)])
      reads.push(['local.set', local, ahead])
      if (g.type === 'f64' && g.sites.some(s => s.m.store && every.has(s.node))) ctx.passed.set(local, ahead)
    }
    backs.push(carry(n, [g.type + '.store', ...memarg, cloneIR(addr), ['local.get', local]]))
    for (const s of g.sites) {
      const x = s.node, v = s.m.store ? x[s.m.ai + 1] : null, base = stagedBy(s.m.addr, ctx)
      const access = v ? ['local.set', local, v] : ['local.get', local]
      x.length = 0
      if (base.length) x.push('block', ...(v ? [] : [['result', g.type]]), ...base, access); else x.push(...access)
    }
  }
  const back = () => backs.map(cloneIR)
  for (const { n, parent } of exits) {
    if (n[0] === 'br_if') { const to = n[1], c = n[2]; n.length = 0; n.push('if', c, ['then', ...back(), ['br', to]]); continue }
    parent.splice(parent.indexOf(n), 0, ...back())
  }
  if (guard) {
    // (the loop's branches to B now end at a block of the pass's own, the writes past it)
    const b = ctx.label(), k = ctx.label()
    some(loop, n => { if (n[0] === 'br' || n[0] === 'br_if' || n[0] === 'br_table') for (let i = 1; i < n.length; i++) if (n[i] === B) n[i] = b; return false })
    list[at] = ['block', k, ['br_if', k, test], ...reads, ['block', b, loop], ...back()]
    return 0
  }
  const after = falls ? back() : []
  list.splice(at + 1, 0, ...after)
  list.splice(at, 0, ...reads)
  return reads.length + after.length
}

/** Whether access `s` of a kept location and access `o` of the loop touch no byte in common. */
function apart(s, o, loop, ctx) {
  if (!mayAlias(s.acc, o.acc)) return true
  // (one sum: mayAlias had the bytes)
  if (o.fixed && s.acc.key != null && s.acc.key === o.acc.key) return false
  const rs = rootOf(s, loop, ctx), ro = rootOf(o, loop, ctx)
  const own = (r) => r != null && !!ctx.distinct?.has(r)
  return own(rs) && own(ro) && rs !== ro
}

// The temporaries address `e` stages that something reads, as the writes that leave them set
// where the access goes. (`ctx.read`: a local's reads in the function before its first loop was
// rewritten, all the rewrites ever read: a copy of an address reads what the address read.)
function stagedBy(e, ctx) {
  const out = []
  some(e, n => { if (n[0] === 'local.tee' && ctx.read.get(n[1])) out.push(['local.set', n[1], n[2]]); return false })
  return out.reverse()
}

// The root of a site's address (optimize/address.js roots), a pointer the loop steps by a literal
// read as the root its other writes share.
function rootOf(s, loop, ctx) {
  if (s.root === undefined) s.root = rootOfExpr(s.m.addr, loop, ctx, new Set())
  return s.root
}
const rootOfExpr = (e, loop, ctx, open) => {
  let none = false
  const expand = (n) => {
    if (!isArr(n) || none) return n
    if (n[0] === 'local.get' && typeof n[1] === 'string') {
      const r = steppedRoot(n[1], loop, ctx, open)
      if (r === undefined) return n
      if (r === null) { none = true; return n }
      return r === NUMBER ? ['i32.const', 0] : r.startsWith('global ') ? ['global.get', r.slice(7)] : ['local.get', r]
    }
    return n.map(expand)
  }
  const x = expand(e)
  return none ? null : ctx.rootOf(x)
}

// Of a local every write of which inside `loop` steps it by a literal, the root its writes but the
// steps (a copy of the loop elsewhere steps it too) share: it holds that root and literals added,
// one allocation; NUMBER where each of them writes a literal (a counter). Undefined where the loop
// does not step it so, or nothing else writes it (a parameter, its own root); null where those
// writes name no one root, or read it back (`open`: the locals whose writes are being read).
function steppedRoot(name, loop, ctx, open) {
  let per = ctx.stepped.get(loop)
  if (!per) ctx.stepped.set(loop, per = new Map())
  if (per.has(name)) return per.get(name)
  if (open.has(name)) return null
  let mine = 0, steps = true
  some(loop, n => { if (isWrite(n) && n[1] === name) { mine++; if (!stepBy(n, name)) steps = false } return false })
  let root
  if (mine && steps) {
    open.add(name)
    some(ctx.fn, n => {
      if (!isWrite(n) || n[1] !== name || stepBy(n, name) || root === null) return false
      const r = isArr(n[2]) && n[2][0] === 'i32.const' ? NUMBER : rootOfExpr(n[2], loop, ctx, open)
      root = r != null && (root === undefined || root === r) ? r : null
      return false
    })
    open.delete(name)
  }
  per.set(name, root)
  return root
}
// `(local.set $x (i32.add (local.get $x) (i32.const k)))`, the sum either way round, or its difference
const stepBy = (w, name) => {
  const v = w[2]
  if (!isArr(v) || (v[0] !== 'i32.add' && v[0] !== 'i32.sub') || v.length !== 3) return false
  const self = (x) => isArr(x) && x[0] === 'local.get' && x[1] === name
  const lit = (x) => isArr(x) && x[0] === 'i32.const'
  return self(v[1]) && lit(v[2]) || v[0] === 'i32.add' && lit(v[1]) && self(v[2])
}
