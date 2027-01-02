/**
 * Canonical single induction-loop in-bounds proof: `for (let i = C≥0; i < recv.length;
 * i++)` (or a hoisted-bound twin) makes every `recv.charCodeAt(i)` / `recv[i]` in the
 * loop body provably within `[0, recv.length)`. Two sibling proofs (charCodeAt is an
 * i32/f64 contract choice, array-idx is a bounds-check elision) sharing one loop-shape
 * recognizer. Also home to `idxKey`, the structural `"recv\x00idx"` key every bounds-
 * proof family in `type/` uses to name a `recv[idx]` site — relocated here (from its
 * original position beside `typedIdxProven`) so `loop-versioning.js` and
 * `interval-proof.js` can both depend on it without depending on each other.
 *
 * Loop seeds reject module counters and mutable module bounds: a callee, getter or coercion can
 * write them without a write node in the current body. Canonical loop proofs refer to exact access
 * nodes, so an access outside the loop cannot borrow their bounds.
 *
 * @module type/canonical-bounds
 */
import { I32_MAX, isReassigned, some, walkAst, MUTATE_OPS, callArgs, refsName, REFS_THROUGH_ARROWS, nodeKey, nodeEqual } from '../ast.js'
import { ctx, getFactStore } from '../ctx.js'
import { intLiteralValue, constIntExpr, keyRange, counterInit, affineIn } from '../static.js'
import { K, bitOf, tagsOf, NULL_BITS } from '../summary/kind.js'

const ABSENT_BIT = bitOf(K.ABSENT)
import { runsImplicitly, primitiveKind } from '../evaluation-effects.js'
import { frameNode } from '../function.js'

/** Structural key for a `recv[idx]` site — the assumedBounds channel between the
 *  versioning scan and typedIdxProven. The key is the node's, so it matches even
 *  when the prover sees a clone of the scanned node. */
export const idxKey = (recv, idx) => recv + '\x00' + (typeof idx === 'string' ? idx : nodeKey(idx))

// =============================================================================
// charCodeAt in-bounds proof
// =============================================================================
// `String.prototype.charCodeAt` returns NaN for an out-of-range index, so the
// generic codegen contract is an f64 result (see module/string.js). When the
// index is the induction variable of a `for (let i = C; i < recv.length; i++)`
// loop, every `recv.charCodeAt(i)` in the loop body is statically inside
// `[0, recv.length)` — OOB is impossible — so the call may use the cheaper i32
// (raw-byte) contract instead. This is a static guarantee, not a guess.

/** Step expression of a `for` that increments `name` by exactly 1. */
export function isUnitIncrement(step, name) {
  if (!Array.isArray(step)) return false
  if (step[0] === 'postfix') step = step[1]
  if (step[0] === '++' && step[1] === name) return true
  // An explicitly spelled subtraction still performs the same update.
  if (step[0] === '-' && Array.isArray(step[1]) && step[1][0] === '++'
      && step[1][1] === name && intLiteralValue(step[2]) === 1) return true
  return false
}

export function isUnitDecrement(step, name) {
  if (!Array.isArray(step)) return false
  if (step[0] === 'postfix') step = step[1]
  if (step[0] === '--' && step[1] === name) return true
  // An explicitly spelled addition still performs the same update.
  if (step[0] === '+' && Array.isArray(step[1]) && step[1][0] === '--'
      && step[1][1] === name && intLiteralValue(step[2]) === 1) return true
  return false
}

/** `let`/`const` re-declaration of `name` within `node` — does not cross `=>`
 *  (a closure has its own scope; collection already stops at closure boundaries). */
export function redeclaresName(node, name) {
  return some(node, n => {
    if (n[0] !== 'let' && n[0] !== 'const') return false
    for (let k = 1; k < n.length; k++) {
      const d = n[k]
      if (d === name) return true
      if (Array.isArray(d) && d[0] === '=' && d[1] === name) return true
    }
    return false
  })
}

/** Every name {@link redeclaresName} answers true for, into `out`: for a walk
 *  that asks one tree about many names. */
export function collectRedeclared(node, out) {
  if (!Array.isArray(node) || node[0] === '=>') return out
  const declares = node[0] === 'let' || node[0] === 'const'
  for (let k = 1; k < node.length; k++) {
    const d = node[k]
    if (declares) {
      if (typeof d === 'string') out.add(d)
      else if (Array.isArray(d) && d[0] === '=' && typeof d[1] === 'string') out.add(d[1])
    }
    collectRedeclared(d, out)
  }
  return out
}

/** Collect `recv.charCodeAt(idxVar)` callee nodes within `node`. Stops at `=>`:
 *  a closure may run after the loop, when `idxVar` has reached `recv.length`. */
function collectBoundedCC(node, recv, idxVar, set) {
  walkAst(node, { enter: n => {
    if (n[0] === '=>') return false
    if (n[0] === '()' && n.length === 3 && n[2] === idxVar
        && Array.isArray(n[1]) && n[1][0] === '.'
        && n[1][1] === recv && n[1][2] === 'charCodeAt')
      set.add(n[1])
  } })
}

/** Receiver of a `.length` expression, possibly wrapped in `(… | 0)` — the
 *  shape `prepare` produces when it hoists a for-cond bound. */
export const lengthRecv = (expr) => lengthRecvs(expr)[0] ?? null

/** Every receiver whose `.length` a bound stays below: `recv.length` (or
 *  `(recv.length | 0)`), or each such length among a `Math.min`'s arguments,
 *  nested mins alike. A min is at most each of its arguments, so the bound
 *  proof carries to every one: the shape plan/loops.js plants for the in-bounds
 *  main loop of a split scan, `Math.min(B, a.length, b.length)`. */
export const lengthRecvs = (expr) => lengthForms(expr).filter(f => f.c === 1 && f.d === 0).map(f => f.recv)

/** What an integer counter below the bound `expr`, at zero or above, holds an
 *  index below: `{ recv, c, d }`, `c·i + d < recv.length` for every such `i`
 *  (so `c'·i + d'` too for `1 ≤ c' ≤ c`, `0 ≤ d' ≤ d`). `recv.length` is
 *  `{ recv, 1, 0 }`, `recv.length - d` is `{ recv, 1, d }`, `Math.ceil((recv.length
 *  - d) / c)` is `{ recv, c, d }` (`i < ⌈(len − d)/c⌉` is `c·i + d < len` for an
 *  integer `i`); a min holds each of its arguments' forms, a max or a
 *  conditional those each of its arguments or arms holds, a constant at most
 *  zero holding every one (the split scan's bound of a Number, `Math.max(Math.min(⌈B⌉,
 *  …), 0) | 0`, and its term of an array that may be missing, `a != null ?
 *  a.length : 0`, plan/loops.js). */
