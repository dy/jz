/**
 * A small function that calls itself is spliced into itself: each self-call, wherever it stands,
 * is a copy of the body over names of its own, and the last copies keep the calls. A call of the
 * function then runs two levels of the recursion or more in one frame, and the rest of the
 * optimizer reads a level's arguments beside the values they came from.
 *
 * One question decides it: the size of the function once spliced, held to `SPLICE_FULL`. A level
 * goes in whole or not at all, so the budget sets the depth: every self-call of the body, then
 * every one the copies hold, while the function stays within it.
 *
 * The engine does as much only by its own measure. V8 inlines a wasm function into itself where
 * the function may grow by twice its size, which it grants a module many of whose functions are
 * small (optimize/inline-tiny.js) and refuses at its floor, and other engines inline none.
 *
 * What a copy keeps:
 * - the order. An argument is evaluated where the call was, into the copy's parameter; a `return`
 *   leaves the copy's block with its value; a local read before it is written starts at zero;
 * - the stack. A frame of a spliced function holds the locals of its levels, one set a level
 *   however many copies the level has, and is less than its levels' frames were. That is so where
 *   every way back into the function goes through a copy. So a function is spliced whole or left
 *   as it is: one with a self-call that stays (a tail call, one in a `try`, in a loop's test, in
 *   an argument of another) and one another function's calls lead back to keep their frames;
 * - the loops. A copy's loop is labelled as a specialized copy's is (optimize/specialize.js), and
 *   gives back each round's memory as the loop as written does (optimize/loop-rewind.js). A loop
 *   that compacts names the locals it roots (optimize/loop-compact.js): its function is left.
 *
 * @module optimize/recurse
 */
import { findBodyStart, shareFacts } from '../ir.js'
import { liveSeq } from './liveness.js'
import { irSize } from '../growth.js'

const isArr = (x) => Array.isArray(x)

/** The IR nodes a function may reach by its own copies. */
export const SPLICE_FULL = 300

const LOCALS = new Set(['local.get', 'local.set', 'local.tee'])
const NESTS = new Set(['block', 'loop', 'if'])
const BRANCHES = new Set(['br', 'br_if', 'br_table'])
const HANDLERS = new Set(['try', 'try_table'])
const clone = (n) => isArr(n) ? marked(n, n.map(clone)) : n
const marked = (from, to) => { for (const k of Object.keys(from)) if (!/^\d+$/.test(k)) to[k] = from[k]; return to }

/** Splice `fn`'s calls of itself while it stays within `SPLICE_FULL`; `facts`: what its calls do
 *  (`effects`), and the functions a loop of which compacts. */
export function spliceRecursion(fn, facts) {
  if (!isArr(fn) || fn[0] !== 'func' || typeof fn[1] !== 'string' || fn[1].startsWith('$__')) return
  const self = fn[1], at = findBodyStart(fn), bound = [], labels = new Set()
  let result = null, calls = 0, whole = true
  for (let i = 2; i < at; i++) {
    const d = fn[i]
    if (d[0] === 'param' || d[0] === 'local') { bound.push(d); if (d.length !== 3 || d[2] === 'v128') whole = false }
    else if (d[0] === 'result') { result = d; if (d.length !== 2) whole = false }
  }
  const read = (n, held) => {
    const op = n[0], mine = op === 'call' && n[1] === self
    if (mine) calls++
    if (mine && held || op === 'return_call' && n[1] === self || HANDLERS.has(op) || BRANCHES.has(op) && typeof n[1] !== 'string') whole = false
    if (NESTS.has(op) && typeof n[1] === 'string') labels.add(n[1])
    for (let i = 1; i < n.length; i++) if (isArr(n[i])) read(n[i], held || mine || op === 'br_if')
  }
  for (let i = at; i < fn.length; i++) read(fn[i], false)
  if (!whole || !calls) return
  const body = fn.slice(at).map(clone), size = irSize(body)
  let depth = 0
  for (let full = size, copies = calls; full + copies * size <= SPLICE_FULL; copies *= calls) { full += copies * size; depth++ }
  if (!depth || !facts?.effects?.alone(self) || facts.compactLoopLabels?.has(self)) return

  const taken = new Set([...labels, ...bound.map(d => d[1])])
  let id = 0
  const fresh = (base) => { let s; do s = base + id++; while (taken.has(s)); taken.add(s); return s }
  const stale = liveSeq(['func', ...body], new Set(), new Map(), new Map())
  const zeros = bound.filter(d => d[0] === 'local' && stale.has(d[1]))
  // a level's names, and their declarations
  const levels = [], decls = []
  while (levels.length < depth) {
    const names = new Map()
    for (const d of bound) { const own = fresh(d[1] + '_r'); names.set(d[1], own); decls.push(['local', own, d[2]]); shareFacts(fn, d[1], own) }
    levels.push(names)
  }
  const copyOf = (call, level) => {
    const names = levels[level], leave = fresh('$__rs'), own = new Map()
    for (const l of labels) own.set(l, fresh(l + '.f'))
    const copy = (n) => {
      if (!isArr(n)) return n
      if (n[0] === 'return') return ['br', leave, ...n.slice(1).map(copy)]
      if (n[0] === 'return_call') return ['br', leave, marked(n, ['call', ...n.slice(1).map(copy)])]
      const c = marked(n, n.map(copy))
      if (LOCALS.has(c[0])) c[1] = names.get(c[1])
      else if (NESTS.has(c[0]) || BRANCHES.has(c[0])) for (let i = 1; i < c.length; i++) if (own.has(c[i])) c[i] = own.get(c[i])
      return c
    }
    const params = bound.filter(d => d[0] === 'param')
    return expand(['block', leave, ...(result ? [result.slice()] : []), ...params.map((d, i) => ['local.set', names.get(d[1]), call[2 + i]]),
      ...zeros.map(d => ['local.set', names.get(d[1]), [`${d[2]}.const`, 0]]), ...body.map(copy)], level + 1)
  }
  // the calls in `n`, each a copy of the body at `level`
  const expand = (n, level) => {
    if (level < depth) for (let i = 1; i < n.length; i++) if (isArr(n[i])) n[i] = n[i][0] === 'call' && n[i][1] === self ? copyOf(n[i], level) : expand(n[i], level)
    return n
  }
  expand(fn, 0)
  fn.splice(at, 0, ...decls)
}
