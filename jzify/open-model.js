/**
 * The open model: a program whose prototypes are values. Each class becomes the
 * constructor function and the prototype object JavaScript makes of it, and what
 * reads or changes a prototype becomes a call of `jz:open` (src/std/open.js).
 *
 *   class D extends B { x = 1; constructor(a) { super(a) } m() { return super.m() } }
 *   →
 *   let D = (B => {
 *     const D = __o_class(function (a) {
 *       const made = __o_made(this, 'D'); let self = made.self
 *       self = __o_super(D, made.target, a); fields(self)
 *       return self
 *     }, B, true, 'D'), home = __o_prototype(D)
 *     const fields = (self) => { __o_field(self, 'x', 1) }
 *     __o_method(home, 'm', function () { return __o_upper(home, 'm', this).call(this) })
 *     return D
 *   })(B)
 *
 * A pass over the parsed module ahead of every other, run only where the closed
 * model of jzify/classes.js and jzify/es5.js has refused the program
 * (src/compiler.js): nothing it writes is a class, so neither meets one.
 *
 * @module jzify/open-model
 */

import { ERR_CLASS_NAMES } from '../err-codes.js'
import { BUILTIN_MEMBER, MUTATE_OPS, withLoc } from '../src/ast.js'
import { ARRAY_METHODS, MAP_METHODS, OBJECT_PROTO_METHODS, SET_METHODS, TYPED_MEMBERS } from '../src/summary/kind.js'
import { TYPED_CTORS } from '../src/std/typed.js'
import { err } from '../src/ctx.js'
import { deletedBuiltin } from '../src/op-policy.js'
import { givenMembers, isArrays, openBuiltins } from './open-builtins.js'

const str = (s) => [null, s]
const call = (fn, ...args) => ['()', fn, args.length === 0 ? null : args.length === 1 ? args[0] : [',', ...args]]
const listOf = (body) => Array.isArray(body) && body[0] === ';' ? body.slice(1).filter(s => s != null) : body == null ? [] : [body]
const seq = (...stmts) => ['{}', [';', ...stmts]]
const unparen = (n) => { while (Array.isArray(n) && n[0] === '()' && n.length === 2) n = n[1]; return n }
const argsOf = (a) => a == null ? [] : Array.isArray(a) && a[0] === ',' ? a.slice(1) : [a]
const isFn = (n) => Array.isArray(n) && (n[0] === 'function' || n[0] === 'function*')
const isClass = (n) => Array.isArray(n) && n[0] === 'class'
/** The error class `n` makes one of, null for none. */
const errorMade = (n) => { n = unparen(n); if (!Array.isArray(n) || n[0] !== 'new') return null; const C = Array.isArray(n[1]) && n[1][0] === '()' ? n[1][1] : n[1]; return ERR_CLASS_NAMES.includes(C) ? C : null }
const literal = (n) => Array.isArray(n) && n[0] == null && typeof n[1] === 'string' ? n[1] : null

// ── The builtin constructors a program may hold ──────────────────────────────

const errorMake = (n) => ['=>', ['()', [',', 'm', 'o']], ['new', call(n, 'm', 'o')]]
const one = (n) => ['=>', ['()', 'a'], ['new', call(n, 'a')]]
const list = ['()', ['...', 'a']], at = (i) => ['[]', 'a', [null, i]], count = ['.', 'a', 'length']
const primitive = (n, none) => ['=>', list, ['?', count, call(n, at(0)), none]]
/** What makes one of each, a function of the arguments: null where nothing at run time does. */
const MAKES = {
  Object: () => ['=>', ['()', 'a'], ['?', ['||', ['===', 'a', 'undefined'], ['===', 'a', [null, null]]], ['()', ['{}', null]], 'a']],
  Function: () => null,
  Array: () => ['=>', list, ['?', ['&&', ['===', count, [null, 1]], ['===', ['typeof', at(0)], str('number')]], ['new', call('Array', at(0))], 'a']],
  String: () => primitive('String', str('')),
  Number: () => primitive('Number', [null, 0]),
  Boolean: () => ['=>', ['()', 'a'], ['!', ['!', 'a']]],
  Symbol: () => ['=>', ['()', 'a'], call('Symbol', 'a')],
  BigInt: () => ['=>', ['()', 'a'], call('BigInt', 'a')],
  Date: () => ['=>', list, ['?', ['===', count, [null, 0]], ['new', call('Date')], ['?', ['===', count, [null, 1]], ['new', call('Date', at(0))],
    ['new', call('Date', at(0), at(1), ['??', at(2), [null, 1]], ['??', at(3), [null, 0]], ['??', at(4), [null, 0]], ['??', at(5), [null, 0]], ['??', at(6), [null, 0]])]]]],
  RegExp: () => null,
  DataView: () => ['=>', ['()', [',', 'a', 'b', 'c']], ['new', call('DataView', 'a', 'b', 'c')]],
}
for (const n of ERR_CLASS_NAMES) MAKES[n] = () => errorMake(n)
for (const n of ['WeakRef', 'Promise', 'ArrayBuffer', 'SharedArrayBuffer', 'EventTarget']) MAKES[n] = () => one(n)
// (a collection is filled by the member its class gives it, where it gives one: 24.1.1.1; made by `function`, whose receiver is the class)
for (const [n, k] of [['Map', 'set'], ['Set', 'add'], ['WeakMap', 'set'], ['WeakSet', 'add']])
  MAKES[n] = () => ['function', null, ['()', 'a'], ['{}', [';', ['return', call('__o_filled_by', 'this', str(k), 'a', one(n))]]]]
for (const n of ['Event', 'CustomEvent', 'DOMException']) MAKES[n] = () => errorMake(n)
for (const n of TYPED_CTORS) MAKES[n] = () => '__' + n
// (a value's own bits tell the builtin it is of but for these, classes of the bundled modules)
const TESTED = new Set(['EventTarget', 'Event', 'CustomEvent', 'DOMException'])
const baseOf = (n) => n !== 'Error' && ERR_CLASS_NAMES.includes(n) || n === 'DOMException' ? 'Error' : n === 'CustomEvent' ? 'Event' : n === 'Object' ? null : 'Object'
/** Whether the open model holds the builtin `name` as a value. */
const heldBuiltin = (name) => Object.hasOwn(MAKES, name)