export function lengthForms(expr, out = []) {
  // (an assignment's value is its right side: the char scan's bound hands it on, plan/loops.js)
  while (Array.isArray(expr) && expr[0] === '=' && expr.length === 3 && typeof expr[1] === 'string') expr = expr[2]
  if (Array.isArray(expr) && expr[0] === '|' && intLiteralValue(expr[2]) === 0) expr = expr[1]
  const lenOf = (e) => Array.isArray(e) && e[0] === '.' && e[2] === 'length' && typeof e[1] === 'string' ? e[1] : null
  // `recv.length - d`, d ≥ 0: [recv, d]
  const shifted = (e) => {
    if (lenOf(e) != null) return [lenOf(e), 0]
    const d = Array.isArray(e) && e[0] === '-' && e.length === 3 ? constIntExpr(e[2]) : null
    return d != null && d >= 0 && lenOf(e[1]) != null ? [lenOf(e[1]), d] : null
  }
  const args = (e) => { const a = e[2]; return Array.isArray(a) && a[0] === ',' ? a.slice(1) : [a] }
  const s = shifted(expr)
  if (s) out.push({ recv: s[0], c: 1, d: s[1] })
  else if (Array.isArray(expr) && expr[0] === '()' && expr[1] === 'math.ceil' && expr.length === 3 &&
      Array.isArray(expr[2]) && expr[2][0] === '/' && expr[2].length === 3) {
    const t = shifted(expr[2][1]), c = constIntExpr(expr[2][2])
    if (t && c != null && c >= 1) out.push({ recv: t[0], c, d: t[1] })
  }
  else if (Array.isArray(expr) && expr[0] === '()' && expr[1] === 'math.min') for (const a of args(expr)) lengthForms(a, out)
  else if (Array.isArray(expr) && (expr[0] === '()' && expr[1] === 'math.max' || expr[0] === '?:' && expr.length === 4)) {
    let common = null
    for (const a of expr[0] === '?:' ? [expr[2], expr[3]] : args(expr)) {
      const c = constIntExpr(a)
      if (c != null && c <= 0) continue
      const fs = lengthForms(a)
      common = common == null ? fs : common.filter(f => fs.some(g => g.recv === f.recv && g.c === f.c && g.d === f.d))
      if (!common.length) return out
    }
    if (common) out.push(...common)
  }
  return out
}

/** Flatten `let`/`const` declarations (incl. `;`-joined groups) into `out`,
 *  mapping each declared name to its initializer expression. */
export function collectDecls(node, out) {
  if (!Array.isArray(node)) return
  if (node[0] === ';') { for (let k = 1; k < node.length; k++) collectDecls(node[k], out); return }
  if (node[0] === 'let' || node[0] === 'const') {
    for (let k = 1; k < node.length; k++) {
      const d = node[k]
      if (Array.isArray(d) && d[0] === '=' && typeof d[1] === 'string') out.set(d[1], d[2])
    }
  }
}

/** What a loop's head gives a name it declares, where that is the one value the head gives it (counterInit), else null. */
export const headGives = (init, name) => redeclaresName(init, name) ? counterInit(init, name) : null

/** Walk `node`, recording in `set` the `charCodeAt` callee nodes proven in-bounds
 *  by an enclosing canonical induction loop `for (let i = C; i < recv.length; i++)`.
 *  Matches the post-`prepare` shape, where the `.length` bound is hoisted into a
 *  temp (`cond` becomes `i < lenTmp`, `lenTmp` declared in `init`). Also matches a
 *  bound that is a PARAMETER caller-proven (ledger-performance.md §6.1,
 *  `ctx.func.lenBoundOf`) never to exceed some OTHER param's `.length` — the
 *  tokenizer shape `scan(src, len)`'s `for (i=0; i<len; i++) src.charCodeAt(i)`,
 *  where `len` is a param, not itself `recv.length`. Sound specifically because
 *  the receiver here is a STRING: immutable by language definition, so its
 *  length cannot change during the callee's activation regardless of aliasing
 *  or re-entrancy — the one soundness question a caller-side entry-time fact
 *  would otherwise leave open (see boundedByCallerLength's doc, summaries.js).
 *  scanBoundedArrIdx (the array-idx sibling below) does NOT take this same
 *  fallback: a mutable receiver's length could shrink mid-activation, which
 *  this proof does not (yet) account for. */
export function scanBoundedLoops(node, set, view = ctx.summary?.at(ctx.func.current)) {
  if (!Array.isArray(node)) return
  if (node[0] === 'for' && node.length === 5) {
    const [, init, cond, step, body] = node
    let idx = null, recv = null, boundVar = null
    if (Array.isArray(cond) && cond[0] === '<' && typeof cond[1] === 'string') {
      idx = cond[1]
      // index must be declared in `init` as `let i = C`, C a constant integer ≥ 0 (`N + 1` of a module const)
      const start = constIntExpr(headGives(init, idx))
      if (start == null || start < 0) idx = null
      // bound is `recv.length`, directly or via a hoisted temp declared in `init`
      let bound = cond[2]
      if (typeof bound === 'string') { boundVar = bound; bound = headGives(init, bound) }
      recv = lengthRecv(bound)
      if (recv == null && boundVar != null) recv = ctx.func.lenBoundOf?.get(boundVar) ?? null
    }
    // step `i++`; body never writes `i`/`recv`/the bound temp (incl. via
    // closures) and never re-declares `i`. Then every bare `i` in the body
    // satisfies `0 ≤ C ≤ i < recv.length`.
    if (idx && recv && idx !== recv && isUnitIncrement(step, idx)
        && !isReassigned(body, idx) && !isReassigned(body, recv)
        && (boundVar == null || !isReassigned(body, boundVar))
        && !redeclaresName(body, idx)) {
      const bindings = [recv, idx, boundVar], callees = new Map()
      if (preservesLoopBounds(body, view, bindings, callees, false) && preservesLoopBounds(cond, view, bindings, callees, false) &&
          (boundVar == null || preservesLoopHead(init, view, bindings, callees, idx, boundVar, false)))
        collectBoundedCC(body, recv, idx, set)
    }
  }
  for (let k = 1; k < node.length; k++) scanBoundedLoops(node[k], set, view)
}

