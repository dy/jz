/**
 * Typed-array loop-versioning: the single-loop scan for the 'for'/'while' emitter.
 * `typedStaticLen`/`typedIdxProven` are the typed-array provenance queries every
 * bounds-proof family in `type/` ultimately answers through; `versionableTypedFor`
 * is the candidate scan that finds typed accesses a runtime guard could make
 * unchecked, using the affine/monotone-cursor helper machinery below it. The
 * nest-level lift built on top of `versionableTypedFor` lives in
 * `loop-versioning-nest.js` (a one-directional dependency — see
 * `.work/archive/type-split.md` for why the rest stays one file).
 *
 * Other written locals of fixed nonnumeric kinds keep their original binding in both arms; loop
 * versioning must not create aliases of a private string builder.
 *
 * @module type/loop-versioning
 */
import { isReassigned, ASSIGN_OPS as WRITE_OPS, walkAst, someDeep, nodeKey, nodeEqual } from '../ast.js'
import { ctx, getFactStore } from '../ctx.js'
import { isNullable } from '../summary/kind.js'
import { repOf, keptLen, intCertainOf } from '../reps.js'
import { typedStorageNameCtor, ownTypedMember } from '../typed-context.js'
import { typedElemCtor, keepsTypedLength } from '../typed-provenance.js'
import { intLiteralValue, intExprRange, constIntExpr, counterInit } from '../static.js'
import {
  idxKey, typedIndexKnown, activeBoundsAssumption, redeclaresName, lengthRecv,
  isUnitIncrement, isUnitDecrement, writesOf, stepsWord, minAdvanceBudget, maxAdvanceBudget,
} from './canonical-bounds.js'
import { intervalProvenIdx, intervalIdxRanges } from './interval-proof.js'
import { exprType } from './expr-type.js'
import { containsNestedClosure } from './loop-unroll.js'
import { frameRoots } from '../function.js'
import { runsCode, runsUnnamed } from '../evaluation-effects.js'

/** name => whether no code `roots` run beside their own text may write it: a call's, an
 *  accessor's or a conversion's. It cannot replace an uncaptured local, but may give a global
 *  or a cell a shorter buffer or a nullish value, or move a counter kept in one. */
export function heldThroughCalls(roots) {
  const cache = new Map()
  return name => {
    if (ctx.func.locals?.has(name) && !ctx.func.boxed?.has(name)) return true
    if (cache.has(name)) return cache.get(name)
    const seen = new Set()
    const moves = (root, owner) => runsUnnamed(ctx.summary?.at(owner), root, callee => {
      const fn = ctx.funcs.map?.get(callee)
      // (a host function may call an export back)
      if (!fn?.body || fn.raw) return true
      if (seen.has(fn)) return false
      seen.add(fn)
      return frameRoots(fn).some(r => isReassigned(r, name) || moves(r, fn.sig))
    })
    const held = !roots.some(root => moves(root, ctx.func.current))
    cache.set(name, held)
    return held
  }
}
/** name => whether the loop holds it: neither a write of its own nor a call replaces it. */
export function stableLoopNames(body, cond, step) {
  const roots = [body, cond, step], held = heldThroughCalls(roots)
  return name => !roots.some(root => isReassigned(root, name)) && !redeclaresName(body, name) && held(name)
}

/** Static element count for `new T(<int literal>)` / `new T([literals…])` and
 *  their length-preserving method chains, or null for views (buffer, off, len),
 *  buffer/array copies, ternaries and computed sizes.
 *  Typed arrays are FIXED-LENGTH, so a binding's length is exactly as stable as its
 *  ctor — the tracker applies the same multi-def invalidation to both. */
export function typedStaticLen(rhs) {
  if (Array.isArray(rhs) && rhs[0] === '()' && Array.isArray(rhs[1]) && rhs[1][0] === '.' &&
      keepsTypedLength(rhs[1][2])) return ownTypedMember(ctx.summary, rhs[1][2]) === null ? typedStaticLen(rhs[1][1]) : null
  const ctor = typedElemCtor(rhs)
  if (!ctor || !ctor.endsWith('Array')) return null
  const args = rhs[2]
  if (args === undefined) return 0
  if (Array.isArray(args) && args[0] === ',') return null        // view form
  const n = constIntExpr(args)
  if (n != null) return n >= 0 ? n : null
  // `new T([a,b,c])` — BOTH literal shapes: parse-time `['[]', [',', …]]` (the
  // module-scope infer site) and post-prepare `['[', …elems]` (the analyze tracker).
  if (Array.isArray(args) && args[0] === '[]' && args.length === 2) {
    const inner = args[1]
    return inner === undefined ? 0
      : Array.isArray(inner) && inner[0] === ',' ? inner.length - 1 : 1
  }
  if (Array.isArray(args) && args[0] === '['
      && !args.slice(1).some(e => Array.isArray(e) && e[0] === '...')) return args.length - 1
  return null
}

// constIntExpr relocated to static.js (audit: two diverging implementations —
// this one skipped unary minus and bypassed static.js's repOf-through-
// intLiteralValue chain). Consumers here (typedStaticLen above, typedIdxProven
// below) import the shared static.js version — see its doc comment there.

/** `recv[idx]` proven by the interval walk (typedIdxProven class 5), which
 *  models integer values only, or by a versioning guard (class 4), which tests
 *  every f64 term of the index integral and within ±2^31: the key names an
 *  element, it needs no test of its own. */
export function typedIdxWhole(recv, idx, node = null) {
  if (typeof recv !== 'string') return false
  if (activeBoundsAssumption(ctx, recv, idx)) return true
  const ip = intervalProvenIdx(ctx)
  return node != null && node[1] === recv && node[2] === idx && ip.has(node) || ip.has(idxKey(recv, idx))
}

/** The count of the typed array the emission temp `recv` holds where it holds an element of an
 *  array whose every typed element has one count (`tables[i]`, past the read's own check:
 *  module/array.js; summary elemTypedLenOf), else null. */
export function heldElemLen(recv) {
  const view = ctx.summary?.at(ctx.func.current), e = view?.heldExpr?.(recv)
  return Array.isArray(e) && e[0] === '[]' && e.length === 3 ? view.elemTypedLenOf(e[1]) : null
}

/** `recv[idx]` provably within [0, recv.length) for a typed receiver — the gate the
 *  checked `.typed:[]` forms and the identity folds share. Proof classes:
 *  1. the canonical-loop structural pair (inBoundsArrIdx);
 *  2. a literal index against the binding's STATIC length (ctx.func.typedLen /
 *     ctx.scope.globalTypedLen — `new T(<n>)`, tracker-invalidated on redef);
 *  3. the masked form `x & m` / `m & x` (ToInt32 & clears the sign for m ≥ 0, so the
 *     result is in [0, m]) with m < that static length;
 *  4. a versioned-loop assumption (ctx.types.assumedBounds) — the emitter is inside
 *     the guarded arm of a loop whose runtime extent check covers exactly this
 *     (recv, idx) pair (see versionableTypedFor / the 'for' emitter);
 *  5. the static interval walk (intervalProvenIdx) — const-bound nests whose index
 *     chains (incl. the clamp idiom) provably fit a static receiver length; given
 *     the access `node` being emitted, that node's own occurrence proof counts
 *     even where a twin of its key is unprovable;
 *  6. the extent test of a loop versioned in the source (compile/twin-locals.js),
 *     which proves the fast copy's own access nodes. */
