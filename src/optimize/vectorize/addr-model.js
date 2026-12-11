import { nodeEqual as exprEq, nodeKey, walkAst } from '../../ast.js'
import { LOAD_OPS, STORE_OPS } from './lane-tables.js'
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

/** A loop's counted test, read off its WAT alone: { label, form, out, at, test, step }, or null. `form`
 *  'top': `(br_if OUT C)` first and `(br L)` last; 'bottom': `(br_if L C)` last. `at` the test's index,
 *  `test` C (readTest, the counter on `side`), `step` the counter's: the tee C reads (stepOf, `at`
 *  'test') or a statement of the loop's list (readStep, `at` its index; the last of several). */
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
  else for (let i = 2; i < loop.length; i++) { const s = readStep(loop[i]); if (s && s.name === test.counter) { s.at = i; step = s } }
  return { label, form: top ? 'top' : 'bottom', out: top ? first[1] : null, at, test, step }
}

/**
 * Match increment shape `(local.set $X (i32.add (local.get $X) (i32.const C)))`,
 * the counter's step (C = 1) and the strided-pointer bumps (`p += stride`) the
 * ramp-map recognizer must scale. Returns { name, c } or null.
 */
export function matchIncN(stmt) {
  const s = readStep(stmt)
  return s && s.op === 'i32.add' && s.by != null ? { name: s.name, c: s.by } : null
}

/** Whether `body` writes `copy` once an iteration, and only as `iv + 1`: the step of a
 *  counter CSE folded into a body tee, read back as `iv = copy`. The one write must run on
 *  every pass, outside any arm, block or loop (`let y = x + 1; if (c) y = x + 2; x = y` is
 *  no unit step). */
