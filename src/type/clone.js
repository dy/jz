/**
 * Clone an AST subtree with substitutions/renames (loop unroll, inline), carrying
 * typed-bounds proofs across the clone: substitution only SHRINKS an index's value
 * set, so a proven typed access stays proven under its post-substitution key.
 *
 * @module type/clone
 */
import { cloneNode } from '../ast.js'
import { ctx, getFactStore } from '../ctx.js'
import { idxKey } from './canonical-bounds.js'
import { intervalProvenIdx } from './interval-proof.js'

/** Clone AST with substitutions/renames. Skips into `=>` bodies. A string
 *  literal's text, a property name and an object key are no references. */
export function cloneWithSubst(node, subst, rename = null, closures = false) {
  const ren = rename instanceof Map ? rename : new Map()
  if (typeof node === 'string') {
    if (subst.has(node)) return cloneNode(subst.get(node))
    return ren.get(node) || node
  }
  if (!Array.isArray(node)) return node
  const op = node[0]
  if (op === 'str') return carrySite(node, node.slice())
  // A closure is cloned where the caller names its bindings anew with the body's
  // (a spliced body that makes closures, plan/inline.js); else it is the node itself.
  if (op === '=>' && !closures) return node
  if (op === '.') return carrySite(node, [op, cloneWithSubst(node[1], subst, ren, closures), node[2]])
  if (op === ':') return carrySite(node, [op, node[1], cloneWithSubst(node[2], subst, ren, closures)])
  return carryNode(node, node.map((part, i) => i === 0 ? part : cloneWithSubst(part, subst, ren, closures)), b => ren.get(b) ?? b)
}

/** `out`, the copy of `node` with other names in it (`renamed`: the copy's name for one), with what the plan and the
 *  census know of the node. */
export function carryNode(node, out, renamed) {
  stampClonedIdxProof(node, out)
  // (a peeled interior's theorems about its names hold of the copy's names for them)
  if (node._rangeFacts) out._rangeFacts = node._rangeFacts.map(([a, b]) => [renamed(a), typeof b === 'string' ? renamed(b) : b])
  carryNotes(node, out, renamed)
  carryPlace(node, out, renamed)
  return carrySite(node, out)
}
// What the body's proof holds the names of a statement, a test or an arm to, and what a choice answers
// (interval-proof.js bodyPlaces): the copy runs in states its source does.
function carryPlace(node, out, renamed) {
  const body = ctx.func?.body, places = Array.isArray(body) ? getFactStore().ipPlaces.get(body) : null
  if (!places) return
  const held = places.held.get(node), chosen = places.chosen.get(node)
  if (held) {
    const names = new Map()
    for (const [name, v] of held) names.set(renamed(name), v)
    places.held.set(out, names)
  }
  if (chosen !== undefined) places.chosen.set(out, chosen)
}
// A versioned declaration's notes (prepare/split-bindings.js versionRest): the
// guard it reads under, the hull its guard proves, the array its index stays
// below, named anew with the clone's bindings; a function's kind (jzify).
function carryNotes(node, out, renamed) {
  if (node.guarded) out.guarded = true
  // a function's parameter list or body: it has no `prototype` (jzify transform.js prototypeless)
  if (node.noProto) out.noProto = true
  // a read buffer's constructor (plan/read-buffers.js): a copy reads what its source read
  if (node.noFill) out.noFill = true
  // a guard's view of a typed array it proves (plan/guard-views.js): its own bytes
  if (node.own) out.own = true
  if (node.lo != null) out.lo = node.lo
  if (node.hi != null) out.hi = node.hi
  if (node.bound != null) out.bound = renamed(node.bound)
}

/** A clone keeps its source site for diagnostics. An escape site's clone is
 *  also a site of the same origin: whichever copy is emitted flags it. */
function carrySite(node, out) {
  if (node.loc != null) out.loc = node.loc
  if (node.cold === true) out.cold = true   // (a loop a version left as written: plan/integral-loops.js)
  if (node.carry === true) out.carry = true   // (a loop carrying a recurrence's cell: compile/loop-recurrence.js)
  const sites = ctx.plans?.escapeSites
  if (sites?.has(node)) {
    sites.add(out)
    ;(ctx.plans.siteOrigin ??= new WeakMap()).set(out, ctx.plans.siteOrigin.get(node) ?? node)
  }
  // A loop the census lets give its rounds back (compile/index.js censusFrames) does so in its copy:
  // a callback's body emitted in place is a copy wherever it names the callback's parameter.
  const plans = ctx.plans
  if (plans?.rewindLoops?.has(node)) plans.rewindLoops.add(out)
  else if (plans?.compactLoops?.has(node)) {
    plans.compactLoops.add(out)
    if (plans.logLoops.has(node)) plans.logLoops.add(out)
    if (plans.releaseLoops?.has(node)) plans.releaseLoops.add(out)
    if (plans.releaseAfterTest.has(node)) plans.releaseAfterTest.add(out)
  }
  // An array's construction keeps its cell: the elements of a copied one are stored as the cell keeps them (compile/numeric-arrays.js).
  ctx.summary?.copiedConstruction?.(node, out)
  // A typed array placed in a static block (compile/fixed-memory.js) is placed
  // in its copy too: copies of a loop's body run one after another, as its
  // iterations do in the one block, and a helper may read the block's address.
  const placed = ctx.memory?.scratch?.get(ctx.func?.current), slot = placed?.get(node)
  if (slot) placed.set(out, slot)
  return out
}

/** Proof carry-over for clones: substitution only SHRINKS an index's value set (an
 *  unrolled iv becomes one literal from its proven range), so a proven typed access
 *  stays proven under its post-substitution key — without this, loop unrolling
 *  silently re-checks every access the interval walk or a versioned guard covered. */
function stampClonedIdxProof(node, out) {
  if (node[0] !== '[]' || node.length !== 3 || typeof node[1] !== 'string') return
  const held = getFactStore().guardProven
  if (held.has(node)) held.add(out)   // (a guard's proof of the read, under the array's name in the copy too)
  if (out[1] !== node[1]) return
  const k = idxKey(node[1], node[2])
  const ip = intervalProvenIdx(ctx)   // memoized; NO_INTERVAL_PROVEN when no function ctx
  if (ip.has(k)) ip.add(idxKey(out[1], out[2]))
  if (ip.has(node)) ip.add(out)   // the occurrence's own proof, carried to its clone
  // intervalProvenIdx(ctx) above already populated getFactStore().ipRanges for
  // ctx.func.body when it's a valid function body (AdHocMemo retirement — was
  // ctx.func.ipRanges, a plain field mirroring the same memoized Map).
  const ranges = Array.isArray(ctx.func?.body) ? getFactStore().ipRanges.get(ctx.func.body) : null
  const rng = ranges?.get(k)
  if (rng != null) ranges.set(idxKey(out[1], out[2]), rng)   // hulls survive substitution too
  const owner = ctx.types?.assumedBounds?.get(k)
  if (owner != null) ctx.types.assumedBounds.set(idxKey(out[1], out[2]), owner)
}