const NO_BOUNDED_CC = new Set()  // shared immutable empty result

/** charCodeAt calls whose indices are proven within the receiver's length.
 * Cached by body identity for this compilation session. */
export function inBoundsCharCodeAt(ctx) {
  const body = ctx.func?.body
  if (!Array.isArray(body)) return NO_BOUNDED_CC
  const cache = getFactStore().ccInBounds
  const hit = cache.get(body)
  if (hit) return hit
  const set = new Set()
  scanBoundedLoops(body, set)
  cache.set(body, set)
  return set
}

/** Collect proven-in-bounds `recv[idx]` accesses within a canonical induction
 *  loop whose counter `idxVar`, at zero or above, holds `c·i + d` below the
 *  length (`form`, lengthForms): the counter itself, and `c'·i + d'` for
 *  `0 ≤ c' ≤ c`, `0 ≤ d' ≤ d`, through the body's constants (`const o = i * 6;
 *  out[o + 5]`, the names the loop declares, one each). Stores `idxKey` keys
 *  (`"recv\x00idxVar"` for a name: `\x00` isn't a valid identifier char so the
 *  pair is unambiguous). Stops at `=>` (a closure may run after the loop, when
 *  `idxVar` has reached `recv.length`). */
function collectBoundedArrIdx(node, form, idxVar, set, nodes) {
  const { recv, c, d } = form
  let consts = null
  if (c !== 1 || d !== 0) {
    consts = new Map()
    walkAst(node, { enter: n => {
      if (n[0] === '=>') return false
      if (n[0] === 'const') for (let k = 1; k < n.length; k++) { const x = n[k]; if (Array.isArray(x) && x[0] === '=' && typeof x[1] === 'string') consts.set(x[1], x[2]) }
    } })
  }
  walkAst(node, { enter: n => {
    if (n[0] === '=>') return false
    if (n[0] !== '[]' || n.length !== 3 || n[1] !== recv) return
    if (n[2] !== idxVar) {
      const f = consts && affineIn(n[2], idxVar, consts, 0)
      if (!f || f[0] < 0 || f[0] > c || f[1] < 0 || f[1] > d) return
    }
    set?.add(idxKey(recv, n[2]))
    nodes?.add(n)
  } })
}

// The condition describes the read only while no intervening effect changes
// its receiver or index. Arrays also need their extent preserved through aliases;
// strings are immutable, but their bindings can be replaced by called closures.
export function preservesLoopBounds(root, view, bindings, callees = new Map(), mutable = true) {
  return !some(root, n => {
    if (runsImplicitly(view, n)) return true
    const op = n[0]
    if (op === '()' || op === 'new') {
      const callee = n[1]
      if (op === '()') {
        // a receiver past its member read's test (plan/scope.js devirtClassCalls): the value, its operand walked
        if (callee === '__present') return false
        const target = typeof callee === 'string' ? callee : view?.calleeOf?.(n)
        const func = typeof target === 'string' && ctx.funcs.map?.get(target)
        if (func?.frame?.writesOuter === false) return false
        if (func && !func.raw && Array.isArray(func.body)) {
          if (!callees.has(func)) {
            // A cycle declines. The same proof applies to defaults and callees:
            // writes to unrelated fields or typed elements cannot shrink arrays.
            callees.set(func, false)
            callees.set(func, preservesLoopBounds(frameNode(func), ctx.summary?.at(func.sig), bindings, callees, mutable))
          }
          return !callees.get(func)
        }
        // The string proof is conditional on this very receiver being a string;
        // boundary planning may establish that carrier only after this scan.
        // (a string that may be missing answers as a string does, or throws: no binding is written)
        if (Array.isArray(callee) && callee[0] === '.' && callee[2] === 'charCodeAt' &&
            (!mutable && callee[1] === bindings[0] && n[2] === bindings[1] ||
              stringOrMissing(view?.kindOfExpr(callee[1])) && callArgs(n).every(a => primitiveKind(view, a)))) return false
        // (a string made of codes writes no binding either)
        if (typeof callee === 'string' && (callee.startsWith('math.') || callee === 'String.fromCodePoint' || callee === 'String.fromCharCode') &&
            callArgs(n).every(a => primitiveKind(view, a))) return false
      }
      return true
    }
    if (!MUTATE_OPS.has(op)) return false
    if (typeof n[1] === 'string') return bindings.includes(n[1])
    if (!mutable || !Array.isArray(n[1])) return false
    const lhs = n[1]
    if (lhs[0] === '.') return lhs[2] === 'length'
    if (lhs[0] !== '[]') return false
    const key = lhs[2]
    if (Array.isArray(key) && (key[0] == null || key[0] === 'str')) return key[1] === 'length'
    // (a key that is a Number, a boolean, a BigInt or missing names no `length`: its string is another)
    const kind = view?.kindOfExpr(key)
    return !kind || (tagsOf(kind) & ~NEVER_LENGTH) !== 0
  })
}
const NEVER_LENGTH = bitOf(K.NUMBER) | bitOf(K.BOOL) | bitOf(K.BIGINT) | NULL_BITS
/** A kind that holds a string and nothing else but a missing value. */
const stringOrMissing = (k) => k != null && (tagsOf(k) & ~NULL_BITS) === bitOf(K.STRING)

// The canonical head declares the induction variable and possibly its bound.
// Inspect their initializers without treating the declarations as later writes.
function preservesLoopHead(root, view, bindings, callees, idx, bound, mutable = true) {
  if (!Array.isArray(root)) return true
  if (root[0] === ';') return root.slice(1).every(n => preservesLoopHead(n, view, bindings, callees, idx, bound, mutable))
  if (root[0] === 'let' || root[0] === 'const') return root.slice(1).every(n =>
    preservesLoopBounds(Array.isArray(n) && n[0] === '=' && (n[1] === idx || n[1] === bound) ? n[2] : n, view, bindings, callees, mutable))
  return preservesLoopBounds(root, view, bindings, callees, mutable)
}

