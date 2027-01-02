/**
 * Pure typed-storage provenance.
 *
 * One cycle-free authority for the concrete TypedArray constructor carried by
 * an expression. Analysis, kind inference, and emission all consume this file;
 * none re-walk method chains independently. Constructor strings use the
 * compiler's canonical form (`new.Float32Array`, optional `.view`, or
 * `.anyview` for an array of the constructor that may be owned or a view).
 */

const TYPED_FAMILY_CTORS = new Set([
  'Int8Array', 'Uint8Array', 'Uint8ClampedArray', 'Int16Array', 'Uint16Array',
  'Int32Array', 'Uint32Array', 'Float16Array', 'Float32Array', 'Float64Array',
  'BigInt64Array', 'BigUint64Array', 'ArrayBuffer', 'DataView',
])

/** A typed array's methods that answer a typed array of its element: a copy, or the receiver itself. */
export const FRESH_TYPED_RESULT_METHODS = new Set([
  'map', 'filter', 'slice', 'toReversed', 'toSorted', 'with',
])
export const RECEIVER_TYPED_RESULT_METHODS = new Set([
  'fill', 'reverse', 'copyWithin', 'sort',
])
/** Of them, the ones whose answer has the receiver's count. */
export const keepsTypedLength = (method) => RECEIVER_TYPED_RESULT_METHODS.has(method) ||
  FRESH_TYPED_RESULT_METHODS.has(method) && method !== 'slice' && method !== 'filter'

/** Sticky disagreement. Public ctor readers collapse it to null; meet-style
 * trackers consume it to poison a binding instead of retaining stale width. */
export const TYPED_CTOR_CONFLICT = Symbol('typed ctor conflict')

const stripTypedView = ctor =>
  typeof ctor !== 'string' ? ctor : ctor.endsWith('.anyview') ? ctor.slice(0, -8) : ctor.endsWith('.view') ? ctor.slice(0, -5) : ctor

/** The constructor a constructor string names, without its view state. */
export const typedCtorBase = stripTypedView

/** A constructor string's view state: true a view, false owned, null either. */
export const typedCtorView = ctor => ctor.endsWith('.anyview') ? null : ctor.endsWith('.view')

/** Numeric keys address typed elements; every other property has independent storage. */
export const typedElementKey = (key, numeric = false) => {
  if (numeric) return true
  const literal = Array.isArray(key) && (key[0] == null || key[0] === 'str') ? key[1] : key
  if (typeof literal === 'number') return true
  if (Array.isArray(key) && typeof literal === 'string') {
    const c = literal.charCodeAt(0)
    if (!literal.length || c !== 45 && c !== 73 && c !== 78 && (c < 48 || c > 57)) return false
    return literal === '-0' || String(Number(literal)) === literal
  }
  return false
}

export const typedCtorName = ctor => {
  const base = stripTypedView(ctor)
  return typeof base === 'string' && base.startsWith('new.') ? base.slice(4) : null
}

const isTypedArrayCtor = ctor => {
  const name = typedCtorName(ctor)
  return !!name && name.endsWith('Array') && name !== 'ArrayBuffer' && TYPED_FAMILY_CTORS.has(name)
}

/** Direct `new TypedArray(...)` / ArrayBuffer / DataView constructor fact. */
export function typedElemCtor(rhs) {
  if (!Array.isArray(rhs) || rhs[0] !== '()' || typeof rhs[1] !== 'string' || !rhs[1].startsWith('new.')) return null
  const name = rhs[1].slice(4)
  if (!TYPED_FAMILY_CTORS.has(name)) return null
  const args = rhs[2]
  const listed = name.endsWith('Array') && name !== 'ArrayBuffer' && Array.isArray(args) && args[0] === ','
  // (buffer, byteOffset, length) is a view; (source, byteOffset) a view where
  // the source is a buffer and an owned copy otherwise, the view bit read at run time
  return listed && args.length >= 4 ? rhs[1] + '.view' : listed && args.length === 3 ? rhs[1] + '.anyview' : rhs[1]
}

