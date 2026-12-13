/**
 * One driver for the plan's loop versions: a fact assumed at a loop's entry, a
 * copy of the loop where it holds, and the loop as written where it does not.
 *
 * A plan pass that copies a loop under a test of its own is a provider of
 * facts here. `versionLoops(provide, max, ways)` walks the program's loops and
 * asks `provide(loop, at)` of each; the provider answers `{ arms, before }`, or
 * nothing. An arm is `[test, stmts]`: where `test` holds, `stmts` run (its
 * declarations, then its copy of the loop, made by `copyLoop` and rewritten to
 * what the test proves); an arm of no test holds wherever the arms before it
 * failed (unswitch's second answer, a copy whose fact a test before the loop
 * proved). The loop as written stands last, where every test failed, unless
 * an arm of no test took its place; `before`, where given, runs ahead of the
 * tests (a `for`'s own declaration a test reads):
 *
 *   { …before; if (t1) { …copy1 } else if (t2) { …copy2 } else { loop } }
 *
 * What the driver guarantees, once for every provider:
 * - The walk: every function's body (and with `CLOSURES` each closure's body,
 *   under its own frame), its loops (`for`, `while`), none inside a closure,
 *   innermost first, so an outer loop is copied with its inner versions in it;
 *   with `NEST` outermost first, and the loops of a nest a version copied are
 *   not visited again (a provider whose fact holds through the nest). A loop
 *   no longer where the walk found it (a copy of a loop around it took its
 *   place) is passed over, and so is a loop another version left as written
 *   (`cold`): it runs where a test failed.
 * - Eligibility: no closure, label, `yield` or `await` in the loop (a copy
 *   would make the closure twice, a `continue` of the label would name a loop
 *   of the other arm, a suspension would resume in one copy), and no label
 *   around it (its `continue` names the loop, where the test would stand); at
 *   most `max` nodes, what one copy duplicates; past its body's growth budget
 *   (src/growth.js `SOURCE_FULL`) a kernel loop alone. Each copy counts toward
 *   the budget of the loops the walk reaches after it.
 * - What it knows of the loop, in `at`: the function (`func`), the body
 *   walked (`body`), the closure it is of (`scope`, null for the function's) and its frame
 *   (`frame`, the body beside the parameter defaults that run before it); the
 *   frame's locals (`locals`: its parameters and declarations); the names a
 *   closure of the frame mentions (`captured`), which it reads or writes where
 *   no copy can see; the loop's own bindings (`inner`), which every copy names
 *   afresh, so a value a copy computes has the kind its fact gives it and no
 *   two arms share a local; and `memo`, empty for each body, where a provider
 *   keeps what it reads of the body once.
 * - The form: the statement above in the loop's place, every arm and the loop
 *   as written a block of its own. A loop as written in a statement list is
 *   one every later pass reaches as it reaches any loop. With `BARE` the loop
 *   as written stands alone as the last `else`, the form reciprocal-loops and
 *   loop-divmod built before this driver: the code emitted for the two forms
 *   differs after the plan (upfirdn's speed build grows 2325 bytes where
 *   loop-divmod's loop as written is braced, dithering's 2964 where the unit
 *   walks' is bare), by a cause not yet found, so each provider keeps the form
 *   it had until it is.
 * - The bookkeeping: a function it rewrote has its body facts and its program
 *   facts' cache dropped (the summary is the sweep's to take again, where
 *   the copies' kinds are new: plan/index.js).
 *
 * What a provider gives: its own facts and nothing of the mechanism. It finds
 * what its test reads (a name the loop never writes, a divisor, a cursor), may
 * decline a loop the driver admits (a provider's own form, a kernel loop
 * alone), builds each arm's copy with `copyLoop` and rewrites it, marks the
 * loop as written cold where its test fails on rare inputs alone
 * (`coldLoops`), and leaves the loop in place: the driver places it.
 *
 * The provider is a function passed where its sweep calls the driver, never
 * a list of them: the compiler compiles itself, and runners collected into a
 * list cost the hosted compiler bytes and time (src/optimize/pass-table.js).
 *
 * @module compile/plan/versions
 */
import { ctx } from '../../ctx.js'
import { T, extractParams, some, walkAst } from '../../ast.js'
import { freshId } from '../../ir.js'
import { cloneWithSubst } from '../../type.js'
import { collectBindings, nodeSize } from './common.js'
import { SOURCE_FULL, kernelLoop } from '../../growth.js'
import { frameNode } from '../../function.js'
import { closureCensus } from '../loop-model.js'
import { invalidateBodies } from '../analyze.js'
import { invalidateProgramFactsCache } from '../program-facts.js'

/** `versionLoops`'s ways: outermost first, a copied nest not visited again; each closure's body too;
 *  the loop as written bare, not braced. */
export const NEST = 1, CLOSURES = 2, BARE = 4

