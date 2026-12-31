/**
 * The strings a name holds known at compile time, and the layouts a spread copies from.
 *
 * @module kind/shape
 */

import { ctx } from '../ctx.js'
import { commaList, isAccessorSlot, literalProps, spreadExclusions } from '../ast.js'
import { ERR_CLASS_NAMES, ERR_SCHEMA_PROPS, CAUSED_ERR_PROPS } from '../../err-codes.js'

/** The `cause` property's value in the options `Error(message, options)` writes out as a literal: its node, undefined
 *  where the literal, a primitive one or none at all, names none; null where only the run reads the options. */
export function causeOf(options) {
  if (options == null || options === 'undefined') return undefined
  if (!Array.isArray(options)) return null
  if (options[0] === 'str' || options[0] == null) return undefined
  if (options[0] !== '{}') return null
  const props = literalProps(options)
  if (!props.every(p => p == null || Array.isArray(p) && p[0] === ':' && typeof p[1] === 'string' && !isAccessorSlot(p[1]))) return null
  return props.findLast(p => p?.[1] === 'cause')?.[2]
}
/** Whether the Error a call makes has a cause: null where only the run knows. */
export const errorCause = (call) => {
  const args = commaList(call[2]), v = args.some(a => Array.isArray(a) && a[0] === '...') ? null : causeOf(args[1])
  return v === null ? null : v !== undefined
}
/** The properties of the Error a call makes: those of its layout, null where only the run knows which. */
export const errorCallProps = (call) => { const caused = errorCause(call); return caused === null ? null : caused ? CAUSED_ERR_PROPS : ERR_SCHEMA_PROPS }

/** The text a prepared expression is by the constants of the program, or null. */
export function jsonConstString(expr) {
  if (Array.isArray(expr) && expr[0] === 'str' && typeof expr[1] === 'string') return expr[1]
  // C5b hardening: see stringLiteral's (emit.js) identical arm removal —
  // `[null, string]` has no producer past prepare/index.js's normalization.
  return typeof expr === 'string' ? ctx.scope.constStrs?.get(expr) ?? null : null
}

/** The texts it may be: that one, or an element of a list nothing changes; null where only the run knows. */
export function jsonShapeStrings(expr) {
  const single = jsonConstString(expr)
  if (single != null) return [single]
  return Array.isArray(expr) && expr[0] === '[]' && typeof expr[1] === 'string' ? ctx.scope.constLists?.get(expr[1]) ?? null : null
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
  // finding-1/3).
  if (Array.isArray(obj) && obj[0] === '()' && typeof obj[1] === 'string' && ERR_CLASS_NAMES.includes(obj[1]))
    return errorCallProps(obj)
  if (Array.isArray(obj) && obj[0] === '{}')
    return obj.slice(1).filter(p => Array.isArray(p) && p[0] === ':').map(p => p[1])
  return null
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
