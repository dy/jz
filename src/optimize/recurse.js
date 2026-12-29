/**
 * A small function that calls itself is spliced into itself: each self-call, wherever it stands,
 * is a copy of the body over names of its own, and the last copies keep the calls. A call of the
 * function then runs two levels of the recursion or more in one frame, and the rest of the
 * optimizer reads a level's arguments beside the values they came from.
 *
 * One question decides it: the size of the function with a level more, times the copies of the
 * body it has already, against `SPLICE_FULL`. With one copy, the function as written, that is the
 * size after splicing. A frame of `c` copies runs `c` calls of the recursion, so a level that takes
 * `c` to `d` adds (d - c) bodies and saves 1/c - 1/d of the calls: a body times c times d is what
 * it adds for what it saves. A level goes in whole or not at all, and the depth follows: three
 * levels of 24 nodes with one call, two of 19 with two, one of 81 with two, none of 229 with two.
 * Past it (bench/_loops/recursion.mjs, an M4) a third level of the 19 nodes gains a tenth for twice
 * the code, and a search of 57 with its call in a loop, whose levels are loops inside loops, loses
 * at the fourth all it had gained.
 *
 * The engine does as much by a measure of its own: V8 inlines a function into itself where the
 * module's share of small functions lets it grow past twice its size, which a module of few does
 * not let it (optimize/inline-tiny.js).
 *
 * What a copy keeps:
 * - the order. An argument is evaluated where the call was, into the copy's parameter; a `return`
 *   leaves the copy's block with its value; a local read before it is written starts at zero.
 *   Where the answer goes into a local by arithmetic alone (`s = s + f(m)`), each way out of the
 *   copy writes that local, `s = s + 1`, in place of joining the answers to add the one: the same
 *   operations in the same order, and a search over a mask runs in 0.83 of its time (an M4);
 * - the sum. A function that only adds its calls' answers up (`s += f(m)`, and `s` is what it returns)
 *   adds them into one local through every copy, where the additions come to the same in any order:
 *   words do, and so do Numbers that are small integers at every return, no sum of which is rounded
 *   before days of them (`TERM`). A sum of fractions keeps a local a level;
 * - the stack. A frame of a spliced function holds the locals of its levels, one set a level
 *   however many copies the level has, and is smaller than its levels' frames were, so a recursion
 *   reaches deeper (test/recursion.js). That holds where every way back into the function goes
 *   through a copy, so a function is spliced whole or left as it is: one with a self-call that
 *   stays (a tail call, one in a `try`, in a loop's test, in an argument of another) and one
 *   another function's calls lead back to keep their frames;
 * - the loops. A copy's loop is labelled as a specialized copy's is (optimize/specialize.js), and
 *   gives back each round's memory as the loop as written does (optimize/loop-rewind.js). A loop
 *   that compacts names the locals it roots (optimize/loop-compact.js): its function is left.
 *
 * @module optimize/recurse
 */
import { findBodyStart, localsWritten, shareFacts } from '../ir.js'
import { liveSeq } from './liveness.js'
import { LISTS, PURE_LICM_OPS, arithmetic, readsOf } from './op-sets.js'
import { irSize } from '../growth.js'

const isArr = (x) => Array.isArray(x)

/** The IR nodes a level may add for the share of the calls it saves (above): the size after the
 *  level times the copies before it. */
export const SPLICE_FULL = 400

/** The largest integer a function that counts may return by a constant: a sum of them reaches 2^53,
 *  where a Number begins to round, after 2^49 returns at the least. */
const TERM = 16
const SUMS = new Set(['f64.add', 'i32.add', 'i64.add'])

const LOCALS = new Set(['local.get', 'local.set', 'local.tee'])
const NESTS = new Set(['block', 'loop', 'if'])
const BRANCHES = new Set(['br', 'br_if', 'br_table'])
const HANDLERS = new Set(['try', 'try_table'])
// (a node's marks go with its copy: address.js's of a memory operation, the emitter's others)
const clone = (n) => isArr(n) ? marked(n, n.map(clone)) : n
// `n` with `v` where `hole` stands in it
const fill = (n, hole, v) => n === hole ? v : isArr(n) ? marked(n, n.map(c => fill(c, hole, v))) : n
const marked = (from, to) => { for (const k of Object.keys(from)) if (!/^\d+$/.test(k)) to[k] = from[k]; return to }

/** Splice `fn`'s calls of itself, a level at a time, while `SPLICE_FULL` lets one in; `facts`: what
 *  its calls do (`effects`), and the functions a loop of which compacts. */