/** Walk `node`, recording `"recv\x00idx"` pairs for `recv[idx]` reads proven within
 *  `[0, recv.length)` by an enclosing canonical loop `for (let i = C; i < recv.length;
 *  i++)`. Same loop contract as `scanBoundedLoops` (charCodeAt) — sibling proof for
 *  the ARRAY indexed-read fast path in `module/array.js`. */
export function scanBoundedArrIdx(node, set, litSet, nodes, view = ctx.summary?.at(ctx.func.current), known = NO_KNOWN) {
  if (!Array.isArray(node)) return
  if (node[0] === 'for' && node.length === 5) {
    const [, init, cond, step, body] = node
    let idx = null, forms = [], boundVar = null
    if (Array.isArray(cond) && cond[0] === '<' && typeof cond[1] === 'string') {
      idx = cond[1]
      const start = constIntExpr(headGives(init, idx))
      if (start == null || start < 0) idx = null
      let bound = cond[2]
      if (typeof bound === 'string') { boundVar = bound; bound = headGives(init, bound) }
      forms = bound == null ? [...(known.get(boundVar) ?? [])] : lengthForms(bound)
    }
    const recv = forms.length > 0
    forms = forms.filter(f => f.recv !== idx && !isReassigned(body, f.recv))
    if (idx && forms.length && isUnitIncrement(step, idx)
        && !isReassigned(body, idx)
        && (boundVar == null || !isReassigned(body, boundVar))
        && !redeclaresName(body, idx)) {
      const bindings = [...new Set(forms.map(f => f.recv)), idx, boundVar], callees = new Map()
      if (preservesLoopBounds(body, view, bindings, callees) && preservesLoopBounds(cond, view, bindings, callees) &&
          (boundVar == null || preservesLoopHead(init, view, bindings, callees, idx, boundVar)))
        for (const f of forms) collectBoundedArrIdx(body, f, idx, set, nodes)
    }
    // The descent `for (let i = recv.length - k; i >= C; i--)`, k at least 1 and the test
    // admitting no index below zero: the counter starts below the length and only falls,
    // so `recv[i]` (and `recv[i + d]`, d below k) is inside the length while neither the
    // rest of the head nor the body shrinks a receiver, as the ascending loop's is.
    // (The start is read as written, `recv.length - k`: a least of several lengths would
    // do, a greatest with zero would not, which starts at 0 on an empty array.)
    if (Array.isArray(cond) && (cond[0] === '>=' || cond[0] === '>') && typeof cond[1] === 'string') {
      const down = cond[1], floor = constIntExpr(cond[2])
      let start = floor != null && floor >= (cond[0] === '>' ? -1 : 0) ? headGives(init, down) : null
      if (Array.isArray(start) && start[0] === '|' && intLiteralValue(start[2]) === 0) start = start[1]
      const k = Array.isArray(start) && start[0] === '-' && start.length === 3 ? constIntExpr(start[2]) : null
      const of = k != null && k >= 1 && Array.isArray(start[1]) && start[1][0] === '.' && start[1][2] === 'length' && typeof start[1][1] === 'string' ? start[1][1] : null
      const bindings = [of, down], callees = new Map()
      if (of != null && of !== down && isUnitDecrement(step, down) && !redeclaresName(body, down) &&
          preservesLoopHead(init, view, bindings, callees, down, null) && preservesLoopBounds(body, view, bindings, callees))
        collectBoundedArrIdx(body, { recv: of, c: 1, d: k - 1 }, down, set, nodes)
    }
    // LITERAL-bound loop `for (let i = C≥0; i < B; i++)`: every `X[i]` read is in
    // [C, B) — provable against a receiver whose STATIC length ≥ B (typedIdxProven
    // consults litSet's recorded bound vs ctx.func.typedLen). Collected for every
    // receiver name in the body; per-receiver reassignment guarded like the
    // .length form. Two loops sharing (recv, i) names keep the MAX bound —
    // conservative for the proof.
    if (litSet && !(idx && recv)) {
      // re-derive idx with the same start guard (the .length branch nulled it only
      // when recv didn't resolve — recompute cleanly for the literal branch)
      if (Array.isArray(cond) && cond[0] === '<' && typeof cond[1] === 'string') {
        const idx2 = cond[1]
        const start = constIntExpr(headGives(init, idx2))
        // (a bound the head declares, `n = 4`, where the loop leaves it at that)
        let bound = cond[2]
        if (typeof bound === 'string' && redeclaresName(init, bound)) bound = isReassigned(body, bound) ? null : counterInit(init, bound)
        const B = constIntExpr(bound)
        if (start != null && start >= 0 && B != null && B >= 0
            && isUnitIncrement(step, idx2) && !isReassigned(body, idx2) && !redeclaresName(body, idx2)) {
          const recvs = new Set()
          walkAst(body, { enter: n => {
            if (n[0] === '=>') return false
            if (n[0] === '[]' && n.length === 3 && typeof n[1] === 'string' && n[2] === idx2) recvs.add(n[1])
          } })
          for (const r of recvs) {
            if (r === idx2 || isReassigned(body, r)) continue
            const key = r + '\x00' + idx2
            const prev = litSet.get(key)
            litSet.set(key, prev == null ? B : Math.max(prev, B))
          }
        }
      }
    }
  }
  const op = node[0]
  // A statement list carries the bounds its constants declare to the statements
  // after them, while each statement keeps them; a loop's body, while the whole
  // loop keeps them; an arm, while its test does. Any other node (a closure that
  // may run later among them) starts with none.
  if (op === ';') {
    let at = known
    for (let k = 1; k < node.length; k++) {
      const s = node[k]
      scanBoundedArrIdx(s, set, litSet, nodes, view, at)
      const decls = Array.isArray(s) && s[0] === 'const' ? s.slice(1) : null
      // (a const's declarators run in turn, `const e = xs.length, v = xs.pop()` holds e to no length; nor does a value
      // that takes elements itself, `const e = Math.min(xs.length, xs.pop())`)
      for (const d of decls ?? [s]) {
        if (at.size && !preservesLoopBounds(decls && Array.isArray(d) ? d[2] : d, view, knownNames(at))) at = NO_KNOWN
        const forms = decls && Array.isArray(d) && d[0] === '=' && typeof d[1] === 'string' ? lengthForms(d[2]) : []
        if (forms.length && preservesLoopBounds(d[2], view, forms.map(f => f.recv))) { if (at === known || at === NO_KNOWN) at = new Map(at); at.set(d[1], forms) }
      }
    }
    return
  }
  const keeps = (root) => known.size > 0 && preservesLoopBounds(root, view, knownNames(known))
  const inner = op === '{}' ? known : op === 'for' || op === 'while' ? (keeps(node) ? known : NO_KNOWN) : op === 'if' ? (keeps(node[1]) ? known : NO_KNOWN) : NO_KNOWN
  for (let k = 1; k < node.length; k++) scanBoundedArrIdx(node[k], set, litSet, nodes, view, op === 'if' && k === 1 ? NO_KNOWN : inner)
}
// A bound a `const` declared before a loop holds below its receivers' lengths
// (`const n = Math.min(a.length, b.length)`, a split scan's bound, plan/loops.js):
// name → the receivers' forms (lengthForms), while nothing since shrank a receiver or rebound a name.
const NO_KNOWN = new Map()
const knownNames = (known) => { const out = []; for (const [name, forms] of known) out.push(name, ...forms.map(f => f.recv)); return out }