// The methods a builtin's prototype gives what derives from it (ECMA-262 20 to 27).
const METHODS = new Set([...ARRAY_METHODS, ...TYPED_MEMBERS, ...MAP_METHODS, ...SET_METHODS, ...OBJECT_PROTO_METHODS, 'then', 'catch', 'finally', 'call', 'apply', 'bind',
  'addEventListener', 'removeEventListener', 'dispatchEvent'])
METHODS.delete('length')

// The constructors whose prototypes' methods src/prepare/handlers.js calls on a receiver handed them (foldPrototypeBorrow).
const FOLDED = new Set(['Array', 'String', 'Number', 'Boolean', 'Object', ...TYPED_CTORS])

// The members every object has by its place among the others, and what reads each (`o?.prototype`: `__o_link`, by its number)
const LINKS = ['prototype', '__proto__', 'constructor'], LINK_READS = ['__o_prototype', '__o_proto', '__o_ctor']

/** The members of builtins the open model answers by a function of its own, as a call or as a value. */
const SERVED = {
  Object: { setPrototypeOf: '__o_setproto', getPrototypeOf: '__o_proto', create: '__o_create', defineProperties: '__o_defines', getOwnPropertyNames: '__o_owns' },
  Reflect: { ownKeys: '__o_ownkeys', getPrototypeOf: '__o_proto', construct: '__o_construct', apply: '__o_apply', setPrototypeOf: '__o_relink',
    has: '__o_holds', get: '__o_got', set: '__o_put', deleteProperty: '__o_delete', defineProperty: '__o_defined', getOwnPropertyDescriptor: '__o_described' },
  Error: { captureStackTrace: '__o_trace' },
}
// (asked by the program's own names: `toString` is a member of the table's own prototype)
const servedBy = (base, prop) => Object.hasOwn(SERVED, base) && Object.hasOwn(SERVED[base], prop) ? SERVED[base][prop] : undefined

/**
 * @param {object} opts
 * @param {(tag: string) => string} opts.genTemp
 * @param {(node: any) => any} opts.enterScope  enter the node's lexical scope; answers the one left
 * @param {(prior: any) => void} opts.leaveScope
 * @param {(name: string) => boolean} opts.isBound  the module declares the name where the walk stands
 */
