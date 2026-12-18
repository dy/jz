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
  MUTATE_OPS, walkAst, some, someDeep, REFS_THROUGH_ARROWS, isReassigned,
} from '../ast.js'
import { ctx } from '../ctx.js'
import { typedElemAux } from '../../layout.js'
import { STRIDE } from '../../module/typedarray/elem-tables.js'
import { typedStorageNameCtor } from '../typed-context.js'
import { typedCtorBase } from '../typed-provenance.js'
import { intLiteralValue, intExprRange } from '../static.js'
import { idxKey, redeclaresName, lengthRecv } from './canonical-bounds.js'
import { intervalIdxRanges } from './interval-proof.js'
import { containsNestedClosure } from './loop-unroll.js'
import { versionableTypedFor, typedIdxProven, stableLoopNames, sourceVersionedLoop, SLOT_OPS } from './loop-versioning.js'
import { exprType } from './expr-type.js'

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
 *    inner versioning during arm emission — graceful degradation, not a bail. */
/** The countable-iv name of a (possibly `&&`-chained) loop cond — the leftmost
 *  conjunct's lhs. Feeds the sibling-decl entryHint lookup for while-shapes. */
const condIvName = (cnd) => {
  let c = cnd
  while (Array.isArray(c) && c[0] === '&&' && Array.isArray(c[1])) c = c[1]
  return Array.isArray(c) && (c[0] === '<' || c[0] === '<=') && typeof c[1] === 'string' ? c[1] : null
}

// A length no program's receiver has: 2^26 elements (half a gibibyte of doubles). A
// guard that asks for more than it, on a hull no fact bounds, is a guard that fails.
// (The hulls so marked over the gallery and the bench corpus top at 4, 254 and 255, or
// at 2^27 - 1 and more: a word shifted by five bits or fewer, a string's most.)
const NO_REAL_LENGTH = 2 ** 26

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

/** Arithmetic of names and integer literals alone: what a guard evaluates where the loop begins. */
const pureArith = (e) => intLiteralValue(e) != null || typeof e === 'string' ||
  Array.isArray(e) && SLOT_OPS.has(e[0]) && (e.length === 2 || e.length === 3) && pureArith(e[1]) && (e.length === 2 || pureArith(e[2]))
/** `e` with each name `vals` holds put as the arithmetic it holds. */
const substVals = (e, vals) => typeof e === 'string' ? vals.get(e) ?? e
  : Array.isArray(e) && SLOT_OPS.has(e[0]) ? e.map((x, k) => k ? substVals(x, vals) : x) : e
/** Whether `e` reads a name `vals` holds, where substVals would put it. */
const readsVals = (e, vals) => typeof e === 'string' ? vals.has(e) : Array.isArray(e) && SLOT_OPS.has(e[0]) && e.some((x, k) => k > 0 && readsVals(x, vals))
/** `vals` and the names declaration `st` makes (`let`/`const`, or a `for` head's), each as the arithmetic
 *  of names it is declared (earlier ones put in), where `body` never writes it; a name it declares any
 *  other way is no longer held. `vals` itself where nothing changes. */