export function stepsByOneVia(body, iv, copy) {
  let writes = 0, plain = 0
  const visit = (n, sure) => {
    if (!isArr(n)) return
    if ((n[0] === 'local.set' || n[0] === 'local.tee') && n[1] === copy) {
      writes++
      if (sure && isArr(n[2]) && n[2][0] === 'i32.add' && isLocalGet(n[2][1], iv) && constNum(n[2][2]) === 1) plain++
    }
    const inner = sure && n[0] !== 'then' && n[0] !== 'else' && n[0] !== 'block' && n[0] !== 'loop'
    for (let i = 1; i < n.length; i++) visit(n[i], inner)
  }
  for (const s of body) visit(s, true)
  return writes === 1 && plain === 1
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
 *  (a reduction or a stencil), not lane data. 'write': a lane-local. 'liveout': a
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
 *  an `if` the name is written when both arms write it. */
export function readsBeforeWrite(body, name) {
  let carried = false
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
 * recognizer (tryVectorize, tryStencil, tryRampMap, tryToneMap) re-derived this exact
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
// The per-iteration element count P (≥2) of an array-of-structs index `P*ind`, or null. Accepts the
// `(i32.mul P ind)`/`(i32.mul ind P)` form (non-power-of-2 P — RGB's 3) AND the strength-reduced
// power-of-2 form `(i32.shl ind S)` = ind·2^S (a `const j = 2*i`/`4*i` folds to a shift — complex/
// RGBA). P is the ELEMENT stride, not a byte offset.
export function matchConstMulIV(node, ind) {
  if (!isArr(node) || node.length !== 3) return null
  if (node[0] === 'i32.mul') {
    let p = null
    if (isLocalGet(node[1], ind)) p = constNum(node[2])
    else if (isLocalGet(node[2], ind)) p = constNum(node[1])
    return (p != null && p >= 2 && p <= 64) ? p : null
  }
  if (node[0] === 'i32.shl' && isLocalGet(node[1], ind)) {
    const s = constNum(node[2])
    if (s != null && s >= 1 && s <= 6) return 1 << s   // ind·2^S, stride 2..64
  }
  return null
}

// `allowTee` gates the CSE-tee unwrap — matchAffineAddr passes false to stay tee-free.
export function matchLaneOffset(off, ind, offsetTees, allowAos, aosPix, idxTees, allowTee = true) {
  if (isArr(off) && off[0] === 'local.get' && typeof off[1] === 'string' &&
      offsetTees && offsetTees.has(off[1])) {
    return { strideLog2: offsetTees.get(off[1]), pixelStride: (aosPix && aosPix.get(off[1])) || 1, teeName: null }
  }
  let teeName = null
  let n = off
  if (allowTee && isArr(n) && n[0] === 'local.tee' && n.length === 3) { teeName = n[1]; n = n[2] }
  // (i32.shl <ind-scaled> (i32.const K))
  if (isArr(n) && n[0] === 'i32.shl' && n.length === 3) {
    const k = constNum(n[2])
    if (k != null && k >= 0 && k <= 3) {
      if (isLocalGet(n[1], ind)) return { strideLog2: k, pixelStride: 1, teeName }
      // AoS (array-of-structs / interleaved channels), P elements per iteration, element
      // byte-size 1<<K. Only under allowAos (tryVectorize gathers/scatters the lanes); every
      // other recognizer returns null here. Two shapes: the folded `(i32.mul P ind)`, and a
      // pixel-index local `(local.get $J)` with $J = P*ind (the `const j = P*i`, via idxTees).
      if (allowAos) {
        const p = matchConstMulIV(n[1], ind)
        if (p != null) return { strideLog2: k, pixelStride: p, teeName }
        if (isArr(n[1]) && n[1][0] === 'local.get' && idxTees && idxTees.has(n[1][1])) {
          const pj = idxTees.get(n[1][1])
          if (pj > 1) return { strideLog2: k, pixelStride: pj, teeName }
        }
      }
    }
    // POWER-OF-2 AoS stride: `a[P*i]` (P = 2,4,8 — complex/RGBA/…) folds `(P*i)<<3` to a single
    // `(i32.shl ind K)` with K = 3 + log2(P) > 3. The excess shift over the f64 element (3) is the
    // pixel stride. f64 lane only — scanForLoadsStores' `1<<strideLog2 === elemSize` gate keeps
    // strideLog2=3 (=8 bytes), so a folded narrower-lane stride can't be mis-accepted here.
    else if (allowAos && k != null && k >= 4 && k <= 9 && isLocalGet(n[1], ind)) {
      return { strideLog2: 3, pixelStride: 1 << (k - 3), teeName }
    }
  }
  // (local.get ind) — stride 1
  if (isLocalGet(n, ind)) return { strideLog2: 0, pixelStride: 1, teeName }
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
export function matchLaneAddr(addr, ind, addrLocals, offsetTees, allowAos, aosPix, idxTees, allowTee = true) {
  let teeName = null
  let n = addr
  // (local.get $A) where $A holds a previously-tee'd FULL lane-address.
  if (isArr(n) && n[0] === 'local.get' && typeof n[1] === 'string' && addrLocals && addrLocals.has(n[1])) {
    const e = addrLocals.get(n[1])
    return { strideLog2: e.strideLog2, pixelStride: e.pixelStride || 1, base: e.base, teeName: null, viaLocal: n[1] }
  }
  if (isArr(n) && n[0] === 'local.tee' && n.length === 3) {
    teeName = n[1]
    n = n[2]
  }
  if (!isArr(n) || n[0] !== 'i32.add' || n.length !== 3) return null
  const a = n[1], b = n[2]
  const off = matchLaneOffset(b, ind, offsetTees, allowAos, aosPix, idxTees, allowTee)
  if (!off) return null
  return { strideLog2: off.strideLog2, pixelStride: off.pixelStride || 1, base: a, teeName, offsetTeeName: off.teeName }
}

/**
 * Shared "base + (IDX << K)" address matcher for the tryGeneral* recognizers
 * (tryGeneralMap/tryGeneralStencil/tryGeneralReduce). tryStencil keeps its own
 * inline offset match: it predates the byte-lane arm below.
 *
 * `ivCoeff` is the caller's affine-in-IV solver: `affineIvCoeff` for the plain
 * map/reduce recognizers, the stencil index model's (wrap-select, float-domain
 * grid index) for the stencil ones. `offTees`/`addrTees` accumulate tee-CSE
 * bindings across one scan; `writes` is the loop scaffold's written-names set.
 */
function isInvariantBase(b, writes) {
  return (isArr(b) && b[0] === 'global.get') || (isLocalGet(b) && !writes.has(b[1]))
}

/** Affine-in-IV coefficient solver, i32 domain: 0 (loop-invariant), 1 (stride-1 — the IV,
 * or it ± a loop-invariant term, nested arbitrarily deep), or null (unprovable). `defs`
 * resolves a body temporary to the value its one definition gives it (indexDefs). */
export const affineIvCoeff = (incVar, writes, defs = null) => {
  const coeff = (n) => {
    if (isLocalGet(n)) return n[1] === incVar ? 1 : defs?.has(n[1]) ? coeff(defs.get(n[1])) : writes.has(n[1]) ? null : 0
    if (isI32Const(n)) return 0
    if (isArr(n) && n[0] === 'global.get') return 0
    if (isArr(n) && (n[0] === 'i32.add' || n[0] === 'i32.sub') && n.length === 3) {
      const a = coeff(n[1]), b = coeff(n[2])
      if (a == null || b == null) return null
      const c = n[0] === 'i32.add' ? a + b : a - b
      return c === 0 || c === 1 ? c : null
    }
    if (isArr(n) && n[0] === 'i32.mul' && n.length === 3)
      return coeff(n[1]) === 0 && coeff(n[2]) === 0 ? 0 : null
    if (isArr(n) && n[0] === 'local.tee' && n.length === 3) return coeff(n[2])
    return null
  }
  return coeff
}

/** An i32 address as an affine form in the counter, `{ c, k, key }`: the bytes it moves a pass
 *  (c), its constant (k) and its invariant leaves with their multipliers (key), over sums,
 *  differences, products by a constant and shifts by one, constants, globals, index temporaries
 *  and address tees (`defs`: indexDefs, addressTees) and locals the body does not write; null for
 *  anything else (a load, a local the body writes). `a[2 * (o + i) + 1]` over a Float64Array is
 *  c 16, k 8, key `la·1 lo·16`, however the emitter spelled it: two spellings of one address
 *  have one form. */
export const affineAddr = (incVar, writes, defs = null) => {
  const leaf = (x) => ({ c: 0, k: 0, t: new Map([[x, 1]]) })
  const scale = (f, m) => {
    if (!f) return null
    const t = new Map()
    for (const [x, v] of f.t) t.set(x, v * m)
    return { c: f.c * m, k: f.k * m, t }
  }
  const sum = (a, b, s) => {
    if (!a || !b) return null
    const t = new Map(a.t)
    for (const [x, v] of b.t) t.set(x, (t.get(x) || 0) + s * v)
    return { c: a.c + s * b.c, k: a.k + s * b.k, t }
  }
  const form = (n) => {
    if (isLocalGet(n)) return n[1] === incVar ? { c: 1, k: 0, t: new Map() } : defs?.has(n[1]) ? form(defs.get(n[1])) : writes.has(n[1]) ? null : leaf('l' + n[1])
    if (isI32Const(n)) return { c: 0, k: constNum(n), t: new Map() }
    if (isArr(n) && n[0] === 'global.get' && n.length === 2) return leaf('g' + n[1])
    if (isArr(n) && n[0] === 'i32.wrap_i64' && n.length === 2) return low(n[1])
    if (!isArr(n) || n.length !== 3) return null
    const op = n[0]
    if (op === 'local.tee') return form(n[2])
    if (op === 'i32.shl') return isI32Const(n[2]) ? scale(form(n[1]), 2 ** (constNum(n[2]) & 31)) : null
    if (op === 'i32.add') return sum(form(n[1]), form(n[2]), 1)
    if (op === 'i32.sub') return sum(form(n[1]), form(n[2]), -1)
    if (op === 'i32.mul') return isI32Const(n[2]) ? scale(form(n[1]), constNum(n[2])) : isI32Const(n[1]) ? scale(form(n[2]), constNum(n[1])) : null
    return null
  }
  // The low word of an i64 as a form of words: that of a sum or a difference is the sum or the
  // difference of theirs, of an extension the word extended, of an i64 local a leaf of its own,
  // so `i32.wrap_i64(row + i64.extend_i32_s(i))` moves as `i` does (an address is a word).
  const low = (n) => {
    if (!isArr(n)) return null
    const op = n[0]
    if ((op === 'i64.extend_i32_s' || op === 'i64.extend_i32_u') && n.length === 2) return form(n[1])
    if (op === 'i64.const' && n.length === 2) { const v = Number(n[1]); return Number.isSafeInteger(v) && Math.abs(v) < 2 ** 31 ? { c: 0, k: v, t: new Map() } : null }
    if (isLocalGet(n)) return writes.has(n[1]) || n[1] === incVar ? null : leaf('w' + n[1])
    if (op === 'i64.add' && n.length === 3) return sum(low(n[1]), low(n[2]), 1)
    if (op === 'i64.sub' && n.length === 3) return sum(low(n[1]), low(n[2]), -1)
    return null
  }
  return (n) => {
    const f = form(n)
    if (!f) return null
    const parts = []
    for (const [x, v] of f.t) if (v !== 0) parts.push(x + '·' + v)
    return { c: f.c, k: f.k, key: parts.sort().join(' ') }
  }
}

/** The body's index temporaries: an i32 local the body defines once, at its top level,
 *  before any read, and the continuation never reads (`const a = i + j, b = a + half`).
 *  Each iteration it holds exactly its definition's value, so an address through it is
 *  the definition's address. name → the defining value. */
export function indexDefs(body, fnLocals, outsideReads) {
  const defs = new Map(), count = new Map()
  for (const s of body) collectWriteCounts(s, count)
  for (const s of body) {
    if (!isArr(s) || s[0] !== 'local.set' || s.length !== 3 || typeof s[1] !== 'string') continue
    const name = s[1]
    if (fnLocals.get(name) !== 'i32' || count.get(name) !== 1 || outsideReads?.has(name)) continue
    if (laneAccess(body, name) === 'write') defs.set(name, s[2])
  }
  return defs
}
const collectWriteCounts = (node, out) => walkAst(node, { enter: n => {
  if ((n[0] === 'local.set' || n[0] === 'local.tee') && typeof n[1] === 'string') out.set(n[1], (out.get(n[1]) || 0) + 1)
} })

/** The body's address tees: an i32 local the body writes once, by a `(local.tee $t X)` the pass
 *  runs whatever its branches (outside a conditional's arms), read nowhere ahead of it in the
 *  order the pass evaluates (its own X included). Each read of it after the tee holds X's
 *  value, so an address through it is X's address (`px[o + i]`, `py[o + i]`: the emitter tees
 *  `o + i` at the first read and reads it at the second). What the loop leaves in it is the
 *  legality's (legality.js: a local read past the loop declines a lift that does not land it).
 *  name → X. */
export function addressTees(body, fnLocals) {
  const count = new Map(), tees = new Map(), early = new Set(), done = new Set()
  for (const s of body) collectWriteCounts(s, count)
  const visit = (n, armed) => {
    if (!isArr(n)) return
    const op = n[0]
    if (op === 'local.get') { if (typeof n[1] === 'string' && !done.has(n[1])) early.add(n[1]); return }
    if ((op === 'local.tee' || op === 'local.set') && typeof n[1] === 'string' && n.length === 3) {
      visit(n[2], armed)
      if (op === 'local.tee' && !armed && count.get(n[1]) === 1 && fnLocals.get(n[1]) === 'i32' && !early.has(n[1])) tees.set(n[1], n[2])
      done.add(n[1])
      return
    }
    // (an arm runs on some passes; so may whatever follows a branch inside a block)
    const arms = armed || op === 'then' || op === 'else' || ((op === 'block' || op === 'loop') && hasBranchOrReturn(n))
    for (let i = 1; i < n.length; i++) visit(n[i], arms)
  }
  for (const s of body) visit(s, false)
  return tees
}

/** Resolve one `(IDX << K)` offset operand — tee-CSE via `offTees`, `ivCoeff(IDX)
 * === 1` proving the affine coefficient; a bare coefficient-1 affine offset with
 * no shift at all also matches (a stride-1/byte lane's `i*1` is a no-op the
 * compiler never wraps in `i32.shl 0`) — dead for tryGeneralReduce in practice
 * (no i8/i16 REDUCE_CANON entry) but kept for parity, exactly as the ported
 * comment at its call site says. */
function matchStrideOffset(off, expectStride, offTees, ivCoeff) {
  let ot = null, o = off
  if (isArr(o) && o[0] === 'local.tee' && o.length === 3) { ot = o[1]; o = o[2] }
  if (isLocalGet(o) && offTees.has(o[1])) return { idx: offTees.get(o[1]) }
  if (isArr(o) && o[0] === 'i32.shl' && o.length === 3 && isI32Const(o[2]) && (1 << o[2][1]) === expectStride && ivCoeff(o[1]) === 1) {
    if (ot) offTees.set(ot, o[1])
    return { idx: o[1] }
  }
  if (expectStride === 1 && ivCoeff(o) === 1) { if (ot) offTees.set(ot, o); return { idx: o } }
  return null
}

/** Resolve `(i32.add base OFFSET)` (either operand order), or a previously
 * tee'd full address via `addrTees`. `base` must be `isInvariantBase` (a
 * `global.get`, or a `local.get` never in `writes`). Returns `{ base, idx }`
 * or null — same shape as `matchLaneAddr`'s `{ base, strideLog2, … }`, minus
 * the AoS/mirror generality this simpler affine-only proof doesn't need. */
export function matchStrideAddr(addr, expectStride, writes, offTees, addrTees, ivCoeff) {
  let teeName = null, n = addr
  if (isArr(n) && n[0] === 'local.tee' && n.length === 3) { teeName = n[1]; n = n[2] }
  if (isLocalGet(n) && addrTees.has(n[1])) { const e = addrTees.get(n[1]); if (teeName) addrTees.set(teeName, e); return e }
  if (!isArr(n) || n[0] !== 'i32.add' || n.length !== 3) return null
  for (const [bi, oi] of [[1, 2], [2, 1]]) {
    if (!isInvariantBase(n[bi], writes)) continue
    const om = matchStrideOffset(n[oi], expectStride, offTees, ivCoeff)
    if (om) { const e = { base: n[bi], idx: om.idx }; if (teeName) addrTees.set(teeName, e); return e }
  }
  return null
}

/**
 * A scalar i32 local that is ONLY ever assigned a lane offset — `(i32.shl ind K)`
 * (or bare `ind` for stride 0) — is a CSE'd offset shared across base pointers.
 * Returns the consistent strideLog2, or null if any write to it diverges.
 * This soundness check backs every `(local.get $T)` resolved via `offsetTees`.
 */
export function _offsetLocalStride(body, name, ind, allowAos, idxTees) {
  let stride = null, found = false, ok = true, pix = null
  const inspect = n => {
    if (!isArr(n) || (n[0] !== 'local.tee' && n[0] !== 'local.set') || n[1] !== name || n.length !== 3) return
    found = true
    const v = n[2]
    let k = null
    if (isArr(v) && v[0] === 'i32.shl' && v.length === 3) {
      const kk = constNum(v[2])
      // Power-of-2 AoS offset local `(i32.shl ind K)` with K>3 — matches matchLaneOffset's
      // power-of-2 arm: element shift 3, pixel stride 2^(K-3). Verify all writes share one P.
      if (allowAos && isLocalGet(v[1], ind) && kk != null && kk >= 4 && kk <= 9) {
        k = 3; const p = 1 << (kk - 3); if (pix == null) pix = p; else if (pix !== p) ok = false
      }
      else if (isLocalGet(v[1], ind)) { k = kk; if (k == null || k < 0 || k > 3) ok = false }
      else if (allowAos && kk != null && kk >= 0 && kk <= 3) {
        // AoS offset local (i32.shl <P·ind> K) — folded `(i32.mul P ind)` or a pixel-index
        // local `(local.get $J)` with $J = P·ind (idxTees). Verify every write shares one P.
        let p = matchConstMulIV(v[1], ind)
        if (p == null && isArr(v[1]) && v[1][0] === 'local.get' && idxTees && idxTees.get(v[1][1]) > 1) p = idxTees.get(v[1][1])
        if (p != null) { k = kk; if (pix == null) pix = p; else if (pix !== p) ok = false }
        else ok = false
      } else ok = false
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

// ---- BodyModel (.work/evidence.md §BodyModel §2) — slices 1-3 landed -------------
//
// One shared per-block record generalizing three independent private discovery predicates
// (`_offsetLocalStride`/`_isAddressLocal`/`_isPixelIndexLocal`) plus `matchMirrorAddr` into a
// single per-name write-shape classification (`addrTable`), and a per-load/store-SITE resolved
// address table (`siteAccess`) + base-identity partition (`aliasClass`) built on top of it.
// Consumers so far (slice 3): tryReduceBitExact + tryRampMap read `bl.addrTable`/
// `bl.siteAccess`; the incremental trio (slices 5-7) still reads its own private derivations.
// JZ_DEBUG_INVARIANTS shadow-asserts (`assertBodyModelSound`, below) prove the generalization
// agrees with the private predicates it will eventually let recognizers retire, on every block
// this compiler matches — see the design doc §6 "silently widening acceptance" risk this exists
// to catch BEFORE any recognizer depends on it.

// One name's write-shape classification against EVERY write of `name` in `body` — generalizes
// `_offsetLocalStride` (offset)/`_isAddressLocal` (fullAddr)/`_isPixelIndexLocal` (idxTee)/
// `matchMirrorAddr` (mirror, applied to the tee/set VALUE rather than a store address) into one
// per-name walk instead of four. A name is admitted for a kind only when EVERY write agrees on
// the SAME concrete shape (same base by structural identity, same strideLog2, same pixelStride/
// invName) — strictly no LOOSER than the classification-only booleans it generalizes, which
// never resolve a concrete offset from their answer and so were safe to accept "always shaped
// like K, but with a different base/stride per write" (a case that can't arise from a single
// address-tee's or pixel-index local's realistic single-definition-per-iteration form). A shared
// table that `siteAccess` will resolve concrete addresses FROM needs the stronger single-value
// guarantee, so this narrowing is deliberate; `assertBodyModelSound` measures it as a no-op on
// the full corpus rather than asserting it away.
// `writes` is EVERY local.set/local.tee node targeting `name` anywhere in the block (collected
// once by buildAddrTable's phase 1, below) — table-local: no re-walk of `body` per name.
function classifyAddrLocal(writes, name, ind) {
  // 'offset': reused verbatim from _offsetLocalStride, given the pre-collected write list as
  // its pseudo-body (the same "synthetic single-write body" shape tryVectorize/tryMemCopyFill's
  // own private incremental scans already pass it) — so addrTable's offset-kind entries stay
  // byte-identical to the old deriveOffsetTees output BY CONSTRUCTION, just without re-deriving
  // `writes` from scratch per name.
  const off = _offsetLocalStride(writes, name, ind)
  if (off != null) return { kind: 'offset', strideLog2: off, pixelStride: 1 }

  let fullAddr = null, fullOk = true, fullFound = false
  let idx = null, idxOk = true, idxFound = false
  let mirror = null, mirrorOk = true, mirrorFound = false

  for (const n of writes) {
    const v = n[2]
    fullFound = true
    const m = matchLaneAddr(['local.tee', name, v], ind)
    if (m) {
      if (!fullAddr) fullAddr = { strideLog2: m.strideLog2, base: m.base }
      else if (fullAddr.strideLog2 !== m.strideLog2 || !exprEq(fullAddr.base, m.base)) fullOk = false
    } else fullOk = false

    idxFound = true
    const p = matchConstMulIV(v, ind)
    if (p != null) { if (idx == null) idx = p; else if (idx !== p) idxOk = false }
    else idxOk = false

    mirrorFound = true
    const mm = matchMirrorAddr(v, ind)
    if (mm) {
      if (!mirror) mirror = { strideLog2: mm.strideLog2, base: mm.base, invName: mm.invName }
      else if (mirror.strideLog2 !== mm.strideLog2 || mirror.invName !== mm.invName || !exprEq(mirror.base, mm.base)) mirrorOk = false
    } else mirrorOk = false
  }

  if (fullFound && fullOk && fullAddr) return { kind: 'fullAddr', strideLog2: fullAddr.strideLog2, pixelStride: 1, base: fullAddr.base }
  if (idxFound && idxOk && idx != null) return { kind: 'idxTee', strideLog2: null, pixelStride: idx }
  if (mirrorFound && mirrorOk && mirror) return { kind: 'mirror', strideLog2: mirror.strideLog2, pixelStride: 1, base: mirror.base, invName: mirror.invName }
  return null
}

// The affine access table (design §2): every scalar i32 local in `body` whose write shape is
// provably-consistent, keyed by name. Phase 1 is ONE walk collecting every local.set/local.tee
// write node, BUCKETED BY NAME — the evidence phase 2 (classifyAddrLocal, above) classifies
// against; phase 2 is then table-local (reads its name's own write list, never re-walks
// `body`). Re-walking `body` once per candidate name inside classifyAddrLocal would be
// quadratic in loop-body size × candidate-local count; bucketing by name up front keeps this
// linear. Both phases are pure functions of (body, ind) — order-independent, per design §3's
// "collect every tee-definition first, resolve second" argument.
function buildAddrTable(body, ind) {
  const writesByName = new Map()
  const gather = n => {
    if ((n[0] === 'local.set' || n[0] === 'local.tee') && typeof n[1] === 'string' && n.length === 3) {
      let list = writesByName.get(n[1])
      if (!list) writesByName.set(n[1], list = [])
      list.push(n)
    }
  }
  for (const s of body) walkAst(s, { enter: gather })
  const addrTable = new Map()
  for (const [name, writes] of writesByName) {
    const e = classifyAddrLocal(writes, name, ind)
    if (e) addrTable.set(name, e)
  }
  return addrTable
}

// Projects addrTable's offset-kind subset to the plain `Map<name, strideLog2>` shape
// matchLaneAddr's `offsetTees` parameter expects — this projection is the SOLE construction of
// that table: `bodyFacts` derives `bl.offsetTees` FROM `bl.addrTable` via this function instead
// of computing it twice, so the two can never diverge. tryRampMap's own private `addrLocals`
// (recordAddrTees — an in-place-map CSE'd full-address tee, genuinely recognizer-private per
// the design's terminal verdict) still combines with this at each matchLaneAddr call; only the
// offsetTees half is BodyModel-sourced.
function offsetTeesFromAddrTable(addrTable) {
  const m = new Map()
  for (const [name, e] of addrTable) if (e.kind === 'offset') m.set(name, e.strideLog2)
  return m
}

// Per-load/store SITE resolved access (design §2): re-runs matchLaneAddr against the FROZEN
// `offsetTees` table (read-only lookup) instead of a live-mutation map — the plain, non-AoS query
// shape tryReduceBitExact/tryRampMap's non-recordAddrTees call sites already make: `node[1]`
// RAW (empty addrLocals: neither consumer resolves a `(local.get $A)` full-address-tee today; NO
// memarg unwrap: neither consumer ever unwraps a folded `offset=N` memarg either — tryReduceBitExact
// has no store path at all, tryRampMap's own store-shape gate requires `length===3`, rejecting the
// 4-element memarg form outright — so a memarg-carrying site correctly gets NO entry here, matching
// their existing silent-bail on such nodes exactly; unwrapping would be a WIDER acceptance than
// either consumer has ever had, precisely the "silently widening" risk the design's §6 flags).
function buildSiteAccess(body, ind, offsetTees) {
  const siteAccess = new WeakMap()
  const recordSite = node => {
    if (!isArr(node)) return
    const op = node[0]
    if (LOAD_OPS[op] || STORE_OPS[op]) {
      const m = matchLaneAddr(node[1], ind, undefined, offsetTees)
      if (m) siteAccess.set(node, { base: m.base, strideLog2: m.strideLog2, pixelStride: m.pixelStride || 1, teeName: m.teeName || null })
    }
  }
  for (const s of body) walkAst(s, { enter: recordSite })
  return siteAccess
}

// Partition of every access base in siteAccess into equivalence classes (design §4, v1 scope: the
// static base-identity fact only — no dependence-edge graph, see §4/§7).
// SOUNDNESS: two classes may be DISTINCT only under an existing proof (distinctParams, separate
// fresh allocations, neverGrown anchors — none of these are threaded through here yet, and the
// HIR provenance link is a shadow-assert with no consumer, so it does not supply a distinctness
// proof either); absent proof, different bases are UNKNOWN aliasing and must conservatively
// share one class — `let b = a` gives two names for one base, so a per-base partition would
// manufacture a distinctness proof out of a rename. Same-base positivity ("provably the same
// base") doesn't need a partition: compare base identity directly. Until a real proof channel is
// threaded, the sound answer is the single universal class — a CONSTANT. A per-site base-key
// collection (a structural serialization per load/store site) is only worth building in
// buildSiteAccess once a points-to consumer actually partitions on it — building it against a
// constant class would be pure dead production cost.
const ALIAS_CLASS_UNIVERSAL = { get: () => 0 }
function buildAliasClass() {
  return ALIAS_CLASS_UNIVERSAL
}

export function buildBodyModel(body, ind) {
  const addrTable = buildAddrTable(body, ind)
  const offsetTees = offsetTeesFromAddrTable(addrTable)
  const siteAccess = buildSiteAccess(body, ind, offsetTees)
  const aliasClass = buildAliasClass()
  return { addrTable, offsetTees, siteAccess, aliasClass }
}

// JZ_DEBUG_INVARIANTS-gated proof that BodyModel's generalized tables agree with the private
// predicates/queries they generalize, on every block this compiler ever matches (battery + bench
// corpus + self-compile — see .work/archive/todo.md's LOOPPLAN BODYMODEL SLICE 1 entry for the measured
// counts). Throws on the first divergence found — a widening or narrowing in the generalization
// is a correctness question to answer BEFORE any recognizer can depend on the shared table, not
// a warning to log past. No-op unless JZ_DEBUG_INVARIANTS=1 (DBG_INVARIANTS), zero production cost.
export function assertBodyModelSound(body, ind, bm) {
  const { addrTable, offsetTees, siteAccess } = bm
  // (a) No check here: `offsetTees` is DERIVED from `addrTable` (see `offsetTeesFromAddrTable`,
  // `buildBodyModel`), so the two can never diverge — comparing them would just compare
  // addrTable to itself. A check is only meaningful while two independent constructions coexist;
  // once one is defined in terms of the other, asserting their agreement is vacuous.

  // (b) fullAddr/idxTee classification vs the private predicates they generalize — addrTable is
  // allowed to be a STRICTER subset (see classifyAddrLocal's doc) but never a WIDER one: every
  // addrTable entry must be a case the private predicate also accepts.
  const names = new Set()
  const gather = n => {
    if ((n[0] === 'local.set' || n[0] === 'local.tee') && typeof n[1] === 'string') names.add(n[1])
  }
  for (const s of body) walkAst(s, { enter: gather })
  for (const name of names) {
    const e = addrTable.get(name)
    if (e && e.kind === 'fullAddr' && !_isAddressLocal(body, name, ind))
      throw new Error(`BodyModel addrTable fullAddr entry for ${name} not accepted by _isAddressLocal`)
    if (e && e.kind === 'idxTee' && !_isPixelIndexLocal(body, name, ind))
      throw new Error(`BodyModel addrTable idxTee entry for ${name} not accepted by _isPixelIndexLocal`)
  }

  // (c) siteAccess reproduces the plain (non-AoS, no addrLocals) matchLaneAddr query
  // tryReduceBitExact/tryRampMap's non-recordAddrTees paths already make at every
  // load/store site — a fresh re-derivation compared against the built table (the same
  // cache-freshness-assert shape as analyze.js's assertBodyFactsFresh).
  const assertSite = node => {
    if (!isArr(node)) return
    const op = node[0]
    if (LOAD_OPS[op] || STORE_OPS[op]) {
      const ref = matchLaneAddr(node[1], ind, undefined, offsetTees)
      const got = siteAccess.get(node)
      const refKey = ref ? `${ref.strideLog2}|${nodeKey(ref.base)}|${ref.pixelStride || 1}|${ref.teeName || ''}` : null
      const gotKey = got ? `${got.strideLog2}|${nodeKey(got.base)}|${got.pixelStride || 1}|${got.teeName || ''}` : null
      if (refKey !== gotKey)
        throw new Error(`BodyModel siteAccess diverges at a load/store site: ref=${refKey} got=${gotKey}`)
    }
  }
  for (const s of body) walkAst(s, { enter: assertSite })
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
// `reads`: callees that only read, where the expression runs anyway (a preamble's
// second copy reads what its first did).
export const hasSideEffect = (node, reads = null) => {
  let found = false
  walkAst(node, { enter: n => {
    if (found) return false
    const op = n[0]
    if ((op === 'call' && !reads?.has(n[1])) || op === 'call_indirect' || op === 'global.set'
      || (typeof op === 'string' && (op.includes('.store') || op.startsWith('memory.')))) { found = true; return false }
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

// True if the tree holds a nested loop, an indirect call or a call to anything but a
// `$math.*` helper: a leaf map/stencil body is straight-line lane arithmetic, and a
// nested loop's loads would be misread as neighbour reads.
export const hasNestedLoopOrCall = (node) => {
  let found = false
  walkAst(node, { enter: x => {
    if (found) return false
    if (x[0] === 'loop' || (x[0] === 'call' && (typeof x[1] !== 'string' || !x[1].startsWith('$math.'))) || x[0] === 'call_indirect') { found = true; return false }
  } })
  return found
}

// Scalar locals that are ALWAYS computed as `(i32.add base (i32.shl ind K))`
// or aliased to such an address are "address tees", not lane data. They stay
// scalar i32 in the lifted body.
export function _isAddressLocal(body, name, ind) {
  let onlyAsAddrTee = true
  let foundTee = false
  const inspect = n => {
    if (!isArr(n) || (n[0] !== 'local.tee' && n[0] !== 'local.set') || n[1] !== name) return
    foundTee = true
    // A set is checked through the equivalent tee-shaped matcher.
    const m = matchLaneAddr(['local.tee', name, n[2]], ind)
    if (!m) onlyAsAddrTee = false
    return false
  }
  for (const s of body) walkAst(s, { enter: inspect })
  return foundTee && onlyAsAddrTee
}

// A pixel-INDEX local — every write is `(i32.mul P ind)` — is the `const j = P*i` of an
// AoS loop (feeds channel addresses `base + ((j+c)<<K)`). Classified as 'addr' so the lift
// keeps it a recomputed scalar i32, never a v128 lane. (Only tryVectorize consults this.)
export function _isPixelIndexLocal(body, name, ind) {
  let found = false, ok = true
  const inspect = n => {
    if (!isArr(n) || (n[0] !== 'local.set' && n[0] !== 'local.tee') || n[1] !== name || n.length !== 3) return
    found = true
    if (matchConstMulIV(n[2], ind) == null) ok = false
    return false
  }
  for (const s of body) walkAst(s, { enter: inspect })
  return found && ok
}