export function createOpenModel({ genTemp, enterScope, leaveScope, isBound }) {
  // The builtins the module names as values, each by the constant that holds it; the private names met: a property
  // under a name no program writes (` #x 1`), which no listing shows (std/open.js `__o_owns`).
  let natives = new Map(), privates = 0
  // What the program's modules hold of them and read off values (open-builtins.js); the names one is bound to here, and those of
  // its classes: a base of any other name may be whichever the program holds.
  let builtins = openBuiltins(), bound = new Map(), classes = new Set()
  const held = (name) => { builtins.held.add(name); return nativeRef(name) }
  const derives = (base) => {
    const name = isGlobal(base) ? base : bound.get(base)
    if (name !== undefined) { if (heldBuiltin(name)) builtins.derived.add(name) } else if (base !== null && !classes.has(base)) builtins.mixed = true
  }
  const nativeRef = (name) => {
    let ref = natives.get(name)
    if (!ref) {
      natives.set(name, ref = { name: genTemp('nat'), make: MAKES[name]() })
      const base = baseOf(name)
      if (base === 'Error') nativeRef('Error')
    }
    return ref.name
  }
  const nativeDecl = ([name, { name: local, make }]) => ['const', ['=', local, call('__o_native', str(name), make ?? [null, null],
    TESTED.has(name) ? ['=>', ['()', 'x'], ['instanceof', 'x', name]] : [null, null], ...baseOf(name) ? [str(baseOf(name))] : [])]]

  // The names a class, a literal or a store gives a member: a builtin's method of the name may be shadowed by one.
  let stored = new Set()
  const stores = (key) => { if (typeof key === 'string' && key[0] !== '#') stored.add(key); else if (literal(key) != null) stored.add(literal(key))
    else if (Array.isArray(key) && key[0] === '[]') { const k = unparen(key[1]); if (literal(k) != null) stored.add(literal(k)); else if (Array.isArray(k) && k[0] === '.' && k[1] === 'Symbol') stored.add('@@' + k[2]) } }

  const isGlobal = (name) => typeof name === 'string' && name !== 'this' && name !== 'super' && !isBound(name)
  // A constructor the compiler resolves by its name: `new Map()`, `x instanceof Error`.
  const rootOf = (n) => { n = unparen(n); while (Array.isArray(n) && (n[0] === '.' || n[0] === '?.')) n = unparen(n[1]); return n }
  const resolved = (n) => { const root = rootOf(n); return isGlobal(root) }

  // The class code around the walk: what `this`, `super` and `new.target` read there, and its private names.
  //   self    the name `this` is read by in a constructor, a field or a static block; null: the function's own
  //   target  the expression `new.target` is; null: undefined
  //   ctor    { cls, made, init } in a class's constructor, its arrows too; returns: in its own statements
  //   home    the object `super.m` starts above
  let code = { self: null, target: null, ctor: null, returns: false, home: null, privates: null }
  const within = (next, fn) => { const prior = code; code = { ...code, ...next }; try { return fn() } finally { code = prior } }
  const privateName = (name) => { for (let p = code.privates; p; p = p.up) if (p.names.has(name)) return p.names.get(name); return name }

  const self = () => code.self ?? 'this'
  // What a private name is read off or written to: an object of its class (ECMA-262 7.3.31), `this` taken to be one.
  const branded = (obj, o, name, writes) => unparen(obj) === 'this' ? o : call('__o_branded', o, str(name), ['bool', writes])
  const each = (n, from = 1) => {
    let out = n
    for (let i = from; i < n.length; i++) {
      const c = expr(n[i])
      if (c !== n[i]) { if (out === n) { out = n.slice(); if (n.loc != null) out.loc = n.loc } out[i] = c }
    }
    return out
  }

  // ── Functions ──────────────────────────────────────────────────────────────

  // Whether the function's own code reads `new.target` (its arrows are its own code).
  const readsTarget = (n) => Array.isArray(n) && (n[0] === 'new.target' || !isFn(n) && !(isClass(n)) && n[0] !== 'get' && n[0] !== 'set' && n.some((c, i) => i > 0 && readsTarget(c)))
  /** A function's parts walked as code of its own; `next`: what its class makes of `this`, `super` and `new.target`. */
  const fnParts = (params, body, next = {}) => within({ self: null, target: null, ctor: null, returns: false, ...next }, () => [enterFor(params, () => binding(params)), statements(body)])
  /** The parts of one whose body binds its receiver and its target: the parameters' defaults, which run ahead of it, ask for the two. */
  const boundParts = (params, body, next) => [fnParts(params, null, { ...next, self: call('__o_self', 'this'), target: call('__o_target', 'this') })[0], fnParts(null, body, next)[1]]
  const fnNode = (n) => {
    const [op, name, params, body] = n
    if (op === 'function' && name !== null && (readsTarget(params) || readsTarget(body))) {
      const own = genTemp('self'), target = genTemp('target')
      const [p, b] = boundParts(params, body, { self: own, target, home: null })
      return { targeted: true, node: withLoc(['function', name, p, [';', ['const', ['=', own, call('__o_self', 'this')]], ['const', ['=', target, call('__o_target', 'this')]], ...listOf(b)]], n) }
    }
    const [p, b] = fnParts(params, body, name === null ? {} : { home: null })
    return { targeted: false, node: withLoc([op, name, p, b, ...n.slice(4)], n) }
  }

  // ── Classes ────────────────────────────────────────────────────────────────

  // A member's key as the runtime takes it: a string, a private name, what the run computes.
  const keyOf = (key) => typeof key === 'string' ? str(key[0] === '#' ? privateName(key) : key)
    : Array.isArray(key) && key[0] === '[]' ? expr(key[1]) : key
  const isPrivate = (key) => typeof key === 'string' && key[0] === '#'
  const memberKey = (m) => m[0] === 'static' ? typeof m[1] === 'string' ? m[1] : memberKey(m[1]) : m[0] === ':' || m[0] === 'get' || m[0] === 'set' ? m[1] : m[0] === '=' ? Array.isArray(m[1]) && m[1][0] === 'static' ? m[1][1] : m[1] : m
  /** The body's members: { kind: 'method'|'get'|'set'|'field'|'block', isStatic, key, value, params, body } */
  const members = (body) => listOf(body).map(m => {
    let isStatic = false
    if (Array.isArray(m) && m[0] === 'static') { isStatic = true; m = m[1] }
    if (typeof m === 'string') return { kind: 'field', isStatic, key: m, value: undefined }
    if (m[0] === '{}' && isStatic) return { kind: 'block', isStatic, body: m[1] }
    if (m[0] === ':') return { kind: 'method', isStatic, key: m[1], value: m[2] }
    if (m[0] === 'get' || m[0] === 'set') return { kind: m[0], isStatic, key: m[1], params: m[2], body: m[3] }
    if (m[0] === '=') { if (Array.isArray(m[1]) && m[1][0] === 'static') return { kind: 'field', isStatic: true, key: m[1][1], value: m[2] }; return { kind: 'field', isStatic, key: m[1], value: m[2] } }
    return { kind: 'field', isStatic, key: m, value: undefined }
  })

  const method = (value) => Array.isArray(value) && value[0] === 'async' ? ['async', method(value[1])] : fnNode(value).node
  const define = (on, m, value) => isPrivate(m.key) ? call('__o_private', on, keyOf(m.key), value) : call('__o_method', on, keyOf(m.key), value)

  // The names a constructor gives `this`.
  const settles = (written) => {
    const names = new Set(), walk = (n) => { if (!Array.isArray(n) || isFn(n) || isClass(n)) return; if (n[0] === '=' && Array.isArray(n[1]) && n[1][0] === '.' && n[1][1] === 'this') names.add(n[1][2]); for (let i = 1; i < n.length; i++) walk(n[i]) }
    if (written) walk(written.value[3])
    return names
  }
  /** The class's value: an expression. `name` binds inside it; `called` is what its `name` reads. */
  const classValue = (node, called = node[1]) => {
    const [, name, heritage, body] = node, derived = heritage != null
    const C = genTemp('class'), home = genTemp('home'), base = genTemp('base'), fields = genTemp('fields')
    const items = members(body), names = new Map()
    for (const m of items) stores(m.key)
    for (const m of items) if (isPrivate(m.key)) names.set(m.key, names.get(m.key) ?? ` ${m.key} ${++privates}`)
    const above = derived ? expr(heritage) : null
    if (derived) derives(unparen(heritage))
    if (called) classes.add(called)
    const value = within({ privates: { names, up: code.privates } }, () => {
      const own = items.filter(m => m.kind === 'field' && !m.isStatic), written = items.find(m => m.kind === 'method' && !m.isStatic && (m.key === 'constructor' || literal(m.key) === 'constructor'))
      const out = [], pre = []
      // the constructor
      const made = genTemp('made'), S = genTemp('self'), init = own.length ? [call(fields, S)] : []
      const [params, stmts] = written
        ? boundParts(written.value[2], written.value[3], { self: S, target: ['.', made, 'target'], home, returns: true, ctor: { cls: C, made, init: own.length ? fields : null } })
        : derived ? [['...', 'a'], ['=', S, call('__o_super', C, ['.', made, 'target'], ['...', 'a'])]] : [null, null]
      const ctor = withLoc(['function', '', params, [';',
        ['const', ['=', made, call('__o_made', 'this', C)]],
        ['let', ['=', S, ['.', made, 'self']]],
        ...derived ? [] : init,
        ...listOf(stmts),
        ...derived && !written ? init : [],
        ['return', S]]], written?.value ?? node)
      pre.push(['const', ['=', C, call('__o_class', ctor, derived ? base : 'undefined', ['bool', derived], str(called || ''), [null, own.length + settles(written).size])]])
      if (name) pre.push(['const', ['=', name, C]])
      pre.push(['const', ['=', home, call('__o_prototype', C)]])
      // the members in their order, a field's computed key read among them
      const inits = [], late = []
      for (const m of items) {
        if (m === written) continue
        const on = m.isStatic ? C : home, code = { home: on }
        if (m.kind === 'method') out.push(within(code, () => define(on, m, method(m.value))))
        else if (m.kind === 'get' || m.kind === 'set') {
          const [p, b] = fnParts(m.params, m.body, code), f = withLoc(['function', null, p, b], m.body)
          out.push(call('__o_access', on, keyOf(m.key), ...m.kind === 'get' ? [f, 'undefined'] : ['undefined', f]))
        }
        else {
          let key = m.kind === 'field' ? keyOf(m.key) : null
          if (m.kind === 'field' && Array.isArray(m.key) && m.key[0] === '[]' && literal(key) == null) { const k = genTemp('key'); out.push(['const', ['=', k, key]]); key = k }
          const to = m.isStatic ? C : S, next = { self: to, target: 'undefined', ctor: null, returns: false, home: on }
          if (m.kind === 'block') { late.push(['()', ['=>', null, ['{}', within(next, () => statements(m.body))]], null]); continue }
          const store = call(isPrivate(m.key) ? '__o_private' : '__o_field', to, key, m.value === undefined ? 'undefined' : within(next, () => valueFor(typeof m.key === 'string' ? m.key : null, m.value)))
          ;(m.isStatic ? late : inits).push(store)
        }
      }
      if (inits.length) pre.push(['const', ['=', fields, ['=>', ['()', S], seq(...inits)]]])
      return seq(...pre, ...out, ...late, ['return', C])
    })
    return withLoc(['()', ['()', ['=>', ['()', derived ? base : null], value]], above], node)
  }
  const classOf = (node, name) => classValue(node, node[1] || name)

  // `return` of a constructor: the instance, or the object the value is.
  const returned = (v) => ['return', v === undefined || v === null ? code.self : call('__o_result', expr(v), code.self)]

  // ── Object literals ────────────────────────────────────────────────────────

  // Whether the literal's properties may be made at once and its accessors after them: no name twice but an accessor's
  // two halves, none the run computes, no copy after an accessor, no `super` in one.
  const namesSuper = (n) => n === 'super' || Array.isArray(n) && n.some(namesSuper)
  // (a method written as one has the literal for its home, a property's function none: ECMA-262 13.2.5.5)
  const written = (v) => Array.isArray(v) && (isFn(v) ? v[1] === null : v[0] === 'async' && written(v[1]))
  const above = (p) => Array.isArray(p) && p[0] === ':' && written(p[2]) && namesSuper(p[2])
  const ordered = (items) => {
    const seen = new Map()
    return items.every((p, i) => {
      if (Array.isArray(p) && p[0] === '...') return seen.size === 0 || ![...seen.values()].some(k => k !== ':')
      const kind = Array.isArray(p) && (p[0] === 'get' || p[0] === 'set') ? p[0] : ':', key = typeof p === 'string' ? p : literal(p[1]) ?? p[1]
      if (typeof key !== 'string' || kind !== ':' && namesSuper(p[3]) || above(p)) return false
      const old = seen.get(key)
      seen.set(key, kind)
      return old === undefined || old !== ':' && kind !== ':' && old !== kind
    })
  }

  /** A literal that names its prototype or holds accessors: `{ …before }`, then each in its order. */
  const objectLiteral = (node) => {
    const items = argsOf(node[1])
    const proto = items.find(p => Array.isArray(p) && p[0] === ':' && (p[1] === '__proto__' || literal(p[1]) === '__proto__') && !(Array.isArray(p[2]) && p[2][0] == null && p[2][1] === null))
    const from = items.findIndex(p => Array.isArray(p) && (p[0] === 'get' || p[0] === 'set' || above(p)))
    for (const p of items) if (Array.isArray(p) && (p[0] === 'get' || p[0] === 'set' || p[0] === ':' && Array.isArray(p[2]) && (isFn(p[2]) || p[2][0] === '=>' || p[2][0] === 'async'))) stores(p[1])
    const prop = (p) => {
      if (typeof p === 'string') { const v = expr(p); return v === p ? p : withLoc([':', p, v], node) }
      if (!Array.isArray(p)) return p
      if (p[0] === ':') return withLoc([':', Array.isArray(p[1]) ? expr(p[1]) : p[1], Array.isArray(p[2]) && (isFn(p[2]) || p[2][0] === 'async' && isFn(p[2][1])) ? method2(p[2]) : expr(p[2])], p)
      return expr(p)
    }
    const literalOf = (list) => withLoc(['{}', list.length === 0 ? null : list.length === 1 ? list[0] : [',', ...list]], node)
    let value
    if (from < 0) value = literalOf(items.filter(p => p !== proto).map(prop))
    else if (ordered(items)) {
      // (each accessor's name holds its place among the values, which the literal makes in their order: one may `await`)
      const parts = [], given = []
      for (const p of items) {
        if (p === proto) continue
        if (!Array.isArray(p) || p[0] !== 'get' && p[0] !== 'set') { given.push(prop(p)); continue }
        const [params, body] = fnParts(p[2], p[3], { home: null }), f = withLoc(['function', null, params, body], p)
        given.push([':', p[1], 'undefined'])
        parts.push(keyOf(p[1]), ...p[0] === 'get' ? [f, 'undefined'] : ['undefined', f])
      }
      value = call('__o_accessors', literalOf(given), ['[]', [',', ...parts]])
    }
    else {
      const o = genTemp('lit'), after = items.slice(from).filter(p => p !== proto)
      value = ['()', ['()', ['=>', ['()', o], seq(...after.map(p => {
        if (typeof p === 'string') return call('__o_field', o, str(p), expr(p))
        if (p[0] === '...') return call('__o_spread', o, expr(p[1]))
        const key = keyOf(p[1])
        if (p[0] === ':') return call('__o_field', o, key, isFn(p[2]) || Array.isArray(p[2]) && p[2][0] === 'async' ? method2(p[2], o) : expr(p[2]))
        const [params, body] = fnParts(p[2], p[3], { home: o }), f = withLoc(['function', null, params, body], p)
        return call('__o_listed', o, key, ...p[0] === 'get' ? [f, 'undefined'] : ['undefined', f])
      }), ['return', o])]], literalOf(items.slice(0, from).filter(p => p !== proto).map(prop))]
    }
    return proto ? call('__o_literal', value, expr(proto[2])) : value
  }
  const method2 = (value, home = null) => value[0] === 'async' ? ['async', method2(value[1], home)] : value[1] === null ? within({ home }, () => fnNode(value).node) : functionValue(value)
  const functionValue = (n) => { const { targeted, node } = fnNode(n); return targeted ? call('__o_targeted', node) : node }

  // ── Expressions ────────────────────────────────────────────────────────────

  // A method of a builtin's prototype held as a value: a function that calls it on its receiver, by as many arguments as
  // it is handed (Object.prototype's by those they take).
  const borrowed = (name, m) => {
    const own = !FOLDED.has(name)
    const lend = (...args) => ['return', own ? call(['.', ['()', BUILTIN_MEMBER, 'this'], m], ...args) : ['()', ['.', ['.', ['.', name, 'prototype'], m], 'call'], [',', 'this', ...args]]]
    if (name === 'Object' && m === 'toString') return ['function', '', null, ['return', call('__o_tag', 'this')]]
    if (m === '@@hasInstance') return ['function', '', 'x', ['return', call('__o_has', 'this', 'x')]]
    if (name === 'Function') return ['function', '', list, ['return', m === 'bind' ? call('__o_bind', 'this', ['...', 'a'])
      : ['()', ['.', 'this', 'apply'], [',', at(0), m === 'call' ? ['()', ['.', 'a', 'slice'], [null, 1]] : ['??', at(1), ['[]', null]]]]]]
    if (name === 'Object') return ['function', '', 'a', lend(...['hasOwnProperty', 'isPrototypeOf', 'propertyIsEnumerable'].includes(m) ? ['a'] : [])]
    return ['function', '', list, [';', ...[0, 1, 2].map(k => ['if', ['===', count, [null, k]], lend(...[0, 1].slice(0, k).map(at))]),
      own ? lend(at(0), at(1), at(2)) : ['return', ['()', ['.', ['.', ['.', name, 'prototype'], m], 'apply'], [',', 'this', 'a']]]]]
  }
  const isProtoOf = (n) => Array.isArray(n) && (n[0] === '.' || n[0] === '?.') && n[2] === 'prototype'
  // `N.prototype.m`, N a builtin named by itself: [N, m]
  const lent = (n) => Array.isArray(n) && (n[0] === '.' || n[0] === '?.') && isProtoOf(n[1]) && typeof n[1][1] === 'string' && isGlobal(n[1][1]) && heldBuiltin(n[1][1]) ? [n[1][1], n[2]] : null

  // the function of `jz:open` that takes this many arguments by themselves, or the one that takes any
  const counted = (fn, args, most) => args.length <= most && !args.some(a => Array.isArray(a) && a[0] === '...') ? fn + args.length : fn
  const newOf = (n) => {
    const made = n[1], hasArgs = Array.isArray(made) && made[0] === '()' && made.length > 2
    const callee = hasArgs ? made[1] : made, args = hasArgs ? argsOf(made[2]) : []
    if (resolved(callee)) return withLoc(['new', hasArgs ? withLoc(['()', callee, made[2] == null ? null : expr(made[2])], made) : callee], n)
    return withLoc(call(counted('__o_new', args, 3), expr(callee), ...args.map(expr)), n)
  }

  const memberOf = (n) => {
    const [op, obj, prop] = n
    const base = unparen(obj)
    if (base === 'super') return withLoc(call('__o_upper', code.home ?? err('jzify: `super` outside a method of a class'), str(prop), self()), n)
    if (typeof base === 'string' && isGlobal(base)) {
      const served = servedBy(base, prop)
      if (served) return served
      if (prop === 'prototype' && heldBuiltin(base)) { builtins.derived.add(base); builtins.linked.add(base); return call('__o_prototype', nativeRef(base)) }
      if ((prop === 'call' || prop === 'apply' || prop === 'bind') && heldBuiltin(base)) return withLoc(['.', nativeRef(base), prop], n)
      return n   // (a builtin's own member, by the name the compiler resolves)
    }
    const taken = lent(n)
    if (taken) return taken[1] === 'constructor' ? nativeRef(taken[0]) : borrowed(...taken)
    const o = expr(obj)
    const asked = LINKS.indexOf(prop)
    if (asked >= 0) return withLoc(op === '?.' ? ['?.[]', call('__o_link', o, [null, asked]), [null, 0]] : call(LINK_READS[asked], o), n)
    if (isPrivate(prop)) return withLoc([op, branded(obj, o, privateName(prop), false), privateName(prop)], n)
    builtins.asked.add(prop)
    return o === obj ? n : withLoc([op, o, prop], n)
  }
  const isPattern = (t) => t[0] === '=' || t[0] === ':' || t[0] === '...' || t[0] === '{}' || t[0] === ',' || t[0] === '[]' && t.length === 2
  /** The place a write names, kept a place; what a `delete` is of may be none, a value. */
  const place = (t) => {
    if (typeof t === 'string') return t
    if (!Array.isArray(t)) return t
    if (t[0] === '.') {
      stores(t[2])
      const o = unparen(t[1]) === 'super' ? self() : expr(t[1])
      return withLoc(isPrivate(t[2]) ? ['.', branded(t[1], o, privateName(t[2]), true), privateName(t[2])] : ['.', o, t[2]], t)
    }
    if (t[0] === '[]' && t.length === 3) return withLoc(['[]', unparen(t[1]) === 'super' ? self() : expr(t[1]), expr(t[2])], t)
    if (t[0] === '()' && t.length === 2) return withLoc(['()', place(t[1])], t)
    return isPattern(t) ? pattern(t) : expr(t)
  }
  // A pattern's places and defaults; a declaration's names are its own (`binding`).
  const pattern = (t) => {
    if (!Array.isArray(t)) return t
    const op = t[0]
    if (op === '=') return withLoc(['=', place(t[1]), valueFor(t[1], t[2])], t)
    if (op === ':') { builtins.asked.add(literal(t[1]) ?? t[1]); return withLoc([':', Array.isArray(t[1]) ? expr(t[1]) : t[1], place(t[2])], t) }
    if (op === '...') return withLoc(['...', place(t[1])], t)
    if (op === '{}' || op === ',' || op === '[]' && t.length === 2) { const out = t.map((c, i) => i ? op === '{}' && typeof c === 'string' ? c : pattern2(c) : c); if (op === '{}') askedOf(t); return withLoc(out, t) }
    return place(t)
  }
  const askedOf = (t) => { for (const p of argsOf(t[1])) if (typeof p === 'string') builtins.asked.add(p); else if (Array.isArray(p) && p[0] === '=' && typeof p[1] === 'string') builtins.asked.add(p[1]) }
  const pattern2 = (c) => Array.isArray(c) && (c[0] === '.' || c[0] === '[]' && c.length === 3) ? place(c) : pattern(c)
  const binding = (p) => pattern(p)
  // (a class or a function with no name takes the name it is bound to)
  const valueFor = (to, v) => typeof to === 'string' && typeof v === 'string' && isGlobal(v) && heldBuiltin(v) ? (bound.set(to, v), expr(v))
    : isClass(v) && !v[1] && typeof to === 'string' ? enterFor(v, () => classOf(v, to)) : expr(v)

  const callOf = (n) => {
    const callee = n[1], written = unparen(callee)
    if (n.length === 2) { const inner = expr(n[1]); return inner === n[1] ? n : withLoc(['()', inner], n) }
    const args = n[2] == null ? null : expr(n[2])
    if (callee === 'super') {
      const { ctor } = code
      if (!ctor) err('jzify: `super()` outside a derived class\'s constructor')
      const made = ['=', code.self, withLoc(call(counted('__o_super', argsOf(args), 2), ctor.cls, ['.', ctor.made, 'target'], ...argsOf(args)), n)]
      return withLoc(['()', ctor.init ? [',', made, call(ctor.init, code.self), code.self] : made], n)
    }
    if (Array.isArray(written) && (written[0] === '.' || written[0] === '?.' || written[0] === '[]' && written.length === 3) && unparen(written[1]) === 'super') {
      const upper = written[0] === '[]' ? call('__o_upper', code.home, expr(written[2]), self()) : memberOf(written)
      const called = (f) => withLoc(['()', ['.', f, 'call'], [',', self(), ...argsOf(args)]], n)
      if (written[0] === '[]' || !METHODS.has(written[2])) return called(upper)
      // (a base's, or past every object of the program's the builtin's)
      const m = genTemp('upper'), builtin = withLoc(['()', ['.', ['()', BUILTIN_MEMBER, self()], written[2]], args], n), isArray = (f) => ['()', f, self()]
      // (an array's text is its `join`, by whatever name of its own: ECMA-262 23.1.3.36, 23.2.3.31)
      const above = written[2] !== 'toString' || !builtins.mixed && ![...builtins.derived].some(isArrays) ? builtin
        : ['?', ['||', isArray(['.', 'Array', 'isArray']), isArray(['.', 'ArrayBuffer', 'isView'])], withLoc(['()', ['.', self(), 'join'], null], n), builtin]
      return withLoc(['()', ['()', ['=>', ['()', m], ['?', ['===', m, 'undefined'], above, called(m)]]], upper], n)
    }
    if (Array.isArray(written) && written[0] === '.' && written[2] === 'isPrototypeOf' && args != null) return withLoc(call('__o_above', expr(written[1]), args), n)
    if (Array.isArray(written) && written[0] === '.' && written[2] === 'call' && lent(written[1])?.join() === 'Object,toString') return withLoc(call('__o_tag', ...argsOf(args).slice(0, 1)), n)
    // a method lent by a builtin's prototype: called on what it is handed
    if (Array.isArray(written) && written[0] === '.' && (written[2] === 'call' || written[2] === 'apply') && lent(written[1]) && lent(written[1])[1] !== '@@hasInstance') return withLoc(['()', callee, args], n)
    // (a literal key's symbol is a constant of the program)
    if (Array.isArray(written) && written[0] === '.' && written[1] === 'Symbol' && written[2] === 'for' && Array.isArray(args) && args[0] === 'str') return withLoc(['()', callee, args], n)
    if (typeof written === 'string' && isGlobal(written)) return args === n[2] ? n : withLoc(['()', callee, args, ...n.slice(3)], n)
    const f = expr(callee)
    return f === callee && args === n[2] ? n : withLoc(['()', f, args, ...n.slice(3)], n)
  }

  /** An expression's node, a scope of its own entered around it. */
  const expr = (n) => {
    if (typeof n === 'string') return n === 'this' ? self() : heldBuiltin(n) && isGlobal(n) ? held(n) : n
    if (!Array.isArray(n)) return n
    const prior = enterScope(n)
    try { return node(n) } finally { leaveScope(prior) }
  }
  const node = (n) => {
    const op = n[0]
    if (op == null) return n
    switch (op) {
      case 'str': case 'bigint': case '//': case 'bool': case 'break': case 'continue': case 'import': return n
      case 'new.target': return code.target ?? 'undefined'
      case 'class': return classOf(n, '')
      case 'function': case 'function*': return functionValue(n)
      case 'async': return withLoc(['async', Array.isArray(n[1]) && isFn(n[1]) ? fnNode(n[1]).node : expr(n[1])], n)
      case '=>': return within({ returns: false }, () => withLoc(['=>', enterFor(n[1], () => binding(n[1])), Array.isArray(n[2]) && n[2][0] === '{}' ? statements(n[2]) : expr(n[2])], n))
      case 'new': return newOf(n)
      case '()': return callOf(n)
      case '.': case '?.': return memberOf(n)
      case '[]':
        if (n.length === 3 && unparen(n[1]) === 'super') return withLoc(call('__o_upper', code.home, expr(n[2]), self()), n)
        if (n.length === 3 && LINKS.includes(literal(n[2]))) return memberOf(withLoc(['.', n[1], literal(n[2])], n))
        builtins.asked.add(literal(n[2]))
        return each(n)
      case '?.[]': builtins.asked.add(literal(n[2])); return LINKS.includes(literal(n[2])) ? memberOf(withLoc(['?.', n[1], literal(n[2])], n)) : each(n)
      case '{}': return objectLiteral(n)
      // (a builtin compared goes nowhere)
      case '===': case '!==': case '==': case '!=': return withLoc([op, ...n.slice(1).map(c => typeof c === 'string' && heldBuiltin(c) && isGlobal(c) ? nativeRef(c) : expr(c))], n)
      // (what derives from an Error or an Object is linked to it, or is one)
      case 'instanceof': return typeof n[2] === 'string' && isGlobal(n[2]) && (n[2] === 'Object' || n[2] === 'Function' || ERR_CLASS_NAMES.includes(n[2])) ? withLoc(call('__o_is', expr(n[1]), nativeRef(n[2])), n)
        : resolved(n[2]) ? withLoc(['instanceof', expr(n[1]), n[2]], n) : withLoc(call('__o_is', expr(n[1]), expr(n[2])), n)
      case 'in': {
        if (typeof n[1] === 'string' && n[1][0] === '#') return withLoc(call('__o_in', str(privateName(n[1])), expr(n[2])), n)
        // (what a builtin's prototype gives under a name written out, asked where the links end)
        const name = literal(n[1]), given = genTemp('given')
        return withLoc(call('__o_in', expr(n[1]), expr(n[2]), ...(name === null ? [] : [['=>', ['()', given], ['in', str(name), given]]])), n)
      }
      case 'typeof': return typeof n[1] === 'string' && n[1] !== 'this' ? n : each(n)
      case 'delete': {
        const target = unparen(n[1]), base = Array.isArray(target) && (target[0] === '.' || target[0] === '[]' && target.length === 3) ? unparen(target[1]) : null
        // (13.5.1.2: a member of `super` is a ReferenceError, its key evaluated first)
        if (base === 'super') return withLoc(['()', ['=>', ['()', null], ['{}', [';', ...(target[0] === '[]' ? [expr(target[2])] : []),
          ['throw', ['new', call('ReferenceError', str("Unsupported reference to 'super'"))]]]]], null], n)
        if (typeof base === 'string' && isGlobal(base) && heldBuiltin(base)) err(deletedBuiltin(base))
        return withLoc(['delete', place(n[1])], n)
      }
      case ':': return withLoc([':', Array.isArray(n[1]) ? expr(n[1]) : n[1], expr(n[2])], n)
      case 'let': case 'const': case 'var': case 'using': case 'await using': return declaration(n)
      case 'return': return code.returns ? withLoc(returned(n[1]), n) : each(n)
      case 'label': return withLoc(['label', n[1], statement(n[2])], n)
      case ';': return statements(n)
      case 'for': case 'for await': return forOf(n)
      case 'if': return withLoc(['if', expr(n[1]), statement(n[2]), ...n.length > 3 ? [statement(n[3])] : []], n)
      case 'while': return withLoc(['while', expr(n[1]), statement(n[2])], n)
      case 'do': return withLoc(['do', statement(n[1]), expr(n[2])], n)
      case 'try': return withLoc(['try', statement(n[1]), ...n.slice(2).map(c => enterFor(c, () => c[0] === 'catch' ? withLoc(['catch', binding(c[1]), statement(c[2])], c) : withLoc([c[0], statement(c[1])], c)))], n)
      case 'switch': return withLoc(['switch', expr(n[1]), ...n.slice(2).map(c => c[0] === 'case' ? withLoc(['case', expr(c[1]), statements(c[2])], c) : withLoc([c[0], statements(c[1])], c))], n)
      case 'export': case 'default': return n
    }
    if (MUTATE_OPS.has(op)) {
      const to = n[1], t = unparen(to)
      if (op === '=' && Array.isArray(t) && t[0] === '.' && t[2] === '__proto__') return withLoc(call('__o_setproto', expr(t[1]), expr(n[2])), n)
      if (op === '=' && isProtoOf(t)) {
        const made = errorMade(n[2])
        if (made && isGlobal(made)) { builtins.linked.add(made); nativeRef(made) }
        return withLoc(call('__o_replace', expr(t[1]), expr(n[2])), n)
      }
      return withLoc([op, place(to), ...n.length > 2 ? [op === '=' ? valueFor(to, n[2]) : expr(n[2])] : [], ...n.slice(3)], n)
    }
    return each(n)
  }
  const enterFor = (n, fn) => { const prior = enterScope(n); try { return fn() } finally { leaveScope(prior) } }

  const forOf = (n) => {
    const head = n[1], body = () => statement(n[2])
    if (!Array.isArray(head)) return withLoc([n[0], head, body()], n)
    const target = (d) => Array.isArray(d) && (d[0] === 'let' || d[0] === 'const' || d[0] === 'var' || d[0] === 'using') ? withLoc([d[0], ...d.slice(1).map(binding)], d) : place(d)
    if (head[0] === 'in') return withLoc(['for', withLoc(['of', target(head[1]), call('__o_names', expr(head[2]))], head), body()], n)
    if (head[0] === 'of') return withLoc([n[0], withLoc(['of', target(head[1]), expr(head[2])], head), body()], n)
    if (head[0] === ';') return withLoc([n[0], withLoc([';', ...head.slice(1).map(h => h == null ? h : expr(h))], head), body()], n)
    return withLoc([n[0], expr(head), body()], n)
  }

  // ── Statements ─────────────────────────────────────────────────────────────

  // (`const { hasOwnProperty: has } = Object.prototype`: each name the method it reads)
  const apart = (d) => {
    if (!Array.isArray(d) || d[0] !== '=' || !Array.isArray(d[1]) || d[1][0] !== '{}') return [d]
    const from = isProtoOf(d[2]) ? d[2][1] : d[2]
    if (typeof from !== 'string' || !isGlobal(from) || !heldBuiltin(from)) return [d]
    const parts = argsOf(d[1][1])
    if (!parts.every(p => typeof p === 'string' || Array.isArray(p) && p[0] === ':' && typeof p[1] === 'string' && typeof p[2] === 'string')) return [d]
    return parts.map(p => withLoc(['=', typeof p === 'string' ? p : p[2], ['.', d[2], typeof p === 'string' ? p : p[1]]], d))
  }
  const declaration = (n) => withLoc([n[0], ...n.slice(1).flatMap(apart).map(d => Array.isArray(d) && d[0] === '=' ? withLoc(['=', binding(d[1]), valueFor(d[1], d[2])], d) : binding(d))], n)
  /** A statement's place: braces are a block, a colon a label. */
  const statement = (n) => {
    if (!Array.isArray(n)) return expr(n)
    if (n[0] === '{}') return enterFor(n, () => withLoc(['{}', statements(n[1])], n))
    if (n[0] === ':' && typeof n[1] === 'string') return withLoc([':', n[1], statement(n[2])], n)
    if (n[0] === ';') return statements(n)
    const out = []
    declared(n, out, out)
    return out.length === 1 ? out[0] : [';', ...out]
  }
  // One statement of a list, into `out`; `top` takes what stands ahead of the list's statements.
  const declared = (n, top, out) => {
    if (!Array.isArray(n)) { out.push(expr(n)); return }
    const op = n[0]
    if (op === 'class' && n[1]) { out.push(enterFor(n, () => withLoc(['let', ['=', n[1], classOf(n, n[1])]], n))); return }
    if (op === 'function' && n[1]) {
      const { targeted, node } = enterFor(n, () => fnNode(n))
      out.push(node)
      if (targeted) top.unshift(call('__o_targeted', n[1]))
      return
    }
    if (op === 'export') {
      const inner = n[1]
      if (isClass(inner)) { out.push(withLoc(['export', enterFor(inner, () => withLoc(['let', ['=', inner[1], classOf(inner, inner[1])]], inner))], n)); return }
      if (Array.isArray(inner) && inner[0] === 'default') {
        const v = inner[1]
        if (isClass(v)) {
          const name = v[1] || genTemp('default')
          out.push(withLoc(['let', ['=', name, enterFor(v, () => classOf(v, v[1] || 'default'))]], n), withLoc(['export', withLoc(['default', name], inner)], n))
          return
        }
        out.push(withLoc(['export', withLoc(['default', isFn(v) || Array.isArray(v) && v[0] === 'async' ? fnStatement(v, top) : expr(v)], inner)], n))
        return
      }
      if (Array.isArray(inner) && (inner[0] === 'function' || inner[0] === 'function*' || inner[0] === 'async')) { out.push(withLoc(['export', fnStatement(inner, top)], n)); return }
      if (Array.isArray(inner) && (inner[0] === 'let' || inner[0] === 'const' || inner[0] === 'var')) { out.push(withLoc(['export', declaration(inner)], n)); return }
      out.push(n)
      return
    }
    if (op === ',' && Array.isArray(n[1]) && n[1][0] === 'import' || op === 'import') { out.push(n); return }
    if (op === '{}' || op === ':') { out.push(statement(n)); return }
    out.push(expr(n))
  }
  const fnStatement = (n, top) => {
    if (n[0] === 'async') return withLoc(['async', fnStatement(n[1], top)], n)
    const { targeted, node } = enterFor(n, () => fnNode(n))
    if (targeted) { if (n[1]) top.unshift(call('__o_targeted', n[1])); else return call('__o_targeted', node) }
    return node
  }
  /** A statement list, a function's body or one statement in its place. */
  const statements = (n) => {
    if (n == null) return n
    if (Array.isArray(n) && n[0] === '{}') return enterFor(n, () => withLoc(['{}', statements(n[1])], n))
    return enterFor(n, () => {
      const top = [], out = []
      for (const st of Array.isArray(n) && n[0] === ';' ? n.slice(1) : [n]) if (st == null) out.push(st); else if (Array.isArray(st) && st[0] == null) out.push(st); else declared(st, top, out)
      const all = [...top, ...out]
      return all.length === 1 && !(Array.isArray(n) && n[0] === ';') ? all[0] : withLoc([';', ...all], n)
    })
  }

  /** The module in the open model, the names it stores a member under added to `names`; `shared`: `openBuiltins`' of the program. */
  return (ast, names, shared) => {
    natives = new Map()
    builtins = shared
    bound = new Map()
    classes = new Set()
    stored = names
    privates = 0
    const out = statements(ast)
    const isImport = (s) => Array.isArray(s) && (s[0] === 'import' || s[0] === ',' && Array.isArray(s[1]) && s[1][0] === 'import')
    const stmts = Array.isArray(out) && out[0] === ';' ? out.slice(1) : [out]
    const given = givenMembers(builtins, servedBy, borrowed, (m) => stored.add(m))
    // (a directive, `'use strict'`, is one ahead of every other statement alone)
    const first = stmts.findIndex(s => !(Array.isArray(s) && s[0] == null && typeof s[1] === 'string')), at = first < 0 ? stmts.length : first
    return [';', ...stmts.slice(0, at), ...stmts.filter(isImport), ...[...natives].map(nativeDecl), ...given, ...stmts.slice(at).filter(s => !isImport(s))]
  }
}