export function typedIdxProven(recv, idx, node = null) {
  if (typeof recv !== 'string') return false
  const ownNode = node != null && node[1] === recv && node[2] === idx
  if (ownNode && getFactStore().guardProven.has(node)) return true
  // Version guards validate integral entry values and every cursor advance.
  if (activeBoundsAssumption(ctx, recv, idx)) return true
  // 8. the program summary holds this read inside the count (src/summary
  //    `typedReadPresent`: a view of a sized buffer, an index a module constant
  //    fixes, a counter its loop bounds by the array's own length).
  const integral = exprType(idx, ctx.func.locals) === 'i32' ||
    (typeof idx === 'string' && intCertainOf(idx)) || intExprRange(idx) != null
  if (integral && ownNode && ctx.summary?.at(ctx.func.current)?.presentTypedRead?.(node)) return true
  // Range-only loop facts need an integer value. The interval interpreter below
  // proves both at the access, including a parameter overwritten by a bit mask.
  if (integral && typedIndexKnown(ctx, recv, idx)) return true
  const ip = intervalProvenIdx(ctx)
  if (ownNode && ip.has(node) || ip.has(idxKey(recv, idx))) return true
  const len = ctx.func.typedLen?.get(recv) ?? ctx.scope?.globalTypedLen?.get(recv)
    ?? ctx.func.localReps?.get(recv)?.arrayLen ?? keptLen(recv) ?? heldElemLen(recv)
  if (len == null) return false
  // 7. refined-range proof: an i32-typed index whose closed hull (branch-local
  //    compare refinements ∩ ranged decl reps ∩ const chains) fits [0, len).
  //    The i32 gate makes the int-tightened refinement bounds sound (a
  //    fractional value cannot type i32).
  if (exprType(idx, ctx.func.locals) === 'i32') {
    const r = intExprRange(idx)
    if (r && r[0] >= 0 && r[1] < len) return true
  }
  return false
}



/** Decompose `idx` as `a*iv + Σ k·slot + bConst`: a literal iv-coefficient, any
 *  count of body-invariant terms each with a literal coefficient (`slots`), an
 *  int constant. `env` maps single-def body-let names to their own affine forms
 *  (`const j = 3*i` → uses of `j`, `j+1` resolve through it). Additive combine
 *  over `+`/`-`/literal-`*`. The kernel shapes: `i`, `3*i+1` (AoS), `i+j+half`
 *  via env (butterfly), `irow+kx` (conv), `p-(a+i)+m` (a ring's second run),
 *  plain invariant `base` (a = 0). */