/** Set of `"recv\x00idx"` keys for `recv[idx]` reads in the current function proven
 *  in-bounds. Memoised per body (separate slot from the charCodeAt proof; AdHocMemo
 *  retirement — see inBoundsCharCodeAt's comment for the WeakMap idiom, here
 *  getFactStore().aiInBounds/aiLitBounds, always populated together). */
export function inBoundsArrIdx(ctx) {
  const body = ctx.func?.body
  if (!Array.isArray(body)) return NO_BOUNDED_CC
  const cache = getFactStore().aiInBounds
  const hit = cache.get(body)
  if (hit) return hit
  const set = new Set()
  const litSet = new Map()
  scanBoundedArrIdx(body, set, litSet)
  // a versioned index the summary keeps below its array's length (summary/index.js noteHull)
  const bounds = ctx.summary?.at(ctx.func.current)?.indexBounds?.()
  if (bounds) for (const [idx, recv] of bounds) set.add(recv + '\x00' + idx)
  cache.set(body, set)
  getFactStore().aiLitBounds.set(body, litSet)
  return set
}

/** Whether the loop around it, or the guard of a versioned index, holds `recv[idx]` inside the length:
 *  an index that computes (`a[i + 1]`, `a[2 * i]`) as one held in a name. */
export const arrIdxInBounds = (ctx, recv, idx) => {
  if (typeof recv !== 'string') return false
  const held = inBoundsArrIdx(ctx)
  return held.size > 0 && held.has(idxKey(recv, idx))
}

/** The kind of what `recv[idx]` reads where the loop around it holds the index inside the
 *  array's length (inBoundsArrIdx): the kind of the array's cells. Inside the length is no
 *  promise of a value: a cell may be a hole (a literal's elision, a count left unfilled, a
 *  length written, a store past the end), and the kind then names absence. null for a read
 *  no such loop bounds, and for an array whose cells the summary does not hold. Every site
 *  that takes an in-bounds read for a present one asks here. */
export function inBoundsElemKind(ctx, node) {
  if (!Array.isArray(node) || node[0] !== '[]' || node.length !== 3 || !arrIdxInBounds(ctx, node[1], node[2])) return null
  return ctx.summary?.at(ctx.func.current).elemKindOf(node[1]) ?? null
}
/** The summary's kind `k` of a read, less the absence its place rules out: none where the loop
 *  holds the index inside the length of an array with no hole in it. */
export function kindInBounds(ctx, node, k) {
  const elem = k != null && (k & ABSENT_BIT) !== 0 ? inBoundsElemKind(ctx, node) : null
  return elem != null && (elem & ABSENT_BIT) === 0 ? k & ~ABSENT_BIT : k
}

/** Map of `"recv\x00idx"` → max literal loop bound for `recv[idx]` reads under
 *  `for (let i = C≥0; i < LIT; i++)` — proven in-bounds iff LIT ≤ the receiver's
 *  static length (typedIdxProven). Memoised with inBoundsArrIdx. */
export function litBoundArrIdx(ctx) {
  inBoundsArrIdx(ctx)
  const body = ctx.func?.body
  return getFactStore().aiLitBounds.get(body) || NO_LIT_BOUNDS
}
const NO_LIT_BOUNDS = new Map()

/** What the names of a round stand for: the `let`/`const` declarations of `root` and of the blocks around
 *  the place a walk stands at, each from its statement on (a read before it throws, a read outside its block
 *  sees none; `declared`). A query outside the walk sees the body's own. One nothing else writes stands for
 *  its initializer, transitively (`np` → `20 + t % 101` → `20 + (s >>> 0) % 101`; `subst`), so a range
 *  evaluator sees the shapes it knows (`>>>`, masks, moduli) instead of provisional names. */
const roundDecls = (root, closureWrites) => {
  const top = new Map(), scopes = []
  for (const s of Array.isArray(root) && (root[0] === ';' || root[0] === '{}') ? root.slice(1) : [root]) collectDecls(s, top)
  const declared = (nm) => { for (let k = scopes.length - 1; k >= 0; k--) if (scopes[k].has(nm)) return scopes[k].get(nm); return scopes.length ? undefined : top.get(nm) }
  const subst = (e, depth = 0) => {
    if (typeof e === 'string') return depth < 8 && declared(e) !== undefined && !closureWrites.has(e) && !isReassigned(root, e) ? subst(declared(e), depth + 1) : e
    if (!Array.isArray(e) || e[0] === '=>' || e[0] === '()' ) return e
    return e.map((c, i) => i === 0 ? c : subst(c, depth))
  }
  /** Visit a list's statements in a scope of its own. */
  const block = (list, visit) => {
    const own = new Map()
    scopes.push(own)
    try { for (let i = 1; i < list.length; i++) { visit(list[i]); collectDecls(list[i], own) } }
    finally { scopes.pop() }
  }
  return { top, declared, subst, block }
}
/** The writes of `name` in `root`, each as a node (a declarator's `=` is a binding, not a write). */
export const writesOf = (root, name) => {
  const out = []
  const walk = (y) => {
    if (!Array.isArray(y)) return
    if (y[0] === 'let' || y[0] === 'const') {
      for (let i = 1; i < y.length; i++) if (Array.isArray(y[i]) && y[i][0] === '=') walk(y[i][2])
      return
    }
    if (MUTATE_OPS.has(y[0]) && y[1] === name) out.push(y)
    for (let i = 1; i < y.length; i++) walk(y[i])
  }
  walk(root)
  return out
}
// (a step written as its word, `x = (x + c) | 0` — the idiom, and the form a loop
// version gives a cursor's steps — is the step: the word's own wrap is the cursor's)
export const unwrapped = (n, constInt) => n[0] === '=' && Array.isArray(n[2]) && n[2][0] === '|' && n[2].length === 3 ? (constInt(n[2][2]) === 0 ? ['=', n[1], n[2][1]] : constInt(n[2][1]) === 0 ? ['=', n[1], n[2][2]] : n) : n
/** Whether a write of `name` in the round `body`, `step` is the word of its sum. Past the word's end such a step comes
 *  round to the other: the distance to a loop's end bounds its rounds only where the counter lands inside the word. */
