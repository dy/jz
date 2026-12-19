/**
 * Whole-IR-tree structural utilities (refcounting, next-free-local-id,
 * validity checks) + control-flow/tail-call helpers (multi-value calls,
 * loop-label lookup, tail-call rewriting, spread-argument reconstruction).
 * The one family with no numeric/pointer/bigint coupling — depends only on
 * ir/tag.js.
 *
 * @module ir/control
 */

import { ctx, err } from '../ctx.js'
import { T, walkAst } from '../ast.js'
import { typed } from './tag.js'
import { freshId } from './locals.js'

/** Whole-fn structural refcount: walks `fn`, counting how many times each
 *  array node is referenced. Used by optimizer passes to skip shared subtrees
 *  (watr CSE may leave them) — mutating a node with refcount > 1 would also
 *  affect references outside the current region. Single-pass O(N).
 *  Retired onto walkAst (.work/archive/ir-split.md): `enter` returning `false` exactly
 *  when a node's count exceeds 1 reproduces the original's own early-return
 *  (no re-counting an already-seen subtree's children) — walkAst's own
 *  `if (!Array.isArray(value)) return` guard ahead of `enter` matches the
 *  original hand-walk's identical guard, so non-array nodes are never counted
 *  either way. walkAst's children loop starts at index 1 (skips the opcode
 *  slot) where the original started at 0 — a no-op difference: `node[0]` is
 *  always a string opcode or `null`, never an array, so visiting it hits the
 *  same "not an array" guard and contributes nothing either way. */
export function buildRefcount(fn) {
  const refcount = new Map()
  walkAst(fn, { enter: (node) => {
    const n = (refcount.get(node) || 0) + 1
    refcount.set(node, n)
    if (n > 1) return false  // already counted children below
  } })
  return refcount
}

/** Pick the next free `$__<prefix><id>` local-name id by collecting all
 *  existing ids in a single walk. Replaces the per-pass
 *  `while (fn.some(... === $__prefixK)) k++` (O(K·N)) with one O(N) scan.
 *  Retired onto walkAst (.work/archive/ir-split.md): unconditional full descent, no
 *  pruning — `enter` never returns `false`, matching the original's own
 *  unconditional recursion into every child (same index-0-is-never-an-array
 *  argument as buildRefcount's identical retirement, just above). */
export function nextLocalId(fn, prefix) {
  // HIGH-WATER mark (max existing + 1), NOT the first free id. Callers allocate sequentially
  // (id++), so a first-gap start would walk straight into an existing higher local once watr's
  // coalesce has left non-contiguous numbering (e.g. $__pe0,$__pe1,$__pe5 → start at 2, then
  // mint 3,4,5 and collide on $__pe5 = "Duplicate local"). High-water is always collision-free.
  const needle = `$__${prefix}`
  let id = 0
  walkAst(fn, { enter: (n) => {
    if (n[0] === 'local' && typeof n[1] === 'string' && n[1].startsWith(needle)) {
      const tail = n[1].slice(needle.length)
      if (/^\d+$/.test(tail)) { const k = +tail; if (k >= id) id = k + 1 }
    }
  } })
  return id
}

/** Check if a call expression targets a multi-value function. Returns result count or 0. */
export function multiCount(callNode) {
  if (!Array.isArray(callNode) || callNode[0] !== '()') return 0
  const name = callNode[1]
  if (typeof name !== 'string') return 0
  const func = ctx.funcs.map?.get(name)
  return func?.sig.results.length > 1 ? func.sig.results.length : 0
}

/** Get current loop labels or throw. */
export function loopTop() {
  const top = ctx.func.stack.at(-1)
  if (!top) err('break/continue outside loop — move it inside a for/while/do loop')
  return top
}

// === Data shaping ===

/** Normalize emit result to instruction list. */
export const flat = ir => {
  if (ir == null) return []
  if (!Array.isArray(ir)) return [ir]  // bare 'drop', 'nop', etc.
  if (ir.length === 0) return []
  if (typeof ir[0] === 'string' || ir[0] == null) return [ir]  // single instruction: ['op', ...args] or [null, val]
  return ir  // multi-instruction: [instr1, instr2, ...]
}

/**
 * Reconstruct arguments with spreads inserted at correct positions.
 * Example: normal=[a, c], spreads=[{pos:1, expr:arr}] → [a, __spread(arr), c]
 */

