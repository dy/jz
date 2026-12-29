import { findBodyStart } from '../../ir.js'
import { walkAst } from '../../ast.js'
import { readsBeforeWrite } from './addr-model.js'
import { isArr } from './node-utils.js'
import { writesName } from './outer-scaffold.js'

// Infer the wasm type of a value node — from its `.type` expando (jz stamps every instruction) or
// the op prefix (`f64.add`→f64, `i32.mul`→i32, v128 ops→v128). Used to declare inline temps.
function nodeWasmType(n) {
  if (isArr(n)) {
    if (typeof n.type === 'string') return n.type
    const op = n[0]
    if (typeof op === 'string') {
      if (op.startsWith('f64.') || op === 'f64x2.extract_lane') return 'f64'
      if (op.startsWith('f32.')) return 'f32'
      if (op.startsWith('i64.')) return 'i64'
      if (op.startsWith('i32.')) return 'i32'
      if (op.startsWith('f64x2.') || op.startsWith('f32x4.') || op.startsWith('i32x4.') || op.startsWith('i8x16.') || op.startsWith('i16x8.') || op.startsWith('i64x2.') || op.startsWith('v128.')) return 'v128'
    }
  }
  return null
}

/**
 * The pure function call `callNode` as an expression: `(block (result T) …binds… value)`, or the bare
 * value where nothing is bound; null where the callee is no straight line of pure statements, or
 * writes a parameter. `resultType`: the callee's. The locals the result reads are fresh ones
 * (`tempPrefix`), declared into `localSink` (`['local', n, T]`) for the caller to place.
 *
 * Each argument and each callee local is bound once, its reads the bound local's: a nested call (a signed
 * power whose ratio reads its argument three times and calls another) put in by its expression would repeat
 * an argument at every read of it, and those of it in turn.
 */
export function inlinePureCallExpr(callNode, pureFuncMap, freshIdRef, localSink, resultType = 'f64', tempPrefix = '$__ia') {
  const callee = pureFuncMap && pureFuncMap.get(callNode[1])
  if (!callee) return null
  const bodyStart = findBodyStart(callee)
  if (bodyStart < 0) return null
  const params = [], paramType = new Map(), localType = new Map()
  for (let i = 2; i < bodyStart; i++) {
    const d = callee[i]
    if (isArr(d) && d[0] === 'param' && typeof d[1] === 'string') { params.push(d[1]); paramType.set(d[1], d[2]) }
    else if (isArr(d) && d[0] === 'local' && typeof d[1] === 'string') localType.set(d[1], d[2])
  }
  const args = callNode.slice(2)
  if (args.length !== params.length) return null
  const body = callee.slice(bodyStart)
  for (const p of params) if (writesName(body, p)) return null   // params must be read-only
  const subst = new Map()
  // A callee local set by a tee or inside control flow is not one value (bindOnce): it is renamed where
  // it is read and written, so its name meets none of the caller's. `sub` returns a caller's argument
  // whole, so a rename touches no caller's node. A set of a name already one value means its reads and
  // writes diverged: declined (`broken`).
  let broken = false
  // The caller's own nodes, by identity: one named as a callee's local is (`x` into `(x, k) => …`) is no leak.
  const injected = new Set()
  const renames = new Map()
  const renameOf = (name) => {
    let r = renames.get(name)
    if (!r) {
      r = `${tempPrefix}${freshIdRef.next++}`
      renames.set(name, r)
      localSink.push(['local', r, localType.get(name)])
    }
    return r
  }
  // A call finds its locals zero, which the emitter counts on (`let h = 0` writes nothing): a read ahead of
  // every write is that zero, and a local some path reads unwritten is set to it ahead (a loop's next
  // round would find what the last left).
  const wrote = new Set(), zero = (name) => [localType.get(name) + '.const', 0]
  const sub = (n) => {
    if (!isArr(n)) return n
    if (n[0] === 'loop') walkAst(n, { enter: c => { if (c[0] === 'local.set' || c[0] === 'local.tee') wrote.add(c[1]) } })
    if (n[0] === 'local.get' && typeof n[1] === 'string') {
      if (subst.has(n[1])) { const v = subst.get(n[1]); injected.add(v); return v }
      if (localType.has(n[1])) return wrote.has(n[1]) ? ['local.get', renameOf(n[1])] : zero(n[1])
    }
    if ((n[0] === 'local.set' || n[0] === 'local.tee') && typeof n[1] === 'string') {
      if (subst.has(n[1])) { broken = true; return n }
      if (localType.has(n[1])) { const v = n.slice(2).map(sub); wrote.add(n[1]); return [n[0], renameOf(n[1]), ...v] }
    }
    return n.map((c, i) => i === 0 ? c : sub(c))
  }
  // A constant or a bare local read is free to repeat: put in place with no binding, which keeps a constant
  // exponent literal at its `pow`. A convert of a local too: one op over a register, and kept in sight at
  // every use it lets the identities over it fire (the devirt arms spill i32 arguments in that shape).
  const isTrivial = (n) => isArr(n) && (n[0] === 'f64.const' || n[0] === 'i32.const' ||
    (n[0] === 'local.get' && typeof n[1] === 'string') || (n[0] === 'global.get' && typeof n[1] === 'string') ||
    (n[0] === 'f64.convert_i32_s' && isArr(n[1]) && n[1][0] === 'local.get'))
  const pre = []
  const bindOnce = (name, valueExpr, declType, alreadySubbed) => {
    const v = alreadySubbed ? valueExpr : sub(valueExpr)
    if (isTrivial(v)) { subst.set(name, v); return }
    const bn = `${tempPrefix}${freshIdRef.next++}`
    localSink.push(['local', bn, declType || nodeWasmType(v) || 'f64'])
    pre.push(['local.set', bn, v])
    subst.set(name, ['local.get', bn])
  }
  params.forEach((p, i) => bindOnce(p, args[i], paramType.get(p), true))   // args live in the caller's scope: not subbed
  // A name of the callee's left in the result means the model broke (a parameter in a write's place, a bound
  // local teed after): declined, the call kept.
  const calleeLocals = new Set([...paramType.keys(), ...localType.keys()])
  const leaks = (root) => {
    let found = false
    walkAst(root, { enter: n => {
      if (found || injected.has(n)) return false
      if ((n[0] === 'local.get' || n[0] === 'local.set' || n[0] === 'local.tee') && calleeLocals.has(n[1])) { found = true; return false }
    } })
    return found
  }
  const wrap = (val) => {
    const unset = [...renames].filter(([name]) => readsBeforeWrite(body, name)).map(([name, r]) => ['local.set', r, zero(name)])
    const all = [...unset, ...pre], r = all.length ? ['block', ['result', resultType], ...all, val] : val
    return broken || leaks(r) ? null : r
  }
  for (let k = 0; k < body.length; k++) {
    const stmt = body[k]
    if (!isArr(stmt)) return null
    if (stmt[0] === 'local.set' && typeof stmt[1] === 'string' && stmt.length === 3) { bindOnce(stmt[1], stmt[2], localType.get(stmt[1]), false); continue }
    if (stmt[0] === 'return' && stmt.length === 2) return wrap(sub(stmt[1]))
    // Trailing value expression = implicit return (a bare `if`/`block`/… as the function's last
    // statement, `(v) => cond ? a : b`). Earlier non-set/non-return statements can't be values.
    if (k === body.length - 1) return wrap(sub(stmt))
    return null
  }
  return null
}