export function affineIdxOfIV(idx, iv, body, env) {
  // Each guard admits integer terms within ±2^31. Reassociation is valid
  // only while every intermediate is exact in Number arithmetic: a later
  // cancellation cannot recover low bits lost by an earlier wide product.
  // `word`: what literals add to the word the form holds (undefined: it holds none). A word that
  // wrapped is a whole number of 2^32 from its sum, which is 2^31 or more in size: with no more than
  // this added the sum lies outside every array too (the longest holds under 2^31 - 8 elements).
  const exact = r => Number.isSafeInteger(Math.abs(r.bConst) + 2147483648 *
    (Math.abs(r.a) + r.slots.reduce((sum, t) => sum + Math.abs(t.k), 0)))
    && (r.word === undefined || r.word >= -8 && r.word <= 2147483647) ? r : null
  const slotEq = (p, q) => p === q || (typeof p !== 'string' && typeof q !== 'string' && nodeEqual(p, q))
  const addSlots = (A, B, s) => {
    const out = A.map(t => ({ k: t.k, e: t.e }))
    for (const t of B) {
      const hit = out.find(o => slotEq(o.e, t.e))
      if (hit) hit.k += s * t.k
      else out.push({ k: s * t.k, e: t.e })
    }
    return out.filter(t => t.k !== 0)
  }
  const aff = (e) => {
    if (e === iv) return { a: 1, slots: [], bConst: 0 }
    const n = intLiteralValue(e)
    if (n != null) return { a: 0, slots: [], bConst: n }
    if (typeof e === 'string') {
      // a name the env KNOWS (declared in this body) must resolve through it — a
      // null entry is a body-varying non-affine value the guard cannot pre-read
      if (env?.has(e)) return env.get(e)
      return isReassigned(body, e) ? null : { a: 0, slots: [{ k: 1, e }], bConst: 0 }
    }
    if (!Array.isArray(e)) return null
    const [op, x, y] = e
    // TOROIDAL WRAP of this loop's OWN iv — `iv === 0 ? B-1 : iv-1` (backward) or
    // `iv === B-1 ? 0 : iv+1` (forward): a bounded ATOM ∈ [0, B-1]. Asymmetric by
    // nature — it contributes B-1 to the HI extent and 0 to the LO — carried as a
    // wrap-flagged slot the emitter accounts one-sidedly.
    if (op === '?:' && e.length === 4 && Array.isArray(x) && x.length === 3) {
      const [cop, cl, cr] = x
      const isMinus1 = (n, B) => Array.isArray(n) && n[0] === '-' && n.length === 3
        && slotEq(n[1], B) && intLiteralValue(n[2]) === 1
      let B = null
      if (cop === '===' && cl === iv && intLiteralValue(cr) === 0
          && Array.isArray(e[3]) && e[3][0] === '-' && e[3][1] === iv && intLiteralValue(e[3][2]) === 1
          && Array.isArray(e[2]) && e[2][0] === '-' && intLiteralValue(e[2][2]) === 1)
        B = e[2][1]   // iv===0 ? B-1 : iv-1
      else if (cop === '===' && cl === iv && isMinus1(cr, Array.isArray(cr) ? cr[1] : cr)
          && intLiteralValue(e[2]) === 0
          && Array.isArray(e[3]) && e[3][0] === '+' && e[3][1] === iv && intLiteralValue(e[3][2]) === 1)
        B = cr[1]     // iv===B-1 ? 0 : iv+1
      else if (cop === '>' && cl === iv && intLiteralValue(cr) === 0
          && Array.isArray(e[2]) && e[2][0] === '-' && e[2][1] === iv && intLiteralValue(e[2][2]) === 1
          && Array.isArray(e[3]) && e[3][0] === '-' && intLiteralValue(e[3][2]) === 1)
        B = e[3][1]   // iv>0 ? iv-1 : B-1
      else if (cop === '<' && cl === iv && isMinus1(cr, Array.isArray(cr) ? cr[1] : cr)
          && Array.isArray(e[2]) && e[2][0] === '+' && e[2][1] === iv && intLiteralValue(e[2][2]) === 1
          && intLiteralValue(e[3]) === 0)
        B = cr[1]     // iv<B-1 ? iv+1 : 0
      if (B != null && invariantIdxExpr(B, iv, body, env))
        return { a: 0, slots: [{ k: 1, e: B, wrap: true }], bConst: 0 }
    }
    // The word of an index affine in the iv is the index: the guard proves the
    // index within [0, length) at the counter's extremes, so it fits i32 and
    // its ToInt32 is itself (plan/integral-loops.js takes a derived index as a word).
    // So is one a literal scales or moves by little. One another term is added to is not: the
    // sum lies inside the array where the word wrapped (`x[at + ((j + k) | 0)]`, `at` near -2^31).
    if (e.length === 3 && op === '|' && (intLiteralValue(y) === 0 || intLiteralValue(x) === 0)) {
      const t = aff(intLiteralValue(y) === 0 ? x : y)
      if (t && (t.a !== 0 || t.slots.some(u => u.wrap))) return { ...t, word: t.word !== undefined || t.slots.length > 0 || t.a !== 1 || t.bConst !== 0 ? 0 : undefined }
    }
    // (an `imul` of a word index (plan/integral-loops.js) is a product: of a
    // literal, a scaled form; of invariants, a slot the guard evaluates as the loop does)
    if (op === '()' && e.length === 3 && x === 'math.imul' && Array.isArray(y) && y[0] === ',' && y.length === 3) {
      const t = aff(['*', y[1], y[2]])
      return t && (t.a !== 0 || t.slots.some(u => u.k !== 1)) ? { ...t, word: 0 } : t
    }
    if (e.length === 3 && op === '*') {
      const L = intLiteralValue(x) ?? intLiteralValue(y)
      if (L != null) {
        const t = aff(intLiteralValue(x) != null ? y : x)
        if (t) return exact({ a: t.a * L, slots: t.slots.map(u => ({ ...u, k: u.k * L })), bConst: t.bConst * L, word: t.word === undefined ? undefined : t.word * L })
      }
      // fall through: a non-literal product (`y*w`) may still be an invariant slot
    }
    if (e.length === 3 && (op === '+' || op === '-')) {
      const l = aff(x), r = aff(y), alone = (t, by) => t.word === undefined || by.a === 0 && by.slots.length === 0
      if (l && r && alone(l, r) && alone(r, l)) {
        const s = op === '+' ? 1 : -1
        const word = l.word !== undefined ? l.word + s * r.bConst : r.word !== undefined ? l.bConst + s * r.word : undefined
        // (any count of terms: `exact` bounds their sum, and the guard adds each once)
        const t = exact({ a: l.a + s * r.a, slots: addSlots(l.slots, r.slots, s), bConst: l.bConst + s * r.bConst, word })
        if (t) return t
      }
      // fall through to the whole-expr slot
    }
    // WHOLE-EXPR SLOT: an iv-free pure arithmetic expression over stable outer names
    // (`y*w`, `(oy+ky)*IW`) — the guard evaluates it once at loop entry; runtime
    // `integral ∧ |v| ≤ 2^31` conjuncts (the 'f64' slot kind) make the int model exact.
    return invariantIdxExpr(e, iv, body, env) ? { a: 0, slots: [{ k: 1, e }], bConst: 0 } : null
  }
  const r = aff(idx)
  // Negative iv-coefficients are admitted (the mirror index `N−k` of symmetric
  // fills): the guard emitter picks extremes by the SIGN of a — a·iv is maximal
  // at maxIv for a ≥ 0 but at ENTRY for a < 0, and minimal at the other end.
  return r && Number.isInteger(r.a) && Number.isInteger(r.bConst)
    && r.slots.every(t => Number.isInteger(t.k)) ? r : null
}

/** `e` is a pure arithmetic expression whose value cannot change across the loop:
 *  literals and stable outer names under numeric operators — no calls, no indexing,
 *  no property reads, no assignments, no iv, no body-declared names (they don't
 *  exist at guard time). The slot whitelist matches what the guard can safely
 *  re-evaluate before the loop. */
export const SLOT_OPS = new Set(['+', '-', '*', '/', '%', '&', '|', '^', '<<', '>>', '>>>'])
function invariantIdxExpr(e, iv, body, env) {
  if (intLiteralValue(e) != null) return true
  if (typeof e === 'string')
    return e !== iv && !env?.has(e) && !isReassigned(body, e) && !redeclaresName(body, e)
  if (Array.isArray(e) && e[0] === '()' && e.length === 3 && e[1] === 'math.imul' && Array.isArray(e[2]) && e[2][0] === ',' && e[2].length === 3)
    return invariantIdxExpr(e[2][1], iv, body, env) && invariantIdxExpr(e[2][2], iv, body, env)
  if (!Array.isArray(e) || !SLOT_OPS.has(e[0]) || e.length > 3) return false
  for (let k = 1; k < e.length; k++) if (!invariantIdxExpr(e[k], iv, body, env)) return false
  return true
}

/** Single-def body-let affine environment for `affineIdxOfIV`: names declared
 *  EXACTLY once in `body`, never written, whose rhs is itself iv-affine (through
 *  earlier env entries — decls resolve in walk order: `const j = 3*i; const k = j+1`).
 *  A second decl of the same name (block shadowing) evicts it permanently. */
export function bodyAffineEnv(body, iv) {
  const env = new Map()   // name → affine, or null = body-declared but unresolvable
  walkAst(body, { enter: n => {
    if (n[0] === '=>') return false
    if (n[0] === 'let' || n[0] === 'const') {
      for (let k = 1; k < n.length; k++) {
        const d = n[k]
        const name = typeof d === 'string' ? d : Array.isArray(d) && d[0] === '=' && typeof d[1] === 'string' ? d[1] : null
        if (name == null) continue
        if (env.has(name)) { env.set(name, null); continue }   // shadowing second decl — evict
        env.set(name, typeof d === 'string' || isReassigned(body, name) ? null
          : affineIdxOfIV(d[2], iv, body, env))
      }
    }
  } })
  return env
}

/** The affine environment at each top-level statement of a sequential body,
 *  for the lets it declares at top level and advances by a step:
 *  `let i1 = i0, i3 = i1 + 2*n4 … i1 += n8; i3 += n8 …` (the split-radix
 *  butterfly). A statement `name += e` / `name -= e` of an invariant affine `e`
 *  moves the name's form; any other write leaves it unresolvable from that
 *  statement on. Returns { envs (statement index → env), advanced } or null
 *  when no top-level let is advanced. */
