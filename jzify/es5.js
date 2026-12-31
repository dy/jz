/**
 * Classes written before `class`: a constructor function, the members stored on its
 * prototype and the link to its base become the class they spell, which jzify/classes.js lowers.
 *
 *   function P(x) { this.x = x }                          class P { constructor(x) { this.x = x }
 *   P.prototype.m = function () { … }                       m() { … } }
 *
 *   function D(x) { if (!(this instanceof D)) return new D(x); P.call(this, x) }
 *   D.prototype = Object.create(P.prototype)              class D extends P { constructor(x) { super(x) } }
 *   D.prototype.constructor = D
 *
 * What a statement of the list says of a constructor is one claim (`claimOf`); a function
 * whose claims do not add up to a class stays as it was written, and is refused downstream
 * where it reads `this`: here already, with the reason, where it is linked to a base.
 *
 * @module jzify/es5
 */

import { MUTATE_OPS, alwaysLeaves, collectParamNames, descriptorProps, extractParams, handlerArgs, literalString, nodeEqual, paramsAt, some, stmtList, withLoc, CLASS_T } from '../src/ast.js'
import { binds, identifiers, occurs, rename, renameThis, spells, usesThis } from '../src/prepare/rename.js'
import { usesArguments } from './arguments.js'
import { FN_BOUNDARY_OPS } from './generators.js'
import { err } from '../src/ctx.js'
import { JZIFY_CLASS_ERRORS as JC } from '../src/op-policy.js'

const isCall = (n) => Array.isArray(n) && n[0] === '()' && n.length === 3
const isMember = (n, name) => Array.isArray(n) && n[0] === '.' && n[2] === name
const unparen = (n) => { while (Array.isArray(n) && n[0] === '()' && n.length === 2) n = n[1]; return n }
const isProto = (n) => isMember(n, 'prototype') && typeof n[1] === 'string'
/** A name, or a chain of members off one: read any number of times, it is one value. */
const isPath = (n) => typeof n === 'string' ? n !== 'this' : Array.isArray(n) && n[0] === '.' && isPath(n[1])
const rootOf = (n) => { while (Array.isArray(n) && (n[0] === '.' || n[0] === '[]')) n = n[1]; return n }
const listOf = (body) => Array.isArray(body) && body[0] === ';' ? body.slice(1).filter(s => s != null) : body == null ? [] : [body]
const bodyOf = (list) => list.length === 0 ? null : list.length === 1 ? list[0] : [';', ...list]
const fnValue = (v) => Array.isArray(v) && v[0] === 'function' && (!v[1] || !usesName(v, v[1]))
const usesName = (f, name) => occurs([';', f[2], f[3]], name) > 0
const method = (key, f) => withLoc([':', key, ['function', null, f[2] ?? null, f[3]]], f)
/** The mark of a class's member that a store on the prototype spelled, no definition: an accessor there takes the store. */
export const STORED = CLASS_T + 'stored'
const stored = (m) => (m.push(STORED), m)

// ── A receiver handed over where the function is written ─────────────────────

const isFn = (n) => Array.isArray(n) && (n[0] === 'function' || n[0] === 'function*')
const noValue = (n) => n === undefined || n === 'undefined' || Array.isArray(n) && n[0] == null && n[1] == null || Array.isArray(n) && n[0] === 'void'

/**
 * `function (a) { … this.k … }.call(o, a)`, `.apply(o, list)`, `.bind(o)`: a function written where its receiver is
 * given, the way to keep one before arrows. It reads the receiver by a name of its own: `(r => function (a) { … r.k … })(o)`
 * called or handed on as before, and where the receiver is the `this` around it, an arrow of the same body.
 */