const declVals = (st, vals, body) => {
  if (!Array.isArray(st) || st[0] !== 'let' && st[0] !== 'const') return vals
  let own = vals
  for (let k = 1; k < st.length; k++) {
    const d = st[k], name = typeof d === 'string' ? d : Array.isArray(d) && d[0] === '=' && typeof d[1] === 'string' ? d[1] : null
    if (name == null) continue
    const e = typeof d === 'string' ? null : substVals(d[2], own)
    const held = e != null && pureArith(e) && !isReassigned(body, name)
    if (!held && !own.has(name)) continue
    if (own === vals) own = new Map(vals)
    if (held) own.set(name, e); else own.delete(name)
  }
  return own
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

export function versionableTypedNest(init, cond, step, body, locals) {
  if (containsNestedClosure(body)) return null
  // Where the program resizes buffers a call may resize a view's: an extent
  // read at entry holds only through a nest that calls nothing.
  if (ctx.features.resizable && [cond, step, body].some(r => some(r, n => n[0] === '()' || n[0] === '?.()' || n[0] === 'new'))) return null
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
          if (rng && (rng.hiName == null || stable2(rng.hiName))) {
            seen.add(key); cands.push({ recv: n[1], idx: n[2], range: rng })
          }
        }
      }
    }
    walkAst(c2, { enter: scan })   // `while (keys[h] !== k)` — the accesses live in the COND
    walkAst(b2, { enter: scan })
    return cands.length ? { rangeOnly: true, cands } : null
  }
  const walkLoop = (i2, c2, s2, b2, hint, isTop, vals) => {
    let spec = versionableTypedFor(i2, c2, s2, b2, locals, hint)
    // A loop counting down from a value of its own entry, where the walk bounds
    // some of its accesses by a static hull: nested, the hull's level, which may
    // lift; its own, the entry's extent of exactly those accesses, one test each
    // as the hull's, and true where the hull is loose (`k < 4095` against a
    // 32-entry table the entry never passes). The rest stay checked as they
    // were: testing them too costs a loop that often runs a round or two more
    // than it saves.
    if (spec?.down && spec.startC == null) {
      const hull = rangeOnly(c2, b2)
      if (hull && !isTop) spec = hull
      else if (hull) {
        const own = new Map(spec.cands.filter(c => !c.presence).map(c => [idxKey(c.recv, c.idx), c]))
        spec.cands = [...spec.cands.filter(c => c.presence), ...hull.cands.map(c => own.get(idxKey(c.recv, c.idx)) ?? c)]
      }
    }
    spec ??= rangeOnly(c2, b2)
    // A nested level's bound that reads names declared as arithmetic of names, in the round (`const e
    // = m - lag`, `const m = n >> 5` under `i < m - lag`) or the level's head (`for (let i = 0, e = m -
    // lag; …)`, an offset test's form, plan/counted-loops.js), names nothing writes, reads that
    // arithmetic: the names do not exist where the nest's guard runs, and those they are declared of do.
    if (!isTop) vals = declVals(i2, vals, body)
    if (spec && !isTop && !spec.rangeOnly && readsVals(spec.bound, vals)) {
      spec.bound = substVals(spec.bound, vals); spec.bKind = exprType(spec.bound, locals) === 'i32' ? 'i32' : 'f64'
    }
    if (spec) { spec.top = isTop; spec.bodyNode = b2; spec.init = i2; levels.push(spec) }
    scanStmts(b2, vals)
  }
  const scanStmts = (n, vals) => {
    if (!Array.isArray(n) || n[0] === '=>' || sourceVersionedLoop(n)) return
    if (n[0] === 'while' && n.length === 3 && Array.isArray(n[1])) { walkLoop(null, n[1], null, n[2], null, false, vals); return }
    if (n[0] === 'for' && n.length === 5) { walkLoop(n[1], n[2], n[3], n[4], null, false, vals); return }
    if (n[0] === ';' || n[0] === '{}') {
      let lastDecls = new Map()
      for (let k = 1; k < n.length; k++) {
        const st = n[k]
        if (Array.isArray(st) && (st[0] === 'let' || st[0] === 'const')) {
          for (let j = 1; j < st.length; j++) {
            const d = st[j]
            if (Array.isArray(d) && d[0] === '=' && typeof d[1] === 'string') {
              const v = intLiteralValue(d[2])
              if (v != null && v >= 0) lastDecls.set(d[1], v); else lastDecls.delete(d[1])
            } else if (typeof d === 'string') lastDecls.delete(d)
          }
          vals = declVals(st, vals, body)
          continue
        }
        if (Array.isArray(st) && st[0] === 'while' && st.length === 3
            && Array.isArray(st[1]) && condIvName(st[1]) != null) {
          walkLoop(null, st[1], null, st[2], lastDecls.get(condIvName(st[1])) ?? null, false, vals)
        } else if (Array.isArray(st) && st[0] === 'for' && st.length === 5 && !sourceVersionedLoop(st)) {
          walkLoop(st[1], st[2], st[3], st[4], null, false, vals)
        } else scanStmts(st, vals)
        lastDecls = new Map()   // any other statement may disturb tracked entries
      }
      return
    }
    for (let k = 1; k < n.length; k++) scanStmts(n[k], vals)
  }
  walkLoop(init, cond, step, body, null, true, new Map())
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
  const exprNames = (e, out) => someDeep(e, n => { if (typeof n === 'string') out.push(n); return false })
  const keepPre = levels.filter((L) => {
    // A numeric hull that already exceeds a receiver's STATIC length can never
    // satisfy the emitted version guard. Drop that candidate instead of
    // cloning an entire containing loop behind a compile-time-dead fast arm
    // (QOI's byte `b0` ∈ [0,255] against 64-entry colour tables used to clone
    // the full encode/decode kernel, then always execute the checked twin).
    L.cands = L.cands.filter(c => {
      if (!Array.isArray(c.range) || c.range.hiName != null) return true
      // A hull no fact of the loop bounds (interval-proof.js `noFact`: a word's range,
      // the most a kind counts) asks a receiver as long as the program could make one:
      // its guard fails for any other, and its twin runs every pass. No candidate: the
      // access stays checked, as it is in that twin, and a loop nothing else versions
      // stays plain, which the passes that copy loops read as any loop.
      // Only where the hull's top is past any real receiver (NO_REAL_LENGTH): the mark
      // is the second walk's, which gives a word operator over an unknown value no
      // numbers, so a hull two tests found after one (`idx = (u * 255) | 0`, clamped to
      // [0, 255] by two `if`s) opens there too, and its guard passes for a real table.
      if (c.range.noFact === true && c.range[1] >= NO_REAL_LENGTH) return false
      const len = lengthCeiling(c.recv, locals)
      return len == null || c.range[1] < len
    })
    if (!L.cands.length) return false
    if (!L.top) {
      const recv = lengthRecv(L.bound)
      if (recv != null && ctx.summary?.at(ctx.func.current).mayBeNullishExpr(recv) !== false) return false
      if (!L.rangeOnly && L.startC == null) return false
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
    // the top level's own iv/bound legitimately live in the top body — only names
    // read by LIFTED (inner) guards need top-stability; the top spec re-checks
    // nothing new here beyond its own scan
    return L.cands.every(c => {
      const read = [c.recv]
      if (c.presence) return stableTop(c.recv)
      if (c.range != null) { if (c.range.hiName != null) read.push(c.range.hiName) }
      // (an induction of a static entry is bounded from that entry and its slope, not read)
      else if (c.ind != null) { if (c.entryC == null) read.push(c.ind); if (typeof c.slope === 'string') read.push(c.slope) }
      else if (c.cursor != null) { read.push(c.cursor); if (c.Kw) read.push(c.Kw) }
      else for (const t of c.slots) { if (typeof t.e === 'string') read.push(t.e); else exprNames(t.e, read) }
      return read.every(stableFor(c))
    })
  })
  // An access a lifted level bounds by its counter's extents, which the guard reads where the nest
  // begins, takes no hull of the top's: the hull is the range walk's bound of the same names, a
  // static one, and the guard asking for it fails where the values at hand are far inside it (an
  // autocorrelation's window `n >> 6` long has the hull 2^25).
  const topL = keepPre.find(L => L.top)
  const lifted = new Set()
  for (const L of keepPre) if (!L.top && !L.rangeOnly) for (const c of L.cands) if (!c.presence && c.range == null) lifted.add(idxKey(c.recv, c.idx))
  if (topL && lifted.size) topL.cands = topL.cands.filter(c => c.range == null || !lifted.has(idxKey(c.recv, c.idx)))
  const keep = topL && !topL.cands.length ? keepPre.filter(L => L !== topL) : keepPre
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
  // (a level whose bound moves with the top counter, `tdep`, runs no number of trips the guard knows)
  const keptBodies = new Set(keep.filter(L => L.tdep == null).map(L => L.bodyNode))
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
