/**
 * One numbering of a function's values: an expression that computes again what an earlier
 * one computed reads the earlier's local.
 *
 * A value is named by what it is: a tag of a box (`$__ptr_type X`), a typed subscript's
 * address (`base + idx << k`, as one sum: optimize/address.js), a copy of a local as the local
 * it copies. The walk goes in the order the code runs and keeps, for each name, the run of
 * sites since the value was last made: a write of a local the value reads ends it. What holds
 * past a join is what holds on each way into it: both arms of an `if` (an arm that never
 * completes adds nothing), a block's end and every branch to it, nothing at a loop's head or
 * past it, nothing past a handler. A node several parents hold runs at each: none is a site.
 *
 * Memory is a value too (the walk's memory, below): the bytes a store writes or a load reads
 * hold that value until a write that may reach them. A later load of them reads the value a
 * store wrote (STORED), or is a site of the first load's run (LOAD_AT); a store overwritten on
 * every way from it before any read that may reach it goes. Past an `if` the bytes hold what
 * they hold on both ways, and where each arm last stored them with a local or a literal, the
 * one value a local each arm sets beside its store holds, made where a load first reads it. A
 * store pending on one way stays pending past the join; one both arms overwrote stays
 * overwritten. A loop's head, reached from before the loop and from the end of every round,
 * keeps the bytes no write of the loop may reach, wherever in the round the write stands (its
 * stores by `mayAlias`, its calls by the module's effects): a load in the loop of bytes read or
 * stored before it reads that value, as CONSTANT keeps what holds of a local the loop never
 * writes. A store pending as the loop starts or as a round ends is read: the next round may.
 *
 * What one arm alone leaves holds past the join under that arm's guard (CHECKED): the walk
 * numbers every pure expression by its op and its operands' numbers, so a later `if` whose test
 * computes the same value is known to run its then arm only where the earlier one ran, and a
 * load there reads what the earlier arm stored or loaded (the guard facts, below). What a test
 * passed says of its operands' numbers holds wherever the test dominates and settles the tests
 * after it (SETTLED: optimize/settled-tests.js).
 *
 * Whether to keep a value in a local is apart from whether two are one: a run of two sites or
 * more holds it in a local the first site tees (a lone site is pure cost); a load is read from
 * the local only by sites at the first's depth or above it (a load in an arm the first is
 * outside of runs only on that way, and a local read there would become a select); a load's
 * address that steps further than the bytes it reads each round of its loop, a field of a
 * record, is held by no local, nor a part of it: the lane lift gathers the load, each lane its
 * own address (vectorize/superword.js), and a local holds one lane's.
 *
 * A local holds a value too: a copy of another local is named as that local, and a constant
 * written to a local is the constant at each read the write reaches as the walk goes (CONSTANT).
 * What holds past a join, a loop's head and a handler is as for runs, but that a loop keeps what
 * holds of every local it never writes, and what holds at its end holds past it: a branch out of
 * the loop goes to a block's end, which keeps nothing a branch reaches.
 *
 * The uses, each a kind of value asked by a step of the table where its pass stood: TAG
 * (`hoistPtrType`), OFFSET (`hoistPtrOffset`), SUBSCRIPT (`hoistAddrBase`), STORED
 * (`forwardStores`), LOAD_AT (`reuseLoads`), CONSTANT (`propagateConstants`), SETTLED
 * (`settledTests`), and in one walk after watr CHECKED and SETTLED (`forwardChecked`)
 * (optimize/pass-table.js; no record keyed by a step's name, its header says why).
 *
 * @module optimize/numbering
 */
import { findBodyStart, nextLocalId, buildRefcount, leavesTo, leftLabels, localsWritten, carry, cloneIR } from '../ir.js'
import { NO_MODULE } from './effects.js'
import { constText, walkAst } from '../ast.js'
import { HEADER_STORE_FREE, addressOf, evaluated, keyOf, linear, memop, mayAlias, wordOf, wordsOf } from './address.js'
import { COMPARES, facts as factsOf } from './settled-tests.js'
import { accessOf, localGetCounts } from './vectorize/access.js'
import { normalizeTransparentBlocks } from './vectorize/scaffold.js'

const isArr = Array.isArray
const get = (n) => isArr(n) && n[0] === 'local.get' && typeof n[1] === 'string'
const STORE = /^(i32|i64|f32|f64|v128)\.store(8|16|32)?$/
// what may move a block: a store of a header word (a payload store never writes one), a bulk
// memory operation, an indirect or tail call
const MOVES = /^(?:[if](?:32|64)\.(?:store|atomic)|v128\.store|memory\.(?:grow|copy|fill|init)|call_indirect|call_ref|return_call)/
const LEAVE = new Set(['unreachable', 'return', 'return_call', 'return_call_indirect', 'return_call_ref', 'throw', 'rethrow'])
// (a block a branch or a handler's catch clause inside leaves, src/ir/control.js, completes)
const never = (n) => isArr(n) && (LEAVE.has(n[0]) || n[0] === 'drop' && n.length === 2 && never(n[1]) ||
  n[0] === 'block' && never(n[n.length - 1]) && !leftLabels(n).size)
// (a block or an if a branch or a catch clause inside goes to the end of: what holds there may come from before a run's first site)
const leftTo = (n) => typeof n[1] === 'string' && leavesTo(n, n[1])
// (the locals a pure i32 subscript reads, or null where one of its leaves is no local, constant or register op)
const SUBSCRIPT_OPS = new Set(['i32.add', 'i32.sub', 'i32.mul', 'i32.shl', 'i32.shr_s', 'i32.shr_u', 'i32.and', 'i32.or', 'i32.xor', 'i32.wrap_i64'])
const subscriptDeps = (n, deps) => {
  if (!isArr(n)) return null
  if (get(n)) { deps.add(n[1]); return deps }
  if (n[0] === 'i32.const' && typeof n[1] === 'number') return deps
  if (!SUBSCRIPT_OPS.has(n[0])) return null
  for (let i = 1; i < n.length; i++) if (!subscriptDeps(n[i], deps)) return null
  return deps
}