export function bindReceivers(node, fresh) {
  if (!Array.isArray(node) || node[0] == null) return node
  let out = node
  for (let i = 1; i < node.length; i++) { const c = bindReceivers(node[i], fresh); if (c !== node[i]) { if (out === node) out = withLoc(node.slice(), node); out[i] = c } }
  if (!isCall(out) || !Array.isArray(out[1]) || out[1][0] !== '.') return out
  const how = out[1][2], written = unparen(out[1][1])
  if (how !== 'call' && how !== 'apply' && how !== 'bind') return out
  const fn = Array.isArray(written) && written[0] === 'async' ? written[1] : written
  if (!isFn(fn) || !usesThis(fn[2]) && !usesThis(fn[3])) return out
  const [receiver, ...args] = handlerArgs([out[2]])
  if (Array.isArray(receiver) && receiver[0] === '...') return out
  // (named, it may call itself on another receiver: only on its own, or not at all)
  if (fn[1] && usesName(fn, fn[1])) {
    let same = 0
    some([';', fn[2], fn[3]], n => { if (isCall(n) && (isMember(n[1], 'call') || isMember(n[1], 'apply')) && n[1][1] === fn[1] && handlerArgs([n[2]])[0] === 'this') same++; return false }, { boundary: isFn })
    if (same !== occurs([';', fn[2], fn[3]], fn[1])) return out
  }
  const put = (f) => withLoc(written === fn ? f : ['async', f], written)
  const reads = (to) => put(withLoc([fn[0], fn[1], renameThis(fn[2], to), renameThis(fn[3], to)], fn))
  let own
  // (a member read off no receiver throws: it stays the word prepare refuses, with what to write)
  if (noValue(receiver)) own = reads(member => member ? 'this' : [null, Array.isArray(receiver) && receiver[1] === null ? null : undefined])
  else if (receiver === 'this' && fn[0] === 'function' && (!fn[1] || !usesName(fn, fn[1])) && !usesArguments(fn[2]) && !usesArguments(fn[3]) && !some([';', fn[2], fn[3]], n => n[0] === 'new.target', { boundary: isFn }))
    own = put(withLoc(['=>', ['()', fn[2] ?? null], ['{}', fn[3] ?? null]], fn))
  else {
    const name = fresh()
    own = withLoc(['()', withLoc(['=>', ['()', name], reads(name)], fn), receiver], fn)
  }
  if (how === 'bind' && !args.length) return own
  if (how === 'call') return withLoc(['()', own, args.length > 1 ? [',', ...args] : args[0] ?? null], out)
  return withLoc(['()', withLoc(['.', own, how], out[1]), [',', 'undefined', ...args]], out)
}

// ── What a statement claims ──────────────────────────────────────────────────

/** `Object.create(B.prototype)`, alone or with the constructor put back: B; null for any other node. */
const createdFrom = (n, name) => {
  if (!isCall(n) || !isMember(n[1], 'create') || n[1][1] !== 'Object') return null
  const [proto, props, more] = handlerArgs([n[2]])
  if (more !== undefined || !isMember(proto, 'prototype') || !isPath(proto[1])) return null
  if (props === undefined) return proto[1]
  const [only, other] = descriptorProps(props) ?? []
  if (other !== undefined || !Array.isArray(only) || only[0] !== ':' || only[1] !== 'constructor') return null
  return (descriptorProps(only[2]) ?? []).some(p => Array.isArray(p) && p[0] === ':' && p[1] === 'value' && p[2] === name) ? proto[1] : null
}
/** `inherits`, of the package that bears the name or of node's util. */
const isInherits = (f) => f === 'inherits' || isMember(f, 'inherits') && typeof f[1] === 'string'

/** Whether a node links one constructor's prototype to another's: its base is derived from as a class's is. */
export const linksPrototypes = (n) => isCall(n)
  ? isInherits(n[1]) || isMember(n[1], 'setPrototypeOf') || isMember(n[1], 'create') && isMember(handlerArgs([n[2]])[0], 'prototype')
  : Array.isArray(n) && n[0] === '=' && isMember(n[1], '__proto__')

// A property's descriptor written out: { key, value }, or { key, accessor } with the getter and the setter as a
// class's members; `listed` whether a `for…in` lists it, null where the run tells. Null for a descriptor of neither.
const described = (key, descriptor) => {
  const accessor = []
  let value = null, listed = false
  for (const p of descriptorProps(descriptor) ?? [null]) {
    if (typeof p === 'string' && p === 'value') { value = [p]; continue }
    if (!Array.isArray(p) || p[0] !== ':') return null
    const [, k, v] = p
    if (k === 'value') value = [v]
    else if (k === 'enumerable' || k === 'configurable' || k === 'writable') {
      const on = literalBoolean(v)
      if (on === null && Array.isArray(v)) return null   // (an expression may do more than answer)
      if (k === 'enumerable') listed = on
    }
    else if (k === 'get' || k === 'set') {
      const fn = fnValue(v) ? v : ownArrow(v)
      if (!fn || extractParams(fn[2]).length !== (k === 'get' ? 0 : 1)) return null
      accessor.push(withLoc([k, key, fn[2] ?? null, fn[3]], v))
    }
    else return null
  }
  return value ? accessor.length ? null : { key, value: value[0], accessor: null, listed } : accessor.length ? { key, value: null, accessor, listed } : null
}
const literalBoolean = (v) => !Array.isArray(v) ? null : v[0] === 'bool' ? !!v[1] : v[0] == null && typeof v[1] === 'boolean' ? v[1] : v[0] === '!' && Array.isArray(v[1]) && v[1][0] == null ? !v[1][1] : null
/** An arrow that reads no receiver and no `arguments` of the code around it, as the function it is then; null for any other node. */
const ownArrow = (v) => !Array.isArray(v) || v[0] !== '=>' || usesThis(v) || usesArguments(v) ? null
  : withLoc(['function', null, v[1], Array.isArray(v[2]) && v[2][0] === '{}' ? v[2][1] ?? null : ['return', v[2]]], v)

