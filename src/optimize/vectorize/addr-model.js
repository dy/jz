import { walkAst } from '../../ast.js'
import { isArr } from './node-utils.js'
import { wordOf } from '../address.js'

export function isLocalGet(node, name) {
  return isArr(node) && node[0] === 'local.get' && (name == null || node[1] === name)
}
export function isI32Const(node) {
  return isArr(node) && node[0] === 'i32.const'
}
export function constNum(node) {
  if (!isI32Const(node)) return null
  const v = node[1]
  return typeof v === 'number' ? v : (typeof v === 'string' ? parseInt(v, 10) : null)
}

// ---- A counted loop: its counter, its step and its test ----------------------------
//
// The one reading of a loop's counter for every pass, before watr and in the tail after it
// (where `i32.eqz` folds into the comparison, a loop tests at its bottom and its test may step
// the counter in a tee): a pass asks which forms it takes of what these return, never matches a
// step or a test for itself. Literals read as words (optimize/address.js wordOf).

/** The step of local `x` value `v` computes: `(T.add (local.get $x) AMOUNT)` or `T.sub`, T i32 (AMOUNT
 *  an `i32.const` or a `local.get`) or f64 (an `f64.const`), or an add the other way round (`swapped`).
 *  { name, by, amount, type, op, swapped }: `by` the constant step, signed, null for a local amount. */
export function stepOf(x, v) {
  if (!isArr(v) || v.length !== 3 || typeof v[0] !== 'string') return null
  const swapped = !isLocalGet(v[1], x)
  if (swapped && !(v[0].endsWith('.add') && isLocalGet(v[2], x))) return null
  const amount = swapped ? v[1] : v[2]
  if (v[0] === 'i32.add' || v[0] === 'i32.sub') {
    const c = wordOf(amount)
    if (c == null && !isLocalGet(amount)) return null
    return { name: x, by: c == null ? null : v[0] === 'i32.add' ? c : -c | 0, amount, type: 'i32', op: v[0], swapped }
  }
  if ((v[0] === 'f64.add' || v[0] === 'f64.sub') && isArr(amount) && amount[0] === 'f64.const' && amount[1] != null) {
    const c = Number(amount[1])
    return Number.isFinite(c) ? { name: x, by: v[0] === 'f64.add' ? c : -c, amount, type: 'f64', op: v[0], swapped } : null
  }
  return null
}

/** A statement stepping a counter, `(local.set $X STEP)`, STEP stepOf's with the local first: the
 *  emitter's `++i`, which every source step of one is (src/normalize.js). */
export function readStep(stmt) {
  if (!isArr(stmt) || stmt[0] !== 'local.set' || stmt.length !== 3) return null
  const s = stepOf(stmt[1], stmt[2])
  return s && !s.swapped ? s : null
}

// A comparison as a relation of its left operand to its right: `<`, `<=`, `>`, `>=`, `==`, `!=`,
// with its signedness (f64 compares the values themselves).
const RELATIONS = {
  'i32.lt_s': ['<', true], 'i32.lt_u': ['<', false], 'i32.le_s': ['<=', true], 'i32.le_u': ['<=', false],
  'i32.gt_s': ['>', true], 'i32.gt_u': ['>', false], 'i32.ge_s': ['>=', true], 'i32.ge_u': ['>=', false],
  'i32.eq': ['==', true], 'i32.ne': ['!=', true],
  'f64.lt': ['<', true], 'f64.le': ['<=', true], 'f64.gt': ['>', true], 'f64.ge': ['>=', true],
}