export const stepsWord = (body, step, name, constInt) => [body, step].some(part => writesOf(part, name).some(w => unwrapped(w, constInt) !== w))
/** What the write `n` steps `name` by, up or `down` (`x += v`, `x = x + v`, `x -= v`; a unit is the literal 1), null where it is no such step. */
export const stepValue = (n, name, down) => {
  if (n[0] === (down ? '--' : '++')) return [null, 1]
  if (n[0] === (down ? '-=' : '+=')) return n[2]
  if (n[0] !== '=' || !Array.isArray(n[2]) || n[2].length !== 3 || n[2][0] !== (down ? '-' : '+')) return null
  return n[2][1] === name ? n[2][2] : !down && n[2][2] === name ? n[2][1] : null
}

/**
 * The least a completed round of a loop moves `name` toward its end, up, or down under `down`: null where a
 * write of it is no step that way. `body` is what a round runs, `step` what runs after it (a `for`'s).
 *
 * Every way through the round is followed with what it has moved so far: one that falls out of the body or
 * ends at a `continue` completes the round; one a `break` of the loop, a `return` or a throw ends is the
 * loop's last and bounds no other's advance. What may run nothing moves nothing: an arm that is not there, a
 * `try` a throw may leave anywhere, a nested loop. A nested loop entered under the round's own test
 * (`roundTest`, the loop's, `ip < n`), with nothing of the test's names written before it in the round, runs
 * once at least and moves by its first round's least (`for (let b = 0; b < 8 && ip < n; b++) { … ip += len }`
 * under `while (ip < n)`). A step by a value moves by the least of its range closed over the loop
 * (`stepRange`), by the floor a guard `x >= K` holds it above in its arm, and by one where it is a
 * declaration of the body that starts at one or more and only grows.
 */
export function minAdvanceBudget(body, name, { constInt, closureWrites, stepRange = null, roundTest = null, down = false }, step = null) {
  if (closureWrites.has(name)) return null
  const { top, subst, block } = roundDecls(body, closureWrites)
  const testNames = new Set()
  const collect = (y) => { if (!Array.isArray(y)) return; for (let i = 1; i < y.length; i++) if (typeof y[i] === 'string') testNames.add(y[i]); else collect(y[i]) }
  if (roundTest) collect(roundTest)
  // whether something of the round's test may have been written by here
  let moved = [...testNames].some(x => closureWrites.has(x)), known = true
  const sameTest = (c) => roundTest != null && nodeEqual(c, roundTest)
  // whether the nested loop `n` runs at least once where it stands: from a literal start below a literal bound (a `for`), under the round's test
  const runsOnce = (n) => {
    if (n[0] === 'do') return true
    if (moved) return false
    if (n[0] === 'while') return sameTest(n[1])
    const decls = new Map()
    collectDecls(n[1], decls)
    if (n.length !== 5 || decls.size !== 1) return false
    const [iv, start] = [...decls][0], A = constInt(start)
    let own = null, rest = true
    const conj = (c) => {
      if (Array.isArray(c) && c[0] === '&&' && c.length === 3) { conj(c[1]); conj(c[2]); return }
      if (Array.isArray(c) && c.length === 3 && (c[0] === '<' || c[0] === '<=') && c[1] === iv && own == null) { own = c; return }
      if (!sameTest(c)) rest = false
    }
    conj(n[2])
    const B = own && rest ? constInt(own[2]) : null
    return A != null && B != null && (own[0] === '<' ? A < B : A <= B)
  }
  const floors = new Map()
  const grows = (v) => {
    const from = typeof v === 'string' && !closureWrites.has(v) && top.has(v) ? constInt(top.get(v)) : null
    return from >= 1 && writesOf(body, v).every(y => { const d = stepValue(y, v, false); return d != null && constInt(d) > 0 })
  }
  const least = (v) => {
    const c = constInt(v)
    if (c != null) return c > 0 ? c : null
    if (refsName(v, name, REFS_THROUGH_ARROWS)) return null
    const r = stepRange ? stepRange(subst(v)) : null, low = Math.max(r && Number.isFinite(r[1]) ? r[0] : -Infinity, typeof v === 'string' ? floors.get(v) ?? -Infinity : -Infinity, grows(v) ? 1 : -Infinity)
    return low >= 0 ? low : null
  }
  // The ways of the loop the walk is in that end its round (`ends`) or leave it (`left`), those that jump past a
  // label (`past`), and those that go on with a loop by its label, taken for this round's end (`jumped`).
  let ends = Infinity, left = Infinity, jumped = Infinity
  const past = new Map()
  // what the ways that fall out of `n` have moved, at the least, from `at`; Infinity where none does
  const go = (n, at) => {
    if (!Array.isArray(n) || n[0] === '=>' || !known) return at
    const op = n[0]
    if (op === ';' || op === '{}') { block(n, s => { at = go(s, at) }); return at }
    if (op === 'continue') { if (n[1] == null) ends = Math.min(ends, at); else jumped = Math.min(jumped, at); return Infinity }
    if (op === 'break') { if (n[1] == null) left = Math.min(left, at); else if (past.has(n[1])) past.set(n[1], Math.min(past.get(n[1]), at)); return Infinity }
    if (op === 'return' || op === 'throw') { go(n[1], at); return Infinity }
    if (op === 'label') {
      past.set(n[1], Infinity)
      const out = Math.min(go(n[2], at), past.get(n[1]))
      past.delete(n[1])
      return out
    }
    if (op === 'if' || op === '?:') {
      const t = n[1], from = go(t, at)
      // (`if (x >= K)`: the arm holds x at K or above, a floor for a step's rise by x, where the arm writes x nowhere)
      const floor = op === 'if' && Array.isArray(t) && t.length === 3 && (t[0] === '>=' || t[0] === '>') && typeof t[1] === 'string' && !isReassigned(n[2], t[1]) ? constInt(t[2]) : null
      const had = floor != null ? floors.get(t[1]) : undefined
      if (floor != null) floors.set(t[1], Math.max(had ?? -Infinity, t[0] === '>' ? floor + 1 : floor))
      const a = go(n[2], from)
      if (floor != null) { if (had === undefined) floors.delete(t[1]); else floors.set(t[1], had) }
      return Math.min(a, n.length > 3 ? go(n[3], from) : from)
    }
    if (op === '&&' || op === '||' || op === '??') { const a = go(n[1], at); return Math.min(a, go(n[2], a)) }
    if (op === 'for' || op === 'while' || op === 'do') {
      const once = runsOnce(n), around = [ends, left]
      ends = left = Infinity
      let out = at
      if (op === 'for') out = go(n[2], go(n[1], out))
      else if (op === 'while') out = go(n[1], out)
      out = Math.min(go(n[op === 'for' ? 4 : op === 'while' ? 2 : 1], out), ends)
      out = Math.min(go(op === 'for' ? n[3] : op === 'do' ? n[2] : null, out), left)
      ends = around[0]; left = around[1]
      return once ? out : at
    }
    // (a `try` in any of its forms may leave a statement of it half run, a loop over a collection runs as many rounds as it holds)
    if (op === 'try' || op === 'catch' || op === 'finally' || op === 'for-in' || op === 'for-of') { for (let i = 1; i < n.length; i++) go(n[i], at); return at }
    if (MUTATE_OPS.has(op) && typeof n[1] === 'string') {
      at = go(n[2], at)
      if (testNames.has(n[1])) moved = true
      if (n[1] !== name) return at
      const d = stepValue(unwrapped(n, constInt), name, down), k = d == null ? null : least(d)
      if (k == null) known = false
      return at + k
    }
    for (let i = 1; i < n.length; i++) at = go(n[i], at)
    return at
  }
  const end = go(step, Math.min(go(body, 0), ends, jumped))
  return known ? end : null
}

