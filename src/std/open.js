/**
 * `jz:open` – the objects of a program whose prototypes are values: linked, read
 * and changed while it runs (`Object.setPrototypeOf`, `new.target`, a class whose
 * base is any expression, a constructor function handed on).
 *
 * jz's own classes are layouts and functions of the receiver, settled before the
 * program runs. A program that asks more of them is compiled again under this
 * model (src/compiler.js): each class is the constructor function and the prototype
 * object JavaScript makes of it (jzify/open-model.js), an object names the one it
 * inherits from under a member no listing shows, and a read that finds nothing of
 * its own follows it (module/collection/linked.js, compile/emit/open-objects.js). ECMA-262 10.1.8.1 OrdinaryGet, 10.1.9.2
 * OrdinarySetWithOwnDescriptor, 10.2.2 [[Construct]], 7.3.22 OrdinaryHasInstance.
 *
 * A builtin constructor held as a value is a function here (`__o_native`), one a
 * name, with a prototype of its own for what is linked to it.
 *
 * @module std/open
 */

export default `
import { __Accessor, __o_define } from 'jz:objects'

const isObject = (v) => typeof v === 'object' ? v !== null : typeof v === 'function'
const linked = (o) => __o_linked(o)
const hide = (o, k, v) => { Object.defineProperty(o, __opaque(k), { value: __opaque(v) }); __hide_member(o, k) }
const unlisted = (o, k, v) => { Object.defineProperty(o, __opaque(k), { value: __opaque(v) }); __hide_member(o, k, 1) }

// what an object of the program is made of, where nothing links it: by name, its constructor, its prototype
class Native { constructor(name) { this.name = name; this.make = null; this.test = null; this.base = null; this.ctor = null; this.proto = null } }
const natives = new Map()
const native = (name, base) => {
  let n = natives.get(name)
  if (n === undefined) {
    natives.set(name, n = new Native(name))
    n.base = base !== undefined ? base : name === 'Object' ? null : name !== 'Error' && name.endsWith('Error') ? 'Error' : 'Object'
    const F = function (...a) { return n.make === null ? undefined : n.make(...a) }
    n.ctor = F
    n.proto = {}
    unlisted(n.proto, 'constructor', F)
    unlisted(F, 'prototype', n.proto)
    unlisted(F, 'name', name)
    hide(F, '@@native', n)
    hide(F, '@@kind', 4)
    if (n.base !== null) hide(n.proto, '@@up', native(n.base).proto)
    if (n.base !== null && n.base !== 'Object') hide(F, '@@up', native(n.base).ctor)
  }
  return n
}
/** The builtin constructor \`name\` as a value: \`make\` constructs one, \`test\` tells its instances, \`base\` names the one it derives from. */
export let __o_native = (name, make, test, base) => {
  const n = native(name, base)
  if (n.make === null) {
    n.make = make
    n.test = test
    kinds.clear()
    if (base === 'Error' || name === 'Error') { unlisted(n.proto, 'name', name); unlisted(n.proto, 'message', '') }
  }
  return n.ctor
}
/** A member of the builtin \`name\`, or of what inherits from it (jzify/open-builtins.js). */
export let __o_given = (name, k, v, inherited) => {
  const n = native(name)
  if (typeof v === 'function') unlisted(v, 'name', k)
  unlisted(inherited ? n.proto : n.ctor, k, v)
}
/** \`Error.prototype.toString\` (ECMA-262 20.5.3.4) */
export let __o_error_text = function () {
  const n = this.name, m = this.message, name = n === undefined ? 'Error' : String(n), text = m === undefined ? '' : String(m)
  return name === '' ? text : text === '' ? name : name + ': ' + text
}
// the elements of \`made\` in an array \`C\` makes, handed \`args\`
const filled = (C, args, made) => {
  const out = __o_make(C, args, C)
  if (Array.isArray(out)) { for (let i = 0; i < made.length; i++) out[i] = made[i]; out.length = made.length } else out.set(made)
  return out
}
/** A Map or a Set made for \`target\` and filled from \`from\`: by the member \`k\` that \`target\` gives what it makes, where that is no builtin's (ECMA-262 24.1.1.1). */
export let __o_filled_by = (target, k, from, make) => {
  let v
  if (from !== undefined && from !== null) for (let p = __o_prototype(target); p !== undefined && p !== null; p = linked(p)) { v = __o_own(p, k); if (v !== undefined) break }
  if (v === undefined) return make(from)
  const out = make()
  hide(out, '@@up', __o_prototype(target))
  if (v instanceof __Accessor) v = v.get === undefined ? undefined : v.get.call(out)
  if (typeof v !== 'function') throw new TypeError("'" + String(v) + "' returned for property '" + k + "' of object '#<" + String(__o_own(target, 'name')) + ">' is not a function")
  for (const e of from) {
    if (k === 'add') v.call(out, e)
    else if (isObject(e)) v.call(out, e[0], e[1])
    else throw new TypeError('Iterator value ' + String(e) + ' is not an entry object')
  }
  return out
}
const builtin = (C) => typeof C !== 'function' || __o_own(C, '@@kind') === 4
/** What \`from\` or \`of\` of an array's constructor gives, \`C\` the one it is called on. */
export let __o_filled = (C, made) => builtin(C) ? made : filled(C, Array.isArray(made) ? [] : [made.length], made)
/** A method \`f\` of an array's prototype that makes another, as what derives from the array calls it: the constructor of its class makes that. */
export let __o_species = (f, how) => function (...a) {
  const made = f.apply(this, a)
  if (!Array.isArray(this) && !ArrayBuffer.isView(this)) return made
  let C = this.constructor
  if (isObject(C)) { const S = C['@@species']; if (S !== undefined) C = S }
  if (builtin(C)) return made
  return how === 2 ? __o_make(C, [made.buffer, made.byteOffset, made.length], C) : filled(C, [how === 1 ? 0 : made.length], made)
}
// The builtin whose prototype a value nothing links inherits from: one a kind of object, looked up where it is first met.
const kinds = new Map()
const nativeOf = (o) => {
  if (typeof o === 'number') return native('Number')
  if (typeof o === 'string') return native('String')
  if (typeof o === 'symbol') return native('Symbol')
  const kind = __builtin_kind(o)
  let n = kinds.get(kind)
  if (n === undefined) {
    let name = __builtin_of(o)
    for (const e of natives.values()) if (e.test !== null && e.test(o) && (name === 'Object' || e.base === name)) name = e.name
    kinds.set(kind, n = native(name))
  }
  return n
}

// \`p\` as one that others inherit from: an Error names its own prototype, where a walk up the links goes on
const above = (p) => { if (p instanceof Error && linked(p) === undefined) hide(p, '@@up', nativeOf(p).proto); return p }

/** \`Object.getPrototypeOf(o)\` */
export let __o_proto = (o) => {
  if (o === undefined || o === null) throw new TypeError('Cannot convert undefined or null to object')
  const p = isObject(o) ? linked(o) : undefined
  if (p !== undefined) return p
  const n = nativeOf(o)
  return n.proto === o ? (n.name === 'Object' ? null : native('Object').proto) : n.proto
}
/** \`Object.setPrototypeOf(o, p)\` */
export let __o_setproto = (o, p) => {
  if (o === undefined || o === null) throw new TypeError('Object.setPrototypeOf called on null or undefined')
  if (p !== null && !isObject(p)) throw new TypeError('Object prototype may only be an Object or null: ' + String(p))
  if (isObject(o)) hide(o, '@@up', above(p))
  return o
}
/** \`Reflect.setPrototypeOf(o, p)\` */
export let __o_relink = (o, p) => { __o_setproto(o, p); return true }
/** \`Error.captureStackTrace(o)\`: the text a stack begins with (jz keeps no trace) */
export let __o_trace = (o) => { if (__o_own(o, 'stack') === undefined) unlisted(o, 'stack', String(o.name) + ': ' + String(o.message)) }
/** \`Object.create(p, properties)\` */
export let __o_create = (p, properties) => {
  if (p !== null && !isObject(p)) throw new TypeError('Object prototype may only be an Object or null: ' + String(p))
  const o = {}
  hide(o, '@@up', above(p))
  return properties === undefined ? o : __o_defines(o, properties)
}
/** \`Object.defineProperties(o, properties)\` */
export let __o_defines = (o, properties) => {
  for (const k of __keys_own(properties)) __o_define(o, k, properties[k])
  return o
}
/** \`Object.getOwnPropertyNames(o)\`: a private name is no property's (ECMA-262 6.2.12). */
export let __o_owns = (o) => Object.getOwnPropertyNames(o).filter((k) => !k.includes('\uE003'))
/** \`Reflect.ownKeys(o)\`: of the Symbols, those a listing copies. */
export let __o_ownkeys = (o) => { const keys = __o_owns(o); for (const k of __keys_own(o)) if (typeof k === 'symbol') keys.push(k); return keys }
/** \`Reflect.has(o, k)\` and the others that are an operator or a function of \`Object\` under another name */
export let __o_holds = (o, k) => k in o
export let __o_got = (o, k) => o[k]
export let __o_put = (o, k, v) => { o[k] = v; return true }
export let __o_delete = (o, k) => delete o[k]
export let __o_defined = (o, k, d) => { __o_define(o, k, d); return true }
export let __o_described = (o, k) => Object.getOwnPropertyDescriptor(o, k)

/** \`F.prototype\`: a function's is made where it is first asked for. */
export let __o_prototype = (F) => {
  if (typeof F !== 'function' || __is_host(F)) return F.prototype
  let P = __o_own(F, 'prototype')
  if (P === undefined && !Object.hasOwn(F, 'prototype')) {
    P = {}
    unlisted(P, 'constructor', F)
    unlisted(F, 'prototype', P)
  }
  return P
}

/** \`F.prototype = P\` */
export let __o_replace = (F, P) => {
  if (typeof F !== 'function') { F.prototype = P; return P }
  const kind = __o_own(F, '@@kind')
  if (kind === 1 || kind === 2 || kind === 4) throw new TypeError("Cannot assign to read only property 'prototype' of function '" + __o_own(F, 'name') + "'")
  unlisted(F, 'prototype', above(P))
  return P
}

/** What the accessor \`v\`, found on \`o\` or on what it inherits from, answers for \`o\`. */
export let __o_ask = (o, v) => {
  const get = v.get
  return get === undefined ? undefined : get.call(o)
}
/** Whether a store to \`o[k]\` was a setter's to take. */
export let __o_write = (o, k, v) => {
  let held = __o_own(o, k)
  if (held === undefined && !Object.hasOwn(o, k))
    for (let p = linked(o); p !== undefined && p !== null; p = linked(p)) { held = __o_own(p, k); if (held !== undefined) break }
  if (!(held instanceof __Accessor)) return 0
  const set = held.set
  if (set === undefined) throw new TypeError('Cannot set property ' + String(k) + ' of #<Object> which has only a getter')
  set.call(o, v)
  return 1
}
/** \`k in o\` */
export let __o_in = (k, o, given) => {
  if (!isObject(o)) throw new TypeError("Cannot use 'in' operator to search for '" + String(k) + "' in " + String(o))
  if (__holds_member(o, k)) return true
  let last = o, p = linked(o)
  for (; p !== undefined && p !== null; p = linked(p)) {
    if (__holds_member(p, k) || given !== undefined && p === nativeOf(o).proto && given(o)) return true
    last = p
  }
  return p === undefined && given !== undefined && given(last)
}
/** \`o\`, which a private name is read off or written to: an object of its class. */
export let __o_branded = (o, k, writes) => {
  if (o === undefined || o === null || isObject(o) && __o_in(k, o)) return o
  const name = k.slice(0, k.indexOf('\uE003'))
  throw new TypeError(writes ? 'Cannot write private member ' + name + ' to an object whose class did not declare it' : 'Cannot read private member ' + name + ' from an object whose class did not declare it')
}
/** The names \`for (k in o)\` walks. */
export let __o_names = (o) => {
  if (o === undefined || o === null) return []
  const out = Object.keys(o)
  if (!isObject(o)) return out
  for (let p = linked(o); p !== undefined && p !== null; p = linked(p)) for (const k of Object.keys(p)) if (!out.includes(k) && !Object.hasOwn(o, k)) out.push(k)
  return out
}

// what a class's constructor is called on: the target of the \`new\` that makes the object, and the object where no base makes it
class Making { constructor(target, self) { this.target = target; this.self = self } }
/** The receiver of a class's constructor, which nothing but \`new\` and \`super\` hands it. */
export let __o_made = (t, C) => {
  if (!(t instanceof Making)) throw new TypeError('Class constructor ' + __o_own(C, 'name') + " cannot be invoked without 'new'")
  return t
}
/** A function that reads \`new.target\`, called or constructed: its receiver, and its target. */
export let __o_self = (t) => t instanceof Making ? t.self : t
export let __o_target = (t) => t instanceof Making ? t.target : undefined
export let __o_targeted = (F) => { hide(F, '@@kind', 3); return F }

// what a constructor is, by \`@@kind\`: 1 a class, 2 one with a base, 3 a function that reads \`new.target\`, 4 a builtin (and
// what is no function of the program's), undefined any other function
const kindOf = (F) => typeof F === 'function' && !__is_host(F) ? __o_own(F, '@@kind') : 4
// what a constructor of that kind is called on: the object it fills, made for \`target\`, which its class is told with it
const receiver = (kind, target) => {
  if (kind === 2) return new Making(target, undefined)
  const P = __o_prototype(target), self = isObject(P) ? __o_fresh(P, __o_own(P, '@@size')) : {}
  return kind === undefined ? self : new Making(target, self)
}
const result = (out, t) => isObject(out) ? out : __o_self(t)

/** \`Reflect.construct(F, args, target)\` */
export let __o_make = (F, args, target) => {
  const kind = kindOf(F)
  if (kind === 4) {
    if (__is_host(F)) return new F(...args)
    if (typeof F !== 'function') throw new TypeError(String(F) + ' is not a constructor')
    const made = __o_own(F, '@@native').make.apply(target, args)
    if (target !== F && isObject(made)) {
      hide(made, '@@up', __o_prototype(target))
      // (what an Error has of its own is the message it is given: its name, and the message of none, are its class's, 20.5.1.1)
      if (made instanceof Error) { delete made.name; if (args[0] === undefined) delete made.message }
    }
    return made
  }
  const t = receiver(kind, target)
  return result(F.apply(t, args), t)
}
export let __o_construct = (F, args, target) => __o_make(F, args, target === undefined ? F : target)
export let __o_apply = (f, self, args) => f.apply(self, args)
/** \`new F(…args)\`, and of a few arguments, which need no array */
export let __o_new = (F, ...args) => __o_make(F, args, F)
export let __o_new0 = (F) => { const kind = kindOf(F); if (kind === 4) return __o_make(F, [], F); const t = receiver(kind, F); return result(F.call(t), t) }
export let __o_new1 = (F, a) => { const kind = kindOf(F); if (kind === 4) return __o_make(F, [a], F); const t = receiver(kind, F); return result(F.call(t, a), t) }
export let __o_new2 = (F, a, b) => { const kind = kindOf(F); if (kind === 4) return __o_make(F, [a, b], F); const t = receiver(kind, F); return result(F.call(t, a, b), t) }
export let __o_new3 = (F, a, b, c) => { const kind = kindOf(F); if (kind === 4) return __o_make(F, [a, b, c], F); const t = receiver(kind, F); return result(F.call(t, a, b, c), t) }
/** \`super(…args)\` in the constructor of \`C\` */
export let __o_super = (C, target, ...args) => __o_make(linked(C), args, target)
export let __o_super0 = (C, target) => { const F = linked(C), kind = kindOf(F); if (kind === 4) return __o_make(F, [], target); const t = receiver(kind, target); return result(F.call(t), t) }
export let __o_super1 = (C, target, a) => { const F = linked(C), kind = kindOf(F); if (kind === 4) return __o_make(F, [a], target); const t = receiver(kind, target); return result(F.call(t, a), t) }
export let __o_super2 = (C, target, a, b) => { const F = linked(C), kind = kindOf(F); if (kind === 4) return __o_make(F, [a, b], target); const t = receiver(kind, target); return result(F.call(t, a, b), t) }
/** What a constructor that returns \`v\` gives. */
export let __o_result = (v, self) => isObject(v) ? v : self

/** The class whose constructor is \`F\`, giving an instance \`size\` properties, and whose base is \`B\`, undefined for none. */
export let __o_class = (F, B, derived, name, size) => {
  const P = {}
  if (derived) {
    if (B !== null && typeof B !== 'function') throw new TypeError('Class extends value ' + String(B) + ' is not a constructor or null')
    const up = B === null ? null : __o_prototype(B), more = isObject(up) ? __o_own(up, '@@size') : undefined
    hide(P, '@@up', up)
    if (more !== undefined) size += more
    if (B !== null) hide(F, '@@up', B)
  }
  if (size > 0) hide(P, '@@size', size)
  unlisted(P, 'constructor', F)
  unlisted(F, 'prototype', P)
  unlisted(F, 'name', name)
  hide(F, '@@kind', derived ? 2 : 1)
  return F
}
/** A method of a class, on its prototype or on itself, named by its key. */
export let __o_method = (o, k, f) => { unlisted(f, 'name', typeof k === 'symbol' ? '[' + k.description + ']' : k); unlisted(o, k, f) }
export let __o_access = (o, k, get, set) => {
  unlisted(o, k, accessor(o, k, get, set))
}
const accessor = (o, k, get, set) => {
  const old = __o_own(o, k), own = old instanceof __Accessor
  return new __Accessor(get === undefined && own ? old.get : get, set === undefined && own ? old.set : set, true)
}
/** An accessor of an object literal, which listings show. */
export let __o_listed = (o, k, get, set) => __o_field(o, k, accessor(o, k, get, set))
/** \`{ ...from }\` after an accessor: each property defined, no setter called. */
export let __o_spread = (o, from) => { if (from !== undefined && from !== null) for (const k of __keys_own(from)) __o_field(o, k, from[k]); return o }
/** Several of them, each by its name, its getter and its setter. */
export let __o_accessors = (o, parts) => { for (let i = 0; i < parts.length; i += 3) __o_listed(o, parts[i], parts[i + 1], parts[i + 2]); return o }
/** An object literal that names its prototype: \`{ __proto__: p }\` */
export let __o_literal = (o, p) => { if (p === null || isObject(p)) hide(o, '@@up', above(p)); return o }
/** A field, defined on the instance past any setter; a private one, which nothing lists. */
export let __o_field = (o, k, v) => { Object.defineProperty(o, __opaque(k), { value: __opaque(v), enumerable: true }) }
export let __o_private = (o, k, v) => unlisted(o, k, v)
/** \`super.k\` in a member whose home is \`home\`, read for \`self\` */
export let __o_upper = (home, k, self) => {
  let v
  for (let p = linked(home); p !== undefined && p !== null; p = linked(p)) { v = __o_own(p, k); if (v !== undefined) break }
  if (!(v instanceof __Accessor)) return v
  const get = v.get
  return get === undefined ? undefined : get.call(self)
}

/** \`P.isPrototypeOf(x)\` */
export let __o_above = (P, x) => {
  if (!isObject(x)) return false
  for (let p = __o_proto(x); p !== null; p = __o_proto(p)) if (p === P) return true
  return false
}
/** \`x instanceof F\` */
export let __o_is = (x, F) => {
  if (__is_host(F)) return x instanceof F
  if (typeof F !== 'function') throw new TypeError("Right-hand side of 'instanceof' is not callable")
  const own = F['@@hasInstance']
  return own !== undefined && own !== null ? !!own.call(F, x) : __o_has(F, x)
}
/** OrdinaryHasInstance */
export let __o_has = (F, x) => {
  if (typeof F !== 'function' || !isObject(x)) return false
  const P = __o_prototype(F), n = __o_own(F, '@@native')
  let last = x
  for (let p = linked(x); p !== undefined; p = linked(p)) {
    if (p === null) return false
    if (p === P) return true
    last = p
  }
  // (the last one names nothing it inherits from: the prototype of the builtin it is of)
  if (n instanceof Native) {
    if (last === P) return false
    for (let m = nativeOf(last); ; m = native(m.base)) { if (m === n) return true; if (m.base === null) return false }
  }
  // (a class of the runtime's own, Node's Buffer, is a layout and no prototype: it tells its instances)
  const kind = __o_own(F, '@@kind')
  return (kind === undefined || kind === 4) && x instanceof F
}
/** \`Object.prototype.toString.call(x)\` */
export let __o_tag = (x) => {
  if (isObject(x)) {
    const tag = x['@@toStringTag']
    if (typeof tag === 'string') return '[object ' + tag + ']'
  }
  return Object.prototype.toString.call(x)
}
/** What the host asks of an object it holds that inherits (interop.js linkedHandle): its member, a store of one, whether it is there, the
 *  names of its own, what it inherits from, the member taken away, whether it has it of its own (2: listed), its class's name;
 *  that it inherits from \`v\`; and whether a getter answers it there. */
export let __o_host = (op, o, k, v) => {
  if (op === 0) return o[k]
  if (op === 1) { o[k] = v; return true }
  if (op === 2) return __o_in(k, o)
  if (op === 3) return __o_ownkeys(o)
  if (op === 4) return linked(o)
  if (op === 5) return delete o[k]
  if (op === 6) return !Object.hasOwn(o, k) ? 0 : Object.keys(o).includes(k) ? 2 : 1
  if (op === 8) return __o_setproto(o, v)
  if (op === 9) return __o_own(o, k) instanceof __Accessor
  const made = o.constructor
  return typeof made === 'function' ? __o_own(made, 'name') : undefined
}
/** \`Function.prototype.bind.call(f, self, …)\` */
export let __o_bind = (f, self, ...first) => (...rest) => f.apply(self, first.concat(rest))
/** \`x.constructor\` */
export let __o_ctor = (x) => {
  const c = x.constructor
  return c === undefined && !Object.hasOwn(x, 'constructor') ? nativeOf(x).ctor : c
}
/** \`o?.prototype\`, \`o?.__proto__\`, \`o?.constructor\`: in an array of its own, or null where the chain ends. */
export let __o_link = (o, m) => o === undefined || o === null ? null : [m === 0 ? __o_prototype(o) : m === 1 ? __o_proto(o) : __o_ctor(o)]
`