const joinCtor = (a, b) => {
  if (a === TYPED_CTOR_CONFLICT || b === TYPED_CTOR_CONFLICT) return TYPED_CTOR_CONFLICT
  if (a == null || b == null) return null
  if (a === b) return a
  // owned and view arrays of one constructor: its elements, the view bit read at run time
  const base = stripTypedView(a)
  return base === stripTypedView(b) && isTypedArrayCtor(base) ? base + '.anyview' : TYPED_CTOR_CONFLICT
}

export const TYPED_SOURCE_NAME = 0
export const TYPED_SOURCE_CALL = 1
export const TYPED_SOURCE_FIELD = 2
export const TYPED_SOURCE_INDEX = 3
/** Whether a typed array of the program's may hold a member of its own under the method's name `a`: the name, or null. */
export const TYPED_SOURCE_OWN = 4

/**
 * Detailed typed-storage result of `expr`: canonical ctor string, null (open),
 * or TYPED_CTOR_CONFLICT (closed disagreement).
 *
 * `resolve(kind, a, b, node, state)` is the complete provenance boundary.
 * One dispatcher replaces the former `{name,call,field,index}` object plus
 * four per-query closures — important in the self-hosted compiler, where each
 * closure/object otherwise acquires a dynamic-property HASH sidecar.
 */
export function typedStorageFact(expr, resolve, state) {
  if (typeof expr === 'string') return resolve?.(TYPED_SOURCE_NAME, expr, null, null, state) ?? null
  const direct = typedElemCtor(expr)
  if (direct) return direct
  if (!Array.isArray(expr)) return null

  const op = expr[0]
  if (op === '=') return typedStorageFact(expr[2], resolve, state)
  if (op === ',' || op === '(') return typedStorageFact(expr[expr.length - 1], resolve, state)
  if (op === '?:') return joinCtor(
    typedStorageFact(expr[2], resolve, state), typedStorageFact(expr[3], resolve, state))
  if (op === '&&' || op === '||' || op === '??') return joinCtor(
    typedStorageFact(expr[1], resolve, state), typedStorageFact(expr[2], resolve, state))
  if (op === '.') return resolve?.(TYPED_SOURCE_FIELD, expr[1], expr[2], expr, state) ?? null
  if (op === '[]') return resolve?.(TYPED_SOURCE_INDEX, expr[1], expr[2], expr, state) ?? null
  if (op !== '()') return null

  const callee = expr[1]
  if (typeof callee === 'string') {
    if (callee.endsWith('.from')) {
      const name = callee.slice(0, -5)
      if (TYPED_FAMILY_CTORS.has(name) && name.endsWith('Array') && name !== 'ArrayBuffer')
        return 'new.' + name
    }
    return resolve?.(TYPED_SOURCE_CALL, callee, null, expr, state) ?? null
  }
  if (!Array.isArray(callee) || callee[0] !== '.' || typeof callee[2] !== 'string') return null

  const method = callee[2]
  if (method !== 'subarray' && !FRESH_TYPED_RESULT_METHODS.has(method) && !RECEIVER_TYPED_RESULT_METHODS.has(method))
    return resolve?.(TYPED_SOURCE_CALL, callee, null, expr, state) ?? null
  // (such a member answers what it likes, wherever the builtin would answer an array)
  if (resolve?.(TYPED_SOURCE_OWN, method, null, expr, state) != null) return null
  const source = typedStorageFact(callee[1], resolve, state)
  if (source === TYPED_CTOR_CONFLICT) return source
  if (!isTypedArrayCtor(source)) return null
  if (method === 'subarray') return stripTypedView(source) + '.view'
  if (FRESH_TYPED_RESULT_METHODS.has(method)) return stripTypedView(source)
  return source
}

/** Concrete ctor only; open/conflicting results both fail closed to null. */
export function typedStorageCtor(expr, resolve, state) {
  const fact = typedStorageFact(expr, resolve, state)
  return typeof fact === 'string' ? fact : null
}