// A counter as a test reads it, of type T: `(local.get $i)`, `(local.tee $i V)` (`tee`: V), or a read of
// it shifted by a constant (`i + K`, `i - K`, `K + i`): { counter, tee, shift }, or null.
const counterOf = (n, type) => {
  if (isLocalGet(n) && typeof n[1] === 'string') return { counter: n[1], tee: null, shift: 0 }
  if (isArr(n) && n[0] === 'local.tee' && n.length === 3 && typeof n[1] === 'string') return { counter: n[1], tee: n[2], shift: 0 }
  if (!isArr(n) || n.length !== 3 || (n[0] !== `${type}.add` && n[0] !== `${type}.sub`)) return null
  // (a shift of 0 is no shift: identities fold before any pass reads the test)
  const k = (m) => { const v = type === 'i32' ? wordOf(m) : isArr(m) && m[0] === 'f64.const' && m[1] != null ? Number(m[1]) : null; return Number.isInteger(v) && v !== 0 ? v : null }
  if (isLocalGet(n[1]) && k(n[2]) != null) return { counter: n[1][1], tee: null, shift: n[0].endsWith('add') ? k(n[2]) : -k(n[2]) }
  if (n[0].endsWith('add') && isLocalGet(n[2]) && k(n[1]) != null) return { counter: n[2][1], tee: null, shift: k(n[1]) }
  return null
}

/** A test of a counter: C under any number of `i32.eqz` (`flips`), a comparison of a counter (counterOf)
 *  with a bound, the counter on `side` ('left', 'right'; unset, the left where it reads one, else the
 *  right). { op, rel, signed, type, flips, side, counter, tee, shift, bound }, as written: `counter +
 *  shift REL bound` on the left, `bound REL counter + shift` on the right. */
export function readTest(cond, side = null) {
  let flips = 0
  while (isArr(cond) && cond[0] === 'i32.eqz' && cond.length === 2) { flips++; cond = cond[1] }
  const r = isArr(cond) && cond.length === 3 ? RELATIONS[cond[0]] : null
  if (!r) return null
  const type = cond[0].slice(0, 3)
  const at = (s) => {
    const c = counterOf(cond[s === 'left' ? 1 : 2], type)
    return c && { op: cond[0], rel: r[0], signed: r[1], type, flips, side: s, counter: c.counter, tee: c.tee, shift: c.shift, bound: cond[s === 'left' ? 2 : 1] }
  }
  return side ? at(side) : at('left') ?? at('right')
}

/** A loop's exit test as the emitter writes it at the head, `(br_if $LABEL (i32.eqz CMP))`, CMP an
 *  ordering with the counter on its left (readTest); `label` null takes any. { counter, op, rel, signed,
 *  type, shift, bound }: the loop runs while `counter + shift REL bound`. */
export function readExit(stmt, label) {
  if (!isArr(stmt) || stmt[0] !== 'br_if' || (label != null && stmt[1] !== label)) return null
  const t = readTest(stmt[2], 'left')
  if (!t || t.flips !== 1 || t.tee || t.rel === '==' || t.rel === '!=') return null
  return { counter: t.counter, op: t.op, rel: t.rel, signed: t.signed, type: t.type, shift: t.shift, bound: t.bound }
}

// The step a bottom test tees back from a copy, `(local.tee $i (local.get $c))` (stepVia over the trip's
// statements before the test, `at` 'copy'): the counter written by the test alone, the copy by the trip alone.
const copiedStep = (loop, at, test) => {
  const body = loop.slice(2, at), step = stepVia(body, test.counter, test.tee[1])
  if (!step) return null
  const inBody = new Set(), inTest = new Set()
  for (const s of body) collectWrites(s, inBody)
  collectWrites(loop[at], inTest)
  if (inBody.has(test.counter) || inTest.has(step.via)) return null
  step.at = 'copy'
  return step
}

/** A loop's counted test, read off its WAT alone: { label, form, out, at, test, step }, or null. `form`
 *  'top': `(br_if OUT C)` first and `(br L)` last; 'bottom': `(br_if L C)` last. `at` the test's index,
 *  `test` C (readTest, the counter on `side`), `step` the counter's: the tee C reads (stepOf, `at`
 *  'test'), the copy of it a bottom test tees back (stepVia, `at` 'copy', `via` the copy: the trip
 *  before the test writes the counter nowhere, the test the copy nowhere) or a statement of the
 *  loop's list (readStep, `at` its index; the last of several). */