/** What a statement defines on an object under keys and descriptors written out, `Object.defineProperty(to, 'k', { … })` or
 *  `Object.defineProperties(to, { k: { … } })`: { to, members }, each as `described` reads it; null for any other. */
export const definitions = (st) => {
  if (!isCall(st) || !Array.isArray(st[1]) || st[1][0] !== '.' || st[1][1] !== 'Object') return null
  const [to, second, third, more] = handlerArgs([st[2]]), many = st[1][2] === 'defineProperties'
  if (more !== undefined || (many ? third !== undefined || second === undefined : st[1][2] !== 'defineProperty' || third === undefined)) return null
  const each = !many ? [[literalString(second), third]]
    : (descriptorProps(second) ?? []).map(p => Array.isArray(p) && p[0] === ':' ? [typeof p[1] === 'string' ? p[1] : literalString(p[1]), p[2]] : [null, null])
  const members = each.map(([key, descriptor]) => key ? described(key, descriptor) : null)
  return members.length && !members.includes(null) ? { to, members } : null
}

/** An object literal's entries as a class's members, and as the stores of what is no function; null
 *  where an entry's key is known only to the run. `own`: the literal is the prototype itself, whose
 *  accessors are members (copied by `Object.assign`, one gives the value it reads). */
const literalMembers = (name, literal, own) => {
  const entries = descriptorProps(literal)
  if (!entries) return null
  const items = [], left = []
  let ctor = false
  for (const p of entries) {
    const key = typeof p === 'string' ? p : Array.isArray(p) && (typeof p[1] === 'string' ? p[1] : literalString(p[1]))
    if (!key || Array.isArray(p) && p[0] === '...') return null
    if (Array.isArray(p) && (p[0] === 'get' || p[0] === 'set')) { if (!own) return null; items.push(p); continue }
    if (Array.isArray(p) && p[0] !== ':') return null
    const value = typeof p === 'string' ? p : p[2]
    if (own && key === 'constructor' && value === name) { ctor = true; continue }
    if (fnValue(value)) items.push(method(key, value))
    else left.push(withLoc(['=', ['.', ['.', name, 'prototype'], key], value], p))
  }
  return { items, left, ctor }
}

/**
 * What the statement says of a constructor of the list, null for nothing:
 *   { name, items, left }  members of the class, and what is left of the statement beside them
 *   { name, base }         the constructor's prototype is linked to `base`'s; `whole` where it is
 *                          a new one, which holds nothing stored before
 *   { name, ctor }         the prototype's `constructor` put back
 *   { name, statics }      the constructor itself linked to `statics`, as `extends` links it
 */
const claimOf = (st, declared) => {
  if (!Array.isArray(st)) return null
  const mine = (name) => declared.has(name) ? name : null
  if (st[0] === '=') {
    const [, to, value] = st
    if (isProto(to) && mine(to[1])) {
      const name = to[1], base = createdFrom(value, name)
      if (base) return { name, base, whole: true, ctor: handlerArgs([value[2]]).length > 1 }
      const members = literalMembers(name, value, true)
      return members ? { name, whole: true, ...members } : { name, unknown: true }
    }
    if (!Array.isArray(to) || to[0] !== '.' || typeof to[2] !== 'string') return null
    const name = isProto(to[1]) ? mine(to[1][1]) : null
    if (name && to[2] === '__proto__') return isMember(value, 'prototype') && isPath(value[1]) ? { name, base: value[1] } : { name, unknown: true }
    if (name && to[2] === 'constructor' && value === name) return { name, ctor: true }
    if (name) return fnValue(value) ? { name, items: [stored(method(to[2], value))], left: [] } : null
    return to[2] === '__proto__' && mine(to[1]) && isPath(value) ? { name: to[1], statics: value } : null
  }
  if (!isCall(st)) return null
  const args = handlerArgs([st[2]])
  if (isInherits(st[1])) return args.length === 2 && mine(args[0]) && isPath(args[1]) ? { name: args[0], base: args[1], ctor: true } : null
  if (!Array.isArray(st[1]) || st[1][0] !== '.' || st[1][1] !== 'Object') return null
  const [to, second, third] = args, name = isProto(to) ? mine(to[1]) : null
  if (st[1][2] === 'setPrototypeOf' && args.length === 2) {
    if (name) return isMember(second, 'prototype') && isPath(second[1]) ? { name, base: second[1], ctor: true } : { name, unknown: true }
    return mine(to) && isPath(second) ? { name: to, statics: second } : null
  }
  if (!name) return null
  if (st[1][2] === 'assign' && args.length === 2) {
    // (a batch that holds what is no function stays whole: its stores are the class's own, classes.js foldPrototypeStores)
    const members = literalMembers(name, second, false)
    return members && members.items.length && !members.left.length ? { name, ...members, items: members.items.map(stored) } : null
  }
  const defined = definitions(st)
  if (!defined) return null
  const items = [], left = []
  let ctor = false
  for (const { key, value, accessor } of defined.members) {
    if (accessor) items.push(...accessor)
    else if (key === 'constructor' && value === name) ctor = true
    else if (fnValue(value)) items.push(method(key, value))
    else left.push(withLoc(['=', ['.', ['.', name, 'prototype'], key], value], st))
  }
  return { name, items, left, ctor }
}