/** Find the index of the first body-content child in a (func ...) WAT node.
 *  Skips $name, (export …), (import …), (type …), (param …), (result …), (local …).  */
export function findBodyStart(fn) {
  for (let i = 2; i < fn.length; i++) {
    const c = fn[i]
    if (!Array.isArray(c)) continue
    if (c[0] === 'export' || c[0] === 'import' || c[0] === 'type' ||
        c[0] === 'param' || c[0] === 'result' || c[0] === 'local') continue
    return i
  }
  return fn.length
}

// The facts compile/emit-func.js stamps on a function's bindings, by local (optimize/licm.js,
// optimize/forward-hops.js read them): a local that holds what `from` holds wherever it is
// read (a global's copy, a loop copy's own local) holds them as well.
const FACTS = ['presentArrays', 'stableHeaderNames', 'viewNames', 'presentTyped']
export function shareFacts(fn, from, to) {
  for (const k of FACTS) if (fn[k]?.has(from)) fn[k].add(to)
}

// What leaves for a label. A branch names its labels: `br`, `br_if` and the `br_on_*` forms
// their first operand, `br_table` each label it lists. A `try_table`'s catch clause is a branch
// too, to the label that is its last operand (`(catch $tag $l)`, `(catch_all $l)`), taken from
// every point of the body that may throw: what holds where it lands is what held before the
// body, and what the body or anything after a throw in it computed holds there on no path.
const BRANCH_OPS = new Set(['br', 'br_if', 'br_on_null', 'br_on_non_null', 'br_on_cast', 'br_on_cast_fail'])
// (a name, or a depth: watr's form of a branch it has not named)
const isLabel = (x) => typeof x === 'number' || typeof x === 'string' && (x[0] === '$' || x[0] >= '0' && x[0] <= '9')
// Where a node names the label it leaves for: the operand's index, -1 for every operand
// (`br_table`), 0 for none. (A legacy `try`'s `(catch $tag …code)` ends in code, not a label.)
const labelAt = (n) => BRANCH_OPS.has(n[0]) ? 1 : n[0] === 'br_table' ? -1
  : (n[0] === 'catch' || n[0] === 'catch_ref') && n.length === 3 ? 2
  : (n[0] === 'catch_all' || n[0] === 'catch_all_ref') && n.length === 2 ? 1 : 0
/** Whether a branch inside `node`, or a catch clause, leaves for the label `name`. */
export function leavesTo(node, name) {
  if (!Array.isArray(node)) return false
  const k = labelAt(node)
  if (k > 0 && node[k] === name) return true
  for (let i = 1; i < node.length; i++) if (k < 0 && node[i] === name || leavesTo(node[i], name)) return true
  return false
}
/** The labels a branch inside `node`, or a catch clause, leaves for (empty: nothing inside
 *  leaves but by falling through, returning or throwing past every handler). */
export function leftLabels(node, out = new Set()) {
  if (!Array.isArray(node)) return out
  const k = labelAt(node)
  if (k > 0 && isLabel(node[k])) out.add(node[k])
  for (let i = 1; i < node.length; i++) {
    if (k < 0 && isLabel(node[i])) out.add(node[i])
    leftLabels(node[i], out)
  }
  return out
}

const NESTS = new Set(['block', 'loop', 'if', 'try', 'try_table'])
/** The locals `n` writes, a set or a tee anywhere in it, added to `out`. With `memo` (a WeakMap)
 *  the set of each block, loop, if and handler inside `n` is kept: asked of nest after nest, a
 *  body is walked once. */
export function localsWritten(n, out = new Set(), memo) {
  if (!Array.isArray(n)) return out
  if (n[0] === 'local.set' || n[0] === 'local.tee') out.add(n[1])
  for (let i = 1; i < n.length; i++) {
    const c = n[i]
    if (!memo || !Array.isArray(c) || !NESTS.has(c[0])) { localsWritten(c, out, memo); continue }
    let s = memo.get(c)
    if (!s) memo.set(c, s = localsWritten(c, new Set(), memo))
    for (const w of s) out.add(w)
  }
  return out
}

/** The locals a `(func …)` writes, a static parameter's entry write aside: its
 *  first statement setting it, the address every call passes (compile/emit-func.js). */