export function readLoop(loop, side = null) {
  const label = isArr(loop) && loop[0] === 'loop' && typeof loop[1] === 'string' && loop[1][0] === '$' ? loop[1] : null
  if (!label) return null
  const first = loop[2], last = loop[loop.length - 1]
  const top = isArr(last) && last[0] === 'br' && last.length === 2 && last[1] === label &&
    isArr(first) && first[0] === 'br_if' && first.length === 3 && typeof first[1] === 'string' && first[1] !== label
  if (!top && !(isArr(last) && last[0] === 'br_if' && last.length === 3 && last[1] === label)) return null
  const at = top ? 2 : loop.length - 1, test = readTest(loop[at][2], side)
  if (!test) return null
  let step = test.tee ? stepOf(test.counter, test.tee) : null
  if (step) step.at = 'test'
  else if (!top && isLocalGet(test.tee)) step = copiedStep(loop, at, test)
  if (!step) for (let i = 2; i < loop.length; i++) { const s = readStep(loop[i]); if (s && s.name === test.counter) { s.at = i; step = s } }
  return { label, form: top ? 'top' : 'bottom', out: top ? first[1] : null, at, test, step }
}

/**
 * Match increment shape `(local.set $X (i32.add (local.get $X) (i32.const C)))`,
 * the counter's step (C = 1) and the strided-pointer bumps (`p += stride`). Returns { name, c } or null.
 */
export function matchIncN(stmt) {
  const s = readStep(stmt)
  return s && s.op === 'i32.add' && s.by != null ? { name: s.name, c: s.by } : null
}

/** The step of `iv` that `body` leaves in `copy`, where it writes `copy` once an iteration and as
 *  that step (stepOf, `via` the copy): the step of a counter CSE folded into a body tee, read back
 *  as `iv = copy`. The one write must run on every pass, outside any arm, block or loop (`let y =
 *  x + 1; if (c) y = x + 2; x = y` is no step). */
function stepVia(body, iv, copy) {
  let writes = 0, step = null
  const visit = (n, sure) => {
    if (!isArr(n)) return
    if ((n[0] === 'local.set' || n[0] === 'local.tee') && n[1] === copy) {
      writes++
      if (sure) step = stepOf(iv, n[2])
    }
    const inner = sure && n[0] !== 'then' && n[0] !== 'else' && n[0] !== 'block' && n[0] !== 'loop'
    for (let i = 1; i < n.length; i++) visit(n[i], inner)
  }
  for (const s of body) visit(s, true)
  if (writes !== 1 || !step) return null
  step.via = copy
  return step
}

/** Whether that step is the unit one, `iv + 1`. */
export function stepsByOneVia(body, iv, copy) {
  const s = stepVia(body, iv, copy)
  return !!s && s.op === 'i32.add' && !s.swapped && s.by === 1
}

/**
 * Match `(br_if $LABEL (i32.eqz (i32.lt_{s,u} (local.get $I) BOUND)))`.
 * Returns { ind, bound } or null.
 */
export function matchExitBrIf(stmt, label) {
  const e = readExit(stmt, label)
  return e && e.type === 'i32' && e.rel === '<' && !e.shift && label != null ? { ind: e.counter, bound: e.bound } : null
}

/**
 * Walk node, collect set of local names that are written via local.set/local.tee
 * anywhere within. Used to detect loop-invariant locals.
 */
export function collectWrites(node, out) {
  walkAst(node, { enter: n => {
    const op = n[0]
    if ((op === 'local.set' || op === 'local.tee') && typeof n[1] === 'string') out.add(n[1])
  } })
}

/**
 * Return the FIRST kind of access for `name` in straight-line walk order.
 *   'write' — local.set/local.tee seen first
 *   'read'  — local.get seen first
 *   null    — not referenced
 */
/** How `body` first touches `name`, for lane classification. 'read': loop-carried
 *  (a reduction), not lane data. 'write': a lane-local. 'liveout': a
 *  lane-local the continuation reads (`last = a[i]`, returned after the loop) —
 *  the lift's v128 shadow never lands in the scalar, and at a trip count that is
 *  a multiple of the lane width no scalar tail runs to write it either, so the
 *  scalar keeps its entry value. Every recognizer classifies through this, so the
 *  gate is one place, not one copy per pass. null: never touched. */
