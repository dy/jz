/**
 * One driver for what the plan makes of a loop: a copy of it under a fact
 * assumed at its entry beside the loop as written, a split of its rounds, or
 * another loop in its place.
 *
 * A plan pass over loops is a provider here. `versionLoops(provide, max, ways)`
 * walks the program's loops and asks `provide(loop, at)` of each; the provider
 * answers nothing, or what stands in the loop's place, in one of two forms.
 *
 * `{ arms, before }`: an arm is `[test, stmts]`: where `test` holds, `stmts` run
 * (its declarations, then its copy of the loop, made by `copyLoop` and rewritten
 * to what the test proves); an arm of no test holds wherever the arms before it
 * failed (unswitch's second answer, a copy whose fact a test before the loop
 * proved). The loop as written stands last, where every test failed, unless
 * an arm of no test took its place; `before`, where given, runs ahead of the
 * tests (a `for`'s own declaration a test reads):
 *
 *   …before; if (t1) { …copy1 } else if (t2) { …copy2 } else { loop }
 *
 * `{ stmts }`: the statements themselves, the loop as written among them or not
 * (a scan split where its array ends; a tally taken past its loop; a copy that
 * may leave for the loop as written, plan/integral-loops.js).
 *
 * What the driver guarantees, once for every provider:
 * - The walk: every function's body (and with `CLOSURES` each closure's body,
 *   under its own frame), its loops (`for`, `while`), none inside a closure,
 *   innermost first and in the order written, so an outer loop is copied with
 *   its inner versions in it, and a loop is met once those ahead of it are
 *   settled; with `NEST` outermost first, and the loops of a nest a version
 *   copied are not visited again (a provider whose fact holds through the nest).
 *   A loop no longer where the walk found it (a copy of a loop around it took
 *   its place) is passed over, and so is a loop another version left as written
 *   (`cold`): it runs where a test failed.
 * - Eligibility: no closure, label, `yield` or `await` in the loop (a copy
 *   would make the closure twice, a `continue` of the label would name a loop
 *   of the other arm, a suspension would resume in one copy), and no label
 *   around it (its `continue` names the loop, where the test would stand); with
 *   `UNTRIED`, no `try` guards it (a throw from a copy would leave the handler
 *   the names as they were ahead of it); at most `max` nodes, what one copy
 *   duplicates; past its body's growth budget (src/growth.js `SOURCE_FULL`) a
 *   kernel loop alone. What each answer adds counts toward the budget of the
 *   loops the walk reaches after it. With `ONE` the provider copies nothing (it
 *   takes statements out of the loop) and has any loop under no label.
 * - What it knows of the loop, in `at`: the function (`func`), the body
 *   walked (`body`), the closure it is of (`scope`, null for the function's), its frame
 *   (`frame`, the body beside the parameter defaults that run before it) and the
 *   summary's view of it (`view`); the frame's parameters (`params`) and locals
 *   (`locals`: those and its declarations); the names a closure of the frame
 *   mentions (`captured`), which it reads or writes where no copy can see, and
 *   those one assigns (`assigned`); where the loop stands (`parent`, `idx`) and
 *   the loops around it, outermost first (`around`); whether a name is read past
 *   the loop, by what follows or by a loop around that runs it again
 *   (`live(name)`); the loop's own bindings (`inner`), which every copy names
 *   afresh, so a value a copy computes has the kind its fact gives it and no
 *   two arms share a local; and `memo`, empty for each body, where a provider
 *   keeps what it reads of the body once.
 * - The form: what the provider answered in the loop's place, its statements
 *   in the list the loop stood in, a block of them elsewhere; every arm and the
 *   loop as written a block of its own. A loop as written in a statement list is
 *   one every later pass reaches as it reaches any loop. With `BARE` the loop
 *   as written stands alone as the last `else`, the form reciprocal-loops and
 *   loop-divmod built before this driver. The two forms still compile apart
 *   after the plan (braced, these two move pcmconvert's builds, 2555 bytes at
 *   speed and 19 at size; bare, the unit walks' dithering grows 2964), by a
 *   cause not yet traced, so each provider keeps the form it had until it is.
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
import { T, TRY, collectParamNames, extractParams, some, walkAst } from '../../ast.js'
import { freshId } from '../../ir.js'
import { cloneWithSubst } from '../../type.js'
import { collectBindings, nodeSize, occursOutside } from './common.js'
import { SOURCE_FULL, kernelLoop } from '../../growth.js'
import { frameNode } from '../../function.js'
import { closureCensus } from '../loop-model.js'
import { invalidateBodies } from '../analyze.js'
import { invalidateProgramFactsCache } from '../program-facts.js'

/** `versionLoops`'s ways: outermost first, a copied nest not visited again; each closure's body too;
 *  the loop as written bare, not braced; no loop a `try` guards; the loop stays one, no copy of it made. */