// (a typed subscript's address, `base + idx << k`, of locals and constants: a constant index leaves the memarg its sum;
// `steps(atom)`, whether the innermost loop around it writes the atom's local)
const subscriptSite = (n, root, consts, parent, steps) => {
  if (n[0] !== 'i32.add' || n.length !== 3) return null
  const [a, b] = get(n[1]) ? [n[1], n[2]] : get(n[2]) ? [n[2], n[1]] : [null, null]
  if (!a || !(get(b) || isArr(b) && b[0] === 'i32.shl' && b.length === 3 && isArr(b[2]) && b[2][0] === 'i32.const' && typeof b[2][1] === 'number')) return null
  const deps = subscriptDeps(get(b) ? b : b[1], new Set([a[1]]))
  if (!deps || [...deps].every(d => d === a[1] || consts.has(d))) return null
  // (a sum nested deeper than the reader follows is no one value: no site)
  const lin = linear(n, look(root)), m = memop(parent)
  if (!lin) return null
  if (m?.addr === n && !m.store && [...lin.terms].some(([k, t]) => Math.abs(t.scale) > m.bytes && steps(k))) return GATHERED
  return { key: keyOf(lin), deps: [...deps].map(root) }
}
const GATHERED = { gathered: true }
// The kinds of value, as the uses ask: `site(node, root)` names a node { key, deps, load? } or null.
// the tag bits of a box, which never change for a given box, named by the local that holds the box
// and not the one it copies: a tag shared through a copy took three.js's animation case a tenth
// slower, in its microtask drain, the one change there a copy watr then dropped
export const TAG = { prefix: 'pt', type: () => 'i32', site: (n) => boxCall(n, '$__ptr_type', own) }
const own = (name) => name
// an array's live storage through its forward word, which moves where a block may (`MOVES`, a call `fx.header`)
export const OFFSET = { prefix: 'po', type: () => 'i32', site: (n, root) => { const s = boxCall(n, '$__ptr_offset', root); if (s) s.moves = true; return s } }
export const SUBSCRIPT = { prefix: 'ab', type: () => 'i32', consts: true, site: subscriptSite }
// the bytes a load read, while nothing may have written them since: a slot of the walk's memory (below)
export const LOAD_AT = { prefix: 'rl', type: (n) => n[0].slice(0, 3), site: () => null, loads: true }
// a read of a local where the walk knows the constant it holds: the constant, for the folds after it.
// The emitter's value of an assignment and forwardStores leave one in a temporary (`te[3] = 0`
// stored, then read back); watr propagates a constant no wider than the read, and from a write at
// the head of a statement, not one inside a store (its forwardPropagate), so the temporary stayed.
// Read as constants, watr drops the temporaries and their writes: the bench's speed builds 0.5%
// smaller, its size builds 0.3%. V8 reads a constant through a local already where the write
// reaches the read on every way, as in threescene's hot loop: no time moved there.
export const CONSTANT = { site: () => null, reads: true }
// what a store left in the bytes it wrote: a later load of them reads the value, and a store
// overwritten unread goes (`forwardStores`; the walk's memory, below). A kernel that chains
// calls through an out-parameter (`quat.multiply(out, a, b); quat.normalize(out, out)`) stores
// every result and reloads it a few statements on; a JIT keeps those values in registers.
export const STORED = { site: () => null, stores: true }
// what a guarded arm left in the bytes it read or wrote: a load in an arm of the same guard, later, reads
// the value (the walk's guard facts, below). After watr, where a checked read is an `if` of its bound test
// (before it, a `select` of a clamped index): `grid[i] += k; if (grid[i] >= 4)` loads `grid[i]` once.
export const CHECKED = { site: () => null, numbers: true, guards: true }
// what a test passed says of a later one (optimize/settled-tests.js): an `if` a dominating test settled is the arm it
// takes, a comparison its 0 or 1, a word whose bits are known the word. The receiver guards of one binding are the shape
// (`doc.length`, then `doc[k]` twice: three tests for undefined), a callee spliced under its caller's test of a value
// (`k ? …` around `k === 0 ? 0 : …`), a box's tag asked again by each access of one object.
export const SETTLED = { site: () => null, numbers: true, settles: true }
// both, in one walk after watr: its inliner brings a callee's tests of a value under its caller's
export const SETTLED_CHECKED = { site: () => null, numbers: true, guards: true, settles: true }
const CONST = new Set(['i32.const', 'i64.const', 'f32.const', 'f64.const'])
const isConst = (n) => isArr(n) && n.length === 2 && CONST.has(n[0])
// (one constant at two writes: -0 is not 0, and a NaN, whose payload `===` does not see, is none)
const sameConst = (a, b) => a === b || a[0] === b[0] && a[1] === b[1] && Object.is(a[1], b[1])
// (a call of a helper on a box a local holds: named by the local, a copy as the local it copies)
const boxCall = (n, callee, root) => {
  if (n[0] !== 'call' || n[1] !== callee || n.length !== 3) return null
  const a = n[2], x = isArr(a) && a[0] === 'i64.reinterpret_f64' && a.length === 2 ? a[1] : a
  return get(x) ? { key: root(x[1]), deps: [root(x[1])] } : null
}
const look = (root) => (x) => x[0] === 'local.get' && root(x[1]) !== x[1] ? 'l:' + root(x[1]) : undefined

/** Number `fn`'s values of `kind` (TAG, OFFSET, SUBSCRIPT, LOAD_AT) and read each run of two sites or more from one local,
 *  or (CONSTANT) read each local where it holds a constant as the constant, or (STORED) forward what stores left, or
 *  (CHECKED) what guarded arms left, or (SETTLED) take each settled test's way; `fx` the module's effects. */
export function numberValues(fn, kind, fx = NO_MODULE) {
  if (!isArr(fn) || fn[0] !== 'func') return false
  const bodyStart = findBodyStart(fn)
  if (bodyStart < 0) return false
  // state: open runs by key, copies (a local → the local it holds the value of) and, asked, constants
  // (a local → the constant it holds)
  let open = new Map(), alias = new Map(), held = kind.reads ? new Map() : null
  const root = (name) => alias.get(name) ?? name
  const runs = new Map()   // key → its runs: [{ sites, deps, moves }] (LOAD_AT's the walk's memory keeps)
  // (STORED's memory normalizes the body first: the counts below are of what the walk sees)
  const mem = kind.stores || kind.loads || kind.numbers ? memory(fn, bodyStart, fx, root, kind, kind.loads ? runs : null) : null
  const facts = mem?.facts ?? null
  const refs = buildRefcount(fn)
  const consts = kind.consts ? constLocals(fn, bodyStart) : null
  let shared = 0, did = false
  // a node's place takes `to`
  const swap = (parent, idx, to) => { parent[idx] = to; did = true }
  // the loops the walk is in, each with the locals it writes once asked; a nest's are kept, so a nest inside one asked
  // is walked once (a local a join sets behind the walk, STORED's, is one no read before the set names)
  const loops = [], memo = new WeakMap(), writes = (n) => memo.get(n) ?? memo.set(n, localsWritten(n, new Set(), memo)).get(n)
  const steps = (atom) => { const l = loops[loops.length - 1]; return !!l && atom.startsWith('l:') && (l.writes ??= writes(l.node)).has(atom.slice(2)) }
  const meet = (a, b, same) => { if (!a || !b) return new Map(a ?? b ?? []); const m = new Map(); for (const [k, v] of a) { const w = b.get(k); if (w !== undefined && (same ? same(v, w) : w === v)) m.set(k, v) } return m }
  const clear = () => { open = new Map(); alias = new Map(); if (held) held = new Map() }
  const wrote = (name) => {
    for (const [k, r] of [...open]) if (r.deps.includes(name)) open.delete(k)
    for (const [a, r] of [...alias]) if (a === name || r === name) alias.delete(a)
    held?.delete(name)
  }
  const walk = (n, parent, idx) => {
    if (!isArr(n)) return
    if (refs.get(n) > 1) { shared++; visit(n, parent, idx); shared-- }
    else visit(n, parent, idx)
  }
  const visit = (n, parent, idx) => {
    const op = n[0]
    // (a node several parents hold is one node at each: its read stays a read)
    if (held && op === 'local.get') {
      const c = !shared && held.get(n[1])
      if (c) { parent[idx] = [c[0], c[1]]; did = true }
      return
    }
    const s = !shared && kind.site(n, root, consts, parent, steps)
    // (a value no local holds: neither it nor a part of it is a site)
    if (s === GATHERED) return
    // (a tag's or an address's operands are reads, no site in them)
    if (s) {
      const r = open.get(s.key)
      if (r) { r.sites.push({ parent, idx }); return }
      const run = { sites: [{ parent, idx, node: n }], deps: s.deps, moves: s.moves }
      open.set(s.key, run)
      if (!runs.has(s.key)) runs.set(s.key, [])
      runs.get(s.key).push(run)
      return
    }
    if (op === 'if') {
      let i = 1
      while (i < n.length && (!isArr(n[i]) || n[i][0] === 'result' || n[i][0] === 'param' || n[i][0] === 'type')) i++
      const ci = i
      for (; i < n.length && !(isArr(n[i]) && (n[i][0] === 'then' || n[i][0] === 'else')); i++) walk(n[i], n, i)
      const before = open, beforeAlias = alias, beforeHeld = held, beforeMem = mem?.save()
      // (CHECKED: the guard's numbers, held in the then arm)
      const guard = mem?.guard(n[ci]) ?? null
      // (SETTLED: what the test's answer says holds in its arm; an arm a settled test never takes is not walked)
      const test = facts ? mem.numberOf(n[ci]) : null, way = facts && typeof n[1] === 'string' ? facts.enter(n[1]) : null, from = facts?.mark(), only = facts && !shared ? facts.truth(test) : null
      const ends = [], told = []
      for (const arm of ['then', 'else']) {
        if (only === (arm === 'else')) { ends.push([null, null, null, null]); told.push(null); continue }
        const a = n.find((c, j) => j > 0 && isArr(c) && c[0] === arm)
        open = new Map(before); alias = new Map(beforeAlias); if (held) held = new Map(beforeHeld)
        mem?.arm(beforeMem)
        const g = arm === 'then' ? guard : null
        if (g) mem.enter(g)
        facts?.note(test, arm === 'then')
        if (a) for (let j = 1; j < a.length; j++) walk(a[j], a, j)
        if (g) mem.leave(g)
        const done = !(a && never(a[a.length - 1]))
        if (g && done) mem.ran(g)
        ends.push(done ? [open, alias, held, mem?.save()] : [null, null, null, null])
        if (facts) { told.push(done ? facts.since(from) : null); facts.undo(from) }
      }
      open = meet(ends[0][0], ends[1][0]); alias = meet(ends[0][1], ends[1][1])
      if (held) held = meet(ends[0][2], ends[1][2], sameConst)
      mem?.meet(ends[0][3], ends[1][3], beforeMem)
      if (guard) mem.promote(guard)
      facts?.join(told[0], told[1])
      if (way) facts.end(way, !!(told[0] || told[1]))
      if (leftTo(n)) { clear(); mem?.clear(writes(n)) }
      else if (only == null) mem?.choice(n, ci)
      if (only != null) swap(parent, idx, mem.took(n, ci, only))
      return
    }
    if (op === 'block') {
      // (CHECKED: a labeled block's start, what its end keeps where no way through it wrote memory)
      const b = mem?.open(n), way = facts && typeof n[1] === 'string' ? facts.enter(n[1]) : null
      for (let i = 1; i < n.length; i++) walk(n[i], n, i)
      if (way) facts.end(way, !never(n[n.length - 1]))
      // (a branch to the block's end may come from before a run's first site)
      if (leftTo(n)) { clear(); mem?.clear(writes(n), b) }
      else if (b) mem.shut(b)
      return
    }
    if (op === 'loop' || op === 'try' || op === 'try_table' || typeof op === 'string' && op.startsWith('catch') || op === 'delegate') {
      const loop = op === 'loop' ? { node: n, writes: held || mem ? writes(n) : null } : null
      const kept = loop && held ? [...held].filter(e => !loop.writes.has(e[0])) : null
      const changed = mem && (loop ? loop.writes : writes(n))
      clear()
      if (loop) mem?.head(n, changed); else mem?.clear(changed)
      if (kept) held = new Map(kept)
      if (loop) loops.push(loop)
      // (what a round's tests say holds to its end and past it, the loop left there alone; a handler is reached from anywhere)
      const from = loop ? null : facts?.mark()
      if (facts && op === 'try_table') for (const c of n) if (isArr(c) && String(c[0]).startsWith('catch')) facts.leave(c[c.length - 1])
      for (let i = 1; i < n.length; i++) { walk(n[i], n, i); if (from != null) facts.undo(from) }
      if (loop) loops.pop()
      const end = held
      clear(); mem?.clear(changed)
      if (loop && end) held = end
      return
    }
    // (a store's address is read as it stands ahead of the value, which may write what the address read)
    const at = mem && typeof op === 'string' && memOp(op) === 'store' ? memop(n).ai : 0
    let acc = null
    for (let i = 1; i < n.length; i++) { walk(n[i], n, i); if (i === at) acc = mem.at(n) }
    if ((op === 'local.set' || op === 'local.tee') && typeof n[1] === 'string') {
      wrote(n[1])
      const v = n[2]
      if (n.length === 3 && get(v) && root(v[1]) !== n[1]) alias.set(n[1], root(v[1]))
      if (held && n.length === 3 && isConst(v)) held.set(n[1], v)
      mem?.wrote(n, shared)
      return
    }
    if (typeof op !== 'string') return
    if (mem) { const to = mem.op(n, parent, idx, shared, acc); if (to) swap(parent, idx, to); return }
    if (op === 'call' ? fx.header(n[1]) : MOVES.test(op) && !HEADER_STORE_FREE.has(op)) for (const [k, r] of [...open]) if (r.moves) open.delete(k)
  }
  for (let i = bodyStart; i < fn.length; i++) walk(fn[i], fn, i)
  if (kind.stores || kind.numbers) return mem.end() || did
  if (held) return did
  // the runs of two sites or more, one local a name
  let id = null
  const locals = []
  for (const list of runs.values()) {
    if (!list.some(r => r.sites.length >= 2)) continue
    id ??= nextLocalId(fn, kind.prefix)
    const local = `$__${kind.prefix}${id++}`
    locals.push(['local', local, kind.type(list[0].sites[0].node)])
    for (const r of list) {
      if (r.sites.length < 2) continue
      const [first, ...rest] = r.sites
      first.parent[first.idx] = ['local.tee', local, first.parent[first.idx]]
      for (const s of rest) s.parent[s.idx] = ['local.get', local]
    }
  }
  if (locals.length) fn.splice(bodyStart, 0, ...locals)
  return locals.length > 0
}