export function laneAccess(body, name, outsideReads) {
  let kind = null
  for (const s of body) { const k = firstAccess(s, name); if (k) { kind = k; break } }
  // A write on one arm of a conditional leaves the previous iteration's value on
  // the other: a read the write does not reach on every path is loop-carried.
  if (kind === 'write' && readsBeforeWrite(body, name)) kind = 'read'
  return kind === 'write' && outsideReads?.has(name) ? 'liveout' : kind
}

/** Whether some path through one iteration of `body` reads `name` before
 *  writing it. Operands evaluate in order, a set's value before its write; past
 *  an `if` the name is written when both arms write it, past a block or a loop
 *  when every way out of it has. A body flat.js wrote holds loops of no label,
 *  which an `exit` alone leaves. */
export function readsBeforeWrite(body, name) {
  let carried = false
  // (the blocks and loops about: `def`, whether each way out met so far had it written)
  const about = []
  const leave = (label, def) => {
    const e = about.findLast(e => label == null ? e.flat : e.label === label)
    if (e) e.def = e.def == null ? def : e.def && def
  }
  const seq = (list, from, def) => { for (let i = from; i < list.length && !carried; i++) def = walk(list[i], def); return def }
  const walk = (n, def) => {
    if (carried || !isArr(n)) return def
    const op = n[0]
    if (op === 'local.get') { if (n[1] === name && !def) carried = true; return def }
    if (op === 'local.set' || op === 'local.tee') return seq(n, 2, def) || n[1] === name
    if (op === 'if') {
      let i = 1
      while (typeof n[i] === 'string' || (isArr(n[i]) && (n[i][0] === 'result' || n[i][0] === 'param'))) i++
      def = walk(n[i], def)
      const arm = (a) => isArr(a) && (a[0] === 'then' || a[0] === 'else') ? seq(a, 1, def) : def
      return arm(n[i + 1]) && arm(n[i + 2])
    }
    if (op === 'block' || op === 'loop') {
      const label = typeof n[1] === 'string' ? n[1] : null, e = { label, flat: op === 'loop' && label == null, def: null }
      about.push(e)
      const end = seq(n, label == null ? 1 : 2, def)
      about.pop()
      return e.flat ? e.def ?? end : op === 'loop' || e.def == null ? end : end && e.def
    }
    if (op === 'br_if') { def = seq(n, 2, def); leave(n[1], def); return def }
    if (op === 'exit') { def = walk(n[1], def); leave(null, def); return def }
    // (nothing follows these in their list)
    if (op === 'br') { def = seq(n, 2, def); leave(n[1], def); return true }
    if (op === 'br_table') { def = seq(n, 1, def); for (const l of n) if (typeof l === 'string') leave(l, def); return true }
    if (op === 'return' || op === 'unreachable') { seq(n, 1, def); return true }
    return seq(n, 1, def)
  }
  seq(body, 0, false)
  return carried
}

function firstAccess(node, name) {
  if (!isArr(node)) return null
  const op = node[0]
  // Walk children first — operands evaluate before the op. For local.set/tee
  // the VALUE child (idx 2) runs before the write, so a `local.get name` in
  // the value of `local.set name` is a read-before-write.
  if ((op === 'local.set' || op === 'local.tee') && node[1] === name) {
    if (node.length >= 3) {
      const r = firstAccess(node[2], name)
      if (r) return r
    }
    return 'write'
  }
  if (op === 'local.get' && node[1] === name) return 'read'
  for (let i = 1; i < node.length; i++) {
    const r = firstAccess(node[i], name)
    if (r) return r
  }
  return null
}

/**
 * Walk node, collect the set of local names TOUCHED (get/set/tee) anywhere within —
 * the union of read and written names. Every "classify each local in the loop body"
 * recognizer re-derived this exact
 * walk over the loop body before classifying names via `writes`/firstAccess; hoisted
 * here as the plan-level companion to collectWrites.
 */
export function collectReferencedNames(node, out) {
  walkAst(node, { enter: n => {
    const op = n[0]
    if ((op === 'local.get' || op === 'local.set' || op === 'local.tee') && typeof n[1] === 'string') out.add(n[1])
  } })
}

