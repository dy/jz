/**
 * Lambda-lift immediately-invoked arrow literals (IIFEs).
 *
 * `(params => body)(args)` is lowered by jz's default path as a CLOSURE value invoked
 * via `call_indirect` through the uniform-f64 closure ABI. That ABI can't carry a
 * `v128`, so a SIMD IIFE — `(() => f32x4.…)()` — emits invalid wasm; it also pays a
 * closure alloc + indirect call for what is really a direct, single call.
 *
 * This pass rewrites each such IIFE into a TOP-LEVEL function whose free variables are
 * appended as parameters, and replaces the call with a direct call passing those vars:
 *
 *   let r = (() => { let t = f32x4.mul(a, a); return f32x4.add(t, …) })()   // captures a
 *     ⇓
 *   let ⟨lift⟩ = (a) => { let t = f32x4.mul(a, a); return f32x4.add(t, …) }  // hoisted to top
 *   let r = ⟨lift⟩(a)                                                        // direct call
 *
 * The lifted function flows through jz's monomorphic typed-function path (like any
 * `let f = (x) => …; f(v)`), so a captured/returned `v128` is typed `v128` from the
 * single call site — and `inlineOnce` then folds the single-caller body back in, so
 * there's no residual call. Capture is BY VALUE, which is exact for a synchronous
 * immediate invocation of a binding nothing writes while the call runs (the value at
 * the call instant == what the closure would read). A function of the binding's frame
 * that assigns it is what may: the IIFE itself, whose write a closure makes through
 * its cell, or another the IIFE runs (`(() => { inc(); return n })()`); such a capture
 * is the bail below.
 *
 * A capture is a binding of an enclosing function, or of a block or a loop of the
 * module (`for (let i = 0; …) t.push((() => i * 2)())`): the lifted function is a
 * module function, and of the module's bindings it reads only the top-level ones.
 *
 * Bails (leaving the closure path untouched) on: non-plain params (rest / default /
 * destructured), a capture a function of its frame assigns, or a body that names
 * `this`, `super`, `arguments` or `new.target`. Everything else folds.
 *
 * @module prepare/lift-iife
 */
import { T, extractParams, classifyParam, collectParamName, PARAM_KIND, PARAM_NAME, PARAM_PATTERN, walkAst } from '../ast.js'
import { findFreeVars, findMutations } from '../compile/analyze-scans.js'
import { runOnce } from './run-once.js'
import { sequences } from './sequences.js'

// Build a comma-list operand node (the parser's shape) from an array of nodes.
const commaList = (items) =>
  items.length === 0 ? null : items.length === 1 ? items[0] : [',', ...items]

// Unwrap parenthesis nodes (`['()', x]`, length 2) to reach the inner expression.
const unwrapParens = (n) => {
  while (Array.isArray(n) && n[0] === '()' && n.length === 2) n = n[1]
  return n
}

// `['()', callee, args]` (length 3) whose callee unwraps to an arrow literal → that arrow.
const iifeArrow = (n) => {
  if (!Array.isArray(n) || n[0] !== '()' || n.length !== 3) return null
  const callee = unwrapParens(n[1])
  return Array.isArray(callee) && callee[0] === '=>' ? callee : null
}

// Plain-name params only; anything else (rest/default/destructure) → null (bail).
const plainParamNames = (arrow) => {
  const out = []
  for (const p of extractParams(arrow[1])) {
    const c = classifyParam(p)
    if (c[PARAM_KIND] !== 'plain' || typeof c[PARAM_NAME] !== 'string') return null
    out.push(c[PARAM_NAME])
  }
  return out
}

// A function in each of its source forms, and what declares a name.
const FUNCS = new Set(['=>', 'function', 'function*', 'get', 'set'])
const DECLS = new Set(['let', 'const', 'var', 'function', 'function*', 'class'])

// Names a function binds: its plain params + every let/const/var name in its body, NOT
// descending into nested arrows (their locals are their own). Over-approximating
// within a frame is safe — a free ident only resolves to one of these if it's
// actually in scope at the reference. Used to scope captures to enclosing LOCALS
// (the module's top-level names stay global refs in the lifted body, never captured).
function functionLocals(paramNodes, body, names = new Set()) {
  for (const p of paramNodes) {
    const c = classifyParam(p)
    if (typeof c[PARAM_NAME] === 'string') names.add(c[PARAM_NAME])
    else if (c[PARAM_PATTERN]) collectParamName(c[PARAM_PATTERN], names)
  }
  walkAst(body, { enter: n => {
    if (FUNCS.has(n[0]) || n[0] === 'class') { if (DECLS.has(n[0]) && typeof n[1] === 'string') names.add(n[1]); return false }
    if (n[0] === 'let' || n[0] === 'const' || n[0] === 'var') for (const d of n.slice(1)) collectParamName(d, names)
  } })
  return names
}

// Whether `body`, an arrow's, names what only the function it is written in has, its
// receiver, the class above it, its arguments: a module function has none of them (a
// property spelled so counts, and only keeps a closure).
const FRAMED = ['this', 'super', 'arguments', 'new.target']
const readsFrame = (body) => {
  let found = FRAMED.includes(body)
  walkAst(body, { enter: n => { if (found || n[0] === 'function' || n[0] === 'function*' || n[0] === 'class') return false; if (FRAMED.includes(n[0]) || FRAMED.some(k => n.includes(k, 1))) found = true } })
  return found
}