// ---- The walk's memory (STORED, LOAD_AT, CHECKED) ----
//
// A local is named by its definition where the walk saw it run: read at an access, it is
// what the definition computes, read as of the definition (optimize/address.js `linear`),
// or, where that is no sum, the version `l:$x@k`, one name a write. A write
// the walk cannot follow (inside a loop, a handler, a block a branch leaves, an arm met with
// another of a different definition) gives each local it may write a version of its own. A
// global is named by its last write before the read (a call that may set one, and each of
// those stops, writes every global): a local a definition copied it into keeps its value.
// A slot is the bytes an address so read names (the sum's terms, the bytes' start) and the load
// that reads them back (`slotOf`): another op, width or sign reads another value.
//
// One table of slots, `known`, what each holds: a store's value (a local or a literal) or the
// local a load of them filled (STORED), or a run of loads (LOAD_AT). A store ends every slot it
// may reach (mayAlias); a local's write, every value that reads it; a call that may write
// memory, a bulk or atomic operation, an indirect or tail call, a lane's store and each stop of
// the walk (a loop's end, a handler, a block a branch reaches: it no longer follows the bytes),
// every slot. A loop's head ends what any of those in the loop would (`reach`: its stores read
// as the head reads them, each local the loop writes a version of its own, so a store at an
// address the round changes may reach any slot but those its kind and marks keep it from); any
// call but a pure one, every run: a block's forward hop reads its word by its shape
// (optimize/forward-hops.js), which a load read from a local would hide (arraydowngrade ran 4.4
// times slower). A load at a local's address (a tee's too) starts a run of its slot, a later one
// at a local no tee writes is a site of it.
//
// STORED's second table, `pending`, holds the f64 stores no load has read since. A store whose
// slot holds a pending one marks that one overwritten; a load that may read a pending store, a
// branch out, a call that may read memory or throw, and the function's end mark it read, as
// does each stop. A store overwritten and never read goes: every way from it meets a store of
// its bytes first, or a trap. A full-width store of another type reads back what it stored and
// would be a slot alike (its type's literal a leaf, its type a join's local); STORED keeps to
// the f64 out-parameters it was made for. A narrow store reads back extended, another value.
//
// CHECKED numbers every pure expression as the walk evaluates it, by its op and its operands'
// numbers (`vns`): a local by its definition (the number of the value the definition stored,
// or its version where that is no pure value), a global by its last write, a load by the slot it
// read (the number of the value a store left there, or one of its own for the first load of the
// bytes, which later loads of them share while the slot holds), a constant by its text, an `if`
// that picks between two pure values by its test and theirs. Two expressions of one number
// compute one value where each runs. Its slots hold that number and the access that put it
// there, a store of its full width or a load. Then the guard facts:
//   - An `if` whose test has a number holds it in its then arm, with its conjuncts' where an
//     `i32.and` joins two (`(a & b) != 0` holds each of a and b too).
//   - What the then arm put in a slot and holds at its end is kept past the `if` under the test's
//     number (`slot|#g`): where the test holds the arm ran. An arm that never completes keeps
//     nothing; a fact an arm's own `if` left is no fact of the arm (it held under that test).
//   - A load in a then arm whose test or a conjunct of it has a fact's number reads that fact's
//     value: the local the store's value or the first load is teed into (`$__fw`). A load whose
//     address writes a local stays a load: the write would go with it.
//   - A fact ends as a slot does: a write that may reach its bytes, each stop. A write of a local
//     the test reads ends it too: a later test reading the local names its new definition, of
//     another number unless it stores the same value.
//   - A store of `base + (i << k)` in a then arm of `i <u (load(base - 8) >> k)` (or a wide index
//     under its word's bound) writes no more than 2^k bytes inside the length the header gives:
//     the header's slot holds, so the test read again has the number it had.
//
const isLeaf = v => isArr(v) && (v[0] === 'local.get' && typeof v[1] === 'string' || v[0] === 'f64.const')
const LOAD = /^(i32|i64|f32|f64)\.load(8_[su]|16_[su]|32_[su])?$/
const slotOf = (a, op) => a.key == null ? null : `${a.key}|${a.at}|${op}`
// (the integer operations whose operands commute)
const SWAPS = new Set(['i32.add', 'i32.mul', 'i32.and', 'i32.or', 'i32.xor', 'i32.eq', 'i32.ne', 'i64.add', 'i64.mul', 'i64.and', 'i64.or', 'i64.xor', 'i64.eq', 'i64.ne'])
for (const t of ['f32', 'f64']) { SWAPS.add(t + '.eq'); SWAPS.add(t + '.ne') }
// (a comparison by the `eq`, `lt` or `le` whose answer gives its own: [that op, its operands turned, its other answer])
const AS = new Map()
for (const t of ['i32', 'i64', 'f32', 'f64']) {
  AS.set(t + '.ne', [t + '.eq', false, true])
  if (t[0] === 'f') { AS.set(t + '.gt', [t + '.lt', true, false]); AS.set(t + '.ge', [t + '.le', true, false]) }
  else for (const s of ['_s', '_u']) { AS.set(t + '.gt' + s, [t + '.lt' + s, true, false]); AS.set(t + '.ge' + s, [t + '.lt' + s, false, true]); AS.set(t + '.le' + s, [t + '.lt' + s, true, true]) }
}
// (a cast and the one that undoes it, bit for bit)
const UNDOES = { 'i64.reinterpret_f64': 'f64.reinterpret_i64', 'f64.reinterpret_i64': 'i64.reinterpret_f64', 'i32.wrap_i64': 'i64.extend_i32_u' }
// (the words a settled bit pattern stands for: a comparison's answer, a masked or a shifted word. No sum: an address of
// a constant base is told from another allocation's by the base it names, optimize/address.js `roots`)
const WORDS = new Set([...COMPARES, ...AS.keys(), 'i64.eqz', 'i32.and', 'i32.or', 'i32.xor', 'i32.shl', 'i32.shr_u', 'i32.shr_s', 'i32.wrap_i64'])
// (an op that may trap where nothing ran before it)
const traps = (op) => op.includes('.div') || op.includes('.rem') || op.includes('.trunc_f')
// (the load a full-width store's bytes read back as)
const FULL = { 'i32.store': 'i32.load', 'i64.store': 'i64.load', 'f32.store': 'f32.load', 'f64.store': 'f64.load' }
// (an op whose value is a function of its operands' alone: a register operation, no access, call or control)
const pure = (op) => op === 'select' || op.includes('.') && !op.startsWith('memory.') && !op.startsWith('table.') && !op.startsWith('local.') && !op.startsWith('global.')
// (a branch out of straight code: what is pending may be read where it goes)
const OUT = new Set(['br', 'br_if', 'br_table', 'return', 'throw', 'throw_ref', 'rethrow'])
// (what may write any memory: every slot is forgotten and every pending store read)
const ANY = new Set(['call_indirect', 'call_ref', 'return_call', 'return_call_indirect', 'return_call_ref', 'memory.copy', 'memory.fill', 'memory.init', 'memory.grow'])
// (what an op is to the walk's memory, by its name, asked once a name)
const MEM_OPS = new Map()
const memOp = (op) => {
  let k = MEM_OPS.get(op)
  if (k === undefined) MEM_OPS.set(op, k = ANY.has(op) || op.includes('.atomic.') ? 'any' : op.includes('.load') ? 'load' : STORE.test(op) ? 'store' :
    op.includes('.store') ? 'lane' : op === 'call' || op === 'global.set' ? op : OUT.has(op) ? 'out' : '')
  return k
}