// ── The constructor's body ───────────────────────────────────────────────────

// What a hoisting pass or the source puts ahead of a body's first act: a directive, a bare declaration, a function.
const isPrologue = (st) => Array.isArray(st) && (st[0] == null && typeof st[1] === 'string' || st[0] === 'function' ||
  (st[0] === 'let' || st[0] === 'var') && st.every(d => typeof d === 'string'))

/**
 * The body of a constructor that may be called without `new`, less the test that makes it so:
 * `if (!(this instanceof F)) return new F(a, b)`, or `!new.target`, over its own parameters. In a
 * module's strict code a plain call's `this` is undefined, so `F(a, b)` is `new F(a, b)`, as is a
 * call on any receiver that is no instance; a class of jz's makes its instance either way. With a
 * `throw` in place of the `return` it is the test a class makes itself. Null where there is none.
 */
const unguarded = ([, name, params, body]) => {
  const list = listOf(body), at = list.findIndex(st => !isPrologue(st)), st = list[at]
  if (!Array.isArray(st) || st[0] !== 'if' || st[3] != null) return null
  const not = unparen(st[1]), test = Array.isArray(not) && not[0] === '!' ? unparen(not[1]) : null
  if (!Array.isArray(test) || !(test[0] === 'instanceof' && test[1] === 'this' && test[2] === name || test[0] === 'new.target')) return null
  const [then, more] = stmtList(st[2]).filter(s => s != null)
  if (more !== undefined || !Array.isArray(then) || then[0] !== 'return' && then[0] !== 'throw') return null
  const rest = list.filter((_, i) => i !== at)
  if (then[0] === 'return') {
    const made = unparen(then[1]), call = Array.isArray(made) && made[0] === 'new' ? made[1] : null
    const args = call === name ? [] : isCall(call) && call[1] === name ? handlerArgs([call[2]]) : null
    const own = extractParams(params)
    if (!args || args.length !== own.length || !own.every((p, i) => typeof p === 'string' && p === args[i])) return null
    if (rest.some(usesArguments)) return null   // it would count the arguments of the first call
  }
  return binds(['function', null, params, bodyOf(rest)], name) ? null : rest
}

/** What the body returns, its own functions' returns apart. */
const returned = (n, out = []) => {
  if (!Array.isArray(n) || n[0] == null || FN_BOUNDARY_OPS.has(n[0])) return out
  if (n[0] === 'return') { if (n[1] != null) out.push(n[1]); return out }
  for (let i = 1; i < n.length; i++) returned(n[i], out)
  return out
}

// Whether every end of the body is an object it makes, which is then what `new` gives as a call does: the
// function needs no instance. A name stands for the one value a statement of the body gives it, above the returns of it.
const makesObject = (list) => {
  const isObject = (v, at) => {
    v = unparen(v)
    if (typeof v !== 'string') return Array.isArray(v) && (v[0] === '{}' || v[0] === '=>' || v[0] === 'function' || v[0] === 'new' || v[0] === '[]' && v.length === 2 ||
      isCall(v) && isMember(v[1], 'assign') && v[1][1] === 'Object' && isObject(handlerArgs([v[2]])[0], at))
    const writes = []
    some([';', ...list], n => { if (MUTATE_OPS.has(n[0]) && n[1] === v) writes.push(n); return false }, { skipArrow: false })
    const from = list.findIndex(st => Array.isArray(st) && st.includes(writes[0]) || st === writes[0])
    return writes.length === 1 && writes[0][0] === '=' && from >= 0 && from < at && isObject(writes[0][2], from)
  }
  return alwaysLeaves(bodyOf(list)) && list.every((st, at) => returned(st).every(v => isObject(v, at)))
}

