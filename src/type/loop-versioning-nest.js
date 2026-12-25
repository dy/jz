/**
 * Nest-level typed-array loop-versioning: lifts a whole nest of loops behind
 * ONE top-entry guard (so the outer-strip / per-pixel / iterated-reduce
 * recognizers see a bare nest in the fast arm) when every nested level's
 * bound is provably static at the top. Built strictly on top of the
 * single-loop scan in `loop-versioning.js` (`versionableTypedFor`) — a
 * one-directional dependency, never called back.
 *
 * @module type/loop-versioning-nest
 */
import {
  MUTATE_OPS, walkAst, some, someDeep, nodesWithin, REFS_THROUGH_ARROWS, isReassigned, callArgs, callNode, siteArgs,
} from '../ast.js'
import { ctx } from '../ctx.js'
import { core, NUMBER } from '../summary/kind.js'
import { typedElemAux } from '../../layout.js'
import { STRIDE } from '../../module/typedarray/elem-tables.js'
import { typedStorageNameCtor } from '../typed-context.js'
import { typedCtorBase } from '../typed-provenance.js'
import { intLiteralValue, intExprRange, counterInit } from '../static.js'
import { idxKey, redeclaresName, lengthRecv } from './canonical-bounds.js'
import { intervalIdxRanges } from './interval-proof.js'
import { containsNestedClosure } from './loop-unroll.js'
import { versionableTypedFor, typedIdxProven, stableLoopNames, sourceVersionedLoop, affineIdxOfIV, SLOT_OPS } from './loop-versioning.js'
import { exprType } from './expr-type.js'
import { runsCode } from '../evaluation-effects.js'

/** Nest-level versioning scan: the intercepted loop PLUS every nested loop whose
 *  guard is evaluable at the TOP entry — one guard for the whole nest, so the
 *  outer-strip / per-pixel / iterated-reduce recognizers see a BARE nest in the
 *  fast arm (an inner-loop guard would blind them, and per-row guards are dearer
 *  than one per nest anyway). A nested level lifts only when
 *  - its iv entry is STATIC (init literal or the `let b = 0; while (b < n)`
 *    sibling-decl pattern — a runtime entry read at top-entry would be stale),
 *  - it carries no induction cursors (their entry values are per-inner-entry),
 *  - every name its guard reads is neither written NOR DECLARED anywhere in the
 *    top body (redeclaresName catches inner decls — a per-row offset slot must
 *    not be read before its row exists). Unliftable levels simply keep their own
 *    inner versioning during arm emission — graceful degradation, not a bail.
 *  `entry`: the top `while`'s static entry, its declaration before it (`declaredEntry`, which the
 *  emitter reads off the statements it emits). */
/** The countable-iv name of a (possibly `&&`-chained) loop cond — the leftmost
 *  conjunct's lhs. Feeds the sibling-decl entryHint lookup for while-shapes. */
const condIvName = (cnd) => {
  let c = cnd
  while (Array.isArray(c) && c[0] === '&&' && Array.isArray(c[1])) c = c[1]
  return Array.isArray(c) && (c[0] === '<' || c[0] === '<=') && typeof c[1] === 'string' ? c[1] : null
}
/** The literal the `while` at `stmts[k]` enters its counter at, read off the declarations right
 *  before it (`let b = 0; while (b < n)`): the static entry its empty init slot cannot give, as a
 *  `for` names it. The counter's last declaration in the run of `let`/`const` statements just
 *  before the loop, an integer literal at least zero; null where another statement or a later
 *  initializer may write it between, or a closure holds it (a call may). */
export const declaredEntry = (stmts, k) => {
  const st = stmts[k], iv = Array.isArray(st) && st[0] === 'while' && st.length === 3 ? condIvName(st[1]) : null
  if (iv == null || ctx.func.boxed?.has(iv)) return null
  for (let j = k - 1; j >= 0; j--) {
    const d = stmts[j]
    if (!Array.isArray(d) || (d[0] !== 'let' && d[0] !== 'const')) return null
    for (let m = d.length - 1; m >= 1; m--) {
      const x = d[m]
      if (!Array.isArray(x) || x[0] !== '=') { if (x === iv) return null; continue }
      if (x[1] === iv) { const v = intLiteralValue(x[2]); return v != null && v >= 0 ? v : null }
      if (isReassigned(x[2], iv)) return null
    }
  }
  return null
}