// Names the module's blocks and loops bind: every declaration of a top-level
// statement that is no declaration itself (`for (let i …)`, `{ const k = … }`).
// A top-level declaration is a module binding, which a module function reads.
function moduleBlockNames(ast) {
  const names = new Set()
  for (let st of Array.isArray(ast) && ast[0] === ';' ? ast.slice(1) : [ast]) {
    if (Array.isArray(st) && st[0] === 'export') st = st[1]
    if (Array.isArray(st) && !DECLS.has(st[0])) functionLocals([], st, names)
  }
  return names
}

// A frame of bindings: a function's, or the module's blocks' and loops'; `up` the
// frame around it. `node` is what binds them, whose nested functions may assign one.
const frame = (names, node, up) => ({ names, node, up, written: null })
const frameOf = (f, name) => { while (f && !f.names.has(name)) f = f.up; return f }
// The names of a frame that a function nested in it assigns (by name: one that
// shadows the name counts, which only keeps a closure a closure).
function writtenIn(f) {
  if (f.written) return f.written
  const out = f.written = new Set()
  const scan = (n) => walkAst(n, { enter: m => { if (FUNCS.has(m[0])) { findMutations(m, f.names, out); return false } } })
  for (let i = 1; i < f.node.length; i++) if (Array.isArray(f.node[i])) scan(f.node[i])
  return out
}

export function liftIIFEs(ast) {
  if (!Array.isArray(ast)) return ast
  ast = runOnce(sequences(ast), false)
  const lifted = []        // hoisted `['let', ['=', name, arrow]]` decls
  let uid = 0

  // Copy non-index node metadata (parser `.loc`, etc.) onto a rebuilt node so error
  // source-locations survive the transform.
  const copyMeta = (to, from) => { for (const k of Object.keys(from)) if (isNaN(+k)) to[k] = from[k]; return to }

  // `locals` = the frame of the bindings in scope: an enclosing function's, the module's
  // blocks' at the root. The transform is post-order (inner IIFEs fold first) so an
  // outer lift sees already-direct inner calls; scope tracking is top-down so each IIFE
  // sees the right enclosing locals.
  // Identity-preserving: a node with no lifted descendant is returned unchanged.
  const visit = (node, locals) => {
    if (!Array.isArray(node)) return node

    if (node[0] === 'catch') {
      // (the handler's parameter is a binding of the frame the clause is in)
      const names = new Set(locals.names)
      collectParamName(node[1], names)
      const inner = frame(names, locals.node, locals.up)
      const handler = visit(node[2], inner)
      return handler === node[2] ? node : copyMeta(['catch', node[1], handler], node)
    }

    // Every form of a function has a frame of its own, a generator and an accessor too.
    if (FUNCS.has(node[0])) {
      const p = node[0] === '=>' ? 1 : 2
      const inner = frame(functionLocals(extractParams(node[p]), node[p + 1]), node, locals)
      let changed = false
      const out = node.map((c, i) => { if (i === 0) return c; const v = visit(c, inner); if (v !== c) changed = true; return v })
      return changed ? copyMeta(out, node) : node
    }

    // Transform children first (post-order).
    let changed = false
    const mapped = node.map((c, i) => { if (i === 0) return c; const v = visit(c, locals); if (v !== c) changed = true; return v })
    const base = changed ? copyMeta(mapped, node) : node

    const arrow = iifeArrow(base)
    if (!arrow) return base

    const paramNames = plainParamNames(arrow)
    if (paramNames === null) return base                // bail: non-plain params

    const callArgs = base[2] == null ? [] : (Array.isArray(base[2]) && base[2][0] === ',') ? base[2].slice(1) : [base[2]]
    if (callArgs.some(a => Array.isArray(a) && a[0] === '...')) return base   // bail: spread into a fixed-arity direct call

    const body = arrow[2]
    if (readsFrame(body)) return base                    // bail: the enclosing function's receiver
    const captures = [], scope = new Set()
    for (let f = locals; f; f = f.up) for (const n of f.names) scope.add(n)
    findFreeVars(body, new Set(paramNames), captures, scope)

    // bail: a function of the capture's frame writes it, this one or one it may run
    if (captures.some(c => { const f = frameOf(locals, c); return !f || writtenIn(f).has(c) })) return base

    // Lift: `(…params, …captures) => body`, hoisted to module top; call passes captures.
    const name = `${T}lift${uid++}`
    lifted.push(['let', ['=', name, ['=>', ['()', commaList([...paramNames, ...captures])], body]]])
    return copyMeta(['()', name, commaList([...callArgs, ...captures])], base)
  }

  const result = visit(ast, frame(moduleBlockNames(ast), ast, null))
  if (!lifted.length) return result

  // Prepend the lifted decls to the module body (`[';', …stmts]`).
  if (Array.isArray(result) && result[0] === ';') return [';', ...lifted, ...result.slice(1)]
  return [';', ...lifted, result]
}