const ERRORS = new Set(['Error', 'TypeError', 'RangeError', 'SyntaxError', 'ReferenceError', 'EvalError', 'URIError'])

/**
 * The body with its call of the base (`B.call(this, x)`, `B.apply(this, arguments)`, `F.super_.call(this)`,
 * `var self = B.call(this) || this`) as the `super(…)` of a class; null where a class cannot say it: no such
 * call at the body's own level, or `this` read ahead of it (`refuse` says which). The errors' constructors make an error of their own
 * and leave `this` alone: `super()` stands first and the call is gone.
 */
const derived = (name, base, list, isError, refuse) => {
  const isBase = (f) => nodeEqual(f, base) || isMember(f, 'super_') && f[1] === name
  const baseCall = (n) => isCall(n) && (isMember(n[1], 'call') || isMember(n[1], 'apply')) && isBase(n[1][1]) && handlerArgs([n[2]])[0] === 'this'
  const superArgs = (n) => {
    const [, ...args] = handlerArgs([n[2]])
    if (n[1][2] === 'call') return args.length > 1 ? [',', ...args] : args[0] ?? null
    if (args.length === 0) return null
    if (args.length > 1) return undefined
    return Array.isArray(args[0]) && args[0][0] === '[]' && args[0].length === 2 ? args[0][1] : ['...', args[0]]
  }
  const out = []
  let called = false
  for (const st of list) {
    const bound = Array.isArray(st) && (st[0] === '=' ? st : (st[0] === 'let' || st[0] === 'const' || st[0] === 'var') && st.length === 2 && Array.isArray(st[1]) && st[1][0] === '=' ? st[1] : null)
    const value = bound && unparen(bound[2]), either = Array.isArray(value) && value[0] === '||' && value[2] === 'this' ? unparen(value[1]) : null
    const call = baseCall(st) ? st : baseCall(either) ? either : null
    if (!call) {
      if (some(st, baseCall)) return refuse(JC.baseCallNested)
      if (!isError && !called && usesThis(st)) return refuse(list.some(s => some(s, baseCall)) ? JC.baseCallLate : JC.baseCallMissing)
      out.push(st)
      continue
    }
    const args = superArgs(call)
    if (called || args === undefined || usesThis(args)) return refuse(JC.baseCallNested)
    called = true
    if (!isError) out.push(withLoc(['()', 'super', args], call))
    else if (!handlerArgs([args]).every(a => typeof a === 'string' || Array.isArray(a) && (a[0] == null || isPath(a) || a[0] === '...'))) return null
    if (either) out.push(withLoc(st === bound ? ['=', bound[1], 'this'] : [st[0], ['=', bound[1], 'this']], st))
  }
  if (isError) { const at = out.findIndex(st => !isPrologue(st)); out.splice(at < 0 ? out.length : at, 0, ['()', 'super', null]); return out }
  return called ? out : refuse(JC.baseCallMissing)
}

// ── A prototype's name ───────────────────────────────────────────────────────

const isDecl = (st) => Array.isArray(st) && (st[0] === 'let' || st[0] === 'const' || st[0] === 'var')
const prototypeNamed = (d) => Array.isArray(d) && d[0] === '=' && typeof d[1] === 'string' && isProto(d[2]) && d[2][1] !== 'this'

/**
 * The statements of a list with each name one gives a prototype (`var proto = C.prototype; proto.m = function () { … }`)
 * read as what it stands for: `C` a function or a class of the list, which nothing assigns and whose prototype nothing
 * replaces from there on; both names declared once and bound to nothing else below, the prototype's written nowhere and
 * in no list of exports.
 */