// A length no program's receiver has: 2^26 elements (half a gibibyte of doubles). A
// guard that asks for more than it is a guard that fails. (The hulls past it over the
// gallery and the bench corpus top at 2^27 - 1 and more: a word shifted by five bits or
// fewer, a string's most, a cursor held under a length of no known count. A table of
// 2^26 elements and more read through a mask is the one receiver that would pass.)
const NO_REAL_LENGTH = 2 ** 26
const NO_VALS = new Map()

// The same byte-count ceiling applies to both owned storage and views.
const lengthCeiling = (recv, locals) => {
  const len = ctx.func.typedLen?.get(recv) ?? ctx.scope?.globalTypedLen?.get(recv)
  if (len != null) return len
  const aux = typedElemAux(typedCtorBase(typedStorageNameCtor(ctx, recv, locals)))
  return aux == null ? null : Math.floor(0xffffffff / STRIDE[aux & 7])
}

// The f64-bound guard admits only finite raw Numbers with |B| <= 2^31.
// For a positive affine access, a*(ceil(B)-1)+c < length also bounds B.
// If that entire domain was excluded by an enclosing source test, this
// proposed fast copy is unreachable. No storage or index fact is published.
const excludedExtent = (L, locals) => {
  const range = typeof L.bound === 'string' && ctx.func.refinements?.get(L.bound)?.excludedNumberRange
  if (!range || L.down || L.offset != null || L.tdep != null || L.bKind !== 'f64' || L.stepBy && L.stepBy.lit !== 1 || range[0] > -2147483648) return false
  for (const c of L.cands) {
    if (c.range || c.ind != null || c.cursor != null || c.presence || !(c.a > 0) || c.slots?.length ||
        !Number.isSafeInteger(c.a) || !Number.isSafeInteger(c.bConst)) continue
    const len = lengthCeiling(c.recv, locals)
    // floor(B) for <= only strengthens this closed upper enclosure. Positive
    // post-increment bumps likewise make the emitted high extent larger.
    const span = len == null ? null : len - 1 - c.bConst
    if (Number.isSafeInteger(span) && Math.floor(span / c.a) + 1 <= range[1]) return true
  }
  return false
}

// A math function of Numbers runs none of the program's code: the guard computes it where the nest begins
// as each round does (`Math.ceil(n) >> 0`, the bound an integral copy gives a level, plan/integral-loops.js).
const PURE_MATH = new Set(['math.ceil', 'math.floor', 'math.trunc', 'math.round', 'math.abs', 'math.sign', 'math.min', 'math.max', 'math.imul', 'math.clz32', 'math.fround'])
const mathOf = (e) => Array.isArray(e) && e[0] === '()' && e.length === 3 && PURE_MATH.has(e[1])
/** Arithmetic of names and integer literals alone, math functions of Numbers among it: what a guard
 *  evaluates where the loop begins. */
const pureArith = (e) => intLiteralValue(e) != null || typeof e === 'string' ||
  Array.isArray(e) && SLOT_OPS.has(e[0]) && (e.length === 2 || e.length === 3) && pureArith(e[1]) && (e.length === 2 || pureArith(e[2])) ||
  mathOf(e) && callArgs(e).every(a => pureArith(a) && core(ctx.summary?.at(ctx.func.current).kindOfExpr(a)) === NUMBER)
/** The operands of arithmetic: an operator's, or a math function's arguments (`at`: the node holding them). */
const operandsAt = (e) => mathOf(e) ? (Array.isArray(e[2]) && e[2][0] === ',' ? e[2] : null) : Array.isArray(e) && SLOT_OPS.has(e[0]) ? e : undefined
/** `e` with each name `vals` holds put as the arithmetic it holds. */
const substVals = (e, vals) => {
  if (typeof e === 'string') return vals.get(e) ?? e
  const at = operandsAt(e)
  if (at === undefined) return e
  if (at !== e) return callNode(e[1], ...siteArgs(e).map(x => substVals(x, vals)))
  return at.map((x, k) => k ? substVals(x, vals) : x)
}
/** Whether `e` reads a name `vals` holds, where substVals would put it. */
const readsVals = (e, vals) => {
  if (typeof e === 'string') return vals.has(e)
  const at = operandsAt(e)
  return at === null ? readsVals(e[2], vals) : at !== undefined && at.some((x, k) => k > 0 && readsVals(x, vals))
}
// The most nodes of a held value: a guard evaluates it where the nest begins, and a line of steps each
// reading the last twice (a cipher's rounds written out) doubles it a statement.
const HELD_NODES = 64
/** `vals` with `name` held as `e` (the names `vals` holds put in) where that is arithmetic of other names,
 *  HELD_NODES at most, and `name` the nest's own (`decl`) or a local of the function, one no closure holds
 *  (no call writes it); no longer held otherwise. `vals` itself where nothing changes. */