/**
 * Match the index-offset operand of a lane address — the part that scales the
 * induction variable inside `(i32.add base OFFSET)`. OFFSET is one of:
 *   (i32.shl (local.get IND) (i32.const K))            → strideLog2 K
 *   (local.get IND)                                    → strideLog2 0
 *   (local.tee $T <either of the above>)               → records $T
 *   (local.get $T)  where $T is a recorded offset-tee  → that tee's strideLog2
 *
 * The tee'd form arises from CSE: a map loop `b[i] = f(a[i])` over two distinct
 * base pointers shares one `i << K` offset (`(local.tee $T (i32.shl i K))` in
 * the first address, `(local.get $T)` in the second). `offsetTees` (Map
 * name→strideLog2) carries that across calls.
 *
 * Returns { strideLog2, teeName?: string } or null.
 */
// `allowTee` gates the CSE-tee unwrap — matchAffineAddr passes false to stay tee-free.
function matchLaneOffset(off, ind, offsetTees, allowTee = true) {
  if (isArr(off) && off[0] === 'local.get' && typeof off[1] === 'string' &&
      offsetTees && offsetTees.has(off[1])) {
    return { strideLog2: offsetTees.get(off[1]), teeName: null }
  }
  let teeName = null
  let n = off
  if (allowTee && isArr(n) && n[0] === 'local.tee' && n.length === 3) { teeName = n[1]; n = n[2] }
  // (i32.shl <ind-scaled> (i32.const K))
  if (isArr(n) && n[0] === 'i32.shl' && n.length === 3) {
    const k = constNum(n[2])
    if (k != null && k >= 0 && k <= 3 && isLocalGet(n[1], ind)) return { strideLog2: k, teeName }
  }
  // (local.get ind) — stride 1
  if (isLocalGet(n, ind)) return { strideLog2: 0, teeName }
  return null
}

/**
 * Mirror lane address: `base + ((INV − iv) << K)` — the DESCENDING twin of the
 * canonical lane address (symmetric fills: `inp[N−k] = lm`). INV is an i32
 * const or a bare local; the CALLER must verify a named INV is body-invariant
 * (not in the body writes set). f64 store sites only (2 lanes): the vector for
 * (iv, iv+1) mirrors to (INV−iv, INV−iv−1) — contiguous descending, stored as
 * one v128 at INV−iv−1 with the lanes swapped.
 */
export function matchMirrorAddr(addr, ind) {
  if (!isArr(addr) || addr[0] !== 'i32.add' || addr.length !== 3) return null
  for (const k of [1, 2]) {
    const off = addr[k]
    if (!isArr(off) || off[0] !== 'i32.shl' || off.length !== 3) continue
    const K = constNum(off[2])
    if (K == null || K < 0 || K > 3) continue
    const sub = off[1]
    if (!isArr(sub) || sub[0] !== 'i32.sub' || sub.length !== 3) continue
    if (!isLocalGet(sub[2], ind)) continue
    const inv = sub[1]
    const invName = isArr(inv) && inv[0] === 'local.get' && typeof inv[1] === 'string' ? inv[1] : null
    if (!invName && constNum(inv) == null) continue
    return { base: addr[k === 1 ? 2 : 1], invExpr: inv, invName, strideLog2: K }
  }
  return null
}

/**
 * Match an address expression `(i32.add base OFFSET)`, with optional outer
 * `(local.tee $A ...)`. OFFSET is matched by matchLaneOffset (which also
 * accepts a CSE'd `(local.tee $T (i32.shl ind K))` / `(local.get $T)` pair).
 * Also accepts `(local.get $A)` when $A is a previously-recorded address tee.
 *
 * Returns { strideLog2, base, teeName?, offsetTeeName?, viaLocal? } or null.
 *   `strideLog2` = K for i32.shl form, 0 for plain add form.
 *   `base` is the loop-invariant base subtree. `allowTee` threads to matchLaneOffset;
 *   matchAffineAddr passes false to stay tee-free.
 */