export function positionalAffineEnvs(body, iv) {
  const flat = bodyAffineEnv(body, iv)
  const declaredName = d => typeof d === 'string' ? d : Array.isArray(d) && d[0] === '=' && typeof d[1] === 'string' ? d[1] : null
  const advanced = new Set()
  for (let s = 1; s < body.length; s++) {
    const st = body[s]
    if (Array.isArray(st) && st[0] === 'let') for (let k = 1; k < st.length; k++) {
      const name = declaredName(st[k])
      if (name != null && flat.get(name) === null && isReassigned(body, name)) advanced.add(name)
    }
  }
  if (!advanced.size) return null
  const env = new Map(flat)
  const envs = []
  for (let s = 1; s < body.length; s++) {
    const st = body[s]
    const written = new Set()
    walkAst(st, { enter: n => {
      if (n[0] === '=>') return false
      if ((WRITE_OPS.has(n[0]) || n[0] === '++' || n[0] === '--') && advanced.has(n[1])) written.add(n[1])
      if (n[0] === 'let' || n[0] === 'const') for (let k = 1; k < n.length; k++) { const name = declaredName(n[k]); if (advanced.has(name)) written.add(name) }
    } })
    const mentions = e => typeof e === 'string' ? advanced.has(e) : Array.isArray(e) && e.some((c, i) => i > 0 && mentions(c))
    const stepped = Array.isArray(st) && (st[0] === '+=' || st[0] === '-=') && advanced.has(st[1]) && !mentions(st[2])
    const at = new Map(env)
    if (!stepped) for (const name of written) at.set(name, null)
    envs[s] = at
    if (stepped) env.set(st[1], affineIdxOfIV([st[0] === '+=' ? '+' : '-', st[1], st[2]], iv, body, env))
    else if (Array.isArray(st) && st[0] === 'let' && st.length > 1) {
      for (let k = 1; k < st.length; k++) {
        const d = st[k], name = declaredName(d)
        if (advanced.has(name)) env.set(name, Array.isArray(d) && d[0] === '=' ? affineIdxOfIV(d[2], iv, body, env) : null)
      }
      for (const name of written) if (!st.slice(1).some(d => declaredName(d) === name)) env.set(name, null)
    } else for (const name of written) env.set(name, null)
  }
  return { envs, advanced }
}

/** Whether a typed access's receiver may be absent at run time: nullable, with
 *  no pointer representation, refinement or active bounds assumption. An extent
 *  test reads the receiver's length, so it must establish presence first. */
export function receiverMayBeAbsent(recv, idx) {
  return isNullable(ctx.summary?.at(ctx.func.current).kindOfExpr(recv)) &&
    repOf(recv)?.ptrKind == null && ctx.func.refinements?.get(recv)?.val == null &&
    !activeBoundsAssumption(ctx, recv, idx)
}

/** Whether `n` is a loop versioned in the source (compile/twin-locals.js): the
 *  emitter versions neither copy again, and an enclosing loop's scan leaves
 *  both copies' accesses to them. */
export const sourceVersionedLoop = (n) => n[0] === 'for' && n.length === 5 && getFactStore().sourceVersioned.has(n[4])

/** `idx` as a MONOTONE CURSOR reference: a bare non-iv local name `c`, or `c + K0`
 *  / `K0 + c` with K0 an int literal — the shapes a data-dependent stream cursor
 *  (`stream[r]`, `stream[r+1]`) is read at. A postfix `c++` used in VALUE position
 *  retains an explicit postfix node: the read sees the OLD value, same as a bare
 *  `c` — unwrapped here so `stream[r++]` matches like `stream[r]` (the ++ itself is
 *  counted separately by maxCursorAdvance, wherever it appears in the body). */
function monotoneCursorOf(idx, iv) {
  const unwrapPost = (e) => Array.isArray(e) && e[0] === 'postfix'
    && Array.isArray(e[1]) && e[1][0] === '++' && typeof e[1][1] === 'string' ? e[1][1] : e
  const base = unwrapPost(idx)
  if (typeof base === 'string') return base !== iv ? { c: base, K0: 0 } : null
  if (Array.isArray(base) && base[0] === '+' && base.length === 3) {
    const x = unwrapPost(base[1]), y = unwrapPost(base[2])
    if (typeof x === 'string' && x !== iv) { const k = intLiteralValue(y); if (k != null) return { c: x, K0: k } }
    if (typeof y === 'string' && y !== iv) { const k = intLiteralValue(x); if (k != null) return { c: y, K0: k } }
  }
  return null
}

/** The step a write `n` moves `c` up by: a literal (`c++`, `c += K`, `c = c + K` / `K + c`,
 *  the last through a ToInt32 wrap, `c = (c + K) | 0`, the idiom and the form a loop version
 *  gives a cursor's steps), or a name (`c += w`, `c = (c + w) | 0`: a stride the loop holds,
 *  a record's channel count); null for any other write. */
const cursorStepOf = (n, c) => {
  const by = (x) => typeof x === 'string' && x !== c ? x : intLiteralValue(x)
  if (n[0] === '++' && n[1] === c) return 1
  if (n[0] === '+=' && n[1] === c) return by(n[2])
  if (n[0] !== '=' || n[1] !== c || !Array.isArray(n[2])) return null
  let e = n[2]
  if (e[0] === '|' && e.length === 3) e = intLiteralValue(e[2]) === 0 ? e[1] : intLiteralValue(e[1]) === 0 ? e[2] : e
  if (!Array.isArray(e) || e[0] !== '+' || e.length !== 3) return null
  return e[1] === c ? by(e[2]) : e[2] === c ? by(e[1]) : null
}
/** Per-iteration MAX advance of cursor `c` anywhere in `body`, as `{ k, m }`: k by
 *  literals, m steps by the stride name `w` (null: no stride), which the guard holds
 *  non-negative. `c++` / `c += LIT` (a positive int literal) / `c += w` contribute
 *  wherever they occur (top-level statement or nested inside an expression, e.g.
 *  `stream[r++]`); sequential statements SUM; an `if` contributes its cond's advance
 *  plus the larger of each part of then and else (w ≥ 0, so the parts' maxima bound
 *  the max); a nested loop with no `c`-write contributes 0. Any other write to `c`
 *  (`=`, `-=`, `--`, a step by another name, …), and a `c`-write inside a NESTED loop,
 *  whose per-inner-iteration advance this per-outer-iteration walk cannot hull, are
 *  non-monotone or unhullable and BAIL the whole candidate (null propagates up
 *  through every sum/max on the way out). */