/** The most rounds of the loop `body`, `step` whose test holds the counter `name` within `far` values of its start: that
 *  distance over the least a completed round moves it (`budget`: minAdvanceBudget's options). null where nothing bounds
 *  them: a round may leave the counter where it is, or a step by the word of its sum may pass the word's end from the
 *  greatest value the test lets it hold, `most`. */
export const mostRounds = (far, most, body, step, name, budget) => {
  if (far <= 0) return 0
  const least = Number.isFinite(far) ? minAdvanceBudget(body, name, budget, step) : 0
  if (!(least > 0)) return null
  if (stepsWord(body, step, name, budget.constInt)) {
    const rise = budget.down ? null : maxAdvanceBudget(step == null ? body : [';', body, step], name, budget)
    if (rise == null || !(most + rise <= I32_MAX)) return null
  }
  return Math.ceil(far / least)
}

/**
 * Maximum advance of the counter `name` over ONE execution of `root` (a loop
 * body), or null when a write to it is not a positive constant step or the
 * control shape is not admitted. Mutually exclusive arms contribute their
 * maximum; a nested loop contributes its most rounds (`nestedTrips`) times its
 * body's own budget.
 * A step by a value of a known nonnegative range (`p += run` over a run read
 * from bytes) rises by at most the range's top, the range closed over the loop
 * by `stepRange` (elements and literals; never a hull of the moment); a
 * `let`/`const` of the body or of a block around the position stands for its
 * initializer from its statement on, since a read of it there runs after the
 * initializer or throws.
 * An abrupt edge out of a nested loop keeps the bound (fewer trips, never
 * more). Both the interval prover (advanceBudget) and the analysis-time
 * co-induction stamp state their cursor budgets through this one walk.
 *
 * `upperOnly` also admits decrements (`x--`, `x -= c`, `x = x - c` with c ≥ 0),
 * which advance by zero, and a nested loop of any trip count whose iterations
 * advance by zero: the result bounds how far the counter can RISE over one
 * execution, never how far it falls, so it proves an upper bound alone. A
 * stack cursor pushed once per outer iteration and popped by an inner scan
 * (the lower envelope's `k`) advances by at most 1.
 */
export const maxAdvanceBudget = (root, name, options) => advanceBudget(root, name, options, false)

// Total absolute movement bounds every prefix too, so opposite-signed writes
// cannot cancel away an intermediate overflow. The caller supplies closed
// whole-loop ranges, never entry-only facts about a changing operand.
export const maxMovementBudget = (root, name, options) => advanceBudget(root, name, options, true)