const LOOPS = new Set(['for', 'while'])

/** Whether a copy of `loop` runs as the loop does: no closure, label or suspension in it. */
const copyable = (loop) => !some(loop, n => n[0] === '=>' || n[0] === 'label' || n[0] === 'yield' || n[0] === 'await')

/** A copy of `node` (the loop, or what a provider made of it) whose own bindings take fresh names, `tag`
 *  marking whose: `inner` the loop's (`at.inner`), else those `node` declares. `names`, where given, holds
 *  the fresh names a provider chose for others (a name its test holds of a kind), and takes these. */
export const copyLoop = (node, tag, inner, names = new Map()) => {
  if (!inner) { inner = new Set(); collectBindings(node, inner) }
  for (const n of inner) if (!names.has(n)) names.set(n, `${n}${T}${tag}${freshId(ctx)}`)
  return cloneWithSubst(node, new Map(), names)
}

/** The loop as written runs where a test failed, a rare input: it is cold, and every loop in it
 *  (the mark a clone carries, type/clone.js carrySite), so no later version copies it. */
export const coldLoops = (loop) => walkAst(loop, { enter: (n) => {
  if (n[0] === '=>') return false
  if (n[0] === 'for' || n[0] === 'while' || n[0] === 'do') { n.cold = true; const b = n[n[0] === 'for' ? 4 : n[0] === 'while' ? 2 : 1]; if (Array.isArray(b)) b.cold = true }
} })

/** The statement that stands where `loop` stood: the arms in order, the loop as written last unless an arm of no test ends them. */
const guarded = (answer, loop, bare) => {
  const { arms, before } = answer
  let out = bare ? loop : ['{}', [';', loop]]
  for (let k = arms.length - 1; k >= 0; k--) {
    const held = ['{}', [';', ...arms[k][1]]]
    out = arms[k][0] == null ? held : ['if', arms[k][0], held, out]
  }
  return before ? ['{}', [';', ...before, out]] : out
}

/** Version the loops of one body (a function's, or a closure's `scope`). Whether any was. */
const versionBody = (provide, max, ways, func, body, frame, params, scope) => {
  const sites = []
  walkAst(body, { enter: (node, parent, idx) => {
    if (node[0] === '=>') return false
    // (a loop under a label is the one its `continue` names: a test cannot stand there in its place)
    if (LOOPS.has(node[0]) && parent && parent[0] !== 'label') sites.push([node, parent, idx])
  } })
  if (!sites.length) return false
  const locals = new Set(params)
  collectBindings(body, locals)
  // (`memo`: what a provider reads of the body once, its own to fill)
  const at = { func, scope, body, frame, locals, captured: closureCensus(frame).mentioned, inner: null, memo: null }
  const done = ways & NEST ? new Set() : null
  // a body past its growth budget versions its kernel loops alone (src/growth.js)
  let size = nodeSize(body), rewrote = false
  for (let k = 0; k < sites.length; k++) {
    const [loop, parent, idx] = sites[done ? k : sites.length - 1 - k]
    if (done?.has(loop) || parent[idx] !== loop || loop.cold || size > SOURCE_FULL && !kernelLoop(loop)) continue
    const own = nodeSize(loop)
    if (own > max || !copyable(loop)) continue
    at.inner = new Set()
    collectBindings(loop, at.inner)
    const answer = provide(loop, at)
    if (!answer) continue
    parent[idx] = guarded(answer, loop, ways & BARE)
    // (the copies, and the loop as written where an arm's test may fail, in the place of one loop)
    size += own * (answer.arms.length - (answer.arms[answer.arms.length - 1][0] == null ? 1 : 0))
    if (done) walkAst(loop, { enter: (n) => { if (LOOPS.has(n[0])) done.add(n) } })
    rewrote = true
  }
  return rewrote
}

/** Version the loops of every function with `provide(loop, at)`, each copy of at most `max` nodes, in the
 *  `ways` asked (`NEST`, `CLOSURES`). Whether any loop was. */
export const versionLoops = (provide, max, ways = 0) => {
  let changed = false
  for (const func of ctx.funcs.list) {
    if (func.raw || !func.body) continue
    let rewrote = versionBody(provide, max, ways, func, func.body, frameNode(func), (func.sig?.params ?? []).map(p => p.name), null)
    // a closure's loops, in its own body under its own frame
    if (ways & CLOSURES) walkAst(func.body, { enter: (n) => {
      if (n[0] === '=>' && versionBody(provide, max, ways, func, n[2], [';', n[1], n[2]], extractParams(n[1]).filter(p => typeof p === 'string'), n)) rewrote = true
    } })
    // rewritten in place: the facts cached for the body describe what it was
    if (rewrote) { invalidateProgramFactsCache(func.body); invalidateBodies([func.body]); changed = true }
  }
  return changed
}