const hold = (vals, name, e, decl = false) => {
  const v = e == null ? null : substVals(e, vals)
  const held = v != null && nodesWithin(v, HELD_NODES) >= 0 && (decl || ctx.func.locals?.has(name)) && !ctx.func.boxed?.has(name) && pureArith(v) && !someDeep(v, n => n === name)
  if (!held && !vals.has(name)) return vals
  const own = new Map(vals)
  if (held) own.set(name, v); else own.delete(name)
  return own
}
/** `vals` less the names `parts` write: a value the walk does not follow there is no longer known. */
const dropWrites = (vals, ...parts) => {
  let own = vals
  for (const name of vals.keys()) if (parts.some(p => p != null && isReassigned(p, name))) { if (own === vals) own = new Map(vals); own.delete(name) }
  return own
}
/** `vals` where test `c` held: each name a conjunct of it sets to arithmetic, outside a short circuit of
 *  its own, held so (an integral copy's `p === (p$ = p | 0)`, plan/integral-loops.js). */
const testVals = (c, vals) => {
  if (Array.isArray(c) && c[0] === '&&' && c.length === 3) return testVals(c[2], testVals(c[1], vals))
  const sets = []
  const find = n => {
    if (!Array.isArray(n) || n[0] === '=>' || n[0] === '&&' || n[0] === '||' || n[0] === '??' || n[0] === '?:') return
    for (let k = 1; k < n.length; k++) find(n[k])
    if (n[0] === '=' && typeof n[1] === 'string') sets.push(n)
  }
  find(c)
  vals = dropWrites(vals, c)
  for (const [, name, e] of sets) vals = hold(vals, name, e)
  return vals
}
/** `vals` past declaration `st` (`let`/`const`, or a `for` head's): each name it declares held as the
 *  arithmetic it is declared, earlier ones put in. `vals` itself past any other statement. */
const declVals = (st, vals) => {
  if (!Array.isArray(st) || st[0] !== 'let' && st[0] !== 'const') return vals
  for (let k = 1; k < st.length; k++) {
    const d = st[k], name = typeof d === 'string' ? d : Array.isArray(d) && d[0] === '=' && typeof d[1] === 'string' ? d[1] : null
    if (name != null) vals = hold(vals, name, typeof d === 'string' ? null : d[2], true)
  }
  return vals
}
/** The coefficient of `v` in a sum of terms (`m - lag`: -1), 0 where `v` is absent, or null where `v` is in no sum's term. */
const coefOf = (e, v) => {
  if (e === v) return 1
  if (typeof e === 'string' || intLiteralValue(e) != null) return 0
  if (!Array.isArray(e)) return null
  if ((e[0] === '+' || e[0] === '-') && e.length === 3) {
    const a = coefOf(e[1], v), b = coefOf(e[2], v)
    return a == null || b == null ? null : e[0] === '+' ? a + b : a - b
  }
  if (e[0] === '-' && e.length === 2) { const a = coefOf(e[1], v); return a == null ? null : -a }
  if (e[0] === '*' && e.length === 3) {
    const k = intLiteralValue(e[1]) ?? intLiteralValue(e[2]), a = coefOf(intLiteralValue(e[1]) != null ? e[2] : e[1], v)
    return k == null ? (someDeep(e, n => n === v) ? null : 0) : a == null ? null : k * a
  }
  return someDeep(e, n => n === v) ? null : 0
}