function advanceBudget(root, name, options, absolute) {
  const { constInt, evRange, closureWrites, upperOnly = false, stepRange = null } = options
  const { declared, subst, block } = roundDecls(root, closureWrites)
  const rangeOf = (e) => { const c = constInt(e); return c != null ? [c, c] : evRange(subst(e)) }
  /** The most rounds the nested loop `n` runs, null where nothing bounds them. A conjunct of its test holds a name
   *  to an end (`q < B`, `rep > 0`; a conjunction runs at most as often as each part allows) that every completed
   *  round moves the name toward: the rounds are the distance over the least such move. The name starts at what the
   *  loop's head gives it, once, or at its declaration in the body around, no write of it but the rounds'. */
  const nestedTrips = (n) => {
    const [init, test, step, body] = n[0] === 'for' ? n.slice(1) : [null, n[1], null, n[2]]
    const startOf = (x) => counterInit(init, x) ?? (writesOf(root, x).length === writesOf(['', test, step, body], x).length ? declared(x) : null)
    const rounds = (c) => {
      if (!Array.isArray(c) || c.length !== 3) return null
      if (c[0] === '&&') return rounds(c[1]) ?? rounds(c[2])
      const x = c[1], down = c[0] === '>' || c[0] === '>='
      if (!down && c[0] !== '<' && c[0] !== '<=' || typeof x !== 'string') return null
      const start = startOf(x), from = start == null ? null : rangeOf(start), to = from ? rangeOf(c[2]) : null
      if (!to) return null
      const short = c[0].length > 1 ? 0 : 1
      return mostRounds((down ? from[1] - to[0] : to[1] - from[0]) + 1 - short, to[1] - short, body, step, x, { constInt, evRange, closureWrites, stepRange, down })
    }
    return rounds(test)
  }
  const delta = (n0) => {
    const n = unwrapped(n0, constInt)
    if (absolute) {
      const value = stepValue(n, name, false) ?? stepValue(n, name, true)
      if (value == null || refsName(value, name, REFS_THROUGH_ARROWS)) return null
      // A body declaration need not dominate this write. Only facts closed
      // over the whole body may supply an operand; do not substitute its init.
      const c = constInt(value), r = c != null ? [c, c] : evRange(value)
      return r && Number.isInteger(r[0]) && Number.isInteger(r[1])
        ? Math.max(Math.abs(r[0]), Math.abs(r[1])) : null
    }
    // (a step by a value of a known nonnegative range, `p += run` over a byte
    // read's run, rises by at most the range's top: a range closed over the
    // loop, `stepRange`, of elements and literals, never a hull of the moment)
    const up = stepValue(n, name, false)
    if (up != null) {
      const d = constInt(up)
      if (d != null) return d > 0 ? d : null
      const r = stepRange ? stepRange(subst(up)) : null
      return r && Number.isFinite(r[1]) && r[0] >= 0 && !refsName(up, name, REFS_THROUGH_ARROWS) ? r[1] : null
    }
    const fall = upperOnly ? stepValue(n, name, true) : null
    return fall != null && (constInt(fall) ?? -1) >= 0 ? 0 : null
  }
  const seq = (xs) => { let n = 0; for (const x of xs) { const d = eff(x); if (d == null) return null; n += d } return n }
  const eff = (n) => {
    if (!Array.isArray(n)) return 0
    const op = n[0]
    if (op === ';' || op === '{}') { let sum = 0; block(n, s => { const d = sum == null ? null : eff(s); sum = d == null ? null : sum + d }); return sum }
    if (op === '=>') return closureWrites.has(name) ? null : 0
    if (absolute && (op === 'for' || op === 'while' || op === 'do' || op === 'catch' || op === 'finally'))
      return isReassigned(n, name) ? null : 0
    if (MUTATE_OPS.has(op) && n[1] === name) return delta(n)
    if (op === 'if' || op === '?:') {
      const c = eff(n[1]), a = eff(n[2]), b = n.length > 3 ? eff(n[3]) : 0
      return c == null || a == null || b == null ? null : c + Math.max(a, b)
    }
    if (op === '&&' || op === '||' || op === '??') {
      const a = eff(n[1]), b = eff(n[2])
      return a == null || b == null ? null : a + Math.max(0, b)
    }
    if ((op === 'for' || op === 'while') && isReassigned(n, name)) {
      const head = op === 'for' ? eff(n[1]) : 0
      const per = op === 'for' ? seq([n[2], n[3], n[4]]) : seq([n[1], n[2]])
      if (head == null || per == null) return null
      // iterations that cannot raise the counter raise it by zero, however many run
      if (upperOnly && per === 0) return head
      const trips = nestedTrips(n)
      return trips == null ? null : head + trips * per
    }
    if (op === 'while' || op === 'for' ||
        op === 'catch' || op === 'finally' ||
        op === 'break' || op === 'continue' || op === 'return' || op === 'throw')
      return isReassigned(n, name) ? null : 0
    return seq(n.slice(1))
  }
  return eff(root)
}

/** A guarded extent proof applies only inside its versioned loop. */
export function activeBoundsFrame(ctx, recv, idx) {
  // a versioned assumption is scoped to its OWNING loop: honored only while that
  // loop's frame is on the emission stack (a textual twin of the access OUTSIDE
  // the loop sees the cursor past its bound and must stay checked)
  const owner = ctx.types.assumedBounds?.get(idxKey(recv, idx))
  const frame = owner == null ? null : ctx.func.stack?.find(f => f.bodyNode === owner)
  if (frame) return frame
  // 4b. per-RECEIVER guarded const hull — the value-level twin of the key channel.
  //     The versioned guard proved every CONSTANT extent ≤ hull.max < recv.length,
  //     so any read whose index is a compile-time constant within the hull is
  //     in-bounds regardless of how many clone/rename layers (plan unroll, per-arm
  //     emit unroll, inline suffixes) rewrote the index NODE since the scan — the
  //     AST-JSON assumption keys break under those; the receiver name + value do
  //     not. Same owner-frame scoping as the key channel.
  const hull = ctx.types.assumedConstHull?.get(recv)
  if (hull != null) {
    const frame = ctx.func.stack?.find(f => f.bodyNode === hull.owner)
    if (frame) { const v = constIntExpr(idx); if (v != null && v >= 0 && v <= hull.max) return frame }
  }
  return null
}

export const activeBoundsAssumption = (ctx, recv, idx) => activeBoundsFrame(ctx, recv, idx) != null

/** Read existing index proofs without invoking the interval interpreter. */
export function typedIndexKnown(ctx, recv, idx) {
  if (typeof recv !== 'string') return false
  if (activeBoundsAssumption(ctx, recv, idx)) return true
  if (ctx.facts.ipProven.get(ctx.func.body)?.has(idxKey(recv, idx))) return true
  if (arrIdxInBounds(ctx, recv, idx)) return true
  const len = ctx.func.typedLen?.get(recv) ?? ctx.scope?.globalTypedLen?.get(recv)
    ?? ctx.func.localReps?.get(recv)?.arrayLen
  if (len == null) return false
  const k = intLiteralValue(idx)
  if (k != null) return k >= 0 && k < len
  if (Array.isArray(idx) && idx[0] === '&' && idx.length === 3) {
    const m = intLiteralValue(idx[1]) ?? intLiteralValue(idx[2])
    if (m != null) return m >= 0 && m < len
  }
  if (typeof idx === 'string') {
    const B = litBoundArrIdx(ctx).get(recv + '\x00' + idx)
    if (B != null) return B <= len
    if (ctx.func.locals?.get(idx) === 'i32') {
      const range = keyRange(idx)
      if (range && range[0] >= 0 && range[1] < len) return true
    }
  }
  return false
}