export function namedPrototypes(stmts) {
  if (!stmts.some(st => isDecl(st) && st.some(prototypeNamed))) return stmts
  const parts = stmts.map(declaration), owner = new Map()
  parts.forEach((st, i) => { if (Array.isArray(st) && (st[0] === 'function' || st[0] === 'class') && typeof st[1] === 'string') owner.set(st[1], i) })
  // (a function's or a class's own name aside: its parts are asked)
  const bound = (st, name, own) => st !== null && binds(own ? [st[0], null, ...st.slice(2)] : st, name)
  let out = stmts
  stmts.forEach((st, at) => {
    if (isDecl(st)) for (const [, name, [, cls]] of st.filter(prototypeNamed)) {
      const it = (d) => prototypeNamed(d) && d[1] === name
      if (!owner.has(cls) || stmts.some((s, i) => writes(s, cls) || i !== at && writes(s, name) || i > at && replacesPrototype(s, cls)) ||
        parts.some((s, i) => bound(s, cls, i === owner.get(cls)) || i !== at && bound(s, name, false) || s === null && spells(stmts[i], name)) ||
        st.some((d, i) => i > 0 && !it(d) && binds([st[0], d], name)) || st.filter(it).length > 1) continue
      const read = { get: (k) => k === name ? ['.', cls, 'prototype'] : undefined, has: (k) => k === name }
      out = out.flatMap(s => {
        if (!Array.isArray(s) || !spells(s, name)) return [s]
        const left = isDecl(s) ? withLoc(s.filter(d => !it(d)), s) : s
        return left.length === 1 ? [] : [s[0] === 'export' ? withLoc(['export', rename(s[1], read)], s) : rename(left, read)]
      })
    }
  })
  return out
}
// The statement itself, or what an export declares; null for a form that names bindings alone (`export { a }`, an import).
const declaration = (st) => !Array.isArray(st) || st[0] !== 'export' && st[0] !== 'default' && st[0] !== 'import' && st[0] !== 'from' ? st
  : st[0] === 'export' && Array.isArray(st[1]) && (isDecl(st[1]) || st[1][0] === 'function' || st[1][0] === 'function*' || st[1][0] === 'async' || st[1][0] === 'class') ? st[1] : null
const replacesPrototype = (st, cls) => some(st, n => MUTATE_OPS.has(n[0]) && isProto(n[1]) && n[1][1] === cls, { skipArrow: false })
// (a pattern that spells the name may write it)
const writes = (st, name) => some(st, n => (MUTATE_OPS.has(n[0]) || n[0] === 'of' || n[0] === 'in') &&
  (n[1] === name || Array.isArray(n[1]) && (n[1][0] === '[]' || n[1][0] === '{}' || n[1][0] === '()') && spells(n[1], name)), { skipArrow: false })

// ── The fold ─────────────────────────────────────────────────────────────────

const declOf = (st) => !Array.isArray(st) ? null
  : st[0] === 'function' ? typeof st[1] === 'string' && st[1] ? st : null
  : st[0] === 'export' || st[0] === 'default' ? declOf(st[1]) : null
const put = (st, to) => st[0] === 'function' ? to : withLoc([st[0], put(st[1], to)], st)

