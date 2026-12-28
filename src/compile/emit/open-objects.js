/**
 * The reads and the stores of a program that gives an object an accessor while
 * it runs (`Object.defineProperty(o, k, { get, set })`, src/std/objects.js): the
 * accessor is a value in its property's place, of one layout no other value has.
 * Where the program writes the name, the value read is tested for it here, one
 * compare; where the run makes the key, in the lookup itself
 * (module/collection.js). A name no define may name, and a value the summary
 * knows, are read and stored as they were.
 *
 * @module compile/emit/open-objects
 */
import { ctx, inc } from '../../ctx.js'
import { callNode } from '../../ast.js'
import { typed, asF64, asI64, temp, undefExpr, TOMB_NAN, UNDEF_NAN } from '../../ir.js'
import { emit, storedValue } from '../../bridge.js'
import { objectSchemaGuardHex, OBJECT_SCHEMA_HI_MASK } from '../../../layout.js'
import { K, core, tagOf } from '../../summary/kind.js'
import { heldAccessor } from '../../evaluation-effects.js'
import { copyReceiverFacts } from './shared.js'

/** Whether the program holds accessors as values: the runtime's lookup and store ask for them. */
export const openObjects = () => ctx.module.resolvedModules.has(ctx.transform.open ? 'jz:open' : 'jz:objects')
/** A function of `jz:objects` as the program names it. */
export const objectsFn = (name) => ctx.module.resolvedModules.get('jz:objects').exports.get(name)

/** The function that answers for a value a read or a store cannot use as it stands: an accessor, and in the open model
 *  (jzify/open-model.js) nothing at all, which a prototype may hold. */
export const heldReader = () => ctx.transform.open ? openFn('__o_read') : objectsFn('__o_get')
export const heldWriter = () => ctx.transform.open ? openFn('__o_write') : objectsFn('__o_set')
/** A function of `jz:open` as the program names it. */
export const openFn = (name) => ctx.module.resolvedModules.get('jz:open').exports.get(name)
/** Whether the value with these bits is one such. */
export const isHeldIR = (bits) => !ctx.transform.open ? isAccessorIR(bits)
  : ['i32.or', isAccessorIR(bits), ['i64.eq', bits[0] === 'local.tee' ? ['local.get', bits[1]] : bits, ['i64.const', UNDEF_NAN]]]

/** The bits of the layout an accessor is a value of. */
const accessorBits = () => {
  for (const [brand, entry] of ctx.transform.classes) if (entry.factory === objectsFn('__Accessor')) return objectSchemaGuardHex(ctx.schema.sidOfBrand(brand))
}
/** Whether the value with these bits (an i64 expression) is an accessor. */
export const isAccessorIR = (bits) => ['i64.eq', ['i64.and', bits, ['i64.const', OBJECT_SCHEMA_HI_MASK]], ['i64.const', accessorBits()]]

/** The member `key` (a `['str', …]` node) of the object in the local `recv`, of which the object's own lookup answered `own`
 *  (TOMB for none): in the open model what its prototypes give, an accessor's getter called, TOMB where they give none. */
export function heldMember(recv, key, own) {
  if (!ctx.transform.open || !openObjects()) return own
  const p = temp('hp'), v = temp('hm'), get = (t) => typed(['local.get', `$${t}`], 'f64'), none = () => ['i64.eq', asI64(get(p)), ['i64.const', TOMB_NAN]]
  return typed(['block', ['result', 'f64'], ['local.set', `$${p}`, asF64(own)],
    ['if', ['result', 'f64'], ['i32.or', none(), isAccessorIR(asI64(get(p)))],
      ['then', ['local.set', `$${v}`, ['select', undefExpr(), get(p), none()]],
        ['local.set', `$${v}`, asF64(emit(callNode(heldReader(), recv, key, v)))],
        ['select', get(p), get(v), ['i32.and', none(), ['i64.eq', asI64(get(v)), ['i64.const', UNDEF_NAN]]]]],
      ['else', get(p)]]], 'f64')
}

/** Whether `obj.prop` may be one: a define may name it, and the summary holds the value to no kind. An object kept as its
 *  fields' locals is handed to no define. */
const mayHold = (obj, prop) => {
  if (!heldAccessor(prop) || !openObjects() || typeof obj === 'string' && ctx.func.flatObjects?.has(obj)) return false
  const k = ctx.summary?.at(ctx.func.current).kindOfExpr(['.', obj, prop])
  return k == null || tagOf(core(k)) === K.ANY
}

/** Whether a read is the runtime's lookup, whole: it asks for an accessor itself (module/collection.js __held_value). Where a
 *  layout's slot may be read in its place (optimize/devirt.js, by the mark `dvProp`) the site asks for either, once: the
 *  lookup is the one that does not. */
const LOOKUP = /^\$(__dyn_get_(?:any|expr))_(t_)?h$/
const isLookup = (ir) => {
  const call = ir[0] === 'f64.reinterpret_i64' && ir[1][0] === 'call' ? ir[1] : null, name = call && LOOKUP.exec(call[1])?.[1]
  if (!name || call.dvProp === undefined) return !!name
  inc(`${name}_own_t_h`)
  call[1] = `$${name}_own_t_h`
  return false
}
/** `obj.prop`, read by `read(receiver)`: an accessor's getter answers for it. */
export function heldRead(obj, prop, read) {
  if (!mayHold(obj, prop)) return read(obj)
  const view = ctx.summary?.at(ctx.func.current), named = typeof obj === 'string', recv = named ? obj : temp('hr'), v = temp('hv')
  if (!named) { copyReceiverFacts(obj, recv); view?.alias(recv, obj, false) }
  try {
    const held = read(recv)
    if (held.type !== 'f64' || held.ptrKind != null || isLookup(held)) return named ? held : typed(['block', ['result', held.type], ['local.set', `$${recv}`, asF64(emit(obj))], held], held.type)
    // (one call, where nothing is laid out at the site)
    if (!ctx.transform.optimize?.inlineDynCalls) {
      inc('__held_value')
      const asked = typed(['f64.reinterpret_i64', ['call', '$__held_value', asI64(emit(recv)), asI64(emit(['str', prop])), asI64(held)]], 'f64')
      return named ? asked : typed(['block', ['result', 'f64'], ['local.set', `$${recv}`, asF64(emit(obj))], asked], 'f64')
    }
    const value = () => typed(['local.get', `$${v}`], 'f64')
    return typed(['block', ['result', 'f64'],
      ...named ? [] : [['local.set', `$${recv}`, asF64(emit(obj))]],
      ['local.set', `$${v}`, asF64(held)],
      ['if', ['result', 'f64'], isHeldIR(asI64(value())),
        ['then', asF64(emit(callNode(heldReader(), recv, ['str', prop], v)))], ['else', value()]]], 'f64')
  } finally { if (!named) view?.unalias(recv) }
}

/** `obj.prop = val` where the property may be an accessor: the store that asks (`__dyn_set`). Null elsewhere. */
export function heldStore(obj, prop, val) {
  if (!mayHold(obj, prop)) return null
  for (const m of ['array', 'collection', 'string']) ctx.module.include(m)
  inc('__dyn_set')
  return typed(['f64.reinterpret_i64', ['call', '$__dyn_set', asI64(emit(obj)), asI64(emit(['str', prop])), asI64(storedValue(val))]], 'f64')
}
