/**
 * JSON shape propagation — builds/unifies structural shape trees
 * (`{ val, props?, elem? }`) from `JSON.parse`d compile-time-known strings
 * and object-spread schemas, so `kind/val-type-of.js`'s `VT['.']` can
 * propagate VAL kinds through `.prop`/`[i]` chains on a binding sourced
 * from a known-shape literal. `shapeOfObjectLiteralAst` (the OTHER shape
 * constructor, building a shape tree from a `{}` AST node rather than a
 * parsed JSON string) stays in `kind/val-type-of.js` instead — it is the
 * one function in this family whose scalar-literal-property-leaf branch
 * calls the general `valTypeOf`, which would otherwise force a cycle here
 * (.work/archive/kind-split.md §4).
 *
 * Split out of kind.js (pipeline-minimality slice, .work/archive/kind-split.md).
 *
 * @module kind/shape
 */

import { ctx } from '../ctx.js'
import { spreadExclusions } from '../ast.js'
import { VAL } from '../reps.js'
import { ERR_CLASS_NAMES, ERR_SCHEMA_PROPS } from '../../err-codes.js'

export function jsonConstString(expr) {
  if (Array.isArray(expr) && expr[0] === 'str' && typeof expr[1] === 'string') return expr[1]
  // C5b hardening: see stringLiteral's (emit.js) identical arm removal —
  // `[null, string]` has no producer past prepare/index.js's normalization.
  if (typeof expr === 'string') {
    return ctx.scope.shapeStrs?.get(expr) ?? ctx.scope.constStrs?.get(expr) ?? null
  }
  return null
}

export function jsonShapeStrings(expr) {
  const single = jsonConstString(expr)
  if (single != null) return [single]
  if (Array.isArray(expr) && expr[0] === '[]' && typeof expr[1] === 'string') return ctx.scope.shapeStrArrays?.get(expr[1]) ?? null
  return null
}

/** Build a structural shape tree from a parsed JSON value. Each node is
 *  `{ val, props?, elem? }` — `val` is the inferred VAL kind (matches
 *  rep.val in localReps entries). Lets `valTypeOf` propagate VAL kinds
 *  through `.prop` chains and `[i]` reads on bindings sourced from
 *  `JSON.parse` of a compile-time-known string. Polymorphic arrays drop
 *  their `elem`. */
function shapeOfJsonValue(v) {
  if (v === null || v === undefined) return null
  if (typeof v === 'number') return { val: VAL.NUMBER }
  if (typeof v === 'string') return { val: VAL.STRING }
  if (typeof v === 'boolean') return { val: VAL.NUMBER }
  if (Array.isArray(v)) {
    let elem = null
    for (const x of v) {
      const s = shapeOfJsonValue(x)
      if (!s) { elem = null; break }
      if (!elem) elem = s
      else if (!shapeUnifies(elem, s)) { elem = null; break }
    }
    return { val: VAL.ARRAY, elem }
  }
  if (typeof v === 'object') {
    const props = Object.create(null)
    const names = Object.keys(v)
    for (const k of names) {
      const s = shapeOfJsonValue(v[k])
      if (s) props[k] = s
    }
    return { val: VAL.OBJECT, props, names }
  }
  return null
}

function shapeUnifies(a, b) {
  if (!a || !b || a.val !== b.val) return false
  if (a.val === VAL.OBJECT || a.val === VAL.HASH) {
    const ak = Object.keys(a.props), bk = Object.keys(b.props)
    if (ak.length !== bk.length) return false
    for (const k of ak) {
      if (!b.props[k] || !shapeUnifies(a.props[k], b.props[k])) return false
    }
  }
  if (a.val === VAL.ARRAY) {
    if ((a.elem == null) !== (b.elem == null)) return false
    if (a.elem && !shapeUnifies(a.elem, b.elem)) return false
  }
  return true
}

function shapeLayoutUnifies(a, b) {
  if (!shapeUnifies(a, b)) return false
  if (a.val === VAL.OBJECT || a.val === VAL.HASH) {
    if (a.names?.length !== b.names?.length) return false
    for (let i = 0; i < a.names.length; i++) if (a.names[i] !== b.names[i]) return false
  }
  if (a.val === VAL.ARRAY && a.elem) return shapeLayoutUnifies(a.elem, b.elem)
  return true
}

function parseJsonShape(src) {
  if (typeof src !== 'string') return null
  let parsed
  try { parsed = JSON.parse(src) } catch { return null }
  return shapeOfJsonValue(parsed)
}

function parseUnifiedJsonShape(srcs) {
  if (!srcs?.length) return null
  let out = null
  for (const src of srcs) {
    const sh = parseJsonShape(src)
    if (!sh) return null
    if (!out) out = sh
    else if (!shapeLayoutUnifies(out, sh)) return null
  }
  return out
}

/** Resolve the json shape for an expression by walking name → rep.jsonShape and
 *  `.prop` / `[i]` indirection. Returns null when shape is unknown at this site. */