/** The constructor functions of a statement list as the classes they spell. */
export function foldConstructors(stmts) {
  const decls = new Map()
  for (const st of stmts) { const d = declOf(st); if (d) decls.set(d[1], decls.has(d[1]) ? null : { fn: d, st }) }
  if (!decls.size) return stmts
  const seen = census(stmts)
  for (const [name, d] of decls) if (!d || seen.written.has(name)) decls.delete(name)
  if (!decls.size) return stmts

  // A minifier's statement is a sequence: each part that claims is a statement of its own.
  const parts = stmts.flatMap(st => Array.isArray(st) && st[0] === ',' && st.some((p, i) => i > 0 && claimOf(p, decls)) ? st.slice(1) : [st])
  const claims = parts.map(st => claimOf(st, decls))

  // ── the functions that are constructors
  const classes = new Map()   // name → { fn, st, body, items, base, link, at }
  const claimsOf = (name) => claims.filter(c => c?.name === name)
  const bodies = new Map()    // name → the body without its guard, null for none
  const bodyFor = (name) => { if (!bodies.has(name)) bodies.set(name, unguarded(decls.get(name).fn)); return bodies.get(name) }

  // A function that reads or writes its `this`, or may return no object, and is only ever constructed
  // (`new P(…)`, `x instanceof P`) is the constructor of a class with no method, the same fold: one
  // called as a function, or handed on as a value, stays a function.
  let counts = null
  const onlyMade = (name, fn) => {
    const made = seen.made.get(name)
    if (!made || !usesThis(fn[3]) && makesObject(listOf(fn[3]))) return false
    return (counts ??= spellings(stmts)).get(name) === made + 1
  }

  // The class a function spells, null where it spells none. A base of the list is one first.
  const pending = new Set()
  const classFor = (name, asBase = false) => {
    if (classes.has(name)) return classes.get(name)
    if (pending.has(name) || !decls.has(name)) return null
    const { fn, st } = decls.get(name), said = claimsOf(name)
    if (said.some(c => c.unknown)) return null
    const links = said.filter(c => c.base), whole = said.findIndex(c => c.whole)
    // (a prototype replaced whole holds nothing stored on the one before)
    if (whole > 0 || links.some(c => !nodeEqual(c.base, links[0].base))) return null
    const items = said.flatMap(c => c.items ?? [])
    // (`constructor` read off an instance is the base's, or Object, where nothing put it back)
    if ((links.length || whole >= 0) && seen.ctorRead && !said.some(c => c.ctor)) return null
    let list = bodyFor(name)
    if (!list && !items.length && !links.length && whole < 0 && !asBase && !onlyMade(name, fn)) return null
    list ??= listOf(fn[3])
    if (!links.length) {
      const made = { fn, st, list, items, base: null, link: -1 }
      classes.set(name, made)
      return made
    }
    const refuse = (why) => usesThis(fn[3]) ? err('jzify: `' + name + '`: ' + why) : null
    const base = links[0].base, isError = ERRORS.has(base) && !parts.some(p => declares(p, base))
    if (rootOf(base) === name) return null
    if (decls.has(base)) {
      pending.add(name)
      const above = classFor(base, true)
      pending.delete(name)
      if (!above) return null
      // (`super(…)` would take the object a base returns for the instance; the call of it leaves it)
      if (above.list.some(s => returned(s).some(v => v !== 'this'))) return refuse(JC.baseReturns)
    } else if (parts.some(p => Array.isArray(p) && (p[0] === 'class' ? p : p[0] === 'export' && Array.isArray(p[1]) && p[1][0] === 'class' ? p[1] : [])[1] === base)) return refuse(JC.classOnReceiver)
    list = derived(name, base, list, isError, refuse)
    if (!list) return null
    const made = { fn, st, list, items, base, link: claims.findIndex(c => c?.name === name && c.base) }
    classes.set(name, made)
    return made
  }
  for (const name of decls.keys()) classFor(name)
  if (!classes.size) return stmts
  // What stands once each class has its body: a base's call that became `super(…)` is gone.
  const kept = () => census([...parts.filter(st => !classes.has(declOf(st)?.[1])), ...[...classes.values()].flatMap(c => [...c.list, ...c.items])])
  // One still called on a receiver (`Mixin.call(this)`) runs on an instance no class of its own makes: it stays a
  // function, and so does what derives from it.
  for (let left = true; left;) {
    left = false
    const { received } = kept()
    for (const [name, c] of classes) if (c.base && decls.has(c.base) && !classes.has(c.base) || received.has(name)) { classes.delete(name); left = true }
  }
  // A guard is all that a function which makes its object needs taken away.
  const plain = new Map()
  for (const [name, c] of classes) if (!c.base && !c.items.length && bodyFor(name) && !claimsOf(name).length && !seen.tested.has(name) && !seen.protos.has(name) && !usesThis(bodyOf(c.list)) && makesObject(c.list) &&
    ![...classes.values()].some(d => d.base === name)) { plain.set(name, c); classes.delete(name) }
  if (!classes.size && !plain.size) return stmts

  // ── where each stands
  // A class with no base stands where its function did. One with a base stands where the base is known, at the
  // link by the latest: what reads it above the link (`module.exports = D; inherits(D, B)`) reads the class.
  const at = new Map()
  const placeOf = (name) => {
    if (at.has(name)) return at.get(name)
    const { base, link } = classes.get(name)
    let place = 0
    if (typeof base !== 'string') place = link
    else if (classes.has(base)) place = classes.get(base).base ? placeOf(base) : 0
    else for (let i = 0; i < link; i++) if (declares(parts[i], base) || some(parts[i], n => MUTATE_OPS.has(n[0]) && rootOf(n[1]) === base, { skipArrow: false })) place = i + 1
    while (place < link && isPrologue(parts[place])) place++
    at.set(name, place)
    return place
  }
  const before = parts.map(() => [])
  const moved = new Set()
  const place = (name) => {
    if (moved.has(name)) return
    moved.add(name)
    const { base } = classes.get(name), spot = placeOf(name)
    if (classes.has(base)) {
      if (classes.get(base).base) place(base)
      // (a base of the list is declared above its first derived class)
      else if (!moved.has(base) && parts.indexOf(classes.get(base).st) > spot) { moved.add(base); before[spot].push(base) }
    }
    before[spot].push(name)
  }
  for (const [name, c] of classes) if (c.base) place(name)

  const classNode = (name) => {
    const { fn, st, list, items, base } = classes.get(name)
    const ctor = withLoc([':', 'constructor', ['function', null, fn[2] ?? null, bodyOf(list)]], fn)
    return put(st, withLoc(['class', name, base, items.length ? [';', ctor, ...items] : ctor], fn))
  }
  // node's `inherits` leaves the base on the constructor (`D.super_`): kept where something is left that reads it
  const readsSuper = parts.some((st, i) => claims[i]?.base && isInherits(st[1])) && kept().superRead
  const out = []
  parts.forEach((st, i) => {
    for (const name of before[i]) out.push(classNode(name))
    const name = declOf(st)?.[1], claim = claims[i]
    if (name && classes.has(name)) { if (!moved.has(name)) out.push(classNode(name)) }
    else if (name && plain.has(name)) { const { fn, list } = plain.get(name); out.push(put(st, withLoc(['function', name, fn[2], bodyOf(list)], fn))) }
    else if (claim && classes.has(claim.name) && !(claim.statics && !nodeEqual(claim.statics, classes.get(claim.name).base))) {
      if (claim.left) out.push(...claim.left)
      if (readsSuper && claim.base && isInherits(st[1])) out.push(withLoc(['=', ['.', claim.name, 'super_'], claim.base], st))
    }
    else out.push(st)
  })
  return out
}