export function spliceRecursion(fn, facts) {
  if (!isArr(fn) || fn[0] !== 'func' || typeof fn[1] !== 'string' || fn[1].startsWith('$__')) return
  const self = fn[1], at = findBodyStart(fn), bound = [], labels = new Set()
  // `sinks`: every way out stands in a list of statements, so another can go ahead of it
  let result = null, calls = 0, whole = true, sinks = true
  for (let i = 2; i < at; i++) {
    const d = fn[i]
    if (d[0] === 'param' || d[0] === 'local') { bound.push(d); if (d.length !== 3 || d[2] === 'v128') whole = false }
    else if (d[0] === 'result') { if (result || d.length !== 2) whole = false; result = d }
  }
  const read = (n, held) => {
    const op = n[0], mine = op === 'call' && n[1] === self
    if (mine) calls++
    if (mine && held || op === 'return_call' && n[1] === self || HANDLERS.has(op) || BRANCHES.has(op) && typeof n[1] !== 'string') whole = false
    if (NESTS.has(op) && typeof n[1] === 'string') labels.add(n[1])
    for (let i = 1; i < n.length; i++) if (isArr(n[i])) {
      if ((n[i][0] === 'return' || n[i][0] === 'return_call') && !LISTS.has(op)) sinks = false
      read(n[i], held || mine || op === 'br_if')
    }
  }
  for (let i = at; i < fn.length; i++) read(fn[i], false)
  if (!whole || !calls) return
  const body = fn.slice(at).map(clone), size = irSize(body)
  let depth = 0
  for (let had = 1, has = 1 + calls; size * had * has <= SPLICE_FULL; had = has, has = 1 + calls * has) depth++
  if (!depth || !facts?.effects?.alone(self) || facts.compactLoopLabels?.has(self)) return

  const isSelf = (n) => isArr(n) && n[0] === 'call' && n[1] === self
  // the sum every call goes into, and the parameters each call hands on as they came: one local through the levels
  const sum = sumOf(body, bound, isSelf), kept = new Set(sum === null ? [] : [sum])
  const wrote = localsWritten(['func', ...body])
  bound.filter(d => d[0] === 'param').forEach(([, p], k) => { if (!wrote.has(p) && callsOf(body, isSelf).every(c => c[2 + k]?.[0] === 'local.get' && c[2 + k][1] === p)) kept.add(p) })

  const taken = new Set([...labels, ...bound.map(d => d[1])])
  let id = 0
  const fresh = (base) => { let s; do s = base + id++; while (taken.has(s)); taken.add(s); return s }
  const stale = liveSeq(['func', ...body], new Set(), new Map(), new Map())
  const zeros = bound.filter(d => d[0] === 'local' && stale.has(d[1]) && !kept.has(d[1]))
  // a level's names, and their declarations
  const levels = [], decls = []
  while (levels.length < depth) {
    const names = new Map()
    for (const d of bound) if (kept.has(d[1])) names.set(d[1], d[1]); else { const own = fresh(d[1] + '_r'); names.set(d[1], own); decls.push(['local', own, d[2]]); shareFacts(fn, d[1], own) }
    levels.push(names)
  }
  // (the body's last node leaves, or is its value)
  const last = body[body.length - 1], value = NESTS.has(last[0]) && last.some(c => isArr(c) && c[0] === 'result')
  if (!result || !value && last[0] !== 'return' && last[0] !== 'return_call') sinks = false
  // The call in a local's new value, arithmetic but for it; null where there is more to it, or
  // where the call's arguments write what is read ahead of them.
  const takes = (n) => {
    if (!sinks || n[0] !== 'local.set') return null
    let e = n[2]
    const ahead = []
    while (!isSelf(e)) {
      if (!isArr(e) || !PURE_LICM_OPS.has(e[0])) return null
      let k = 1
      while (k < e.length && arithmetic(e[k])) ahead.push(e[k++])
      if (k === e.length || !e.every((c, i) => i <= k || arithmetic(c))) return null
      e = e[k]
    }
    const wrote = localsWritten(e)
    return ahead.some(a => readsOf(a, wrote)) ? null : e
  }
  // The copy for `call`: the answer itself, or, `into` the statement that takes it, that statement made at each way out.
  const copyOf = (call, level, into) => {
    const names = levels[level], leave = fresh('$__rs'), own = new Map()
    for (const l of labels) own.set(l, fresh(l + '.f'))
    const out = (n) => n[0] === 'return' ? copy(n[1]) : marked(n, ['call', ...n.slice(1).map(copy)])
    // (the sum's own start and its return are the sum as it stands)
    const list = (ns) => ns.flatMap(n => sum !== null && isArr(n) && n[0] === 'local.set' && n[1] === sum && n[2][0].endsWith('.const') ? Number(n[2][1]) === 0 ? [] : [fill(into, call, n[2])]
      : into && isArr(n) && (n[0] === 'return' || n[0] === 'return_call') ? isGet(n[1], sum) ? [['br', leave]] : [fill(into, call, out(n)), ['br', leave]] : [copy(n)])
    const copy = (n) => {
      if (!isArr(n)) return n
      if (n[0] === 'return' && n.length === 1) return ['br', leave]
      if (n[0] === 'return' || n[0] === 'return_call') return ['br', leave, out(n)]
      const c = marked(n, LISTS.has(n[0]) ? list(n) : n.map(copy))
      if (LOCALS.has(c[0])) c[1] = names.get(c[1])
      else if (NESTS.has(c[0]) || BRANCHES.has(c[0])) for (let i = 1; i < c.length; i++) if (own.has(c[i])) c[i] = own.get(c[i])
      return c
    }
    const params = bound.filter(d => d[0] === 'param')
    const lines = list(body)
    if (into && value) lines[lines.length - 1] = fill(into, call, lines[lines.length - 1])
    return expand(['block', leave, ...(result && !into ? [result.slice()] : []), ...params.flatMap((d, i) => kept.has(d[1]) ? [] : [['local.set', names.get(d[1]), call[2 + i]]]),
      ...zeros.map(d => ['local.set', names.get(d[1]), [`${d[2]}.const`, 0]]), ...lines], level + 1)
  }
  // the calls in `n`, each a copy of the body at `level`
  const expand = (n, level) => {
    if (level < depth) for (let i = 1; i < n.length; i++) {
      if (!isArr(n[i])) continue
      const call = isSelf(n[i]) ? n[i] : takes(n[i])
      n[i] = call === null ? expand(n[i], level) : copyOf(call, level, call === n[i] ? null : n[i])
    }
    return n
  }
  expand(fn, 0)
  fn.splice(at, 0, ...decls)
}