/** Nothing is left of evaluating `n`: it computes and reads, and the locals it writes are read in it alone (`counts`,
 *  the function's reads of each). Only then does a store no one reads take its address and its value with it. */
const idle = (n, counts, fx) => {
  const wrote = new Set(), reads = new Map()
  let ok = true
  walkAst(n, { enter: x => {
    const op = x[0], k = typeof op === 'string' ? memOp(op) : ''
    if (op === 'local.get') reads.set(x[1], (reads.get(x[1]) ?? 0) + 1)
    else if (op === 'local.tee' || op === 'local.set') wrote.add(x[1])
    else if (op === 'unreachable' || (k === 'call' ? !fx.still(x[1]) || fx.throws(x[1]) : k && k !== 'load')) ok = false
    return ok
  } })
  return ok && [...wrote].every(name => (reads.get(name) ?? 0) === (counts.get(name) ?? 0))
}

/**
 * What `loop` may write, read as the walk reads each op (its `op` and `call`), for the walk's head and for the
 * motion of a load out of the loop (optimize/licm.js): its stores, for a reader to ask `mayAlias` of each as it
 * reads their addresses; whether an op or a call of it may write any memory (`all`: a call that may write and
 * comes back, a bulk, atomic or lane's operation, an indirect or tail call), a header word (`header`: of those, all
 * but a call that writes payloads alone, effects.js `header`) or a global (`globals`). A call that never comes back
 * writes what the round sees only where a handler in the loop catches what it throws (`thrown`, held until the
 * loop's own is known: a nest's call may be caught by a handler around the nest). `cut`: LOAD_AT's stop, any call
 * but a pure one, counts as a write of all memory. A nest's own is found once, kept in `memo`.
 */
const WRITES = () => ({ all: false, header: false, globals: false })
export const loopWrites = (loop, fx, memo = null, cut = false) => {
  let r = memo?.get(loop)
  if (r) return r
  r = { stores: [], all: false, header: false, globals: false, catches: false, thrown: null }
  const scan = (c) => {
    if (!isArr(c)) return
    if (c !== loop && c[0] === 'loop' && memo) {
      const q = loopWrites(c, fx, memo, cut)
      r.all ||= q.all; r.header ||= q.header; r.globals ||= q.globals; r.catches ||= q.catches
      if (q.thrown) { const t = r.thrown ??= WRITES(); t.all ||= q.thrown.all; t.header ||= q.thrown.header; t.globals ||= q.thrown.globals }
      for (const s of q.stores) r.stores.push(s)
      return
    }
    for (let i = 1; i < c.length; i++) scan(c[i])
    const op = c[0], k = typeof op === 'string' ? memOp(op) : ''
    if (k === 'any') { r.all = r.header = true; if (!op.startsWith('memory.')) r.globals = true }
    else if (k === 'lane') r.all = r.header = true
    else if (k === 'store') r.stores.push(c)
    else if (k === 'global.set') r.globals = true
    else if (op === 'try' || op === 'try_table') r.catches = true
    else if (k === 'call') {
      const t = fx.returns(c[1]) ? r : (r.thrown ??= WRITES())
      if (fx.setsAny(c[1])) t.globals = true
      if (fx.writes(c[1])) t.all = true
      if (fx.header(c[1])) t.header = true
      if (cut && fx.kind(c[1]) !== 'pure') r.all = r.header = true
    }
  }
  scan(loop)
  const t = r.catches ? r.thrown : null
  if (t) { r.all ||= t.all; r.header ||= t.header; r.globals ||= t.globals }
  memo?.set(loop, r)
  return r
}

// A table of slots, found by what a write ends. A store ends, of the slots on its own sum,
// those its bytes overlap, found by their offsets; of every other, those mayAlias says it
// may reach, which there goes by the marks and the two accesses' kinds alone (their sums
// differ, so the bytes say nothing): one answer for a kind. A local's write ends the slots
// whose value reads the local. Each walked whole at each store and write, an array of
// 10,000 literals took the square of its elements. A table is copied where an arm first
// changes it (`owner`, the region that may).
const kindOf = (a) => `${a.mem}|${a.header ? 1 : 0}|${a.store ? 1 : 0}|${a.op}`
const NO_SUM = '\0'
const slots = (owner) => ({ m: new Map(), sums: new Map(), kinds: new Map(), reads: new Map(), owner })
const index = (t, slot, e, on) => {
  const a = e.acc, sum = a.key ?? NO_SUM, kind = kindOf(a)
  if (a.key != null) {
    let g = t.sums.get(sum)
    if (!g) t.sums.set(sum, g = { at: new Map(), bytes: 0, odd: new Set() })
    const ats = Number.isInteger(a.at) ? (g.at.get(a.at) ?? (on ? g.at.set(a.at, new Set()).get(a.at) : null)) : g.odd
    if (on) { ats.add(slot); if (a.bytes > g.bytes) g.bytes = a.bytes } else ats?.delete(slot)
  }
  let k = t.kinds.get(kind)
  if (!k) { if (!on) return; t.kinds.set(kind, k = { probe: { ...a, key: null }, sums: new Map() }) }
  let s = k.sums.get(sum)
  // (a sum no slot of the kind is on any more goes: a store walks the kind's sums)
  if (on) { if (!s) k.sums.set(sum, s = new Set()); s.add(slot) } else if (s && s.delete(slot) && !s.size) k.sums.delete(sum)
  const v = e.value
  if (isArr(v) && v[0] === 'local.get') {
    let r = t.reads.get(v[1])
    if (on) { if (!r) t.reads.set(v[1], r = new Set()); r.add(slot) } else if (r && r.delete(slot) && !r.size) t.reads.delete(v[1])
  }
}
const sSet = (t, slot, e) => { const old = t.m.get(slot); if (old) index(t, slot, old, false); t.m.set(slot, e); index(t, slot, e, true) }
const sDel = (t, slot) => { const old = t.m.get(slot); if (!old) return null; index(t, slot, old, false); t.m.delete(slot); return old }
const sCopy = (t, owner) => { const c = slots(owner); for (const [k, e] of t.m) sSet(c, k, e); return c }
// End every slot but `keep` that the access `acc` may reach (mayAlias): the entries ended.
const sForget = (t, acc, keep = null) => {
  const gone = []
  const g = acc.key != null ? t.sums.get(acc.key) : null
  if (g) {
    const look = (ats) => { if (ats) for (const sl of ats) { const e = t.m.get(sl); if (sl !== keep && mayAlias(acc, e.acc)) gone.push(sl) } }
    if (Number.isInteger(acc.at)) for (let x = acc.at - g.bytes + 1; x < acc.at + acc.bytes; x++) look(g.at.get(x))
    else for (const ats of g.at.values()) look(ats)
    look(g.odd)
  }
  for (const k of t.kinds.values()) {
    if (!mayAlias(acc, k.probe)) continue
    for (const [sum, s] of k.sums) if (sum !== acc.key) for (const sl of s) if (sl !== keep) gone.push(sl)
  }
  const out = []
  for (const sl of gone) { const e = sDel(t, sl); if (e) out.push(e) }
  return out
}