export const NEST = 1, CLOSURES = 2, BARE = 4, UNTRIED = 8, ONE = 16

const LOOPS = new Set(['for', 'while']), AROUND = new Set(['for', 'while', 'do', 'for-in', 'for-of'])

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

/** The statements that stand where `loop` stood: the arms in order, the loop as written last unless an arm of no test ends them. */
const guarded = ({ arms, before }, loop, bare) => {
  let out = bare ? loop : ['{}', [';', loop]]
  for (let k = arms.length - 1; k >= 0; k--) {
    const held = ['{}', [';', ...arms[k][1]]]
    out = arms[k][0] == null ? held : ['if', arms[k][0], held, out]
  }
  return before ? [...before, out] : [out]
}

/** `stmts` at `parent[idx]`: in the list it is; elsewhere the one statement, or a block of them (a block's own list). */
const put = (parent, idx, stmts) => {
  if (parent[0] === ';') parent.splice(idx, 1, ...stmts)
  else parent[idx] = stmts.length === 1 ? stmts[0] : parent[0] === '{}' ? [';', ...stmts] : ['{}', [';', ...stmts]]
}

/** Version the loops of one body (a function's, or a closure's `scope`). Whether any was. */
const versionBody = (provide, max, ways, func, body, frame, params, scope) => {
  const sites = [], around = [], nest = ways & NEST
  let tried = 0
  // (a loop under a label is the one its `continue` names: a test cannot stand there in its place)
  const site = (node, parent) => { if (LOOPS.has(node[0]) && parent && parent[0] !== 'label' && !(tried && ways & UNTRIED)) sites.push([node, parent, around.slice()]) }
  walkAst(body, { enter: (node, parent, idx) => {
    if (node[0] === '=>') return false
    // (what a handler reads past a throw: the protected block's names)
    if (idx === 1 && TRY.has(parent?.[0])) tried++
    if (!AROUND.has(node[0])) return
    if (nest) site(node, parent)
    around.push(node)
  }, exit: (node, parent, idx) => {
    if (AROUND.has(node[0])) { around.pop(); if (!nest) site(node, parent) }
    if (idx === 1 && TRY.has(parent?.[0])) tried--
  } })
  if (!sites.length) return false
  const locals = new Set(params), census = closureCensus(frame)
  collectBindings(body, locals)
  // (`memo`: what a provider reads of the body once, its own to fill)
  const at = { func, scope, body, frame, view: ctx.summary?.at(scope ? scope[1] : func.sig) ?? null, params, locals, captured: census.mentioned, assigned: census.assigned,
    parent: null, idx: 0, around: null, live: null, inner: null, memo: null }
  const done = nest ? new Set() : null
  // a body past its growth budget versions its kernel loops alone (src/growth.js)
  let size = nodeSize(body), rewrote = false
  for (const [loop, parent, above] of sites) {
    const idx = parent.indexOf(loop)
    if (idx < 0 || done?.has(loop) || loop.cold) continue
    const own = nodeSize(loop)
    if (!(ways & ONE) && (size > SOURCE_FULL && !kernelLoop(loop) || own > max || !copyable(loop))) continue
    at.parent = parent; at.idx = idx; at.around = above
    at.live = (name) => above.length > 0 || occursOutside(body, loop, name)
    at.inner = new Set()
    collectBindings(loop, at.inner)
    const answer = provide(loop, at)
    if (!answer) continue
    if (done) walkAst(loop, { enter: (n) => { if (LOOPS.has(n[0])) done.add(n) } })
    const stmts = answer.stmts ?? guarded(answer, loop, ways & BARE)
    put(parent, idx, stmts)
    size -= own
    for (const s of stmts) size += nodeSize(s)
    rewrote = true
  }
  return rewrote
}

/** What `provide(loop, at)` makes of the loops of every function, each of at most `max` nodes, in the `ways`
 *  asked (`NEST`, `CLOSURES`, `BARE`, `UNTRIED`, `ONE`). Whether any loop changed. */
export const versionLoops = (provide, max, ways = 0) => {
  let changed = false
  for (const func of ctx.funcs.list) {
    if (func.raw || !func.body) continue
    let rewrote = versionBody(provide, max, ways, func, func.body, frameNode(func), (func.sig?.params ?? []).map(p => p.name), null)
    // a closure's loops, in its own body under its own frame
    if (ways & CLOSURES) walkAst(func.body, { enter: (n) => {
      if (n[0] === '=>' && versionBody(provide, max, ways, func, n[2], [';', n[1], n[2]], collectParamNames(extractParams(n[1])), n)) rewrote = true
    } })
    // rewritten in place: the facts cached for the body describe what it was
    if (rewrote) { invalidateProgramFactsCache(func.body); invalidateBodies([func.body]); changed = true }
  }
  return changed
}