export function shapeOf(expr) {
  if (typeof expr === 'string')
    return ctx.func.localReps?.get(expr)?.jsonShape
        ?? ctx.scope.globalReps?.get(expr)?.jsonShape
        ?? null
  if (!Array.isArray(expr)) return null
  const op = expr[0]
  if (op === '()' && expr[1] === 'JSON.parse') {
    const srcs = jsonShapeStrings(expr[2])
    if (srcs) return parseUnifiedJsonShape(srcs)
  }
  if (op === '.' && typeof expr[2] === 'string') {
    const parent = shapeOf(expr[1])
    if (parent?.val === VAL.OBJECT || parent?.val === VAL.HASH) return parent.props[expr[2]] || null
  }
  if (op === '[]' && expr.length === 3) {
    const parent = shapeOf(expr[1])
    if (parent?.val === VAL.ARRAY) {
      // non-numeric string-literal key = PROPERTY read, not an element (see VT['[]'])
      const k = expr[2]
      const lit = Array.isArray(k) && k.length === 2 && k[0] == null ? k[1]
        : Array.isArray(k) && k[0] === 'str' ? k[1] : undefined
      if (typeof lit === 'string' && !/^(0|[1-9][0-9]*)$/.test(lit)) return null
      if (lit === undefined && ctx.summary?.at(ctx.func.current).valOfExpr(k) !== VAL.NUMBER) return null
      if (!ctx.summary?.at(ctx.func.current).arrayNumericPropertiesAbsent(expr[1])) return null
      return parent.elem || null
    }
  }
  return null
}

// Recognizes `cond && {k: v, …}` (module/function.js bodyFn's
// `...(restParam && { rest: restParam })` idiom) as a CONDITIONAL spread
// group: a spread source whose KEY SET is statically known, the inner
// literal's own props, but whose PRESENCE at any one construction depends on
// a runtime condition. Chained guards (`a && (b && {…})`) unwrap through the
// right arm; the ORIGINAL node is still emitted as ONE unit by the caller
// (short-circuit and side effects run exactly once). The inner literal must
// carry ONLY ':' props. Returns the group's keys and props, or null.
export function conditionalSpreadGroup(node) {
  if (!Array.isArray(node) || node[0] !== '&&' || node.length !== 3) return null
  let inner = node[2]
  while (Array.isArray(inner) && inner[0] === '&&' && inner.length === 3) inner = inner[2]
  if (!Array.isArray(inner) || inner[0] !== '{}') return null
  const props = inner.length === 2 && Array.isArray(inner[1]) && inner[1][0] === ','
    ? inner[1].slice(1) : inner.slice(1)
  if (!props.length || !props.every(p => Array.isArray(p) && p[0] === ':')) return null
  return { keys: props.map(p => p[1]), props }
}

/** A spread source's fixed layout (its key list), or null where its keys are
 *  known at run time only. A literal that merges the source (`merged`: more
 *  than its lone copy) takes no lost layout (summary/query.js spreadSidOfExpr).
 *  Before a summary exists the answer is the names in scope, and no emitter asks. */
export function spreadSchema(obj, site, merged = false) {
  if (ctx.summary) {
    const view = ctx.summary.at(ctx.func.current)
    if (view.emptySpreadOfExpr(obj, site)) return []
    const sid = view.spreadSidOfExpr(obj, site, merged)
    return sid == null ? null : ctx.schema.list[sid]
  }
  // A parameter's compile-time schema is an inferred/union guess (and is unbound
  // during this body's analysis but bound by emit) — see resolveSchema in
  // module/object.js. Treat params as unknown so the spread result is HASH-typed
  // consistently across analyze and emit; otherwise reads misdispatch.
  if (typeof obj === 'string') {
    if (ctx.func.current?.params?.some(p => p.name === obj)) return null
    return ctx.schema?.resolve?.(obj)
  }
  // Literal `new X(...)`/`X(...)` Error-constructor call — mirrors module/
  // object.js `resolveSchema`'s identical branch (.work/archive/todo.md §deletion-sweep
  // finding-1/3). INVARIANT: this closes an analyze/emit disagreement — a
  // BOUND Error name already agreed via ctx.schema.resolve above,
  // but this literal shape fell through to `shapeOf` below, which doesn't
  // know Error calls, so it resolved null/HASH here while emit's own
  // resolveSchema resolved the physical schema. Same physical layout for
  // every one of the 7 classes, so no class-name branching needed).
  if (Array.isArray(obj) && obj[0] === '()' && typeof obj[1] === 'string' && ERR_CLASS_NAMES.includes(obj[1]))
    return ERR_SCHEMA_PROPS
  if (Array.isArray(obj) && obj[0] === '{}')
    return obj.slice(1).filter(p => Array.isArray(p) && p[0] === ':').map(p => p[1])
  const sh = shapeOf(obj)
  return (sh?.val === VAL.OBJECT && sh.names) ? sh.names : null
}

// The fixed layout each spread of a literal copies from, in the literal's
// order, or null where one is known at run time only and the literal is a
// dictionary: the one statement the value type (VT['{}']) and the emitter
// (module/object.js mergeSpreadNames, emitObjectSpread) both read. A source's
// lone copy keeps its kind (`{ ...o }`); anything more merges it. Conditional
// presence needs the dictionary too (a fixed slot cannot tell absent from
// present with undefined), and so does an object rest skipping a computed key.
export function spreadSourceSchemas(props) {
  const merged = props.length !== 1 || !Array.isArray(props[0]) || props[0][0] !== '...' || !!spreadExclusions(props[0])
  const schemas = []
  for (const p of props) {
    if (!Array.isArray(p) || p[0] !== '...') continue
    if (conditionalSpreadGroup(p[1]) || spreadExclusions(p)?.exprs.length) return null
    const s = spreadSchema(p[1], p, merged)
    if (!s) return null
    schemas.push(s)
  }
  return schemas
}
export const spreadMergeResolves = (props) => spreadSourceSchemas(props) != null