export function writtenLocals(fn) {
  const out = new Set(), entry = new Set(fn.staticParams ?? [])
  walkAst(fn, { enter: (n, parent) => {
    if (n[0] !== 'local.set' && n[0] !== 'local.tee') return
    if (parent === fn && n[0] === 'local.set' && entry.delete(n[1])) return
    out.add(n[1])
  } })
  return out
}

/** Debug-mode structural check of a `(func …)` IR node. Catches the bug classes
 *  that otherwise surface as OPAQUE watr errors several phases later — `Duplicate
 *  local $x`, `Unknown local $x` — but here pinned to the exact name (and, via the
 *  caller, the phase + function) that produced them, so a codegen/optimizer bug is
 *  localized at its source instead of at watr. Self-contained: validates every
 *  `local.{get,set,tee}` against the function header's param/local declarations,
 *  and rejects a duplicate declaration. Returns an error string, or null if clean.
 *  (Call-target and type-tag validation need the module symbol table + a type pass;
 *  deferred — locals are the common codegen-bug class and need nothing external.) */
export function verifyFn(fn) {
  if (!Array.isArray(fn) || fn[0] !== 'func') return null
  const bodyStart = findBodyStart(fn)
  const declared = new Set()
  for (let i = 2; i < bodyStart; i++) {
    const c = fn[i]
    if (!Array.isArray(c) || (c[0] !== 'param' && c[0] !== 'local') || typeof c[1] !== 'string') continue
    if (declared.has(c[1])) return `duplicate local/param ${c[1]}`
    declared.add(c[1])
  }
  let bad = null
  const enter = n => {
    if (bad) return false
    const op = n[0]
    if ((op === 'local.get' || op === 'local.set' || op === 'local.tee') && typeof n[1] === 'string' && !declared.has(n[1])) {
      bad = `${op} of undeclared local ${n[1]}`; return false
    }
  }
  for (let i = bodyStart; i < fn.length; i++) walkAst(fn[i], { enter })
  return bad
}

// === Lowering link: HIR loop facts on an emitted loop ===
//
// ctx.plans.loweringLinks maps an emitted `(block $brk (loop …))` node, by identity, to what
// HIR proved about that loop: `{ plan, lowering, loc }`. `plan` is the frozen loopFacts record
// (src/compile/loop-model.js); `lowering` holds the WAT names of its counter and guard, the
// half a backend rename of the block's locals rewrites (freshenUnrolledScalarBindings); `loc`
// the source position of the loop's body, which every copy of the loop keeps (an inlined one,
// a versioned arm, a kind clone's): the advisories' name for the loop (compile/plan/advise.js
// adviseSimdLoops). The
// 'for' emitter is the only writer. A pass that keeps the node keeps its facts; one that
// rebuilds the loop leaves the new node unlinked; one that keeps the node but changes what an
// iteration does must delete its entry. A miss therefore means "no facts", never a negative
// fact. Session-owned (ctx.plans, rebuilt by every reset): self-compiled, a WeakMap is a
// strong Map, and a prior compile's entries must not survive into the next.

/**
 * Tail-call rewrite: walks tail positions of an emitted IR tree and replaces
 * direct `(call $name args...)` ops with `(return_call $name args...)`.
 *
 * Tail positions, recursively from the IR root:
 *   - the root itself (function's terminal value-producing expression, or the
 *     emitted value of an explicit `return X`)
 *   - both arms of `(if (result T) cond (then ...) (else ...))`
 *   - last instruction of `(block (result T) ...)`
 *
 * Only fires when caller and callee result types match — if they didn't match,
 * `asParamType`/`asPtrOffset` would have wrapped the call in a conversion op,
 * pushing the `call` away from the tail position. We don't recurse into
 * arithmetic / select / loop ops: their results aren't standalone-tail control
 * transfers.
 *
 * Two callers:
 *   - `compile.js` runs it on the function's final value-producing IR to TCO
 *     expression-bodied arrows like `(n, acc) => n <= 0 ? acc : sum(n-1, acc+n)`
 *     where the AST has no `return` keyword.
 *   - `emit.js` `'return'` op handler runs it on the emitted return expression
 *     so explicit `return cond ? f(x) : g(x)` also gets deep tail rewriting.
 *
 * Returns the input unchanged when no transform applies.
 */
