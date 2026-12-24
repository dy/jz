/**
 * Which methods a builtin kind has here: a name its prototypes hold (ECMA-262 20 to 25, the tables of
 * summary/kind.js) that jz emits a call of. jz makes no function value of one, so a read of `x.slice` gives
 * undefined: a test of the read (`x.slice == null`, `typeof x.at`, an optional call's) asks here instead.
 * A method JavaScript has and jz does not is not there: the program's own way round it runs.
 *
 * @module kind/methods
 */
import { DATA_VIEW_AUX } from '../../layout.js'
import { ctx } from '../ctx.js'
import { ARRAY_METHODS, DATA_VIEW_METHODS, K, MAP_METHODS, NULL_BITS, OBJECT_PROTO_METHODS, PROTO_NAMES, SET_METHODS, TYPED_MEMBERS, hasTag, isTypedArray, kind, tagsOf, typedAux, valOf } from '../summary/kind.js'

const emitted = (key) => ctx.core.emit[key] !== undefined && !ctx.core.getters.has(key)
// The names registered for any receiver (`.trim`, `.push`) that one kind's prototype holds.
const SHARED = new Map([[K.STRING, PROTO_NAMES[K.STRING]], [K.ARRAY, ARRAY_METHODS], [K.TYPED, TYPED_MEMBERS], [K.MAP, MAP_METHODS], [K.SET, SET_METHODS]])
const BUFFER_GETTERS = new Set(['byteLength', 'maxByteLength', 'resizable'])
// Function.prototype's, which no emitter carries: prepare and the plan rewrite their calls.
const FUNCTION_METHODS = new Set(['call', 'apply', 'bind'])

/** Whether a value of a builtin kind has a method `name`. Of kind TYPED, a typed array: a DataView, which shares the tag, has `viewMethod`'s. */
export const builtinMethod = (tag, name) => tag === K.CLOSURE && FUNCTION_METHODS.has(name) || emitted(`.${valOf(kind(tag))}:${name}`) || !DATA_VIEW_METHODS.has(name) && SHARED.get(tag)?.has(name) === true && emitted('.' + name)
export const viewMethod = (name) => DATA_VIEW_METHODS.has(name) && emitted('.' + name)
/** Whether a builtin kind's prototype computes a property `name` (a Map's `size`, a RegExp's `flags`). */
export const builtinGetter = (tag, name) => ctx.core.getters.has(`.${valOf(kind(tag))}:${name}`) || tag === K.BUFFER && BUFFER_GETTERS.has(name)
/** Whether Object.prototype gives a method `name` to every value the read of it does not throw for. */
export const objectMethod = (name) => OBJECT_PROTO_METHODS.has(name) && emitted('.' + name)

/** Whether a value of some kind has a builtin's method `name`. */
export const anyMethod = (name) => {
  for (let t = K.NUMBER; t < K.ANY; t++) if (builtinMethod(t, name)) return true
  return viewMethod(name) || objectMethod(name)
}

/** Whether every value of kind `k` has a builtin's method `name`, an own property of the name aside. */
export const alwaysHasMethod = (k, name) => {
  if (tagsOf(k) === 0 || (k & NULL_BITS) !== 0) return false
  for (let t = K.NUMBER; t < K.ANY; t++)
    if (hasTag(k, t) && !(t !== K.TYPED ? builtinMethod(t, name) : typedAux(k) === DATA_VIEW_AUX ? viewMethod(name) : isTypedArray(k) && builtinMethod(t, name))) return false
  return true
}
