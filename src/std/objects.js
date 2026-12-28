/**
 * `jz:objects` – what an object of a program that defines its properties while
 * it runs does as JavaScript's: a property that is an accessor.
 *
 * jz's objects are layouts and tables of data. An accessor is a value among
 * them, an `__Accessor` in its property's own place, so every table, listing
 * and test of presence serves it as any property: only a read and a store ask
 * whether what they found is one (compile/emit/open-objects.js where the name
 * is written, module/collection.js `__dyn_get_t_h` and `__dyn_set` where the
 * run names it) and come here. A program that defines none holds none of it.
 *
 * `__o_own(o, k)` reads a property as it is stored, and
 * `Object.defineProperty(o, k, { value })` stores one past any accessor.
 *
 * @module std/objects
 */

export default `
export class __Accessor { constructor(get, set, configurable) { this.get = get; this.set = set; this.configurable = configurable } }

export let __o_get = (o, k, v) => {
  if (!(v instanceof __Accessor)) return v
  const get = v.get
  return get === undefined ? undefined : get.call(o)
}

export let __o_set = (o, k, v) => {
  const held = __o_own(o, k)
  if (!(held instanceof __Accessor)) return 0
  const set = held.set
  if (set === undefined) throw new TypeError('Cannot set property ' + String(k) + ' of #<Object> which has only a getter')
  set.call(o, v)
  return 1
}

export let __o_define = (o, k, d) => {
  const held = Object.hasOwn(o, k), get = d.get, set = d.set
  if (get !== undefined || set !== undefined) {
    const old = held ? __o_own(o, k) : undefined, own = old instanceof __Accessor
    Object.defineProperty(o, k, { value: __opaque(new __Accessor(get === undefined && own ? old.get : get, set === undefined && own ? old.set : set, !!d.configurable)) })
  }
  else if ('value' in d) Object.defineProperty(o, k, { value: __opaque(d.value) })
  else if (!held) Object.defineProperty(o, k, { value: undefined })
  if ('enumerable' in d ? !d.enumerable : !held) __hide_member(o, k, 1)
  return o
}

export let __o_settle = (copy, from) => {
  const listed = Object.keys(from)
  for (const k of listed) if (__o_own(copy, k) instanceof __Accessor) Object.defineProperty(copy, k, { value: __opaque(from[k]) })
  for (const k of Object.getOwnPropertyNames(copy)) if (!listed.includes(k)) __o_drop(copy, k)
  return copy
}
export let __o_values = (o) => {
  const out = []
  for (const k of Object.keys(o)) out.push(o[k])
  return out
}
export let __o_entries = (o) => {
  const out = []
  for (const k of Object.keys(o)) out.push([k, o[k]])
  return out
}

export let __o_descriptor = (o, k) => {
  if (!Object.hasOwn(o, k)) return undefined
  const held = __o_own(o, k), enumerable = Object.keys(o).includes(String(k))
  return held instanceof __Accessor ? { get: held.get, set: held.set, enumerable, configurable: held.configurable }
    : { value: held, writable: true, enumerable, configurable: true }
}
`