export const tcoTailRewrite = (ir, resultType) => {
  // TargetProfile's own noTailCall (session.js — on for host:'native',
  // the wasm2c-lowering lane with a known return_call+multi-value codegen bug)
  // is the NAMED-POLICY source; opts.noTailCall stays a separate, additive
  // explicit override usable under ANY host (e.g. a plain js/wasi target that
  // wants ordinary call frames for a reason unrelated to wasm2c — cli.js's
  // `--no-tail-call` flag doesn't require `--host native`).
  if (ctx.transform.targetProfile.noTailCall || ctx.transform.noTailCall || ctx.func.inTry) return ir
  if (!Array.isArray(ir)) return ir
  const op = ir[0]
  if (op === 'call' && typeof ir[1] === 'string') {
    // IR call name is `$name`; func.map keys are bare `name`.
    const calleeName = ir[1].startsWith('$') ? ir[1].slice(1) : ir[1]
    const callee = ctx.funcs.map.get(calleeName)
    // If this is a known user func, verify result-type match. Otherwise
    // (closures, imports, runtime helpers — not in `ctx.funcs.map`) trust the
    // tail-position invariant: emit.js' asParamType/asPtrOffset already wrapped
    // any mismatched call in a conversion op, so a bare `(call $X …)` at the
    // tail of the function/if/block has by construction the same result type
    // as the caller.
    if (callee) {
      if (callee.raw || callee.sig.results.length !== 1) return ir
      const calleeRT = callee.sig?.results?.[0] ?? 'f64'
      if (calleeRT !== resultType) return ir
    }
    const rc = typed(['return_call', ...ir.slice(1)], resultType)
    // Carry `.schemaSid` forward (ctx.js's ctx.schema doc): a single-expression
    // arrow whose whole body is `new TypeError(x)`-shaped (mkPtrIR's `call
    // $__mkptr` at the function's tail) lands exactly here — `ir`, the node
    // src/compile/index.js's post-treeshake collector would have found the tag
    // on, is being replaced wholesale, never visited again.
    if (ir.schemaSid != null) rc.schemaSid = ir.schemaSid
    return rc
  }
  if (op === 'if' && Array.isArray(ir[1]) && ir[1][0] === 'result') {
    let changed = false
    const newIr = ir.slice()
    for (let i = 3; i < newIr.length; i++) {
      const arm = newIr[i]
      if (Array.isArray(arm) && (arm[0] === 'then' || arm[0] === 'else') && arm.length > 1) {
        const last = arm[arm.length - 1]
        const rewritten = tcoTailRewrite(last, resultType)
        if (rewritten !== last) {
          newIr[i] = [...arm.slice(0, -1), rewritten]
          changed = true
        }
      }
    }
    return changed ? typed(newIr, ir.type) : ir
  }
  if (op === 'block' && ir.length > 1) {
    const last = ir[ir.length - 1]
    const rewritten = tcoTailRewrite(last, resultType)
    if (rewritten !== last) return typed([...ir.slice(0, -1), rewritten], ir.type)
  }
  return ir
}

export function reconstructArgsWithSpreads(normal, spreads) {
  const combined = []
  let normalIdx = 0
  for (let targetPos = 0; targetPos <= normal.length; targetPos++) {
    for (const spread of spreads) {
      if (spread.pos === targetPos) {
        combined.push(['__spread', spread.expr])
      }
    }
    if (normalIdx < normal.length) {
      combined.push(normal[normalIdx++])
    }
  }
  return combined
}

/** Discard excess argument values only after evaluating their effects, in
 *  source order. The usual matching-arity call needs no temporary storage. */
export function callWithArgs(name, args, sig) {
  const n = sig.params.length
  if (args.length <= n) return ['call', `$${name}`, ...args]
  const seq = [], accepted = []
  for (let k = 0; k < n; k++) {
    const local = `${T}arg${freshId(ctx)}`
    ctx.func.locals.set(local, sig.params[k].type)
    seq.push(['local.set', `$${local}`, args[k]])
    accepted.push(['local.get', `$${local}`])
  }
  for (let k = n; k < args.length; k++) seq.push(['drop', args[k]])
  return ['block', ...(sig.results.length ? [['result', ...sig.results]] : []),
    ...seq, ['call', `$${name}`, ...accepted]]
}