const ZERO = { k: 0, m: 0 }
function maxCursorAdvance(n, c, w = null) {
  if (!Array.isArray(n)) return ZERO
  const op = n[0]
  if (op === '++' && n[1] === c) return { k: 1, m: 0 }
  if (op === '--' && n[1] === c) return null
  if ((op === '+=' || op === '=') && n[1] === c) {
    const k = cursorStepOf(n, c)
    return k === w && w != null ? { k: 0, m: 1 } : typeof k === 'number' && k > 0 ? { k, m: 0 } : null
  }
  if (WRITE_OPS.has(op) && n[1] === c) return null
  if (op === 'if') {
    const [, cnd, thenB, elseB] = n
    const cA = maxCursorAdvance(cnd, c, w)
    if (cA == null) return null
    const tA = maxCursorAdvance(thenB, c, w)
    const eA = elseB !== undefined ? maxCursorAdvance(elseB, c, w) : ZERO
    return tA == null || eA == null ? null : { k: cA.k + Math.max(tA.k, eA.k), m: cA.m + Math.max(tA.m, eA.m) }
  }
  if (op === 'for' || op === 'while') return isReassigned(n, c) ? null : ZERO
  if (op === '=>') return ZERO   // unreachable: containsNestedClosure already bailed the caller
  let k = 0, m = 0
  for (let i = 1; i < n.length; i++) {
    const a = maxCursorAdvance(n[i], c, w)
    if (a == null) return null
    k += a.k; m += a.m
  }
  return { k, m }
}
/** The step by a value a `while` of counter `iv` ends its round with, the counter's one write: `while (i < n) { …;
 *  i += len }`, or the word of that sum (`wraps`), as the head of its `for` holds it. Null for any other body. */
export const tailStep = (body, iv) => {
  const list = Array.isArray(body) && body[0] === '{}' && Array.isArray(body[1]) && body[1][0] === ';' ? body[1] : body
  const last = Array.isArray(list) && (list[0] === ';' || list[0] === '{}') ? list[list.length - 1] : null
  if (!Array.isArray(last) || last[1] !== iv || last[0] !== '+=' && last[0] !== '=') return null
  const wraps = last[0] === '=' && Array.isArray(last[2]) && last[2][0] === '|' && intLiteralValue(last[2][2]) === 0
  const sum = wraps ? last[2][1] : last[2]
  const by = last[0] === '+=' ? sum : !Array.isArray(sum) || sum[0] !== '+' || sum.length !== 3 ? null : sum[1] === iv ? sum[2] : sum[2] === iv ? sum[1] : null
  return by != null && intLiteralValue(by) == null && writesOf(body, iv).length === 1 ? { step: ['+=', iv, by], wraps } : null
}

/** The one name every stride step of `c` in `body` steps it by, or null: none, or two. */
const cursorStrideOf = (body, c) => {
  let w = null, two = false
  walkAst(body, { enter: (n) => { if (n[0] === '=>') return false; if (n[1] !== c) return; const k = cursorStepOf(n, c); if (typeof k !== 'string') return; if (w != null && w !== k) two = true; w = k } })
  return two ? false : w
}

/** Loop-versioning scan for the 'for' emitter: a countable loop
 *  `for (let iv = C≥0; iv < BOUND; iv++)` whose body indexes TYPED receivers with
 *  iv-affine indices that no static class proves. Returns null or
 *  `{ iv, startC, bound, cands }` — each cand `{ recv, idx, a, bName, bConst }`.
 *  The caller emits `if (∀ extents in bounds) fast-arm else checked-arm`, assuming
 *  exactly `cands`' keys inside the fast arm, so every judgment here is
 *  load-bearing for memory safety:
 *  - BOUND re-evaluates in the guard → must be pure AND i32-machine-typed (an f64
 *    bound like `i < 5.5` admits iv = trunc-extent + 1 — the guard would under-
 *    estimate); literal int, an unwritten i32 name, or an unwritten typed
 *    receiver's `.length`;
 *  - bName terms must be i32-typed for the same reason;
 *  - closures in the body would be cloned per arm (two instances) — bail;
 *  - a candidate whose static low extent `a*C + bConst` is provably negative is
 *    DROPPED (its first iterations are genuinely OOB — the checked form is the
 *    semantics, a guard would just always fail). */
const NO_NAMES = new Set()
// A name holds typed storage of one constructor: by the name's own facts, or by
// the summary, which follows a buffer out of the record or array it was kept in
// (`const { x } = cache.get(n)`, `const x = chs[c]`), as the element loads do.
// One that may be missing is a candidate too: the guard tests its presence.
const typedRecv = (name) => typedStorageNameCtor(ctx, name) ?? ctx.summary?.at(ctx.func.current).typedPayloadCtorOfExpr(name) ?? null
// (a plain array that keeps its length: the count for good, a bound the guard reads as a typed array's)
const fixedArray = (name) => keptLen(name) != null