// (`runs`: LOAD_AT's, a load's place → its runs; STORED's and CHECKED's walks keep none)
const memory = (fn, bodyStart, fx, root, kind, runs) => {
  const stored = !!kind.stores
  if (stored) normalizeTransparentBlocks(fn)
  const names = new Set(), added = []
  for (let i = 2; i < bodyStart; i++) if (isArr(fn[i]) && typeof fn[i][1] === 'string') names.add(fn[i][1])
  let next = 0
  const fresh = (p, type) => { let n = p + next++; while (names.has(n)) n = p + next++; names.add(n); added.push(['local', n, type]); return n }
  // (CHECKED: each node's number as last evaluated, the shapes numbered, a header load's slot, the then arms the walk
  // is in, and the entries the region put in the table)
  const vns = kind.numbers ? new WeakMap() : null, shapes = new Map(), loadSlot = new WeakMap(), arms = []
  // (a number's shape, `[op, a, b, c]`; the loads an access before them made: they cannot trap)
  const made = new Map(), again = kind.settles ? new WeakSet() : null
  // (and the memory and the global writes it has seen)
  let created = [], uniq = 0, mw = 0, gw = 0
  const intern = (s) => { let v = shapes.get(s); if (v === undefined) shapes.set(s, v = '#' + shapes.size); return v }
  const vn = (x) => isArr(x) ? vns.get(x) : undefined
  // (a node several parents hold is read by each after all: where its value is another the next time, it has no number)
  const is = (n, v, shared) => { vns.set(n, shared && vns.has(n) && vns.get(n) !== v ? null : v) }
  const make = (op, a, b, c) => {
    const t = op + ' ' + a + (b === undefined ? '' : c === undefined ? ' ' + b : ' ' + b + ' ' + c)
    let v = shapes.get(t)
    if (v === undefined) { shapes.set(t, v = '#' + shapes.size); made.set(v, [op, a, b, c]) }
    return v
  }
  const constant = (n) => {
    const w = wordsOf(n), t = w ? `${n[0]} ${w[0]}${n[0] === 'i32.const' ? '' : ' ' + w[1]}` : constText(n)
    let v = shapes.get(t)
    if (v === undefined) { shapes.set(t, v = '#' + shapes.size); if (w) made.set(v, ['const', w[0], w[1]]) }
    return v
  }
  const zero = vns && constant(['i32.const', 0]), wide0 = vns && constant(['i64.const', 0])
  // a value by its op and its operands' numbers, one name whatever way it is written: a comparison as the `eq`, the
  // `lt` or the `le` that answers it, a test for zero as `eqz`, a choice by its test, a cast undone as what it cast
  const name = (op, a, b, c) => {
    const r = AS.get(op)
    if (r) { const v = r[1] ? name(r[0], b, a) : name(r[0], a, b); return r[2] ? name('i32.eqz', v) : v }
    if (op === 'select') return make('if', c, a, b)
    if (op === 'i64.eqz') return name('i64.eq', a, wide0)
    if (op === 'i32.eq' && (a === zero || b === zero)) return name('i32.eqz', b === zero ? a : b)
    const s = made.get(a)
    if (op === 'i32.eqz' && s && s[0] === 'i32.eqz' && COMPARES.has(made.get(s[1])?.[0])) return s[1]
    if (s && UNDOES[op] === s[0]) return s[1]
    return SWAPS.has(op) && a > b ? make(op, b, a) : make(op, a, b, c)
  }
  const facts = kind.settles ? factsOf((v) => made.get(v), name) : null
  // the region the walk is in (an arm), what it may change in place, and its depth of arms; the locals each region wrote
  let region = 0, regions = 0, depth = 0, seq = 0, wroteHere = new Set()
  // (the definitions, a chain of links: a region's own writes over those of the regions around it,
  // a lookup walking at most the depth of the arms; an arm's first write starts a link of its own,
  // so a chain saved before it never changes, and past the join the region writes its own again)
  let known = slots(0), pending = slots(0), defs = { m: new Map(), up: null }, defsOwner = 0
  const stores = [], writing = []   // (the loads that went, their address left for the locals it writes)
  const ownKnown = () => known.owner === region ? known : (known = sCopy(known, region))
  const ownPending = () => pending.owner === region ? pending : (pending = sCopy(pending, region))
  const defIn = (chain, name) => { for (let d = chain; d; d = d.up) { const v = d.m.get(name); if (v !== undefined) return v } }
  const put = (name, d) => {
    if (defsOwner !== region) { defs = { m: new Map(), up: defs }; defsOwner = region }
    defs.m.set(name, d)
    wroteHere.add(name)
  }
  const define = (name, e, vn) => put(name, { e, at: seq++, vn })
  // (a global as of `at`: its value since the last write before, which a definition read keeps
  // whatever the global holds when its local is read; `any`, the writes of every global: a call
  // that may set one, the walk's stops)
  const written = new Map(), any = []
  const lastBefore = (list, at) => {
    if (!list) return -1
    let lo = 0, hi = list.length
    while (lo < hi) { const m = (lo + hi) >> 1; if (list[m] < at) lo = m + 1; else hi = m }
    return lo ? list[lo - 1] : -1
  }
  const setGlobal = (g) => { gw++; if (g) { let w = written.get(g); if (!w) written.set(g, w = []); w.push(seq++) } else any.push(seq++) }
  // (a local as of definition `at`: windowLook's reading, the walk's definitions its window)
  const lookAt = (at) => (n) => {
    if (n[0] === 'global.get') { const v = Math.max(lastBefore(written.get(n[1]), at), lastBefore(any, at)); return v < 0 ? undefined : `l:g:${n[1]}@${v}` }
    if (n[0] !== 'local.get') return undefined
    const d = defIn(defs, n[1])
    if (d === undefined) return undefined
    if (d.at >= at) return null
    return { e: d.e, look: lookAt(d.at), token: `l:${n[1]}@${d.at}` }
  }
  const now = lookAt(Infinity)
  const accOf = (n) => addressOf(n, now, evaluated)
  // (CHECKED's numbers: a local's at entry is its own, a global's as of its last write)
  const defVn = (name) => { const d = defIn(defs, name); return d === undefined ? 'l:' + name : (d.vn ??= `l:${name}@${d.at}`) }
  // (an operation of up to three values, or by its text: a lane's index, more operands)
  const shapeOf = (n, op, from) => {
    const k = n.length - from
    let plain = k > 0 && k < 4
    for (let i = from; i < n.length; i++) { if (!isArr(n[i])) plain = false; else if (vns.get(n[i]) == null) return null }
    if (plain) return name(op, vns.get(n[from]), k > 1 ? vns.get(n[from + 1]) : undefined, k > 2 ? vns.get(n[from + 2]) : undefined)
    let t = op
    for (let i = from; i < n.length; i++) t += ' ' + (isArr(n[i]) ? vns.get(n[i]) : n[i])
    return intern(t)
  }
  const number = (n, shared) => {
    const op = n[0]
    is(n, op === 'local.get' ? defVn(n[1]) : op === 'global.get' ? now(n) ?? 'g:' + n[1] : op.endsWith('.const') ? constant(n) :
      pure(op) ? shapeOf(n, op, 1) : null, shared)
  }
  const fill = (slot, e) => { sSet(ownKnown(), slot, e); if (e.src && kind.guards) created.push([slot, e]) }
  // ---- SETTLED: what a settled value or test becomes ----
  // whether `n` computes and no more: registers, a pure helper's call, a load an access before it made; a tee where `tees`
  const alone = (n, tees) => {
    if (!isArr(n)) return true
    const op = n[0]
    if (op === 'local.tee' ? !tees : op === 'call' ? fx.kind(n[1]) !== 'pure' : op === 'if' ? typeof n[1] === 'string' :
      op !== 'local.get' && op !== 'global.get' && op !== 'then' && op !== 'else' && op !== 'result' && (!pure(op) || op.includes('.load') || traps(op)) && !again.has(n)) return false
    for (let i = 1; i < n.length; i++) if (isArr(n[i]) && !alone(n[i], tees)) return false
    return true
  }
  // what is left of a test that goes: its tees, each a set; the test computed for them where one is inside another's
  // value or an arm, or where it does more than compute
  const writesOf = (n) => {
    if (!alone(n, true)) return [['drop', n]]
    const out = []
    const visit = (x, whole) => {
      if (!isArr(x)) return true
      if (x[0] === 'local.tee') { if (whole || !visit(x[2], true)) return false; out.push(['local.set', x[1], x[2]]); return true }
      for (let i = 1; i < x.length; i++) if (!visit(x[i], whole || x[0] === 'then' || x[0] === 'else')) return false
      return true
    }
    return visit(n, false) ? out : [['drop', n]]
  }
  // the arm a settled `if` takes: its value alone, or a block of the `if`'s type
  const took = (n, ci, yes) => {
    const arm = n[yes ? ci + 1 : ci + 2], left = writesOf(n[ci]), body = arm ? arm.slice(1) : []
    if (!left.length && !body.length) return ['nop']
    if (!left.length && body.length === 1 && isArr(body[0]) && typeof n[1] !== 'string') return body[0]
    const b = ['block', ...n.slice(1, ci), ...left, ...body]
    vns.set(b, typeof n[1] === 'string' ? null : vn(body[body.length - 1]) ?? null)
    return b
  }
  const word = (w) => { const c = ['i32.const', w]; vns.set(c, constant(c)); return c }
  // a word whose bits are known; a choice whose test is; the part of an `and` or an `or` that is the whole
  const answered = (n) => {
    const op = n[0]
    if (op === 'select' && n.length === 4) {
      const t = facts.truth(vn(n[3]))
      return t != null && alone(n[3]) && alone(n[t ? 2 : 1]) ? n[t ? 1 : 2] : undefined
    }
    if (!WORDS.has(op)) return
    const w = facts.word(vn(n))
    if (w != null) { if (alone(n)) return word(w) }
    if (op !== 'i32.and' && op !== 'i32.or') return
    for (let i = 1; i < 3; i++) {
      const c = wordOf(n[i]), x = n[3 - i]
      if (c != null && (op === 'i32.or' ? c === 0 : facts.within(vn(x), c))) return x
    }
  }
  // a branch a settled test takes or never takes, else what its going on says; a table of a known index
  const branched = (n, shared) => {
    const c = n[n.length - 1], op = n[0]
    if (op === 'br_table') {
      const w = shared || !alone(c) ? null : facts.word(vn(c)), to = w == null ? null : n[1 + Math.min(w >>> 0, n.length - 3)]
      if (to != null) { facts.leave(to); return ['br', to] }
      for (let i = 1; i < n.length && !isArr(n[i]); i++) facts.leave(n[i])
      return
    }
    if (op === 'br') { facts.leave(n[1]); return }
    if (op !== 'br_if') return
    const t = shared || n.length !== 3 ? null : facts.truth(vn(c))
    if (t !== false) facts.leave(n[1], vn(c))
    if (t == null) { facts.note(vn(c), false); return }
    const left = writesOf(c)
    if (t) left.push(['br', n[1]])
    return left.length > 1 ? ['block', ...left] : left[0] ?? ['nop']
  }
  // a load or a store a fact's value is taken from tees it into a local of its own, once
  const take = (s) => {
    if (!s.w) {
      s.w = fresh('$__fw', s.type)
      const n = s.node
      if (s.at >= 0) n[s.at] = ['local.tee', s.w, n[s.at]]
      else { const load = carry(n, n.slice()); n.length = 0; n.push('local.tee', s.w, load) }
    }
    return ['local.get', s.w]
  }
  // (a slot by its address's number and its offset: two addresses of one value, whatever locals carry it)
  const vslot = (m, op) => { const a = vn(m.addr); return a == null ? null : `${a}|${m.off}|${op}` }
  // (the fact a test of an arm the walk is in holds for `slot`)
  const fact = (slot) => {
    for (let i = arms.length - 1; i >= 0; i--) for (const g of arms[i].keys) { const f = known.m.get(slot + '|' + g); if (f) return f }
    return null
  }
  const guarded = (n, parent, idx, shared) => {
    const acc = accOf(n), slot = vslot(acc, n[0])
    if (!slot) { is(n, '@' + uniq++, shared); return }
    // (a load whose address writes a local stays: the write would go with it)
    const f = shared || !kind.guards || !arms.length ? null : fact(slot)
    if (f && !localsWritten(n).size) {
      const w = take(f.src)
      parent[idx] = w
      vns.set(w, f.vn)
      return
    }
    let e = known.m.get(slot)
    if (e) again?.add(n)
    else fill(slot, e = { acc, vn: '@' + uniq++, src: shared ? null : { node: n, at: -1, w: null, type: n[0].slice(0, n[0].indexOf('.')) } })
    is(n, e.vn, shared)
    loadSlot.set(n, slot)
  }
  // `i <u (load(H) >> k)`, a wide index's `w <u extend(load(H) >> k)`: the index's number, H's, k and the header's slot
  const bound = (b) => {
    if (!isArr(b) || b.length !== 3 || b[0] !== 'i32.lt_u' && b[0] !== 'i64.lt_u') return null
    let len = b[2]
    if (b[0] === 'i64.lt_u') len = isArr(len) && len[0] === 'i64.extend_i32_u' && len.length === 2 ? len[1] : null
    if (!isArr(len) || len[0] !== 'i32.shr_u' || len.length !== 3) return null
    const h = len[1], k = wordOf(len[2]), i = vn(b[1])
    if (k == null || k < 0 || k > 3 || i == null || !isArr(h) || h[0] !== 'i32.load' || h.length !== 2 || !loadSlot.has(h)) return null
    return { idx: b[0] === 'i64.lt_u' ? name('i32.wrap_i64', i) : i, hdr: vn(h[1]), k, slot: loadSlot.get(h) }
  }
  // (the header slot a store inside the length an enclosing test bounds leaves as it was)
  const kept = (n) => {
    const m = memop(n), a = m.addr
    if (!arms.length || m.off || !isArr(a) || a[0] !== 'i32.add' || a.length !== 3) return null
    for (let j = 1; j <= 2; j++) {
      const sh = a[3 - j], base = vn(a[j])
      if (!isArr(sh) || sh[0] !== 'i32.shl' || sh.length !== 3 || base == null) continue
      const k = wordOf(sh[2]), i = vn(sh[1]), hdr = shapes.get('i32.sub ' + base + ' ' + shapes.get('i32.const 8'))
      if (k == null || i == null || hdr == null || m.bytes > 1 << k) continue
      for (const g of arms) { const b = g.bound; if (b && b.k === k && b.idx === i && b.hdr === hdr) return b.slot }
    }
    return null
  }
  const guardedStore = (n, shared, acc) => {
    mw++
    if (known.m.size) sForget(ownKnown(), acc, kept(n))
    const lop = FULL[n[0]], slot = lop && !shared ? vslot(acc, lop) : null
    if (!slot) return
    const at = memop(n).ai + 1
    fill(slot, { acc, vn: vn(n[at]) ?? '@' + uniq++, src: { node: n, at, w: null, type: lop.slice(0, 3) } })
  }
  const read = (e) => { e.read = true }
  const readAll = () => { if (!pending.m.size) return; for (const e of pending.m.values()) read(e); pending = slots(region) }
  const forgetAll = () => { mw++; if (known.m.size) known = slots(region); readAll() }
  let last = null, lastAcc = null
  const load = (n, parent, idx, shared) => {
    if (runs) return reuse(n, parent, idx, shared)
    if (vns) return guarded(n, parent, idx, shared)
    const acc = accOf(n), slot = !shared && slotOf(acc, n[0])
    if (slot) {
      const e = known.m.get(slot)
      if (e && e.join) join(e)
      // (a local the address writes is written all the same, where a read of it is left at the end:
      // `xs[(k = i)]`, an address shared with a later access)
      if (e && e.value) {
        const value = cloneIR(e.value)
        if (!localsWritten(n).size) { parent[idx] = value; return }
        writing.push([parent, parent[idx] = ['block', ['result', 'f64'], ['drop', memop(n).addr], value]])
        return
      }
    }
    if (pending.m.size) for (const e of sForget(ownPending(), acc)) read(e)
    last = n; lastAcc = acc
  }
  // (LOAD_AT: a load at a local's address, the first of a run of its slot or a later site of one)
  const reuse = (n, parent, idx, shared) => {
    const m = memop(n), a = m.addr
    if (shared || !LOAD.test(n[0]) || n.length !== m.ai + 1 || !isArr(a) || a[0] !== 'local.get' && a[0] !== 'local.tee' || typeof a[1] !== 'string') return
    const acc = accOf(n), slot = slotOf(acc, n[0])
    if (!slot) return
    const r = known.m.get(slot)?.run
    if (r && r.depth >= depth && a[0] === 'local.get') { r.sites.push({ parent, idx }); return }
    if (r && r.depth < depth) return
    const run = { sites: [{ parent, idx, node: n }], depth, slot }
    sSet(ownKnown(), slot, { run, acc })
    // (its local: an earlier run's of its op and offset at its local or the one it copies, unless that holds an open run)
    const place = `${n[0]} ${m.off} ${root(a[1])}#`
    let j = 0, list
    while ((list = runs.get(place + j)) && list.some(o => known.m.get(o.slot)?.run === o)) j++
    if (list) list.push(run); else runs.set(place + j, [run])
  }
  const store = (n, parent, shared, acc) => {
    if (runs && !known.m.size) return
    // (a store forwards the f64 it wrote: one of another type, or one several parents hold, is no slot of its own)
    const slot = !runs && !shared && n[0] === 'f64.store' ? slotOf(acc, 'f64.load') : null
    if (known.m.size) sForget(ownKnown(), acc, slot)
    if (!slot) return
    const p = pending.m.get(slot)
    if (p) p.over = true
    const val = accessOf(n).val, rec = { node: n, parent, value: isLeaf(val) ? val : null, acc, over: false, read: false }
    stores.push(rec)
    sSet(ownKnown(), slot, { value: rec.value, acc, rec })
    sSet(ownPending(), slot, rec)
  }
  // (a call that never returns writes nothing the code after it sees)
  const call = (c) => {
    if (fx.setsAny(c) && fx.returns(c)) setGlobal(null)
    const k = fx.kind(c)
    if (fx.writes(c) && fx.returns(c) || runs && k !== 'pure') return forgetAll()
    if (!fx.returns(c) || fx.throws(c) || k !== 'pure' && k !== 'header') readAll()
  }
  // (a nest's writes, found once)
  const reached = new WeakMap()
  const reach = (loop) => loopWrites(loop, fx, reached, !!runs)
  // A load reads a slot both arms stored: each arm sets one local right after its store
  const join = (e) => {
    const v = fresh('$__fj', 'f64')
    for (const r of e.join) r.parent.splice(r.parent.indexOf(r.node) + 1, 0, ['local.set', v, cloneIR(r.value)])
    e.join = null
    e.value = ['local.get', v]
  }
  return {
    save: () => ({ known, pending, defs, owner: defsOwner, wrote: wroteHere, region, depth, created }),
    arm: (b) => { known = b.known; pending = b.pending; defs = b.defs; defsOwner = -1; region = ++regions; depth = b.depth + 1; wroteHere = new Set(); created = [] },
    meet: (a, b, before) => {
      region = before.region; depth = before.depth; wroteHere = before.wrote; defs = before.defs; defsOwner = before.owner; created = before.created
      if (!a || !b) {
        const x = a || b
        if (!x) { known = slots(region); pending = slots(region); return }
        known = x.known; pending = x.pending
        for (const name of x.wrote) { const d = defIn(x.defs, name); if (d !== defIn(defs, name)) put(name, d) }
        return
      }
      for (const name of new Set([...a.wrote, ...b.wrote])) {
        const da = defIn(a.defs, name), db = defIn(b.defs, name)
        if (da !== db) define(name, null)
      }
      if (a.known === b.known) known = a.known
      else {
        known = slots(region)
        for (const [k, ea] of a.known.m) {
          const eb = b.known.m.get(k), e0 = before.known.m.get(k)
          if (eb === ea) sSet(known, k, ea)
          else if (eb && ea.rec && eb.rec && ea.value && eb.value && ea !== e0 && eb !== e0) sSet(known, k, { value: null, join: [ea.rec, eb.rec], acc: ea.acc })
        }
      }
      if (a.pending === b.pending) pending = a.pending
      else {
        pending = slots(region)
        for (const k of new Set([...a.pending.m.keys(), ...b.pending.m.keys()])) {
          const pa = a.pending.m.get(k), pb = b.pending.m.get(k), p0 = before.pending.m.get(k)
          const keep = pa === pb || pa === p0 ? pa : pb === p0 ? pb : null
          if (keep) sSet(pending, k, keep)
          if (pa && pa !== keep) read(pa)
          if (pb && pb !== keep) read(pb)
        }
      }
    },
    // where the walk stops following: every slot forgotten, every pending store read, each local `changed` a version of its own;
    // past a block (CHECKED, `open`) that wrote no memory on any way through it, the slots held at its start, and the globals
    // where it wrote none: no entry of CHECKED's reads a local, and what the block added may come from no way that left it
    clear: (changed, b) => {
      if (!b) { forgetAll(); setGlobal(null) }
      else { region = b.region; if (mw === b.mw) known = b.known; else forgetAll(); if (gw !== b.gw) setGlobal(null) }
      for (const name of changed) define(name, null)
    },
    // a loop's head, reached from before the loop and from the end of each round: each local the loop writes a version
    // of its own, every global where the loop may write one, every pending store read (a later round may read it), and
    // a slot kept where no write in the loop may reach it (`reach`), its value a local the loop never writes
    head: (n, changed) => {
      readAll()
      const r = reach(n)
      if (r.globals) setGlobal(null)
      for (const name of changed) define(name, null)
      if (r.all) return forgetAll()
      if (!known.m.size) return
      for (const name of changed) if (known.reads.has(name)) for (const k of [...known.reads.get(name)]) sDel(ownKnown(), k)
      for (const s of r.stores) if (known.m.size) sForget(ownKnown(), accOf(s))
    },
    // (a labeled block opens a region of its own, so the table at its start is kept as it was; `shut` returns to the one around it)
    open: (n) => { if (!vns || typeof n[1] !== 'string') return null; const b = { known, region, mw, gw }; region = ++regions; return b },
    shut: (b) => { region = b.region },
    wrote: (n, shared) => {
      const name = n[1]
      if (known.reads.has(name)) for (const k of [...known.reads.get(name)]) sDel(ownKnown(), k)
      define(name, shared ? null : n[2], vns && !shared ? vn(n[2]) : undefined)
      if (vns && n[0] === 'local.tee') is(n, defVn(name), shared)
      // a load into a local: a later load of its bytes reads the local (`last` is STORED's alone)
      if (n[0] === 'local.set' && !shared && n[2] === last && last[0] === 'f64.load') {
        const slot = slotOf(lastAcc, 'f64.load')
        if (slot && !known.m.has(slot)) sSet(ownKnown(), slot, { value: ['local.get', name], acc: lastAcc })
      }
    },
    at: accOf,
    op: (n, parent, idx, shared, acc) => {
      const k = memOp(n[0])
      if (!k) { if (!vns) return; number(n, shared); return facts && !shared ? answered(n) : undefined }
      if (k === 'any') { if (!n[0].startsWith('memory.')) setGlobal(null); return forgetAll() }
      if (k === 'load') return load(n, parent, idx, shared)
      if (k === 'store') return vns ? guardedStore(n, shared, acc) : store(n, parent, shared, acc)
      if (k === 'lane') return forgetAll()
      if (k === 'call') { call(n[1]); if (vns && fx.kind(n[1]) === 'pure') is(n, shapeOf(n, 'call ' + n[1], 2), shared); return }
      if (k === 'global.set') return setGlobal(n[1])
      readAll()
      if (facts) return branched(n, shared)
    },
    // (CHECKED) an if's test: its numbers and the bound it reads, held in its then arm (`enter`, `leave`), and what
    // the arm put in the table and holds at its end (`ran`), a fact past the join (`promote`); an if of a pure test
    // and two pure values is a value (`choice`)
    guard: (c) => {
      const g = vns && vn(c)
      if (g == null) return null
      const keys = [g], and = c[0] === 'i32.and' && c.length === 3
      if (and) for (let j = 2; j >= 1; j--) { const k = vn(c[j]); if (k != null) keys.push(k) }
      return { g, keys, bound: bound(c) ?? (and ? bound(c[2]) ?? bound(c[1]) : null), ran: null }
    },
    enter: (g) => { arms.push(g) },
    leave: () => { arms.pop() },
    ran: (g) => { const out = []; for (const [slot, e] of created) if (known.m.get(slot) === e) out.push([slot, e]); g.ran = out },
    promote: (g) => {
      if (g.ran) for (const [slot, e] of g.ran) sSet(ownKnown(), slot + '|' + g.g, { acc: e.acc, vn: e.vn, src: e.src })
      g.ran = null
    },
    choice: (n, c) => {
      if (!vns || n.length !== c + 3 || !isArr(n[1]) || n[1][0] !== 'result' || n[1].length !== 2) return
      // (an arm's value is its last expression's, or one of its own; past an arm that never ends, the other's)
      const last = (a) => a[a.length - 1], end = (a) => vn(last(a)) ?? '@' + uniq++
      const x = vn(n[c]), then = n[c + 1], other = n[c + 2]
      if (never(last(then)) || never(last(other))) { const v = vn(last(never(last(then)) ? other : then)); if (v != null) vns.set(n, v) }
      else if (x != null) vns.set(n, make('if', x, end(then), end(other)))
    },
    facts, numberOf: vn, took,
    // the function's end reads what is pending; a store overwritten and never read goes, whole, or
    // leaving behind the operands that do more than compute (a call, a write, a local read elsewhere)
    end: () => {
      readAll()
      let did = added.length > 0
      const left = writing.length ? localGetCounts(fn) : null
      for (const [parent, b] of writing) if (idle(b[2], left, fx)) { const i = parent.indexOf(b); if (i >= 0) parent[i] = b[3] }
      const gone = stores.filter(r => r.over && !r.read)
      // (the reads of each local as the walk leaves them: a load it forwarded may read one a store that goes wrote)
      const counts = gone.length ? localGetCounts(fn) : null
      for (const r of gone) {
        const i = r.parent.indexOf(r.node)
        if (i < 0) continue
        const a = accessOf(r.node)
        r.parent.splice(i, 1, ...[a.addr, a.val].filter(x => !isLeaf(x) && !idle(x, counts, fx)).map(x => ['drop', x]))
        did = true
      }
      if (added.length) fn.splice(bodyStart, 0, ...added)
      return did
    },
  }
}