/**
 * What the nodes say of names, in one walk: `made` how often each is constructed or tested (`new P(…)`,
 * `x instanceof P`), `tested` those a value other than `this` is tested for, `protos` those whose prototype is
 * named, `received` those called on a receiver (`P.call(…)`), `written` those assigned where no function between
 * declares the name; `ctorRead` and `superRead` whether a `constructor`, a `super_` is read.
 */
const census = (nodes) => {
  const seen = { made: new Map(), tested: new Set(), protos: new Set(), received: new Set(), written: new Set(), ctorRead: false, superRead: false }
  const count = (name) => { if (typeof name === 'string') seen.made.set(name, (seen.made.get(name) ?? 0) + 1) }
  const walk = (n, scope) => {
    if (!Array.isArray(n) || n[0] == null) return
    const op = n[0], at = paramsAt(op), outer = scope
    if (op === 'new') count(Array.isArray(n[1]) && n[1][0] === '()' ? n[1][1] : n[1])
    else if (op === 'instanceof') { count(n[2]); if (n[1] !== 'this' && typeof n[2] === 'string') seen.tested.add(n[2]) }
    else if (op === '.' || op === '?.') {
      const of = typeof n[1] === 'string' ? n[1] : null
      if (n[2] === 'constructor') seen.ctorRead = true
      else if (n[2] === 'super_') seen.superRead = true
      else if (of && n[2] === 'prototype') seen.protos.add(of)
      else if (of && (n[2] === 'call' || n[2] === 'apply')) seen.received.add(of)
    }
    else if (op === '()' && n[1] === '__ctor') seen.ctorRead = true   // `x.constructor`, as index.js typedCtorValues spells it
    else if (MUTATE_OPS.has(op) && typeof n[1] === 'string') { if (!holds(scope, n[1])) seen.written.add(n[1]) }
    else if (at) {
      const own = collectParamNames(extractParams(n[at]))
      for (const st of stmtList(n[at + 1])) declaredBy(st, own)
      if (own.size) scope = { own, up: scope }
    }
    for (let i = 1; i < n.length; i++) walk(n[i], i < at ? outer : scope)
  }
  for (const n of nodes) walk(n, null)
  return seen
}
const holds = (scope, name) => { for (; scope; scope = scope.up) if (scope.own.has(name)) return true; return false }

/** How often each name stands as an identifier in the statements; in one of a module's export or import form, as any
 *  text at all: no fewer. */
const spellings = (stmts) => {
  const all = new Map()
  const spelled = (n, out) => { if (typeof n === 'string') out.set(n, (out.get(n) ?? 0) + 1); else if (Array.isArray(n)) for (let i = 1; i < n.length; i++) spelled(n[i], out); return out }
  for (const st of stmts) {
    let one
    try { one = identifiers(st, new Map()) } catch { one = spelled(st, new Map()) }
    for (const [name, k] of one) all.set(name, (all.get(name) ?? 0) + k)
  }
  return all
}

/** The names a statement declares, into `out`. */
const declaredBy = (st, out = new Set()) => {
  if (!Array.isArray(st)) return out
  if (st[0] === 'export' || st[0] === 'default') return declaredBy(st[1], out)
  if (st[0] === 'let' || st[0] === 'const' || st[0] === 'var') for (let i = 1; i < st.length; i++) collectParamNames([Array.isArray(st[i]) && st[i][0] === '=' ? st[i][1] : st[i]], out)
  else if ((st[0] === 'function' || st[0] === 'class' || st[0] === 'function*') && typeof st[1] === 'string') out.add(st[1])
  return out
}
// Whether the statement declares `name`; an import by any spelling of it.
const declares = (st, name) => declaredBy(st).has(name) || Array.isArray(st) && (st[0] === 'import' || st[0] === ',' && Array.isArray(st[1]) && st[1][0] === 'import') && spells(st, name)