export function versionableTypedFor(init, cond, step, body, locals, entryHint = null) {
  // `&&`-cond whiles (`while (len < max && src[j+len] === src[ip+len]) len++`
  // — the LZ match scan): the countable bound must be the LEFTMOST conjunct.
  // Every later conjunct short-circuits AFTER it, so its accesses run only at
  // iv < bound (exactly the pre-increment extent), and a false conjunct only
  // exits the loop EARLY — the iv range never grows. The rest conjuncts ride
  // into both arms verbatim; their typed accesses are candidates (scanned
  // after the body so a same-key BODY access — possibly post-increment, wider
  // — registers its extent first).
  let condRest = null
  let c = cond
  while (Array.isArray(c) && c[0] === '&&' && Array.isArray(c[1])) {
    condRest = condRest == null ? c[2] : ['&&', c[2], condRest]   // scan-only bag
    c = c[1]
  }
  // A counter tested with an offset (`i + c < B`, `c + i <= B`, `i + c >= B` counting
  // down) holds the values `i < B - c` would: the bound is B less c, which the guard
  // takes once from B's value and c's (`offset`, compile/emit/control-flow.js), the
  // test itself staying as written in both arms. c is a word: an integer literal, or a
  // name the loop never writes whose carrier is an i32 (no conversion to run).
  let offset = null
  if (Array.isArray(c) && (c[0] === '<' || c[0] === '<=' || c[0] === '>' || c[0] === '>=') && Array.isArray(c[1]) && (c[1][0] === '+' || c[1][0] === '-') && c[1].length === 3) {
    // (with no step of its own the loop's counter is the one its body moves)
    const stepped = (name) => typeof name === 'string' && (step == null ? isReassigned(body, name) : Array.isArray(step) && step[1] === name
      && (step[0] === '++' || step[0] === '--' || step[0] === '+=' || step[0] === '='))
    const [op, x, y] = c[1], i = stepped(x) ? x : op === '+' && stepped(y) ? y : null, k = i === x ? y : x
    const word = (e) => intLiteralValue(e) != null || op === '+' && typeof e === 'string' && e !== i && exprType(e, locals) === 'i32' && !isReassigned(body, e) && !isReassigned(step, e) && !redeclaresName(body, e)
    if (i == null || !word(k)) return null
    // (`i - c`: the offset -c, a literal)
    offset = op === '-' ? 0 - intLiteralValue(k) : intLiteralValue(k) ?? k
    c = [c[0], i, c[2]]
  }
  // A counter stepping down by one while above a bound (`for (k = n - 1; k >= 0;
  // k--)`, a predictor adapting its taps from the last) holds values between the
  // bound and its entry, read at the loop's entry: the mirror of counting up.
  const down = Array.isArray(c) && (c[0] === '>' || c[0] === '>=')
  if (!Array.isArray(c) || (c[0] !== '<' && c[0] !== '<=' && !down) || typeof c[1] !== 'string') return null
  if (containsNestedClosure(body)) return null
  if (condRest != null && containsNestedClosure(condRest)) return null
  // Where the program resizes buffers a call may resize a view's: an extent
  // read at entry holds only through a loop that calls nothing.
  if (ctx.features.resizable && [cond, step, body].some(r => runsCode(ctx.summary?.at(ctx.func.current), r))) return null
  const iv = c[1], incl = c[0] === '<=' || c[0] === '>='
  // (one a later part of the test steps, `i < n && s[i++] > 32`, stands past the bound's test in the body: none)
  if (redeclaresName(body, iv) || isReassigned(cond, iv)) return null
  // iv start: a static init decl (`for (let i = 0; …)`) folds the lo conjunct;
  // otherwise (while-shapes: `let i = 0; while (i < n) …`) the guard reads the
  // ENTRY value of iv at runtime — the extent math is entry-relative either way.
  // entryHint: a sibling `let b = 0` right before a while — the nest scan's decl
  // tracking supplies the static entry the empty init slot can't
  const startC = init != null ? intLiteralValue(counterInit(init, iv)) : entryHint
  if (startC != null && startC < 0) return null   // statically-negative start: guard is dead weight
  // iv advance: a unit-increment step slot (for-loops), or, when the step slot is
  // empty, a SINGLE body write of shape `i = (i+LIT)|0` / `i = i+LIT` / `i += LIT` /
  // `i++` with int LIT ≥ 1 (while-loops). A body-advanced iv is visible PAST the
  // bound inside its final iteration (cond passes at B-1, the increment runs mid-
  // body), so the max-iv widens by the most a round moves it (`bump`: LIT, times the
  // rounds of a loop in the body it stands in). `counts`: every round that goes on
  // moves it, so the rounds are no more than its distance; a step under a test, or one
  // a `continue` passes by, leaves them open. `wraps`: the step is the word of its sum,
  // which past the word's end comes round, so the guard asks that none gets there. Any
  // other write shape rejects, and a call that may move the counter.
  if (!heldThroughCalls([body, cond, step])(iv)) return null
  // a name the guard re-reads must denote the same binding for the whole loop
  const stable = stableLoopNames(body, cond, step)
  const stableExpr = e => !someDeep(e, n => typeof n === 'string' && !stable(n))
  let bump = 0, counts = true, wraps = false, inds = null, stepBy = null
  const tail = step == null ? tailStep(body, iv) : null
  // a step by a value the loop holds, a name or arithmetic of names (`i += 2 * d`): the guard reads it once
  const byValue = (x) => typeof x === 'string' ? x !== iv && stable(x) : invariantIdxExpr(x, iv, body, null) && stableExpr(x)
  const strideOf = (x) => ({ name: x, kind: exprType(x, locals) === 'i32' ? 'i32' : 'f64' })
  if (tail && !down) {
    // (the `for`'s step, below, at the round's end: every access of the round reads the counter before it)
    if (!byValue(tail.step[2])) return null
    stepBy = strideOf(tail.step[2])
    wraps = tail.wraps
  } else if (down) {
    if (!isUnitDecrement(step, iv) || isReassigned(body, iv)) return null
  } else if (isUnitIncrement(step, iv)) {
    if (isReassigned(body, iv)) return null
  } else if (Array.isArray(step) && (step[0] === '+=' && step[1] === iv
      || (step[0] === '=' && step[1] === iv && Array.isArray(step[2]) && step[2][0] === '+'
          && (step[2][1] === iv || step[2][2] === iv)))) {
    // MONOTONE non-unit advance (`i += len` — the fft block stride): extents only
    // need iv ⊆ [start, maxIv], which any positive stride preserves. A literal
    // stride proves positivity statically; a stable value's adds a runtime
    // `stride ≥ 1` conjunct (zero/negative falls to the checked arm).
    const x = step[0] === '+=' ? step[2] : step[2][1] === iv ? step[2][2] : step[2][1]
    const lit = intLiteralValue(x)
    if (lit != null ? lit < 1 : !byValue(x)) return null
    if (isReassigned(body, iv)) return null
    stepBy = lit != null ? { lit } : strideOf(x)
  } else if (Array.isArray(step) && step[0] === ',') {
    // comma step (`j++, k += step`): exactly one unit-inc of iv; every other part
    // `cursor += slope` (int literal or invariant name, cursor unwritten in body)
    // declares an INDUCTION — cursor value at iteration t is entry + slope*t, so a
    // plain `arr[cursor]` access guards by its two endpoints (either slope sign).
    let unit = 0
    inds = new Map()
    const stableCursor = stableLoopNames(body, cond)
    for (const p of step.slice(1)) {
      if (isUnitIncrement(p, iv)) { unit++; continue }
      if (Array.isArray(p) && p[0] === '+=' && typeof p[1] === 'string' && p[1] !== iv
          && !inds.has(p[1]) && stableCursor(p[1])
          && (intLiteralValue(p[2]) != null || (typeof p[2] === 'string' && p[2] !== iv && stable(p[2])))) {
        inds.set(p[1], p[2]); continue
      }
      // (a unit step of a cursor, `j--` or `j++`: the slope -1 or 1)
      if (Array.isArray(p) && (p[0] === '--' || p[0] === '++') && p.length === 2 && typeof p[1] === 'string' && p[1] !== iv
          && !inds.has(p[1]) && stableCursor(p[1])) {
        inds.set(p[1], [null, p[0] === '--' ? -1 : 1]); continue
      }
      inds = null; break
    }
    if (!inds || unit !== 1 || !inds.size || isReassigned(body, iv)) return null
  } else if (step == null && isReassigned(body, iv)) {
    const budget = { constInt: intLiteralValue, evRange: () => null, closureWrites: NO_NAMES, roundTest: cond }
    bump = writesOf(body, iv).length === 1 ? maxAdvanceBudget(body, iv, budget) : 0
    if (!(bump > 0)) return null
    counts = minAdvanceBudget(body, iv, budget) >= 1
    wraps = stepsWord(body, null, iv, intLiteralValue)
  } else return null
  const bound = c[2]
  // the counter's least value, where statically known: the start counting up,
  // the bound (past it, a strict test) counting down
  const loC = !down ? startC : intLiteralValue(bound) != null && (offset == null || typeof offset === 'number')
    ? intLiteralValue(bound) - (offset ?? 0) + (incl ? 0 : 1) : null
  // bKind drives the guard's conversion to a max-iv i64:
  //   'i32' — literal, i32-machine name, or a typed receiver's .length: exact extend;
  //   'f64' — any other stable name (an untyped param, a NaN-boxed unknown): the
  //     emitter adds a runtime `|B| ≤ 2^31` conjunct — box bit patterns are NaN, so
  //     abs-compare fails and the checked arm takes over; a genuine number converts
  //     exactly via ceil/floor + trunc_sat (never traps, saturation is conjunct-dead).
  // A counter tested against a cursor that only falls (`i < j` under `i++, j--`, two counters that meet)
  // stays below the cursor's entry, which the guard reads: the extents of a bound held at that entry,
  // and the cursor an induction from it, cover every value either takes.
  const meets = !down && typeof bound === 'string' && inds?.has(bound) && intLiteralValue(inds.get(bound)) < 0
  const bKind = meets ? (exprType(bound, locals) === 'i32' ? 'i32' : 'f64')
    : intLiteralValue(bound) != null ? 'i32'
    : (() => { const r = lengthRecv(bound); return r != null && (typedRecv(r) || fixedArray(r)) && stable(r) })() ? 'i32'
    : typeof bound === 'string' && stable(bound) ? (exprType(bound, locals) === 'i32' ? 'i32' : 'f64')
    // an invariant pure EXPRESSION bound (`x < w - 1` — the stencil interior) re-
    // evaluates safely in the guard; machine-f64 rides the runtime-conjunct path
    : invariantIdxExpr(bound, iv, body, null) && stableExpr(bound) ? (exprType(bound, locals) === 'i32' ? 'i32' : 'f64')
    : null
  if (bKind == null) return null
  const env = bodyAffineEnv(body, iv)
  // induction cursors vary per iteration — they must not leak into slot terms
  // (the affine env blocks them); their PLAIN `arr[cursor]` reads are their own
  // candidate class below
  if (inds) for (const nm of inds.keys()) env.set(nm, null)
  // MONOTONE CURSOR eligibility (v1): the guard's trips = maxIv − start + 1 is
  // exact only when the iv advances by exactly 1 per iteration: a classic
  // `for (;iv<bound;iv++)` step, or a body-advanced iv every round moves by one (a
  // multi-write iv like the flag loop's `p` never reaches here: the writes-
  // count check above already returned null for that whole loop).
  const cursorIvOk = isUnitIncrement(step, iv) || bump === 1 && counts
  const cursorKCache = new Map()
  const cursorAdvanceOf = (name) => {
    if (cursorKCache.has(name)) return cursorKCache.get(name)
    // The guard reads the entry value. Body declarations do not exist there;
    // captured/global cursors and header writes can change outside this budget.
    // (a stride the guard re-reads: the same binding for the whole loop, a number the guard tests whole and non-negative)
    const w = cursorStrideOf(body, name)
    const a = w === false || w != null && !stable(w) || !locals?.has(name) || ctx.func.boxed?.has(name)
      || redeclaresName(body, name) || isReassigned(cond, name) || isReassigned(step, name)
      ? null : maxCursorAdvance(body, name, w)
    const K = a && { k: a.k, m: a.m, w: a.m ? w : null }
    cursorKCache.set(name, K)
    return K
  }
  // Where the body first advances a cursor, by top-level statement: a read in a
  // statement before it sees the entry value plus at most K per round gone by;
  // one in the statement of the advance, or after it, may see this round's too.
  const advancesIn = (n, name) => { let k = 0; walkAst(n, { enter: x => { if (x[0] === '=>') return false; if (x[1] === name && cursorStepOf(x, name) != null) k++ } }); return k }
  const cursorWriteCache = new Map()
  const cursorWriteAt = (name) => {
    if (cursorWriteCache.has(name)) return cursorWriteCache.get(name)
    let at = -1
    if (seqBody) for (let s = 1; s < body.length; s++) if (advancesIn(body[s], name) > 0) { at = s; break }
    cursorWriteCache.set(name, at)
    return at
  }
  const postfixOf = (e, name) => Array.isArray(e) && e[0] === '-' && e.length === 3 && intLiteralValue(e[2]) === 1
    && Array.isArray(e[1]) && e[1][0] === '++' && e[1][1] === name
  const cursorPost = (name, idx) => {
    const at = cursorWriteAt(name)
    if (at === -1 || scanTop === -1) return true
    if (scanTop !== at) return scanTop > at
    // (the statement of the advance: a lone postfix `arr[c++]` reads before it)
    return !(advancesIn(body[scanTop], name) === 1 && (postfixOf(idx, name) ||
      (Array.isArray(idx) && idx[0] === '+' && idx.length === 3 && (postfixOf(idx[1], name) || postfixOf(idx[2], name)))))
  }
  const cands = []
  const seen = new Set()
  // A body-advanced iv (bump > 0) exceeds bound−1 only AFTER its increment
  // runs — accesses in top-level statements strictly BEFORE the write see
  // iv ≤ bound−1 and need no widening. The canonical tail-increment while
  // (`…reads…; k++`) then guards exactly; only genuinely post-increment
  // accesses widen. Nested/mid-expression writes keep everything `post`.
  let ivWriteAt = -1
  const seqBody = Array.isArray(body) && (body[0] === '{}' || body[0] === ';')
  if (bump > 0 && seqBody) {
    for (let s = 1; s < body.length; s++) {
      const st = body[s]
      if (Array.isArray(st) && ((st[0] === '=' || st[0] === '+=') && st[1] === iv || (st[0] === '++' || st[0] === '--') && st[1] === iv)) { ivWriteAt = s; break }
    }
  }
  let scanTop = -1   // current top-level statement index during scan
  // cond-rest accesses are exactly pre-increment: short-circuit order proves
  // they evaluate only when `iv < bound` already held this iteration
  let forcePre = false
  const isPost = () => !forcePre && bump > 0 && (ivWriteAt === -1 || scanTop === -1 || scanTop >= ivWriteAt)
  // Indices over a let the body advances (`i3 += n8`): each occurrence takes
  // its form at its own statement, collected per key; the key is guarded at
  // every form, or at none when one occurrence has no form (the fast arm's
  // proof is keyed by the index text, so it must cover each place it names).
  const pos = seqBody && bump === 0 ? positionalAffineEnvs(body, iv) : null
  const mentionsAdvanced = e => typeof e === 'string' ? pos.advanced.has(e) : Array.isArray(e) && e.some((c, i) => i > 0 && mentionsAdvanced(c))
  const advancedKeys = new Map()   // key → { recv, idx, forms: Map(signature → affine), bad, absent }
  const scan = (n) => {
    if (sourceVersionedLoop(n)) return false
    // A plain array of fixed length that may be missing is a candidate for its
    // presence alone: the guard tests the holder once, and the fast arm's reads
    // and stores are the array emitter's own, bare inside the length. (An array
    // of open length stays as written: the arm would keep each read's test of
    // its bounds, and its loop, unrolled over them, ran slower.)
    if (n[0] === '[]' && n.length === 3 && typeof n[1] === 'string' && n[1] !== iv && !seen.has(n[1] + '\x00present') && stable(n[1])) {
      if (fixedArray(n[1]) && receiverMayBeAbsent(n[1], n[2])) {
        seen.add(n[1] + '\x00present'); cands.push({ recv: n[1], idx: n[2], presence: true })
        return
      }
    }
    if (n[0] === '[]' && n.length === 3 && typeof n[1] === 'string' && n[1] !== iv
        && typedRecv(n[1]) && stable(n[1])) {
      const key = idxKey(n[1], n[2])
      if (pos && mentionsAdvanced(n[2])) {
        let o = advancedKeys.get(key)
        if (!o) advancedKeys.set(key, o = { recv: n[1], idx: n[2], forms: new Map(), bad: false, absent: false })
        if (receiverMayBeAbsent(n[1], n[2])) o.absent = true
        if (!typedIdxProven(n[1], n[2], n)) {
          const aff = scanTop >= 0 ? affineIdxOfIV(n[2], iv, body, pos.envs[scanTop] ?? env) : null
          if (!aff || !aff.slots.every(t => stableExpr(t.e)) || aff.slots.length === 0 && loC != null && aff.a * loC + aff.bConst < 0) o.bad = true
          else o.forms.set(nodeKey([aff.a, aff.bConst, aff.slots.map(t => [t.k, t.e])]), aff)
        }
        return
      }
      // Stored length bounds do not prove the receiver exists. Versioning can
      // establish both facts once, keeping nullable globals out of hot reads.
      const absent = receiverMayBeAbsent(n[1], n[2])
      const bounded = typedIdxProven(n[1], n[2], n)
      if (!seen.has(key) && absent && bounded) {
        seen.add(key); cands.push({ recv: n[1], idx: n[2], presence: true })
      } else if (!seen.has(key) && !bounded) {
        if (typeof n[2] === 'string' && inds?.has(n[2])) {
          seen.add(key)
          cands.push({ recv: n[1], idx: n[2], ind: n[2], slope: inds.get(n[2]),
            entryC: intLiteralValue(counterInit(init, n[2])) })
        } else {
          const aff = affineIdxOfIV(n[2], iv, body, env)
          // symbolic slots: i32-machine exprs are exact; any other rides the f64
          // path with runtime `integral ∧ |v| ≤ 2^31` conjuncts (kind 'f64')
          if (aff && aff.slots.every(t => stableExpr(t.e))
              // statically-negative low extent: the checked form IS the semantics, a
              // guard would always fail (runtime-entry loops keep the runtime lo check)
              && !(aff.slots.length === 0 && loC != null && aff.a * loC + aff.bConst < 0)) {
            seen.add(key)
            const slots = aff.slots.map(t => ({ ...t, kind: exprType(t.e, locals) === 'i32' ? 'i32' : 'f64' }))
            cands.push({ recv: n[1], idx: n[2], a: aff.a, slots, bConst: aff.bConst, post: isPost() })
          } else {
            // MONOTONE CURSOR (r not the iv, body-advanced only by c++/c+=LIT):
            // `arr[r]` / `arr[r+K0]` / `arr[r++]` (postfix, unwrapped) — a data-
            // dependent cursor the affine model can't hull (its per-iteration
            // advance depends on runtime branches, not the iv). K bounds that
            // advance from a static walk of the body; the emitter guards
            // `entryR + K·trips + K0 < len` once, covering every access.
            const mc = cursorIvOk ? monotoneCursorOf(n[2], iv) : null
            const K = mc ? cursorAdvanceOf(mc.c) : null
            if (mc && K != null) {
              seen.add(key)
              cands.push({ recv: n[1], idx: n[2], cursor: mc.c, K: K.k, Kw: K.w, Km: K.m, cConst: mc.K0, post: !forcePre && cursorPost(mc.c, n[2]) })
            } else {
              // LAST resort — beyond the affine model (masked ring cursors, wrap
              // idioms): an interval HULL the static walk bounded but couldn't
              // discharge (dynamic receiver length) closes with one runtime
              // `hull.hi < len` conjunct. Strictly a fallback: it must never steal
              // an affine candidate (whose per-iv extents are tighter).
              const rng = intervalIdxRanges(ctx).get(key)
              if (rng) { seen.add(key); cands.push({ recv: n[1], idx: n[2], range: rng }) }
            }
          }
        }
      }
      if (!seen.has(key) && absent) {
        seen.add(key); cands.push({ recv: n[1], idx: n[2], presence: true })
      }
    }
  }
  if (seqBody) {
    for (let s = 1; s < body.length; s++) { scanTop = s; walkAst(body[s], { enter: scan }) }
    scanTop = -1
  } else walkAst(body, { enter: scan })
  for (const o of advancedKeys.values()) {
    if (o.absent) cands.push({ recv: o.recv, idx: o.idx, presence: true })
    if (o.bad) continue
    for (const aff of o.forms.values())
      cands.push({ recv: o.recv, idx: o.idx, a: aff.a, bConst: aff.bConst, post: false,
        slots: aff.slots.map(t => ({ ...t, kind: exprType(t.e, locals) === 'i32' ? 'i32' : 'f64' })) })
  }
  // `&&`-cond rest conjuncts — scanned AFTER the body so a shared-key body
  // access (potentially post-increment, wider extent) wins the seen-set
  if (condRest != null) { forcePre = true; walkAst(condRest, { enter: scan }); forcePre = false }
  // typeof-process guard, not globalThis.process — a bare `globalThis` read
  // compiles to an env.globalThis import in the self-compile build; typeof folds dead
  if (typeof process !== 'undefined' && process.env.JZ_DBG_VS) console.error('VS', iv, 'cands', cands.length, 'bump', bump, 'ivWriteAt', ivWriteAt, 'body0', Array.isArray(body) ? body[0] : typeof body, cands.slice(0,4).map(c => c.recv + (c.range ? ':hull' : c.ind ? ':ind' : c.cursor != null ? `:cursor(${c.cursor},K=${c.K}${c.Kw ? `+${c.Km}*${c.Kw}` : ''})` : ':aff') + (c.post ? ':POST' : '')).join(' '))
  return cands.length
    ? { iv, ivKind: exprType(iv, locals) === 'i32' ? 'i32' : 'f64', startC, bump, wraps, bound, bKind, incl, stepBy, cands, down, offset }
    : null
}

/** A value join whose typed-storage fact must be met across arms by the
 * shared typed-provenance authority. */
export const isCondExpr = e => Array.isArray(e) &&
  (e[0] === '?:' || e[0] === '&&' || e[0] === '||' || e[0] === '??')