// The locals a function writes once, with an i32 constant (an unrolled loop's per-copy index),
// and never a parameter: an address of one is the base plus a constant, which the memargs take
// once watr folds it.
const constLocals = (fn, bodyStart) => {
  const writes = new Map()
  const visit = (n) => {
    if (!isArr(n)) return
    if ((n[0] === 'local.set' || n[0] === 'local.tee') && typeof n[1] === 'string')
      writes.set(n[1], !writes.has(n[1]) && isArr(n[2]) && n[2][0] === 'i32.const' && n[2].length === 2)
    for (let i = 1; i < n.length; i++) visit(n[i])
  }
  for (let i = bodyStart; i < fn.length; i++) visit(fn[i])
  const out = new Set()
  for (const [name, w] of writes) if (w) out.add(name)
  for (let i = 2; i < bodyStart; i++) if (isArr(fn[i]) && fn[i][0] === 'param') out.delete(fn[i][1])
  return out
}

// A byte or half of a loaded word, read alone: the narrow load of it. Wasm memory is
// little-endian, so byte k of the word at A is the byte at A + k, inside the word's own
// bytes: `(a[i] >>> 8) & 0xff` reads one byte where it would shift and mask the word
// (clang's load narrowing). A word in a local (a load the numbering reads from a local, `reuseLoads`) narrows when its
// one write is the load and every read takes the same byte: the local holds that byte.
const BYTE_MASK = { 255: 1, 65535: 2 }
const u32 = (n) => { const v = isArr(n) && n[0] === 'i32.const' ? Number(n[1]) : NaN; return Number.isInteger(v) ? v >>> 0 : null }
/** `(i32.load [offset=o] A)` with no other memarg: [offset, address], or null. */
const word = (n) => {
  if (!isArr(n) || n[0] !== 'i32.load') return null
  if (n.length === 2) return [0, n[1]]
  if (n.length === 3 && typeof n[1] === 'string' && n[1].startsWith('offset=')) return [Number(n[1].slice(7)), n[2]]
  return null
}
/** The part of a word `n` takes: { x: the word operand, width, signed, at: byte } or null.
 *  `x & mask`, `(x >>> s) & mask`, `x >>> 24|16`, `x >> 24|16`. */