const isGet = (n, name) => isArr(n) && n[0] === 'local.get' && n[1] === name
const callsOf = (n, isSelf, out = []) => { if (isArr(n)) { if (isSelf(n)) out.push(n); for (const c of n) callsOf(c, isSelf, out) } return out }

/** The local a function that only sums its calls keeps them in, or null: each of its writes adds one term to it
 *  (`s = s + T`), but for a constant it may start at, ahead of its every use; it is read there and at a `return`,
 *  no more, and every call of the function is such a term. A word's terms are of any value. A Number's are small
 *  integers, and so is all the function returns but the sum. */
const sumOf = (body, bound, isSelf) => {
  const small = (n) => isArr(n) && n[0] === 'f64.const' && Number.isInteger(n[1]) && Math.abs(n[1]) <= TERM && !Object.is(n[1], -0)
  const type = new Map(bound.filter(d => d[0] === 'local').map(d => [d[1], d[2]]))
  let sum = null, terms = 0, fits = body[body.length - 1][0] === 'return', used = false
  // (`s = s + T`, either way round: T)
  const term = (n) => {
    if (!isArr(n) || n[0] !== 'local.set' || !isArr(n[2]) || !SUMS.has(n[2][0]) || n[2][0] !== `${type.get(n[1])}.add`) return null
    return isGet(n[2][1], n[1]) ? n[2][2] : isGet(n[2][2], n[1]) ? n[2][1] : null
  }
  const find = (n) => { if (sum === null && isArr(n)) { if (isSelf(term(n))) sum = n[1]; else n.forEach(find) } }
  body.forEach(find)
  if (sum === null) return null
  const whole = type.get(sum) === 'f64'
  const walk = (n, top) => {
    if (!isArr(n) || !fits) return
    if (n[0] === 'local.set' && n[1] === sum) {
      const t = term(n)
      if (t === null) fits = top && !used && isArr(n[2]) && n[2][0].endsWith('.const') && (!whole || small(n[2]))
      else if (isSelf(t)) { terms++; t.forEach(c => walk(c, false)) }
      else { fits = !whole || small(t); walk(t, false) }
      used = true
    } else if (n[0] === 'return') {
      if (isGet(n[1], sum)) used = true
      else { fits = !whole || small(n[1]); walk(n[1], false) }
    } else if ((n[0] === 'local.get' || n[0] === 'local.tee') && n[1] === sum || n[0] === 'return_call') fits = false
    else n.forEach(c => walk(c, false))
  }
  body.forEach(n => walk(n, true))
  return fits && terms === callsOf(body, isSelf).length ? sum : null
}