// Statement-position containers: a call that is a DIRECT child here may be a statement (void /
// block-fallthrough), where the value-producing `(block (result T) …)` inline form is ill-typed.
// The general inliner only rewrites calls in operand (value) position — the common `x = f(…)`,
// `a[i] = f(…)`, `f(…) * k` shapes — and recurses into these so nested-in-operand calls still inline.
const INLINE_STMT_CTX = new Set(['block', 'loop', 'func', 'then', 'else', 'if'])

// General pre-watr pure-function inlining — jz LOWERING (runs before the vectorizer). Replaces a
// `(call $g …)` in value position with $g's inlined body when $g is PURE (pureFuncMap) and
// straight-line. jz decides by PURITY + TYPES — knowledge watr's untyped, size-gated inliner lacks —
// exposing the callee's arithmetic to the vectorizer / narrower / const-folder. watr keeps only the
// mechanical residual. Bit-exact: params are read-only, args bind once (or substitute if trivial),
// the callee's straight-line body becomes a result-typed block. Fresh temps are declared into `fn`.
export function inlinePureFnsInFn(fn, pureFuncMap, freshIdRef, canInline) {
  if (!isArr(fn) || fn[0] !== 'func' || !pureFuncMap || !pureFuncMap.size || !canInline || !canInline.size) return
  const selfName = fn[1]
  const bodyStart = findBodyStart(fn)
  if (bodyStart < 0) return
  const newLocals = []
  const resultTypeOf = (callee) => {
    for (let i = 2; i < callee.length; i++) {
      const d = callee[i]
      if (!isArr(d)) break
      if (d[0] === 'result') return d[1]
      if (d[0] !== 'param' && d[0] !== 'export' && d[0] !== 'local' && d[0] !== 'type') break
    }
    return 'f64'
  }
  // Post-order (walkAst's exit): a call's own args are rewritten first → inline
  // nested calls (e.g. in this call's args) — then the call itself is considered,
  // via its parent slot, for inlining.
  for (let i = bodyStart; i < fn.length; i++) {
    walkAst(fn[i], { exit: (node, parent, index) => {
      if (!parent || INLINE_STMT_CTX.has(parent[0]) || node[0] !== 'call' || typeof node[1] !== 'string' ||
          node[1] === selfName || !canInline.has(node[1]) || !pureFuncMap.has(node[1])) return
      const inlined = inlinePureCallExpr(node, pureFuncMap, freshIdRef, newLocals, resultTypeOf(pureFuncMap.get(node[1])), '$__gi')
      if (inlined != null) parent[index] = inlined
    } })
  }
  if (newLocals.length) fn.splice(bodyStart, 0, ...newLocals)
}