const extract = (n) => {
  if (!isArr(n) || n.length !== 3) return null
  if (n[0] === 'i32.and') {
    const width = BYTE_MASK[u32(n[2])]
    if (!width) return null
    const x = n[1]
    if (isArr(x) && x[0] === 'i32.shr_u' && x.length === 3) {
      const s = u32(x[2])
      return s != null && s % 8 === 0 && s / 8 + width <= 4 ? { x: x[1], width, signed: false, at: s / 8 } : null
    }
    return { x, width, signed: false, at: 0 }
  }
  if (n[0] === 'i32.shr_u' || n[0] === 'i32.shr_s') {
    const s = u32(n[2])
    return s === 24 || s === 16 ? { x: n[1], width: s === 24 ? 1 : 2, signed: n[0] === 'i32.shr_s', at: s / 8 } : null
  }
  return null
}
// (bytes of the word's own: the narrow load reads the region `load`, the word's, is marked with)
const narrow = (e, w, load) => carry(load, [`i32.load${e.width === 1 ? 8 : 16}_${e.signed ? 's' : 'u'}`, ...(w[0] + e.at ? [`offset=${w[0] + e.at}`] : []), w[1]])
const same = (a, b) => a.width === b.width && a.signed === b.signed && a.at === b.at
export function narrowByteLoads(fn) {
  if (!isArr(fn) || fn[0] !== 'func') return false
  const bodyStart = findBodyStart(fn)
  // A local's write and reads: the write, every read with the part it takes (null: the word).
  const locals = new Map()
  const of = (name) => { let r = locals.get(name); if (!r) locals.set(name, r = { defs: [], reads: [] }); return r }
  const scan = (n, parent, idx) => {
    if (!isArr(n)) return
    const e = extract(n)
    const x = e && e.x
    if (x && (x[0] === 'local.get' || x[0] === 'local.tee') && typeof x[1] === 'string') {
      of(x[1]).reads.push({ e, parent, idx })
      if (x[0] === 'local.tee') { of(x[1]).defs.push(x); for (let i = 2; i < x.length; i++) scan(x[i], x, i) }
      return
    }
    if (n[0] === 'local.get') of(n[1]).reads.push({ e: null })
    else if (n[0] === 'local.set') of(n[1]).defs.push(n)
    else if (n[0] === 'local.tee') { of(n[1]).defs.push(n); of(n[1]).reads.push({ e: null }) }
    for (let i = 1; i < n.length; i++) scan(n[i], n, i)
  }
  for (let i = bodyStart; i < fn.length; i++) scan(fn[i], fn, i)
  const types = new Map()
  for (let i = 2; i < bodyStart; i++) if (isArr(fn[i]) && fn[i][0] === 'local') types.set(fn[i][1], fn[i][2])
  let did = false
  for (const [name, { defs, reads }] of locals) {
    if (types.get(name) !== 'i32' || defs.length !== 1 || !reads.length) continue
    const w = word(defs[0][2]), e = reads[0].e
    if (!w || !e || !reads.every(r => r.e && same(r.e, e))) continue
    defs[0][2] = narrow(e, w, defs[0][2])
    for (const r of reads) r.parent[r.idx] = r.e.x
    did = true
  }
  // a part of a load read in place, the widest pattern first (`(x >>> 16) & 255` is a byte)
  const visit = (n) => {
    if (!isArr(n)) return n
    const e = extract(n), w = e && word(e.x)
    if (w) { did = true; const r = narrow(e, w, e.x); r[r.length - 1] = visit(r[r.length - 1]); return r }
    for (let i = 1; i < n.length; i++) n[i] = visit(n[i])
    return n
  }
  for (let i = bodyStart; i < fn.length; i++) fn[i] = visit(fn[i])
  return did
}