export function versionableTypedNest(init, cond, step, body, locals, entry = null) {
  if (containsNestedClosure(body)) return null
  // Where the program resizes buffers a call may resize a view's: an extent
  // read at entry holds only through a nest that calls nothing.
  if (ctx.features.resizable && [cond, step, body].some(r => runsCode(ctx.summary?.at(ctx.func.current), r))) return null
  const levels = []
  // RANGE-ONLY level: a loop the canonical-iv analysis rejects (`while (keys[h]
  // !== k)` — no `<` cond, no countable iv) can still guard its hull-bounded
  // accesses: hull conjuncts need no iv at all. The masked ring cursor over a
  // dynamic-length param table is exactly this shape.
  const rangeOnly = (c2, b2) => {
    const cands = [], seen = new Set()
    const stable2 = stableLoopNames(b2, c2)
    const scan = (n) => {
      if (n[0] === '=>' || sourceVersionedLoop(n)) return false
      if (n[0] === '[]' && n.length === 3 && typeof n[1] === 'string'
          && ctx.func.typedElem?.has(n[1]) && stable2(n[1])) {
        const key = idxKey(n[1], n[2])
        if (!seen.has(key) && !typedIdxProven(n[1], n[2], n)) {
          const rng = intervalIdxRanges(ctx).get(key)
          if (rng) { seen.add(key); cands.push({ recv: n[1], idx: n[2], range: rng }) }
        }
      }
    }
    walkAst(c2, { enter: scan })   // `while (keys[h] !== k)` — the accesses live in the COND
    walkAst(b2, { enter: scan })
    return cands.length ? { rangeOnly: true, cands } : null
  }
  const walkLoop = (i2, c2, s2, b2, hint, isTop, vals) => {
    let spec = versionableTypedFor(i2, c2, s2, b2, locals, hint)
    // A nested level's bound, entry and indices that read names the round sets to arithmetic of names
    // before the level (`const e = m - lag`, `const pb = j - 1`, an integral copy's `pb$ = pb | 0`,
    // plan/integral-loops.js) or the level's head does (`for (let i = 0, e = m - lag; …)`, an offset
    // test's form, plan/counted-loops.js) read that arithmetic: the names do not exist where the nest's
    // guard runs, and those they are set from do. (`entry`: the values as the level enters; `vals`, as
    // each of its rounds runs, less what the level writes.)
    const entry = isTop ? vals : declVals(i2, dropWrites(vals, i2))
    if (!isTop) vals = dropWrites(entry, c2, s2, b2)
    // A nested level entering at such arithmetic (`for (let k = n - 1; k >= 0; k--)`, a predictor
    // adapting its taps from the last) enters where the guard can read it: the level lifts with the
    // entry's most (counting down) or least (counting up) over the nest's rounds (keepPre).
    if (spec && !isTop && spec.startC == null && i2 != null) {
      const e = counterInit(i2, spec.iv), E = e == null ? null : substVals(e, entry)
      if (E != null && pureArith(E)) spec.startE = E
    }
    // A loop counting down from a value of its own entry, where the walk bounds
    // some of its accesses by a static hull: nested, the hull's level, which may
    // lift (the level itself where its entry lifts, the hull where that fails);
    // its own, the entry's extent of exactly those accesses, one test each as the
    // hull's, and true where the hull is loose (`k < 4095` against a 32-entry
    // table the entry never passes). The rest stay checked as they were: testing
    // them too costs a loop that often runs a round or two more than it saves.
    if (spec?.down && spec.startC == null) {
      const hull = rangeOnly(c2, b2)
      if (hull && !isTop) {
        if (spec.startE == null) spec = hull
        else spec.hullAlt = Object.assign(hull, { top: false, bodyNode: b2, init: i2 })
      }
      else if (hull) {
        const own = new Map(spec.cands.filter(c => !c.presence).map(c => [idxKey(c.recv, c.idx), c]))
        spec.cands = [...spec.cands.filter(c => c.presence), ...hull.cands.map(c => own.get(idxKey(c.recv, c.idx)) ?? c)]
      }
    }
    spec ??= rangeOnly(c2, b2)
    if (spec && !isTop && !spec.rangeOnly) {
      if (readsVals(spec.bound, vals)) { spec.bound = substVals(spec.bound, vals); spec.bKind = exprType(spec.bound, locals) === 'i32' ? 'i32' : 'f64' }
      spec.vals = vals
    }
    if (spec) { spec.top = isTop; spec.bodyNode = b2; spec.init = i2; levels.push(spec) }
    scanStmts(b2, vals)
  }
  const scanStmts = (n, vals) => {
    if (!Array.isArray(n) || n[0] === '=>' || sourceVersionedLoop(n)) return
    if (n[0] === 'while' && n.length === 3 && Array.isArray(n[1])) { walkLoop(null, n[1], null, n[2], null, false, vals); return }
    if (n[0] === 'for' && n.length === 5) { walkLoop(n[1], n[2], n[3], n[4], null, false, vals); return }
    if (n[0] === ';' || n[0] === '{}') {
      for (let k = 1; k < n.length; k++) {
        const st = n[k]
        if (Array.isArray(st) && (st[0] === 'let' || st[0] === 'const')) { vals = declVals(st, dropWrites(vals, st)); continue }
        // (a name the statement sets to arithmetic holds it for the statements after; one any other
        // statement writes holds nothing known from there, nor within it)
        if (Array.isArray(st) && st[0] === '=' && typeof st[1] === 'string') { vals = hold(dropWrites(vals, st[2]), st[1], st[2]); continue }
        vals = dropWrites(vals, st)
        if (Array.isArray(st) && st[0] === 'while' && st.length === 3
            && Array.isArray(st[1]) && condIvName(st[1]) != null) {
          walkLoop(null, st[1], null, st[2], declaredEntry(n, k), false, vals)
        } else if (Array.isArray(st) && st[0] === 'for' && st.length === 5 && !sourceVersionedLoop(st)) {
          walkLoop(st[1], st[2], st[3], st[4], null, false, vals)
        } else scanStmts(st, vals)
      }
      return
    }
    vals = dropWrites(vals, n)
    // (an arm the test holds of: what the test sets on its way there)
    if (n[0] === 'if' && n.length >= 3) { scanStmts(n[2], testVals(n[1], vals)); if (n.length > 3) scanStmts(n[3], vals); return }
    for (let k = 1; k < n.length; k++) scanStmts(n[k], vals)
  }
  walkLoop(init, cond, step, body, init == null ? entry : null, true, new Map())
  const stableTop = stableLoopNames(body, cond, step)
  // The top loop's own iv is written by its step by construction (`j--`), so an
  // inner access that reads it (`src[j + len]`) fails the stability check. Its
  // guard can still lift, as the counter's EXTENT: a lifted conjunct sits at the
  // nest entry, where the counter holds its entry value — the maximum of a
  // descending loop and the minimum of an ascending one, and the wrong end for
  // the other bound (read as a value, an ascending scan's inner `src[j + len]`
  // ran past the array unchecked). So a lifted slot term that is the top
  // counter is not read but bounded, by the entry on one side and the loop bound
  // on the other, which the emitter substitutes (control-flow.js, topEndsOf).
  // That needs a plain header — `iv < B`/`iv <= B` with `iv++`/`iv += k`, or
  // `iv > B`/`iv >= B` with `iv--`/`iv -= k` — and a lift reading the counter in
  // any other form stays put.
  const topIv = Array.isArray(step) && MUTATE_OPS.has(step[0]) && typeof step[1] === 'string' ? step[1] : null
  const topExtent = (() => {
    // (a counter the body writes as well holds values past either end: `if (…) lag = 60` reads past the bound)
    if (topIv == null || !Array.isArray(cond) || cond[1] !== topIv || isReassigned(body, topIv)) return null
    const up = cond[0] === '<' || cond[0] === '<=', down = cond[0] === '>' || cond[0] === '>='
    // (any positive step: the counter's values lie between its entry and the bound)
    const by = step.length === 3 ? intLiteralValue(step[2]) ?? intExprRange(step[2])?.[0] : 1
    if (!(by > 0)) return null
    const stepUp = step[0] === '++' || step[0] === '+=', stepDown = step[0] === '--' || step[0] === '-='
    if (!(up && stepUp) && !(down && stepDown)) return null
    const kind = (e) => exprType(e, locals) === 'i32' ? 'i32' : 'f64'
    // (a stride past one: the last value the counter takes stops short of the bound by up to a
    // stride, read at the nest's entry, so the loop must not change it)
    const stride = by === 1 && intLiteralValue(step[2]) === 1 || step.length !== 3 ? null : step[2]
    if (stride != null && someDeep(stride, n => typeof n === 'string' && !stableTop(n))) return null
    return { iv: topIv, ivKind: kind(topIv), up, bound: cond[2], boundKind: kind(cond[2]), incl: cond[0] === '<=' || cond[0] === '>=',
      stride, strideKind: stride == null ? null : kind(stride) }
  })()
  // (every name a node reads, a math function's own name none)
  const exprNames = (e, out) => { if (typeof e === 'string') out.push(e); else if (Array.isArray(e)) for (let k = mathOf(e) ? 2 : 1; k < e.length; k++) exprNames(e[k], out) }
  const kindOf = (e) => exprType(e, locals) === 'i32' ? 'i32' : 'f64'
  // Arithmetic the guard reads where the nest begins, as the terms it sums (control-flow.js slotSum):
  // the top counter's, bounded by its extents, and the others' (a name, or an expression of names
  // with no counter in it), each with its coefficient, and a constant; null past the affine model.
  const termsOf = (e) => {
    const r = affineIdxOfIV(e, topIv, body, null)
    if (!r || r.a && topExtent == null || r.slots.some(t => typeof t.e !== 'string' && someDeep(t.e, n => n === topIv))) return null
    const terms = r.slots.map(t => ({ ...t, kind: kindOf(t.e) }))
    if (r.a) terms.push({ e: topIv, k: r.a, kind: topExtent.ivKind })
    return { terms, c: r.bConst }
  }
  // A nested level's access whose terms name what the round declared (`out[pb - k]`, `pb = j - 1`)
  // reads that arithmetic in its place, and one through a name the round declared as another (an
  // integral copy's alias of its storage, plan/integral-loops.js) reads that name: the round's names
  // do not exist where the nest's guard runs. (`as`: the receiver as the access reads it)
  const substSlots = (c, vals) => {
    const held = typeof c.recv === 'string' ? vals.get(c.recv) : undefined
    if (typeof held === 'string') c = { ...c, recv: held, as: c.as ?? c.recv }
    // (a term that is arithmetic of the top counter, `p - j` under a level that leaves both alone, is
    // the level's own invariant and the nest's sum: read as its terms, the counter's bounded by its extents)
    const ofTop = (t) => typeof t.e !== 'string' && topIv != null && someDeep(t.e, n => n === topIv)
    if (!c.slots?.some(t => typeof t.e === 'string' ? vals.has(t.e) : ofTop(t))) return c
    const slots = []
    let bConst = c.bConst
    for (const t of c.slots) {
      const s = t.wrap ? null : typeof t.e === 'string' ? (vals.has(t.e) ? termsOf(vals.get(t.e)) : null) : ofTop(t) ? termsOf(substVals(t.e, vals)) : null
      if (s == null) { if (typeof t.e === 'string' ? vals.has(t.e) : ofTop(t)) return c; slots.push({ ...t }); continue }
      bConst += t.k * s.c
      for (const u of s.terms) {
        const hit = typeof u.e === 'string' && slots.find(o => o.e === u.e && !o.wrap)
        if (hit) hit.k += t.k * u.k; else slots.push({ ...u, k: t.k * u.k })
      }
    }
    return Number.isSafeInteger(bConst) ? { ...c, slots: slots.filter(t => t.k !== 0), bConst } : c
  }
  const keepLevel = (L) => {
    // A numeric hull that already exceeds a receiver's STATIC length can never
    // satisfy the emitted version guard. Drop that candidate instead of
    // cloning an entire containing loop behind a compile-time-dead fast arm
    // (QOI's byte `b0` ∈ [0,255] against 64-entry colour tables used to clone
    // the full encode/decode kernel, then always execute the checked twin).
    L.cands = L.cands.filter(c => {
      if (c.range == null) return true
      // A hull whose top is past any real receiver (NO_REAL_LENGTH) is what its carrier
      // can hold, no fact of the loop: a word's range (`d[p >>> 3]`: [0, 2^29 - 1]), the
      // most a kind counts (`out[o++]`), a ring's cursor under a length (`buf[ptr - j]`
      // after `ptr = (ptr + 1) % N`: [0, 2^29 - 3]). Its guard fails for any receiver a
      // program makes, and its twin runs every pass. No candidate: the access stays
      // checked, as it is in that twin, a loop nothing else versions stays plain, which
      // the passes that copy loops read as any loop, and a loop inside it is versioned
      // by its own entry.
      if (c.range[1] >= NO_REAL_LENGTH) return false
      const len = lengthCeiling(c.recv, locals)
      return len == null || c.range[1] < len
    })
    if (!L.cands.length) return false
    if (!L.top) {
      const recv = lengthRecv(L.bound)
      if (recv != null && ctx.summary?.at(ctx.func.current).mayBeNullishExpr(recv) !== false) return false
      if (!L.rangeOnly && L.startC == null && (L.start = L.startE == null ? null : termsOf(L.startE)) == null) return false
      // (a stride's last value is the entry's: one the rounds move has none the guard knows)
      if (L.start?.terms.some(t => t.e === topIv) && L.stepBy && L.stepBy.lit !== 1) return false
      L.cands = L.cands.map(c => substSlots(c, L.vals ?? NO_VALS))
      const n0 = L.cands.length
      // an induction whose ENTRY is a static init literal (`for (let j=0, k=0; …)`)
      // lifts like any extent — only runtime-entry cursors are per-inner-entry
      L.cands = L.cands.filter(c => c.ind == null || c.entryC != null)
      if (!L.cands.length) return false
      // runtime-entry inductions dropped: the level still needs ITS OWN intercept
      // for them — the top guard must not brake it
      if (L.cands.length !== n0) L.partial = true
    }
    // names the lifted guard READS at top entry (iv itself is NOT read — inner
    // entries are static by the filter above, and only the top may read its iv)
    if (L.top) return true
    const boundNames = () => {
      const names = []
      exprNames(L.bound, names)
      if (typeof L.bound === 'string') names.push(L.bound)
      if (typeof L.offset === 'string') names.push(L.offset)
      return names
    }
    let names = boundNames()
    const stableFor = (c) => (name) => typeof name !== 'string' || stableTop(name)
      || (name === topIv && topExtent != null && c?.slots != null)
    // A level's bound may read the top counter as a sum (`i < n - lag`, `i + lag < n`, `j <= i`): the
    // guard reads the bound with the counter's part taken out (`n`), and the level's extents put the
    // part back, `tdep` times the counter (compile/emit/control-flow.js), into the access's own term of
    // the counter: an access reading both (`x[i + lag]`, `b[i - j]`) is bounded as the sum it is in
    // every round, never as each term's most, so the guard holds of the tightest array the nest reads.
    // (Only a level whose counter's most is its bound's: one stepping by one, carrying no cursor.)
    if (topIv != null && names.includes(topIv)) {
      const k = topExtent == null || L.down || exprType(topIv, locals) !== 'i32' || L.stepBy && L.stepBy.lit !== 1 ||
        L.cands.some(c => c.ind != null || c.cursor != null) ? null : coefOf(L.bound, topIv)
      if (k == null) return false
      const c = k - (L.offset === topIv ? 1 : 0)
      if (L.offset === topIv) L.offset = null
      if (boundNames().includes(topIv)) {
        // (`whole`, the bound as the loop reads it: its arithmetic's names take the guard's magnitude test)
        L.whole = L.bound
        L.bound = substVals(L.bound, new Map([[topIv, [null, 0]]]))
        L.bKind = exprType(L.bound, locals) === 'i32' ? 'i32' : 'f64'
      }
      if (c) L.tdep = c
      names = boundNames()
    }
    if (!names.every(stableFor(null))) return false
    // (an entry's terms: names the guard reads, and the top counter, bounded by its extents)
    if (L.start != null) { const read = []; for (const t of L.start.terms) exprNames(t.e, read); if (!read.every(n => n === topIv || stableTop(n))) return false }
    // the top level's own iv/bound legitimately live in the top body — only names
    // read by LIFTED (inner) guards need top-stability; the top spec re-checks
    // nothing new here beyond its own scan
    return L.cands.every(c => {
      const read = [c.recv]
      if (c.presence) return stableTop(c.recv)
      // (a hull is a pair of numbers)
      if (c.range != null) return read.every(stableFor(c))
      // (an induction of a static entry is bounded from that entry and its slope, not read)
      if (c.ind != null) { if (c.entryC == null) read.push(c.ind); if (typeof c.slope === 'string') read.push(c.slope) }
      else if (c.cursor != null) { read.push(c.cursor); if (c.Kw) read.push(c.Kw) }
      // (a term that is arithmetic is read where the nest begins, the top counter in it at its entry
      // value alone: one substSlots could not read as a sum of the counter, `(p - j) % n`, lifts no guard)
      else for (const t of c.slots) {
        if (typeof t.e === 'string') { read.push(t.e); continue }
        const inside = []
        exprNames(t.e, inside)
        if (!inside.every(stableTop)) return false
      }
      return read.every(stableFor(c))
    })
  }
  // An access a loop of the nest bounds by its counter's extents takes no hull of the loops around
  // it. The hull is the range walk's bound of the same names, a static one, and a guard asking for
  // it fails where the values at hand are far inside it, the whole nest then checked: an
  // autocorrelation's window `n >> 6` long has the hull 2^25, an FFT's twiddle, stepped `n / len` over
  // `len >> 1` rounds, the product of the most of each. The loop inside asks the exact end, where the
  // nest begins if its level lifts, at its own entry if not.
  const exact = new Set()
  for (const L of levels) if (!L.top && !L.rangeOnly) for (const c of L.cands) if (!c.presence && c.range == null) exact.add(idxKey(c.recv, c.idx))
  if (exact.size) for (const L of levels) L.cands = L.cands.filter(c => c.range == null || !exact.has(idxKey(c.recv, c.idx)))
  // (a level entering where the guard cannot read, or whose accesses it cannot bound, lifts as its hull where it has one)
  const keep = levels.map(L => keepLevel(L) ? L : L.hullAlt != null && keepLevel(L.hullAlt) ? L.hullAlt : null).filter(L => L != null)
  if (!keep.length) return null
  for (const L of keep) if (excludedExtent(L, locals)) { keep.checkedOnly = true; return keep }
  // FLAT-CURSOR inductions: `j++` exactly once in the whole nest (the universal
  // image-kernel pixel cursor `px[j] = …; j++`). Its value spans
  // [j0, j0 + slope·(Π level-trips − 1 or − 0)] — every containing loop must be a
  // LIFTED level (trip = maxIv − entry + 1 known at the guard); a pre-increment
  // read tops out one slope earlier than a post-increment one, so each access
  // carries its position. Entry j0 reads at the nest top (the cursor lives in an
  // enclosing scope by construction — a body-declared cursor is rejected by
  // redeclaresName).
  const cursorWrites = new Map()   // name → { node, slope } | null (disqualified)
  walkAst(body, { enter: n => {
    if (MUTATE_OPS.has(n[0]) && typeof n[1] === 'string') {
      const name = n[1]
      const L = n[0] === '++' ? 1
        : n[0] === '--' ? null
        : n[0] === '+=' ? intLiteralValue(n[2])
        : n[0] === '=' ? (() => {
            let rhs = n[2]
            if (Array.isArray(rhs) && rhs[0] === '|' && intLiteralValue(rhs[2]) === 0) rhs = rhs[1]
            if (Array.isArray(rhs) && rhs[0] === '+' && rhs.length === 3) {
              if (rhs[1] === name) return intLiteralValue(rhs[2])
              if (rhs[2] === name) return intLiteralValue(rhs[1])
            }
            return null
          })()
        : null
      cursorWrites.set(name, cursorWrites.has(name) || L == null || L < 1 || !Number.isInteger(L)
        ? null : { node: n, slope: L })
    }
  } })
  const contains = (hay, needle) => some(hay, n => n === needle, REFS_THROUGH_ARROWS)
  const allLoopBodies = []
  walkAst(body, { enter: n => {
    if (n[0] === '=>') return false
    if (n[0] === 'while' && n.length === 3) allLoopBodies.push(n[2])
    else if (n[0] === 'for' && n.length === 5) allLoopBodies.push(n[4])
  } })
  // (a level whose bound or entry moves with the top counter, `tdep`, runs no number of trips the guard knows, nor
  // one whose round may leave its counter where it is)
  const keptBodies = new Set(keep.filter(L => L.counts && L.tdep == null && !L.start?.terms.some(t => t.e === topIv)).map(L => L.bodyNode))
  const covered = new Set(keep.filter(L => L.top).flatMap(L => L.cands.filter(c => !c.presence).map(c => idxKey(c.recv, c.idx))))
  const cursors = []
  for (const [name, w] of cursorWrites) {
    if (w == null) continue
    if (redeclaresName(body, name)) continue
    // every loop containing the write must be a lifted level (trips known);
    // the top level's own body contains it by construction
    const containing = allLoopBodies.filter(b => contains(b, w.node))
    if (!containing.every(b => keptBodies.has(b) || b === body)) continue
    if (!keptBodies.has(body) && containing.length === 0) continue
    const chain = keep.filter(L => contains(L.bodyNode, w.node) || L.bodyNode === body)
    if (!chain.length) continue
    // accesses arr[name]: position vs the write decides the endpoint
    const cands = []
    let seenWrite = false
    const scanC = (n) => {
      if (n === w.node) { seenWrite = true }
      if (n[0] === '[]' && n.length === 3 && typeof n[1] === 'string' && n[2] === name
          && !covered.has(idxKey(n[1], n[2]))
          && ctx.func.typedElem?.has(n[1])
          && stableTop(n[1]))
        cands.push({ recv: n[1], idx: n[2], post: seenWrite })
    }
    walkAst(body, { enter: scanC })
    if (cands.length) cursors.push({ name, slope: w.slope, chain, cands,
      kind: exprType(name, locals) === 'i32' ? 'i32' : 'f64' })
  }
  keep.cursors = cursors
  keep.topExtent = topExtent
  return keep
}