export function matchLaneAddr(addr, ind, addrLocals, offsetTees, allowTee = true) {
  let teeName = null
  let n = addr
  // (local.get $A) where $A holds a previously-tee'd FULL lane-address.
  if (isArr(n) && n[0] === 'local.get' && typeof n[1] === 'string' && addrLocals && addrLocals.has(n[1])) {
    const e = addrLocals.get(n[1])
    return { strideLog2: e.strideLog2, base: e.base, teeName: null, viaLocal: n[1] }
  }
  if (isArr(n) && n[0] === 'local.tee' && n.length === 3) {
    teeName = n[1]
    n = n[2]
  }
  if (!isArr(n) || n[0] !== 'i32.add' || n.length !== 3) return null
  const a = n[1], b = n[2]
  const off = matchLaneOffset(b, ind, offsetTees, allowTee)
  if (!off) return null
  return { strideLog2: off.strideLog2, base: a, teeName, offsetTeeName: off.teeName }
}

/**
 * A scalar i32 local that is ONLY ever assigned a lane offset — `(i32.shl ind K)`
 * (or bare `ind` for stride 0) — is a CSE'd offset shared across base pointers.
 * Returns the consistent strideLog2, or null if any write to it diverges.
 * This soundness check backs every `(local.get $T)` resolved via `offsetTees`.
 */
export function _offsetLocalStride(body, name, ind) {
  let stride = null, found = false, ok = true
  const inspect = n => {
    if (!isArr(n) || (n[0] !== 'local.tee' && n[0] !== 'local.set') || n[1] !== name || n.length !== 3) return
    found = true
    const v = n[2]
    let k = null
    if (isArr(v) && v[0] === 'i32.shl' && v.length === 3) {
      k = isLocalGet(v[1], ind) ? constNum(v[2]) : null
      if (k == null || k < 0 || k > 3) ok = false
    } else if (isLocalGet(v, ind)) {
      k = 0
    } else ok = false
    if (k != null) {
      if (stride == null) stride = k
      else if (stride !== k) ok = false
    }
  }
  for (const s of body) walkAst(s, { enter: inspect })
  return found && ok ? stride : null
}

// True if the tree contains any branch or return — control flow that a flattened value-block
// lift can't preserve (an early `br`/`return` out of the block changes which value is produced).
export const hasBranchOrReturn = (node) => {
  let found = false
  walkAst(node, { enter: n => {
    if (found) return false
    const op = n[0]
    if (op === 'br' || op === 'br_if' || op === 'br_table' || op === 'return') { found = true; return false }
  } })
  return found
}

// True if any node in the tree writes a global. When false for a loop body,
// every `global.get` inside it is loop-invariant — safe to splat for SIMD.
export const hasGlobalSet = (node) => {
  let found = false
  walkAst(node, { enter: n => { if (found) return false; if (n[0] === 'global.set') { found = true; return false } } })
  return found
}

// True if EXPR carries any side effect — a call, a memory store/op, or a global
// write. Used to reject an impure preamble we would otherwise clone (run twice).
// The memory's size is a read. `reads`: callees that only read, where the expression
// runs anyway (a preamble's second copy reads what its first did).
export const hasSideEffect = (node, reads = null) => {
  let found = false
  walkAst(node, { enter: n => {
    if (found) return false
    const op = n[0]
    if ((op === 'call' && !reads?.has(n[1])) || op === 'call_indirect' || op === 'global.set'
      || (typeof op === 'string' && (op.includes('.store') || op.startsWith('memory.') && op !== 'memory.size'))) { found = true; return false }
  } })
  return found
}

// True if any node in the tree is a call whose callee is not a `$math.*` pure
// helper. A non-pure call (writes a scratch global/memory) can mutate state that
// a per-pixel lane local — computed once, before the outer-pixel recognizers'
// per-lane epilogue re-runs the call — would then read stale, breaking bit-
// exactness. Every outer-pixel recognizer that lifts a per-pixel body (strip,
// iterated-reduce, conv-column) re-derived this exact scan over `obody` before
// admitting the shape; hoisted as the LoopPlan companion to hasGlobalSet.
// (tryPerPixelColor additionally exempts pureFuncMap-registered pure user
// functions — a recognizer-specific admission, kept local there.)
export const hasImpureCall = (node) => {
  let found = false
  walkAst(node, { enter: n => {
    if (found) return false
    if (n[0] === 'call' && typeof n[1] === 'string' && !n[1].startsWith('$math.')) { found = true; return false }
  } })
  return found
}
