/**
 * Class and object-method `this` lowering.
 * Nothing downstream may read a member's shape from its body: the parser used to spell methods as
 * arrows, and a one-statement body that was not a `return` or a control statement was taken for the
 * arrow (`{ m() { this.x = 5 } }` failed, an `async m() { return 2 }` resolved a NaN-box leak).
 *
 * @module jzify/classes
 */

import { BUILTIN_MEMBER, CLASS_OF, extractParams, objectLiteralEntries, blockStmts, stmtList, refsName, REFS_IN_EXPR, ACCESSOR_GET, ACCESSOR_SET, BIND, MUTATE_OPS, BRAND, CLASS_T, STATIC_BASE, T, isPrivate, withLoc, cloneNode, collectParamNames, collectAllBoundNames, overKey, ownsReceiver } from '../src/ast.js'
import { keyName } from '../src/function.js'
import { ctx, err, here, warn } from '../src/ctx.js'
import { usesArguments } from './arguments.js'
import { FN_BOUNDARY_OPS, isAccessor } from './generators.js'
import { STORED, definitions } from './es5.js'
import { usesThis, renameThis, spells } from '../src/prepare/rename.js'
import { MAX_CLOSURE_ARITY } from '../src/ir.js'
import { JZIFY_CLASS_ERRORS } from '../src/op-policy.js'
import { TYPED_BYTES, TYPED_CTORS } from '../src/std/typed.js'
import { NODE_BUFFER } from '../src/std/index.js'

/**
 * A class body's members in order, each once: the last definition of a name is the member, defined over those before it
 * (ECMA-262 15.7.14), and a getter and a setter with no method of the name between them are the halves of one accessor.
 */
export const classBodyItems = (body, textOf) => {
  const items = body == null ? [] : Array.isArray(body) && body[0] === ';' ? body.slice(1) : [body]
  const later = new Map(), out = []   // placement + name → what stands after: 'value', 'get', 'set' or 'both'
  for (let i = items.length; i--;) {
    const it = items[i], m = Array.isArray(it) && it[0] === 'static' ? it[1] : it
    const part = !Array.isArray(m) ? null : m[0] === ':' || m[4] === PROTO_DATA || m[4] === PROTO_LIVE ? 'value' : isAccessor(m) ? m[0] : null
    const name = part && constStringKey(m[1], textOf)
    if (name != null && name !== 'constructor') {
      const key = (m === it ? '.' : 'static.') + name, over = later.get(key), half = part !== 'value' && over !== 'value' && over !== 'both' && over !== part
      later.set(key, part === 'value' || !over ? part : half ? 'both' : over)
      if (over && !half) continue
    }
    out.push(it)
  }
  return out.reverse()
}

/** The text of a string literal, null for any other node. */
export function literalStringKey(node) {
  return Array.isArray(node) && node[0] == null && typeof node[1] === 'string' ? node[1] : null
}

/** The name a member's key spells, null where only the run knows it. `textOf` gives the text a constant holds (`[K]() {}`). */
export function constStringKey(node, textOf) {
  if (typeof node === 'string') return node
  const lit = literalStringKey(node)
  if (lit != null) return lit
  if (Array.isArray(node) && node[0] === '[]') {
    const inner = literalStringKey(node[1])
    if (inner != null) return inner
    if (typeof node[1] === 'string') return textOf(node[1])
  }
  return null
}

export function createClassLowering({ transform, transformStatement, names, JC, constText, atModuleScope, aliasOf, lowerArguments, readsConstructor, inherits, storedOn, written, shadowsBuiltin, classBindingScope, declaresStatic, declaresField, declaresMember, laidAccessor, namesAccessor, declaredClass, reassigned, heldBases, heldMember }) {
// === class lowering ===
//
// A class is lowered to a factory arrow: a class of the module's own statements to
// one over a schema and functions of the receiver (struct lowering below), any other
// to one whose instance is a plain object, its methods arrows capturing it (a class of
// closures, below that). `this` is renamed to the instance; `new C(a)` is already
// turned into `C(a)` by the `new` handler.
//
//   class Point { x = 0; y; constructor(a,b){ this.x = a; this.y = b }
//                 dist(){ return Math.hypot(this.x, this.y) } }
//   →
//   let Point = (a, b) => {
//     let selfN = { x: undefined, y: undefined,
//                         dist: () => Math.hypot(selfN.x, selfN.y) }
//     selfN.x = 0          // field initializers, in declaration order
//     selfN.x = a          // then the constructor body
//     selfN.y = b
//     return selfN
//   }
//
// Accessors lower to method slots: `get x() {…}` → `x__get: () => …`,
// `set x(v) {…}` → `x__set: (v) => …`, on the instance (or the class for a
// static pair). The name is recorded in `ctx.transform.accessorNames`; the
// emitter turns `o.x` reads and `o.x = v` writes on OBJECT/unknown receivers
// into slot calls (module/core.js, src/compile/emit-assign.js) – a proven
// schema resolves statically, an unknown receiver probes for the slot first.
// A receiver of any other kind (array, string, typed array) is untouched, so
// `.length` on those keeps its lowering.
//
// Out of scope (rejected with a clear message): `super.foo` read as a property
// in an instance member, a store through `super`, a getter or setter with a
// computed name (a static's `super.foo` and `super.m()`: static inheritance
// below). Private `#name` members are
// kept as the literal key string `#name` (jz allows it).
//
// A constructor left out passes its base the arguments it is given: as many as
// the base's own has parameters, or all of them, by a rest, where the base's
// counts them (a rest of its own, `arguments`) or nothing here says what the
// base is. `takes` of a class is those two facts of its constructor.
const takesOf = (list) => ({ arity: list.length, counts: list.some(p => Array.isArray(p) && p[0] === '...') })
const TAKES_ANY = { arity: 0, counts: true }
const BUILTIN_TAKES = { arity: 3, counts: false }   // (an AggregateError's errors, message and options; a typed array's buffer, start and length)
const passedOn = (takes) => takes.counts ? [['...', names.classSuperArg(0)]] : Array.from({ length: takes.arity }, (_, i) => names.classSuperArg(i))

const arrowParams = params => Array.isArray(params) && params[0] === '()' ? params : ['()', params]
const block = b => Array.isArray(b) && b[0] === '{}' ? b : ['{}', b]

// The statements of a constructor's body or a static block, lowered: its braces are no object's, a label in them is a label.
const bodyStmts = (body) => blockStmts(transformStatement(block(body))).filter(s => s != null)
// A static block's run as the class is defined, among what the class is made by: in a block of their own where one
// declares a name (ECMA-262 EvaluateClassStaticBlockBody evaluates them as a function's body).
const staticBlock = (body) => {
  const list = bodyStmts(body)
  return list.some(s => Array.isArray(s) && (s[0] === 'let' || s[0] === 'const')) ? [['{}', [';', ...list]]] : list
}

// A member's function value: `m() {}` parses as `['function', null, params,
// body]`, `*g() {}` as `function*`, `async` wrapping either (src/grammar.js);
// `m: function () {}` spells the name `''`. A named
// function expression is a value, not a member.
const memberFn = value => {
  const fn = Array.isArray(value) && value[0] === 'async' ? value[1] : value
  return Array.isArray(fn) && (fn[0] === 'function' || fn[0] === 'function*') && !fn[1] ? fn : null
}
const memberKind = (value, fn) => fn[0] === 'function*' ? (value[0] === 'async' ? 'asyncgen' : 'gen') : value[0] === 'async' ? 'async' : undefined
const mapMemberBody = (value, f) => value[0] === 'async' ? ['async', mapMemberBody(value[1], f)] : [value[0], value[1], value[2], f(value[3])]

// A member is a function with `arguments` of its own; the arrow it lowers to
// has none, so the member's is lowered first, as a function's is.
const ownArguments = (params, body) => usesArguments(params) || usesArguments(body)
  ? lowerArguments(arrowParams(params ?? null), block(body)) : [params, body]

// A default reading `this` is evaluated where the receiver is bound, in the
// body: `(a, b = this.k)` → `(a, b)` and `b = b === undefined ? this.k : b`
// ahead of the statements, with every default after it, in their order.
const bodyDefaults = (params, body) => {
  const list = extractParams(arrowParams(params ?? null))
  const from = list.findIndex(p => Array.isArray(p) && p[0] === '=' && typeof p[1] === 'string' && usesThis(p[2]))
  if (from < 0) return [params, body]
  const names = [], inits = []
  for (let i = 0; i < list.length; i++) {
    const p = list[i]
    if (i < from || !Array.isArray(p) || p[0] !== '=' || typeof p[1] !== 'string') { names.push(p); continue }
    names.push(p[1])
    inits.push(['=', p[1], ['?:', ['===', p[1], [null, undefined]], p[2], p[1]]])
  }
  return [['()', names.length === 1 ? names[0] : [',', ...names]], ['{}', [';', ...inits, ...blockStmts(block(body))]]]
}

// A constructor's `return` ends it with the instance, unless the value it names is an
// Object, which is then what `new` gives (ECMA-262 10.2.2 [[Construct]], steps 9 to 11).
// A nested function's returns are its own, an object literal's accessor among them.
// `noObject`: a value that is certainly none (nothing, the instance, a literal, or an
// operator whose result is a primitive).
const LITERALS = new Set(['bool', 'nan', 'bigint'])
const PRIMITIVE_OPS = new Set(['`', 'void', '!', 'typeof', 'delete', 'in', 'instanceof', '+', '-', '*', '/', '%', '**', '~', '&', '|', '^', '<<', '>>', '>>>', '<', '>', '<=', '>=', '==', '!=', '===', '!=='])
const literal = (v) => Array.isArray(v) ? v[0] == null || LITERALS.has(v[0]) : v != null && typeof v !== 'string'
const noObject = (v) => v == null || v === 'this' || literal(v) || Array.isArray(v) && PRIMITIVE_OPS.has(v[0])
const mayReturnObject = (n) => Array.isArray(n) && !FN_BOUNDARY_OPS.has(n[0]) &&
  (n[0] === 'return' ? !noObject(n[1]) : n.some((c, i) => i > 0 && mayReturnObject(c)))

// The instance fields a class makes, in the order its construction makes them: a field declared, or a name
// assigned through `this` (by any assignment or update operator, by a pattern), each after its value, a call of
// the class's own method or accessor where it stands; then those its other members assign. The shape declares
// them all up front, so an instance whose constructor assigns `this.buf`, or leaves that to `this.reset()`, has
// one shape, its keys in the order JS gives them. What rebinds `this` is not crossed (ast.js ownsReceiver).
function instanceFields(fields, ctorBody, methods) {
  const out = [], entered = new Set()
  const own = (n) => Array.isArray(n) && n[0] === '.' && n[1] === 'this' && typeof n[2] === 'string'
  const make = (name) => { if (typeof name === 'string' && !out.includes(name)) out.push(name) }
  const enter = (name) => {
    if (entered.has(name)) return
    entered.add(name)
    for (const [m, params, body] of methods) if (m === name) { walk(params); walk(body) }
  }
  const put = (t) => {
    if (!Array.isArray(t)) return
    const op = t[0]
    if (own(t)) { enter(t[2] + ACCESSOR_SET); make(t[2]) }
    else if (op === '=') { walk(t[2]); put(t[1]) }
    else if (op === ':') put(t[2])
    else if (op === ',' || op === '...' || op === '{}' || op === '[]' && t.length === 2) for (let i = 1; i < t.length; i++) put(t[i])
    else walk(t)
  }
  const walk = (n) => {
    if (!Array.isArray(n)) return
    const op = n[0]
    if (ownsReceiver(op)) return walk(n[1])   // (an accessor's computed key)
    if (MUTATE_OPS.has(op) || op === 'of') {
      if (op !== '=' && own(n[1])) enter(n[1][2] + ACCESSOR_GET)
      for (let i = 2; i < n.length; i++) walk(n[i])
      put(n[1])
    } else if (own(n)) enter(n[2] + ACCESSOR_GET)
    else {
      for (let i = 1; i < n.length; i++) walk(n[i])
      if (op === '()' && own(n[1])) enter(n[1][2])
    }
  }
  for (const [name, init] of fields) { walk(init); make(name) }
  walk(ctorBody)
  for (const [m] of methods) enter(m)
  return out
}

// Two pre-class-era idioms in a class body, normalized before the lowering:
//  - `this.m = function (…) { … this … }` installs a method on the instance;
//    its `this` is that instance whenever it is called as `obj.m()`, the one
//    way such a method is called – an arrow, so the `this` rename and the
//    super lowering see it as a method body (a function expression anywhere
//    else keeps its own dynamic `this` and is rejected downstream);
//  - `Base.prototype.m.call(this, …args)` in a class extending `Base` is the
//    explicit form of `super.m(…args)`.
function normalizeClassIdioms(node, base) { return withLoc(normalizeClassIdiomsNode(node, base), node) }
function normalizeClassIdiomsNode(node, base) {
  if (!Array.isArray(node)) return node
  if (node[0] === 'class') return node
  if (node[0] === '=' && Array.isArray(node[1]) && node[1][0] === '.' && node[1][1] === 'this'
      && Array.isArray(node[2]) && node[2][0] === 'function' && !node[2][1])
    return ['=', node[1], ['=>', arrowParams(node[2][2] ?? null), block(normalizeClassIdioms(node[2][3], base))]]
  // a member's body is class code; a function expression anywhere else rebinds `this`
  if (node[0] === ':' && memberFn(node[2])) return [':', node[1], mapMemberBody(node[2], b => normalizeClassIdioms(b, base)), ...node.slice(3)]
  if (node[0] === 'function') return node
  if (base != null && node[0] === '()' && Array.isArray(node[1]) && node[1][0] === '.' && node[1][2] === 'call') {
    const args = node[2] === 'this' ? [] : Array.isArray(node[2]) && node[2][0] === ',' && node[2][1] === 'this' ? node[2].slice(2) : null
    const m = node[1][1]   // ['.', ['.', Base, 'prototype'], name]
    if (args && Array.isArray(m) && m[0] === '.' && Array.isArray(m[1]) && m[1][0] === '.' && m[1][1] === base && m[1][2] === 'prototype' && typeof m[2] === 'string') {
      const rest = args.map(n => normalizeClassIdioms(n, base))
      return ['()', ['.', 'super', m[2]], rest.length === 0 ? null : rest.length === 1 ? rest[0] : [',', ...rest]]
    }
  }
  return node.map((n, i) => i === 0 ? n : normalizeClassIdioms(n, base))
}

// The names a constructor binds in the scope its body runs in: its parameters
// and its declarations (those of nested scopes too: a superset).
function ctorBinds(params, body) {
  const out = collectParamNames(extractParams(arrowParams(params ?? null)))
  collectAllBoundNames(body, out)
  const decls = (n) => {
    if (!Array.isArray(n)) return
    const d = n[0] === 'async' && Array.isArray(n[1]) ? n[1] : n
    if ((d[0] === 'function' || d[0] === 'function*' || d[0] === 'class') && typeof d[1] === 'string' && d[1]) out.add(d[1])
    for (let i = 1; i < n.length; i++) decls(n[i])
  }
  decls(body)
  return out
}

// Whether `code` (a member's: a field initializer, a method) reads a name the
// constructor binds: in the constructor's scope it would read the constructor's.
function readsCtorBinding(params, body, code) {
  if (params == null && body == null) return false
  for (const name of ctorBinds(params, body))
    if (code.some(c => c != null && refsName(c, name, REFS_IN_EXPR))) return true
  return false
}

function hasSuperProp(node) {
  if (!Array.isArray(node)) return false
  if ((node[0] === '.' || node[0] === '?.') && node[1] === 'super') return true
  if (node[0] === '[]' && node[1] === 'super') return true
  return node.some(hasSuperProp)
}

function isSuperCall(node) {
  return Array.isArray(node) && node[0] === '()' && node[1] === 'super'
}

function superMethodName(callee) {
  if (!Array.isArray(callee)) return null
  if ((callee[0] === '.' || callee[0] === '?.') && callee[1] === 'super') return callee[2]
  if (callee[0] === '[]' && callee[1] === 'super') return literalStringKey(callee[2])
  return null
}

function collectSuperMethodCalls(node, out = new Set()) {
  if (!Array.isArray(node)) return out
  if (ownsReceiver(node[0])) return collectSuperMethodCalls(node[1], out)
  if (node[0] === '()') {
    const name = superMethodName(node[1])
    if (name) out.add(name)
  }
  for (const n of node) collectSuperMethodCalls(n, out)
  return out
}

// `recv`, when given, is passed as the first argument: the base's method is a
// shared function taking the receiver (the struct lowering below). Captured
// method values use the ordinary call receiver instead.
function rewriteSuperMethodCalls(node, baseMethodVars, recv, callReceiver = false) { return withLoc(rewriteSuperMethodCallsNode(node, baseMethodVars, recv, callReceiver), node) }
function rewriteSuperMethodCallsNode(node, baseMethodVars, recv, callReceiver) {
  if (!Array.isArray(node)) return node
  if (ownsReceiver(node[0])) return overKey(node, (key) => rewriteSuperMethodCalls(key, baseMethodVars, recv, callReceiver))
  if (node[0] === '()') {
    const name = superMethodName(node[1])
    if (name) {
      const fn = baseMethodVars.get(name)
      if (!fn) jzifyError(`super.${name} is not available on the base class`)
      const args = node.slice(2).map(n => rewriteSuperMethodCalls(n, baseMethodVars, recv, callReceiver))
      if (fn === BUILTIN_MEMBER) return ['()', ['.', [BUILTIN_MEMBER, recv], name], ...args]
      return ['()', callReceiver ? ['.', cloneNode(fn), 'call'] : fn, ...(recv ? [withReceiver(args[0], recv)] : args)]
    }
  }
  return node.map(n => rewriteSuperMethodCalls(n, baseMethodVars, recv, callReceiver))
}

const commaList = (list) => list.length === 0 ? null : list.length === 1 ? list[0] : [',', ...list]
// A call's argument node with `recv` prepended: `null` → recv, `a` → `[',', recv, a]`.
const withReceiver = (args, recv) => args == null ? recv : Array.isArray(args) && args[0] === ',' ? [',', recv, ...args.slice(1)] : [',', recv, args]

// === static inheritance ===
//
// A class's statics are its own properties, and a derived class reads a name
// it does not hold itself as its base holds it, as JS reads it through the
// class's [[Prototype]]: the class holds its base under STATIC_BASE (ast.js),
// which the summary and the runtime's dynamic read follow on a miss. A
// static method, getter or setter that reads its receiver (`this`, `super`)
// runs with the class it is read through: the class's own `C.m` binds the
// class, and where the program derives the class the member is also a
// function of the receiver (`C⟨static⟩m(self, …)`), which every class deriving
// it without declaring the name holds a copy calling with itself. `super.m(…)`
// in a static calls the base's with the receiver; `super.x` reads the base's.
// Both copies and `super` take the base's member as the class defines it:
// one stored again (`A.m = …`) is rejected where the summary sees the store
// (compile/analyze/func-namespaces.js `checkStaticCopies`).
const readsReceiver = (fn) => usesThis(fn[2]) || usesThis(fn[3]) || hasSuperProp(fn[2]) || hasSuperProp(fn[3])
// `(a, b = undefined, ...r) => fn(recv, a, b, ...r)`: the arguments a function of the
// receiver takes past it, under names of the wrapper's. From the first default on one may
// be left out: it arrives undefined, which the default of fn's own answers, once, and the
// wrapper's `length` is the member's (ECMA-262 15.1.5). Those past a closure's lanes go by a rest.
function forwardTo(fn, recv, params, argName) {
  const list = [], args = []
  let open = false
  for (const p of extractParams(arrowParams(params ?? null))) {
    const a = argName(list.length), rest = list.length === MAX_CLOSURE_ARITY || Array.isArray(p) && p[0] === '...'
    open ||= Array.isArray(p) && p[0] === '='
    list.push(rest ? ['...', a] : open ? ['=', a, []] : a)
    args.push(rest ? ['...', a] : a)
    if (rest) break
  }
  return ['=>', ['()', commaList(list)], ['()', fn, withReceiver(commaList(args), recv)]]
}
// A static's `super.x` (`super[k]` with a literal key) and `super.m(…)`, in
// the member's code (arrows too, not nested functions or classes): the
// base's member with `this` as the receiver. `member(name)` is the base's
// static of the name (`{ fn }`, fn the function of the receiver where it has
// one), `baseRef` the expression naming the base. A store through `super` is
// rejected, as in an instance member.
function rewriteStaticSuper(node, baseRef, member) { return withLoc(rewriteStaticSuperNode(node, baseRef, member), node) }
function rewriteStaticSuperNode(node, baseRef, member) {
  if (!Array.isArray(node)) return node
  if (ownsReceiver(node[0])) return overKey(node, (key) => rewriteStaticSuper(key, baseRef, member))
  const superKey = (n) => Array.isArray(n) && n[1] === 'super' ? n[0] === '.' ? n[2] : n[0] === '[]' ? literalStringKey(n[2]) : null : null
  if (MUTATE_OPS.has(node[0]) && Array.isArray(node[1]) && node[1][1] === 'super') jzifyError(JZIFY_CLASS_ERRORS.superProp)
  if (node[0] === '()' && superKey(node[1]) != null) {
    const name = superKey(node[1]), args = node.slice(2).map(n => rewriteStaticSuper(n, baseRef, member))
    const fn = member(name)?.fn
    return fn ? ['()', fn, withReceiver(args[0] ?? null, 'this')] : ['()', superRead(name, baseRef, member), ...args]
  }
  const name = superKey(node)
  if (name != null) return superRead(name, baseRef, member)
  if (node[1] === 'super' && (node[0] === '.' || node[0] === '?.' || node[0] === '[]')) jzifyError(JZIFY_CLASS_ERRORS.superProp)
  return node.map((n, i) => i === 0 ? n : rewriteStaticSuper(n, baseRef, member))
}
// `super.x`: the base's getter run with the receiver where it reads one,
// otherwise the base's property (the transform dispatches a getter that does not).
const superRead = (name, baseRef, member) => {
  const get = member(name + ACCESSOR_GET)?.fn
  return get ? ['()', get, 'this'] : ['.', baseRef, name]
}
// The statics a derived class reads through its base: all but the private
// ones (`#x`), which are the declaring class's alone.
const inheritedStatics = (base) => new Map([...base?.staticMembers ?? []].filter(([slot]) => !isPrivate(slot)))
// The class's own statics replace the base's members of their names in the
// class's view (`members`, `accessors`); the base's slots of a name the class
// declares under another kind are the ones the class hides with its own
// undefined (the runtime's probe for a getter finds the class's first), the
// accessors a base that is a value may have among them (`unknown`: a value of
// its own stays, behind the class's getter).
function ownStatics(statics, members, accessors, unknown = false) {
  const own = new Set(), shadows = []
  for (const [sname, , kind] of statics) if (kind !== 'block' && typeof sname === 'string') own.add(sname)
  for (const sname of own) {
    const prop = propOf(sname)
    // (the halves ahead of the value, whose store would call a setter)
    for (const slot of [prop + ACCESSOR_GET, prop + ACCESSOR_SET, prop]) {
      if (!own.has(slot) && !shadows.includes(slot) && (members.has(slot) || unknown && !isPrivate(prop) && slot !== prop && namesAccessor(prop))) shadows.push(slot)
      members.delete(slot); accessors.delete(slot)
    }
  }
  return shadows
}
// The property a slot is of: an accessor's half (`x__get`, `x__set`) of `x`.
const propOf = (slot) => slot.endsWith(ACCESSOR_GET) || slot.endsWith(ACCESSOR_SET) ? slot.slice(0, -ACCESSOR_GET.length) : slot
const emptySlot = (self, slot) => {
  if (propOf(slot) !== slot) (ctx.transform.emptiedAccessors ??= new Set()).add(propOf(slot))
  return ['{}', [';', ['=', ['.', self, slot], []], hideMember(self, ['str', slot])]]
}
/** A static field is a property of its own, which replaces an accessor of the class's under its name. */
const overAccessor = (cls, field, members, accessors) => [field + ACCESSOR_GET, field + ACCESSOR_SET].filter(slot => accessors.delete(slot) && members.delete(slot)).map(slot => ['=', ['.', cls, slot], []])
// The properties a list of slots gives a getter and no setter, or with the halves the other way about a setter and no getter.
const getterOnly = (slots, half = ACCESSOR_GET, other = ACCESSOR_SET) => slots.filter(slot => typeof slot === 'string' && slot.endsWith(half) && !slots.includes(propOf(slot) + other)).map(propOf)
/** The setter such a property has where the program stores to its name: it throws, as the store does in strict code. */
const refusedStore = (prop, cls) => [names.genTemp('v'), ['{}', ['throw', ['new', ['()', 'TypeError', [null, `Cannot set property ${prop} of ${cls} which has only a getter`]]]]]]

// A derived constructor's body around its `super(…)` statement: the call's
// arguments, the statements before it (`pre`, which run before the base's
// constructor and may compute those arguments) and the body after it.
function splitCtorSuper(body) {
  if (body == null) return { args: null, pre: null, body }
  if (isSuperCall(body)) return { args: body.slice(2), pre: null, body: null }
  if (Array.isArray(body) && body[0] === '{}') {
    const inner = splitCtorSuper(body[1])
    return { args: inner.args, pre: inner.pre, body: ['{}', inner.body] }
  }
  if (Array.isArray(body) && body[0] === ';') {
    const pre = [], out = [';']
    let args = null
    for (const stmt of body.slice(1)) {
      if (args == null && isSuperCall(stmt)) { args = stmt.slice(2); continue }
      if (args == null) pre.push(stmt); else out.push(stmt)
    }
    // No `super(…)` statement: the body as it is, none of it before a call.
    if (args == null) return { args: null, pre: null, body }
    return { args, pre: pre.some(s => s != null) ? pre.filter(s => s != null) : null, body: out.length === 1 ? null : out.length === 2 ? out[1] : out }
  }
  return { args: null, pre: null, body }
}

// Object methods read `this` at invocation; arrows keep their lexical receiver.
function objectMethodUsesThis(prop) {
  if (!Array.isArray(prop) || prop[0] !== ':') return false
  const fn = memberFn(prop[2])
  return fn != null && (usesThis(fn[3]) || usesThis(fn[2]))
}

// Object-literal accessors take the same slots as class accessors; the entry
// list is rewritten in place so the `this` lowering below sees plain methods.
function lowerObjectLiteralAccessors(args) {
  const props = objectLiteralEntries(args)
  if (!props.some(isAccessor)) return null
  // The last definition of a name says what its property is, its first where it stands among the keys: a data
  // property replaces an accessor and an accessor a data property, whose value is evaluated still (one slot,
  // whose definitions prepare joins).
  const nameOf = (p) => typeof p === 'string' ? p : Array.isArray(p) && (p[0] === ':' || isAccessor(p)) ? constStringKey(p[1], constText) : null
  const data = new Map(), slotOf = new Map()
  props.forEach((p, i) => { if (!isAccessor(p)) data.set(nameOf(p), i) })
  props.forEach((p, i) => { const key = nameOf(p); if (isAccessor(p) && !(data.get(key) > i) && !slotOf.has(key)) slotOf.set(key, accessorSlot(p[0], key)) })
  const out = props.map((p, i) => {
    const key = nameOf(p), slot0 = key == null ? undefined : slotOf.get(key)
    if (!isAccessor(p)) return slot0 ? [':', slot0, typeof p === 'string' ? p : p[2]] : p
    if (data.get(key) > i) return [':', slot0 ?? p[1], []]
    const [slot, params, body] = accessorMethod(p)
    ;(ctx.transform.literalAccessorNames ??= new Set()).add(slot.slice(0, -ACCESSOR_GET.length))
    return [':', slot, ['function', null, params, body]]
  })
  // a getter without a setter of its name: a store through it throws (compile/emit-assign.js accessorStore)
  const slots = new Set(out.map(p => Array.isArray(p) && p[0] === ':' ? p[1] : null))
  for (const slot of slots) if (typeof slot === 'string' && slot.endsWith(ACCESSOR_GET) && !slots.has(slot.slice(0, -ACCESSOR_GET.length) + ACCESSOR_SET))
    (ctx.transform.literalGetterOnly ??= new Set()).add(slot.slice(0, -ACCESSOR_GET.length))
  return out.length === 1 ? [out[0]] : [[',', ...out]]
}

function lowerObjectLiteralThis(args) {
  // a shorthand `n` is the property `n: n`
  const props = objectLiteralEntries(args).map(p => typeof p === 'string' ? [':', p, p] : p)
  if (props.length === 0 || !props.some(objectMethodUsesThis)) return null
  // a method's receiver is the call's whatever its key: a name, a literal, a computed one
  const computedKey = (k) => Array.isArray(k) && k[0] === '[]' && k.length === 2
  if (!props.every(p => Array.isArray(p) && (p[0] === '...' || p[0] === ':' && (typeof p[1] === 'string' || literalStringKey(p[1]) != null || computedKey(p[1]))))) return null

  const litProps = props.map(p => {
    if (p[0] === '...') return ['...', transform(p[1])]
    const value = p[2], key = computedKey(p[1]) ? ['[]', transform(p[1][1])] : p[1]
    if (objectMethodUsesThis(p)) {
      const fn = memberFn(value)
      return [':', key, methodValue(fn[2], fn[3], memberKind(value, fn))]
    }
    return [':', key, transform(value)]
  })
  return ['{}', litProps.length === 1 ? litProps[0] : [',', ...litProps]]
}

// Route through the shared compiler error channel (uniform Error shape + stack
// cleanup for dependents). jzify runs pre-emit, so err()'s location/function
// enrichment guards simply no-op; the `jzify:` prefix marks the phase.
function jzifyError(msg) { err(`jzify: ${msg}`) }

// `get x()` / `set x(v)` → the slot name the emitter dispatches through, and
// the program-wide record the emitter consults. A derived class installs its
// accessor on the base instance as a dynamic property (`self.x__get = …`
// after the base factory), so `x` may reach a receiver whose schema does not
// list it: those names are the `dynamicAccessorNames` the emitter probes for;
// every other accessor is a literal slot, visible in the schema or absent.
const accessorSlot = (kind, key) => key + (kind === 'get' ? ACCESSOR_GET : ACCESSOR_SET)
const recordAccessor = (key, dynamic) => {
  (ctx.transform.accessorNames ??= new Set()).add(key)
  if (dynamic) (ctx.transform.dynamicAccessorNames ??= new Set()).add(key)
}
// [kind, key, params, body] → [slot, params, body] (a method entry)
function accessorMethod(it) {
  const key = constStringKey(it[1], constText)
  if (key == null) jzifyError(JC.computedAccessor)
  recordAccessor(key, false)
  return [accessorSlot(it[0], key), it[2] ?? null, it[3]]
}

// Object methods receive `this` through the closure ABI. Class lowering passes
// its bound receiver explicitly, retaining the existing class-method contract.
const methodValue = (params, body, kind, receiver) => {
  const own = ownArguments(params, body)
  const to = receiver ?? names.objThis()
  // a class's receiver is in scope of the parameters; an object's is bound in the body
  const [mparams, mbody] = receiver == null ? bodyDefaults(own[0], own[1]) : [renameThis(own[0], to), own[1]]
  const fn = kind === 'gen'
  ? transform(['function*', null, mparams, renameThis(mbody, to)])
  : kind === 'asyncgen'
    ? transform(['async', ['function*', null, mparams, renameThis(mbody, to)]])
  : kind === 'async'
    ? transform(['async', ['=>', arrowParams(mparams ?? null), block(renameThis(mbody, to))]])
    : transform(['=>', arrowParams(mparams ?? null), block(renameThis(mbody, to))])
  if (kind === 'function' && Array.isArray(fn[1])) fn[1].noProto = false   // a function's receiver, not a method's: it has a prototype
  // Read at invocation, outside the suspended generator/async body. Nested
  // arrows and iterator continuations capture this local lexically.
  if (receiver == null) {
    const body = fn[2]
    fn[2] = ['{}', [';', ['let', ['=', to, ['this']]],
      body[0] === '{}' ? body[1] : ['return', body]]]
  }
  return fn
}

// === struct lowering ===
//
// A class at module scope whose base is none or a class of this module is a
// schema with identity and functions taking the receiver:
//
//   class P { x = 1; constructor(a) { this.y = a } len() { return this.x * this.y } }
//   →
//   let P⟨len⟩ = (self) => { return self.x * self.y }
//   let P⟨init⟩ = (self, a) => { self.x = 1; self.y = a }
//   let P = (a) => { let self = { x: undefined, y: undefined, ⟨class1⟩: undefined }
//                    P⟨init⟩(self, a); return self }
//
// (⟨…⟩ marks jzify's class namespace character, ast.js CLASS_T.) The brand property names no slot: the
// schema registry takes it as the salt that gives the class its own schema
// id (module/schema.js), so class identity lives in the id, as an Error's
// does. A derived class declares its base's fields too and its init calls
// the base's first; `super.m(…)` is the base's function. A method read as a
// value is bound by `P⟨len⟩⟨bind⟩`. Every class is recorded in
// `ctx.transform.classes` by brand: the summary resolves `o.len()` on a
// receiver it knows as P to a direct call, an unknown receiver dispatches on
// its schema id, `o instanceof P` compares it (src/compile/emit/class-dispatch.js).
// Static members are properties of the factory, assigned after it.
//
// The contract: an instance holds its fields and nothing else, so a member
// is shadowed by an own property only when the program stores one under the
// member's literal name (`o.len = …`, or `this.len = …` in the class, which
// gives the instance a field of the name); a computed-key store or a store by
// code the compiler cannot see (a host, `Object.assign`) does not reach a
// member, `'len' in o` is false, and a method read as a value is bound to
// its receiver. What JS keeps on the prototype besides methods is a member
// too: a store to `C.prototype.p` (foldPrototypeStores below) and, where the
// program reads one, `constructor` (the class, called as its factory).
const structClasses = new Map()   // this module's classes by local name
let localClasses = new WeakMap()   // lexical declaration scope → local native families
let localStatics = new WeakMap()   // lexical declaration scope → class of closures → its statics (staticMembers, staticAccessors, chainStatics)
let moduleImports = null          // the module's imports and the binding resolver (index.js), or null
/** The class a name of this module denotes: one lowered here, or one imported
 *  from a module lowered before it (the imports prepared in source order, as
 *  ES evaluates them, up to the one that binds the name); null otherwise. */
const resolveClass = (name, depth = 0) => {
  const scope = classBindingScope(name)
  if (scope?.parent) return localClasses.get(scope)?.get(name) ?? null
  const own = structClasses.get(name)
  if (own) return own
  // a const of another name's value denotes that name's class (`const B = A; class C extends B`)
  const held = depth < 8 ? aliasOf(name) : null
  return held ? resolveClass(held, depth + 1) : importedClass(name)
}
/** The class of another module an import of this one binds to the name; null for none. */
const importedClass = (name) => {
  if (!moduleImports) return null
  let mangled = null
  for (const { spec, names } of moduleImports.list) {
    const exported = names.get(name)
    const bound = moduleImports.importedBinding(spec, exported ?? null)
    if (exported !== undefined) { mangled = bound; break }
  }
  if (typeof mangled !== 'string') return null   // no such export, or a namespace re-export
  for (const e of ctx.transform.classes?.values() ?? []) if (e.factory === mangled) return e.members ? { ...e, methods: e.members } : e
  return null
}
const methodFn = (cls, m) => `${cls}${CLASS_T}${keyName(m)}`
/** The statics a class the name denotes holds and passes on: a schema class's
 *  entry, or what a class of closures of the scope recorded; null otherwise. */
const staticsOf = (name) => resolveClass(name) ?? localStatics.get(classBindingScope(name))?.get(name) ?? null
// A function of the receiver `self` and the member's parameters, of the member's kind.
const receiverFn = (self, kind, params, body) => {
  const list = extractParams(arrowParams(params ?? null)), sl = list.length ? [',', self, ...list] : self
  return transform(kind === 'gen' ? ['function*', null, sl, body] : kind === 'asyncgen' ? ['async', ['function*', null, sl, body]]
    : kind === 'async' ? ['async', ['=>', ['()', sl], body]] : ['=>', ['()', sl], body])
}
const INIT = CLASS_T + 'init'
// The two functions of a class another may derive (lowerClosures): one makes an instance and is handed what puts the
// members of the class `new` names on it, the other puts the class's own there.
const MAKE = CLASS_T + 'make', ALL = CLASS_T + 'all'
/** The two as hidden statics of the class, for one that derives it as a value (`count`: the parameters `make` hands on;
 *  a function of more than a closure carries is read as one of their list). */
const heldMakers = (cls, make, all, count) => {
  const list = [',', names.genTemp('to'), ['...', names.genTemp('args')]]
  return [['=', ['.', cls, MAKE], count < MAX_CLOSURE_ARITY ? make : ['=>', ['()', list], ['()', make, cloneNode(list)]]], ['=', ['.', cls, ALL], all]]
}
/** The two of the class the name denotes, where a declaration gives them: its scope's, or another module's; null of any other value. */
const makersOf = (heritage) => {
  const name = typeof heritage === 'string' ? prototypeOf(heritage) : null
  if (name === null || reassigned(name)) return null
  const scope = classBindingScope(name)
  if (scope?.named.has(name)) return { make: methodFn(name, MAKE), all: methodFn(name, ALL) }
  const entry = scope?.parent ? null : importedClass(name)
  return entry?.make ? { make: entry.make, all: entry.all } : null
}
// === a method read off its class's prototype ===
//
// `C.prototype.m` is the method as a function of the receiver it is called
// with, where `o.m` stays bound to `o` (BIND). A call that names its receiver,
// `C.prototype.m.call(o, …)`, calls the method's own function (`C⟨call⟩m` until
// the module's classes are lowered: the call may stand above the class, the
// method be a base's). Any other read is a member of `C⟨proto⟩`, an object of
// the methods the module reads so, `m: (…args) => m(this, …args)`, each held
// by the class that declares it.
const OBJECT_MEMBERS = new Set(['hasOwnProperty', 'isPrototypeOf', 'propertyIsEnumerable', 'toLocaleString', 'toString', 'valueOf',
  '__proto__', '__defineGetter__', '__defineSetter__', '__lookupGetter__', '__lookupSetter__'])
const PROTO = CLASS_T + 'proto', CALL = CLASS_T + 'call' + CLASS_T
let protoReads = []   // { cls, member, call, loc }
// The classes lowered to closures: the name each is declared under, null of one that is a value where it stands.
let closureClasses = []
/** The class of the module, or of another it imports, `name` denotes, whose prototype `name.prototype` reads; null for none. */
const prototypeOf = (name) => {
  for (let held, depth = 0; depth < 8 && (held = aliasOf(name)); depth++) name = held
  return declaredClass(name) || importedClass(name) ? name : null
}
const prototypeMember = (cls, member, call = false) => {
  if (classBindingScope(cls)?.parent || reassigned(cls)) jzifyError(JC.prototypeRead)
  protoReads.push({ cls, member, call, loc: ctx.error.loc })
  return call ? cls + CALL + keyName(member) : ['.', cls + PROTO, member]
}
/** The module with the names its reads of a prototype stand under bound to the methods. */
const prototypeReads = (ast) => {
  if (!protoReads.length) return ast
  const bound = new Map(), held = new Map(), outer = ctx.error.loc
  const nameOf = (entry) => entry.name + PROTO + (structClasses.get(entry.name) === entry ? '' : entry.brand)
  const hold = (entry, member) => {
    if (held.get(entry)?.has(member)) return
    const fn = entry.methods.get(member)
    let owner = entry, value = []
    if (fn) while (!owner.params.has(member)) owner = ctx.transform.classes.get(owner.base)
    if (owner !== entry) { hold(owner, member); value = ['.', nameOf(owner), member] }
    else if (fn) {
      const self = names.classSelf(), [, params, call] = forwardTo(fn, self, entry.params.get(member), names.classSuperArg)
      value = ['=>', params, ['{}', [';', ['let', ['=', self, ['this']]], ['return', call]]]]
    }
    if (!held.has(entry)) held.set(entry, new Map())
    held.get(entry).set(member, value)
  }
  for (const { cls, member, call, loc } of protoReads) {
    ctx.error.loc = loc
    const entry = structClasses.get(cls) ?? importedClass(cls), fn = entry?.methods.get(member)
    // (a class of closures has no function of a receiver; an accessor would run on the prototype itself)
    if (!entry?.init || !fn && (call || entry.nativeCollection || OBJECT_MEMBERS.has(member) || entry.methods.has(member + ACCESSOR_GET) || entry.methods.has(member + ACCESSOR_SET)))
      jzifyError(JC.prototypeRead)
    if (call) { bound.set(cls + CALL + keyName(member), fn); continue }
    bound.set(cls + PROTO, nameOf(entry))
    hold(entry, member)
  }
  ctx.error.loc = outer
  const bind = (n) => {
    for (let i = 1; i < n.length; i++) if (Array.isArray(n[i])) bind(n[i]); else if (bound.has(n[i])) n[i] = bound.get(n[i])
  }
  bind(ast)
  // a base's object, which a derived class's reads, first
  const depth = (entry) => { let d = 0; for (let e = entry; e; e = ctx.transform.classes.get(e.base)) d++; return d }
  const decls = [...held].sort(([a], [b]) => depth(a) - depth(b)).map(([entry, members]) => {
    const props = [...members].map(([m, value]) => [':', m, value])
    return ['let', ['=', nameOf(entry), ['{}', props.length === 1 ? props[0] : [',', ...props]]]]
  })
  return decls.length ? [';', ...decls, ...Array.isArray(ast) && ast[0] === ';' ? ast.slice(1) : [ast]] : ast
}
// A class's copy of its base's static `slot` (and its `super.slot`) takes the
// member as the class defining it (`m.owner`) does: the classes from the base
// up to that one must hold it for good, each its own `C$slot`, which the plan
// checks against the summary (compile/analyze/func-namespaces.js checkStaticCopies).
const staticCopy = (entry, slot, m) => {
  const held = []
  for (let e = ctx.transform.classes?.get(entry.base); e; e = e === m.owner ? null : ctx.transform.classes.get(e.base)) {
    if (!e.liftedStatics) return   // a class of closures, or one in a function: its statics are no lifted functions
    held.push(e.module ? `${e.module}$${e.name}` : e.name)
  }
  if (held.length) (ctx.transform.staticCopies ??= []).push({ cls: entry.name, slot, held })
}
// === a class whose instances are typed arrays ===
//
// `class V extends Float32Array`: an instance is a view of its elements (the buffer it is given, or the
// array the constructor makes, viewed whole), whose descriptor names the class (layout.js VIEW_CLASS_SHIFT):
// an element is read and written as any view's, and the class goes where the pointer does. The members are
// functions of the receiver, as a schema class's; whether a receiver is an instance is asked where the
// program names a member (compile/typed-classes.js). The initializer takes the number of the class it makes
// an instance of ahead of the constructor's parameters (`new.target`), and answers the instance.
//
// The array a builtin method answers is made by the constructor of the receiver's class (ECMA-262 23.2.4.1
// TypedArraySpeciesCreate): each class has its own of the four that make one, and of the two static ones,
// where neither it nor a base declares the name.
const SPECIES = ['subarray', 'slice', 'map', 'filter'], STATIC_SPECIES = ['from', 'of']
/** Adds to `methods` and `statics` those the class is to have of its own; answers their names. */
const speciesMembers = (cls, typed, base, methods, statics) => {
  const added = new Set(), [v, out, a, b, c] = ['sv', 'so', 'sa', 'sb', 'sc'].map(names.genTemp)
  const own = (list, m) => !list.some(([name]) => name === m) && (!base || base.species.has(m)) && added.add(m)
  const make = (args) => ['new', ['()', cls, args]]
  // the elements the builtin answers, in an array the class makes for their count
  const filled = (made) => ['{}', [';', ['let', ['=', v, made]], ['let', ['=', out, make(['.', v, 'length'])]], ['()', ['.', out, 'set'], v], ['return', out]]]
  for (const m of SPECIES) if (own(methods, m)) {
    const made = ['()', ['.', 'super', m], [',', a, b]]
    methods.push([m, ['()', [',', a, b]], m !== 'subarray' ? filled(made)
      : ['{}', [';', ['let', ['=', v, made]], ['return', make([',', ['.', v, 'buffer'], ['.', v, 'byteOffset'], ['.', v, 'length']])]]]])
  }
  for (const m of STATIC_SPECIES) if (own(statics, m)) {
    const of = m === 'of'   // (its items are the rest's array)
    statics.push([m, ['function', null, ['()', of ? ['...', a] : [',', a, b, c]], filled(['()', ['.', typed, 'from'], of ? a : [',', a, b, c]])], true])
  }
  if (!base && own(statics, 'BYTES_PER_ELEMENT')) statics.push(['BYTES_PER_ELEMENT', [null, TYPED_BYTES[typed]]])
  return added
}
/** `(m, a, b, c) => new Float32Array(a, b, c)`, as a class's constructor calls it: a buffer viewed from an offset for a
 *  length, or an array of whatever else `a` makes one of, `b` and `c` ignored (ECMA-262 23.2.5.1), a view either way.
 *  `m` is the number of the instance's class; without `classed` there is none, and the parameters are the constructor's. */
const typedMaker = (typed, classed) => {
  const [t, a, b, c] = [0, 1, 2, 3].map(names.classSuperArg)
  return transform(['=>', ['()', [',', ...classed ? [t] : [], a, b, c]], ['new', ['()', typed, [',', a, b, c, ...classed ? [[CLASS_OF, t]] : []]]]])
}
// The constructor's body, each `return` of its own giving the instance (a value it names is no Object, `mayReturnObject`).
const returning = (n, self) => !Array.isArray(n) || FN_BOUNDARY_OPS.has(n[0]) ? n
  : n[0] !== 'return' ? withLoc(n.map((c, i) => i ? returning(c, self) : c), n)
  : n[1] == null || literal(n[1]) ? withLoc(['return', self], n) : withLoc(['{}', [';', n[1], ['return', self]]], n)

// A member JS keeps on the prototype, held by the instance: no key enumeration lists, and no own property.
const hideMember = (obj, key) => { ctx.transform.hidesMembers = true; return ['()', '__hide_member', [',', obj, key]] }

// A prototype's data property an instance may be older than: read as it is by then, up to the instance's own store,
// which the pair of closures over `state` keeps (and enumeration does not list).
function liveMember(value) {
  const has = names.genTemp('ph'), own = names.genTemp('pv'), v = names.genTemp('v')
  return { state: ['let', ['=', has, [null, 0]], ['=', own, []]], get: ['return', ['?', has, own, value]], set: [v, ['{}', [';', ['=', has, [null, 1]], ['=', own, v]]]] }
}

function lowerStruct({ name, heritage, base, nativeCollection, typed, species, ctorParams, ctorBody, methods, fields, statics, superMethods, dataGetters, liveGetters, hoists, trailers }) {
  const cls = name ?? names.classStatic()
  const id = ctx.transform.classId = (ctx.transform.classId ?? 0) + 1
  const brand = BRAND + id
  const self = names.classSelf()
  const UNDEF = []
  const entry = { brand, name: cls, module: ctx.module.currentPrefix, factory: cls, init: methodFn(cls, INIT), fields: null, methods: new Map(base?.methods), base: base?.brand ?? null, staticAccessors: new Set(base?.staticAccessors), statics: [],
    staticMembers: inheritedStatics(base), chainStatics: statics.length > 0 || storedOn(cls) || !!base?.chainStatics }
  if (nativeCollection) { entry.nativeCollection = nativeCollection; entry.nominal = CLASS_T + 'instance' + id }
  if (typed) { entry.typed = typed; entry.id = id; entry.species = species; entry.bare = ctorBody == null && !fields.length && base?.bare !== false }
  if (typed && heldBases() && !entry.bare) jzifyError(JC.overTyped)
  // An own descriptor replaces the inherited descriptor as a whole. Clear
  // siblings before adding this class's methods so its own getter/setter pair stays paired.
  for (const [mname] of methods) {
    const prop = mname.endsWith(ACCESSOR_GET) || mname.endsWith(ACCESSOR_SET)
      ? mname.slice(0, -ACCESSOR_GET.length) : mname
    entry.methods.delete(prop)
    entry.methods.delete(prop + ACCESSOR_GET)
    entry.methods.delete(prop + ACCESSOR_SET)
  }
  for (const [mname] of methods) entry.methods.set(mname, methodFn(cls, mname))
  // A prototype's data property, which a store on an instance shadows: a collection's instance holds it itself (below),
  // so no function of the class answers it; a typed array's is asked ahead of it (compile/typed-classes.js).
  if (nativeCollection || typed) {
    entry.shared = new Map(base?.shared)
    for (const [mname] of methods) entry.shared.delete(mname.endsWith(ACCESSOR_GET) || mname.endsWith(ACCESSOR_SET) ? mname.slice(0, -ACCESSOR_GET.length) : mname)
    for (const get of dataGetters) if (entry.methods.has(get)) {
      entry.shared.set(get.slice(0, -ACCESSOR_GET.length), { fn: methodFn(cls, get), live: liveGetters.has(get) })
      if (nativeCollection) entry.methods.delete(get)
    }
  }
  // (nor a base's accessor through a field declared here, nor one of this class through a base's field)
  entry.declared = new Set([...base?.declared ?? [], ...fields.map(([f]) => f)])
  entry.params = new Map()
  for (const f of entry.declared) { entry.methods.delete(f + ACCESSOR_GET); entry.methods.delete(f + ACCESSOR_SET) }
  // Its fields, after the base's. (An assignment under an accessor's name is a call of its setter, and makes none.)
  const own = instanceFields(fields, ctorBody, methods).filter(f => !entry.methods.has(f + ACCESSOR_GET) && !entry.methods.has(f + ACCESSOR_SET))
  // (a typed array's are properties beside its elements, no slots)
  const allFields = entry.fields = typed ? [] : base ? [...base.fields, ...own.filter(f => !base.fields.includes(f))] : own
  const localScope = nativeCollection && !atModuleScope() ? classBindingScope(cls) : null
  entry.liftedStatics = !localScope
  if (localScope) {
    let entries = localClasses.get(localScope)
    if (!entries) localClasses.set(localScope, entries = new Map())
    entries.set(cls, entry)
  } else structClasses.set(cls, entry)
  // Local bound methods are closure values, not module-level dispatch targets; a typed array's are asked at the access.
  ;(ctx.transform.classes ??= new Map()).set(brand, typed ? { ...entry, methods: new Map(), members: entry.methods } : localScope ? { ...entry, methods: new Map() } : entry)
  const superVars = new Map([...superMethods].map(m => [m, base?.methods.get(m)]))
  for (const [m, fn] of superVars) if (!fn) {
    if (typed) { superVars.set(m, BUILTIN_MEMBER); continue }
    if (!nativeCollection) jzifyError(`super.${m} is not available on the base class`)
    const forward = methodFn(cls, CLASS_T + 'super' + m), args = names.classSuperArg(0)
    superVars.set(m, forward)
    hoists.push(['let', ['=', forward, transform(['=>', ['()', [',', self, ['...', args]]],
      ['()', ['.', ['.', nativeCollection + '.prototype', m], 'apply'], [',', self, args]]])]])
  }
  const rewrite = (node) => renameThis(rewriteSuperMethodCalls(node, superVars, self), self)
  const selfList = (params) => { const list = extractParams(arrowParams(params ?? null)); return list.length ? [',', self, ...list] : self }
  const withSelf = (params) => ['()', selfList(params)]
  // A method's function of the receiver, of the method's kind (an async or generator method as such).
  const fnOf = (kind, mparams, body) => transform(kind === 'gen' ? ['function*', null, selfList(mparams), body]
    : kind === 'asyncgen' ? ['async', ['function*', null, selfList(mparams), body]]
    : kind === 'async' ? ['async', ['=>', withSelf(mparams), body]] : ['=>', withSelf(mparams), body])
  // The methods, each a function of the receiver, and a binder for a method read as a value.
  for (const [mname, params, body, kind] of methods) {
    if (nativeCollection && (mname.endsWith(ACCESSOR_GET) || mname.endsWith(ACCESSOR_SET))) recordAccessor(mname.slice(0, -ACCESSOR_GET.length), true)
    const [mparams, mbody] = ownArguments(params, body)
    entry.params.set(mname, mparams)
    hoists.push(['let', ['=', methodFn(cls, mname), fnOf(kind, rewrite(mparams), block(rewrite(mbody)))]])
    const plist = extractParams(arrowParams(mparams ?? null))
    // Past the closure's inline lanes, the bound value takes its arguments as a rest.
    const simple = plist.length <= MAX_CLOSURE_ARITY && plist.every(p => typeof p === 'string')
    const args = simple ? plist.map((_, i) => names.classSuperArg(i)) : [['...', names.classSuperArg(0)]]
    hoists.push(['let', ['=', methodFn(cls, mname) + BIND,
      ['=>', ['()', self], ['=>', ['()', args.length === 0 ? null : args.length === 1 ? args[0] : [',', ...args]],
        ['()', methodFn(cls, mname), withReceiver(args.length === 0 ? null : args.length === 1 ? args[0] : [',', ...args], self)]]]]])
  }
  // The initializer: the base's first, then the field initializers, then the constructor body.
  const derived = base || nativeCollection || typed, target = typed ? names.genTemp('nt') : null
  const split = derived ? splitCtorSuper(ctorBody) : { args: null, body: ctorBody }
  const forwarded = ctorParams == null && derived ? passedOn(nativeCollection ? TAKES_ANY : base ? base.takes : BUILTIN_TAKES) : null
  const ctorList = forwarded ?? (ctorParams == null ? [] : extractParams(rewrite(ctorParams)))
  ctx.transform.classes.get(brand).takes = entry.takes = takesOf(ctorList)
  const initStmts = []
  // The statements before `super(…)` run first, in the scope of the rest.
  if (derived && split.pre) initStmts.push(...split.pre)
  if (derived) {
    // `super(a, b)` passes its arguments; a constructor without one, or none, forwards its own
    const given = split.args == null ? null : split.args.length === 0 || split.args[0] == null ? [] : Array.isArray(split.args[0]) && split.args[0][0] === ',' ? split.args[0].slice(1) : split.args
    const superArgs = given ?? ctorList.map(p => typeof p === 'string' ? p : Array.isArray(p) && p[0] === '...' ? p : Array.isArray(p) && p[0] === '=' && typeof p[1] === 'string' ? p[1] : null)
    if (superArgs.includes(null)) jzifyError('a derived class constructor with a destructured parameter must call super(…) itself')
    if (typed) {
      const make = base ? base.init : methodFn(cls, CLASS_T + 'view')
      if (!base) hoists.push(['let', ['=', make, typedMaker(typed, true)]])
      initStmts.push(['let', ['=', self, ['()', make, [',', target, ...superArgs]]]])
    } else initStmts.push(['()', base ? base.init : nativeCollection === 'Map' ? '__it_map_into' : '__it_set_into', [',', self, ...superArgs]])
  }
  // The field initializers run in the class's scope: where the constructor
  // binds a name one reads, in a function of their own.
  // (a class deriving this one as a value may have put a member of a field's name there, which the field replaces)
  const late = (fname) => !typed && inherits(cls) && heldMember(fname)
  const fieldInits = fields.filter(([fname, init]) => init != null || nativeCollection || typed || late(fname)).flatMap(([fname, init]) => [
    ...late(fname) && namesAccessor(fname) ? [fname + ACCESSOR_GET, fname + ACCESSOR_SET].map(slot => ['if', ['!==', ['.', self, slot], UNDEF], emptySlot(self, slot)]) : [],
    ['=', ['.', self, fname], init ?? UNDEF]])
  if (fieldInits.length && readsCtorBinding(ctorParams, ctorBody, fields.map(([, init]) => init))) {
    const fieldsFn = methodFn(cls, CLASS_T + 'fields')
    hoists.push(['let', ['=', fieldsFn, transform(['=>', ['()', self], ['{}', [';', ...rewrite(fieldInits)]]])]])
    initStmts.push(['()', fieldsFn, self])
  } else initStmts.push(...fieldInits)
  if (split.body != null) {
    let cb = typed ? returning(split.body, self) : split.body
    if (Array.isArray(cb) && cb[0] === '{}') cb = cb[1]
    if (Array.isArray(cb) && cb[0] === ';') initStmts.push(...cb.slice(1).filter(s => s != null))
    else if (cb != null) initStmts.push(cb)
  }
  if (typed) initStmts.push(['return', self])
  hoists.push(['let', ['=', entry.init, transform(['=>', ['()', ctorList.length ? [',', target ?? self, ...ctorList] : target ?? self], ['{}', [';', ...rewrite(initStmts)]]])]])
  // The factory: the instance with every field, initialized, returned. Its
  // parameters forward to the initializer. A default of the initializer's is
  // taken by the factory too, once, so an argument left out (`new Vector3()`)
  // arrives as the default's value, never as an undefined the initializer's
  // own default would replace in a kind that keeps it; a default reading the
  // receiver, a pattern and a rest parameter forward as given.
  const fparams = ctorList.map((p, i) => typeof p === 'string' || (Array.isArray(p) && p[0] === '...') ? p
    : Array.isArray(p) && p[0] === '=' && typeof p[1] === 'string' && !refsName(p[2], self, REFS_IN_EXPR) ? ['=', p[1], transform(p[2])] : names.classSuperArg(i))
  const fargs = fparams.map(p => Array.isArray(p) && p[0] === '=' ? p[1] : p)
  const props = [...allFields.map(f => [':', f, UNDEF]), [':', brand, UNDEF]]
  const lit = nativeCollection ? ['()', 'new.' + nativeCollection, null] : ['{}', props.length === 1 ? props[0] : [',', ...props]]
  const install = []
  if (nativeCollection) {
    const put = (slot, value) => install.push(['=', ['.', self, slot], value], hideMember(self, ['str', slot]))
    for (const [mname, fn] of entry.methods) put(mname, ['()', fn + BIND, self])
    for (const [prop, { fn, live }] of entry.shared) {
      if (!live) { put(prop, ['()', fn, self]); continue }
      const { state, get, set } = liveMember(['()', fn, self])
      install.push(state)
      put(prop + ACCESSOR_GET, transform(['=>', ['()', null], get]))
      put(prop + ACCESSOR_SET, transform(['=>', ['()', set[0]], set[1]]))
    }
    for (let e = entry; e; e = ctx.transform.classes.get(e.base)) if (e.nominal) put(e.nominal, [null, 1])
    if (readsConstructor()) put('constructor', cls)
  }
  const fbody = typed ? [['return', ['()', entry.init, fargs.length ? [',', [null, id], ...fargs] : [null, id]]]]
    : [['let', ['=', self, lit]], ...install, ['()', entry.init, [',', self, ...fargs]], ['return', self]]
  const factory = ['=>', ['()', commaList(fparams)], ['{}', [';', ...fbody]]]
  // (what stands behind the class's binding, an expression's being a name of its own)
  const placed = trailers ?? [], ref = trailers || name == null ? cls : names.classStatic()
  // A class of closures that derives this one makes its instance as the factory does, its members put on ahead of the
  // initializer; this one's are its layout's.
  if (!typed && inherits(cls)) {
    const hand = names.hand(), stmts = cloneNode(fbody)
    stmts.splice(-2, 0, ['()', hand, self])
    entry.make = methodFn(cls, MAKE); entry.all = methodFn(cls, ALL)
    hoists.push(['let', ['=', entry.make, ['=>', ['()', [',', hand, ...cloneNode(fparams)]], ['{}', [';', ...stmts]]]]],
      ['let', ['=', entry.all, ['=>', ['()', self], ['{}', [';']]]]])
    if (heldBases()) placed.push(...heldMakers(ref, entry.make, entry.all, fparams.length))
  }
  // An own static replaces what the base holds under its name, as a whole.
  const shadows = ownStatics(statics, entry.staticMembers, entry.staticAccessors)
  // The base, which a name the class does not hold reads through, the
  // accessor slots of the base an own static of the name hides, and the
  // class's own copy of each member of the base that reads its receiver.
  if (base?.chainStatics) {
    trailers.push(['=', ['.', cls, STATIC_BASE], heritage])
    ctx.linkDemand.staticBase = ctx.transform.classes.get(brand).linked = entry.linked = true
    for (const slot of shadows) trailers.push(['=', ['.', cls, slot], UNDEF])
    for (const [slot, m] of entry.staticMembers) if (m.fn) {
      trailers.push(['=', ['.', cls, slot], forwardTo(m.fn, cls, m.params, names.classSuperArg)])
      staticCopy(entry, slot, m)
    }
  }
  const member = (slot) => { const m = base?.staticMembers.get(slot); if (m?.fn) staticCopy(entry, slot, m); return m }
  const ownCode = (node) => base ? rewriteStaticSuper(node, heritage, member) : node
  for (const [sname, value, kind] of statics) {
    const accessor = kind === true && (sname.endsWith(ACCESSOR_GET) || sname.endsWith(ACCESSOR_SET))
    if (accessor) entry.staticAccessors.add(sname)
    if (kind === 'block') { trailers.push(...staticBlock(renameThis(ownCode(value), cls))); continue }
    // A member that reads its receiver is also a function of it, for each
    // class deriving this one to call with itself (its own copy, its `super`);
    // the class's own member binds the class.
    let fn = null
    if (kind && inherits(cls) && readsReceiver(value)) {
      fn = methodFn(cls, CLASS_T + 'static' + sname)
      const [mparams, mbody] = ownArguments(...cloneNode([value[2], value[3]]))
      const code = (node) => renameThis(ownCode(node), self)
      hoists.push(['let', ['=', fn, fnOf(kind === true ? undefined : kind, code(mparams), block(code(mbody)))]])
      entry.staticMembers.set(sname, { fn, params: mparams, owner: entry, method: true })
    } else entry.staticMembers.set(sname, { fn: null, owner: entry, method: !!kind })
    const rhs = kind ? methodValue(value[2] && ownCode(value[2]), ownCode(value[3]), kind === true ? undefined : kind, cls)
      : value == null ? UNDEF : transform(renameThis(ownCode(value), cls))
    if (!kind) trailers.push(...overAccessor(cls, sname, entry.staticMembers, entry.staticAccessors))
    trailers.push(['=', ['.', cls, sname], rhs])
  }
  // The static members the host reads and writes off an exported class, its
  // own and those it inherits (compile/emit/class-dispatch.js
  // synthesizeClassExports): a method, a field (a writable value), a getter
  // or a setter, each the class's property as the module reads it.
  for (const [slot, m] of entry.staticMembers) entry.statics.push(slot.endsWith(ACCESSOR_GET) || slot.endsWith(ACCESSOR_SET)
    ? [slot.slice(0, -ACCESSOR_GET.length), slot.endsWith(ACCESSOR_GET) ? 'get' : 'set'] : [slot, m.method ? 'method' : 'field'])
  const bound = () => {
    if (trailers) return factory
    hoists.push(['let', ['=', ref, factory]], ...placed)
    return ref
  }
  if (!readsConstructor()) return placed.length ? bound() : factory
  // `o.constructor` is the instance's class, a member every class overrides:
  // called, its factory (`new this.constructor(…)`); read, the class itself.
  // A class expression binds its factory for the member to name.
  const ctor = methodFn(cls, 'constructor')
  entry.methods.set('constructor', ctor)
  // the factory's parameters, defaults included: an argument left out
  // (`new this.constructor()`) arrives defaulted, as at `new C()`
  hoists.push(['let', ['=', ctor, ['=>', ['()', fparams.length ? [',', self, ...fparams] : self], ['()', ref, fargs.length === 0 ? null : fargs.length === 1 ? fargs[0] : [',', ...fargs]]]]])
  // a factory of more parameters than a closure carries is read as a function of their array
  const wide = fparams.length > MAX_CLOSURE_ARITY, value = wide ? ctor + CLASS_T + 'value' : ref
  if (wide) hoists.push(['let', ['=', value, ['=>', ['()', ['...', names.classSuperArg(0)]], ['()', ref, ['...', names.classSuperArg(0)]]]]])
  hoists.push(['let', ['=', ctor + BIND, ['=>', ['()', self], value]]])
  return bound()
}

function lowerClass(name, heritage, body, hoists, trailers) {
  let ctorParams = null, ctorBody = null
  const methods = [], fields = [], statics = [], dataGetters = new Set(), liveGetters = new Set()
  // A computed member name (`[expr]`) is evaluated once, where the class is
  // defined, in member order (ClassDefinitionEvaluation): a temp each, bound
  // after the heritage and before the static parts. The member then names it
  // `{ computed: temp }`. An accessor's name stays constant: the emitter
  // dispatches accessors by the names reads spell.
  const keyDecls = []
  const keyOf = (node) => {
    const key = constStringKey(node, constText)
    if (key != null || !Array.isArray(node) || node[0] !== '[]' || node.length !== 2) return key
    const t = names.genTemp('ck')
    keyDecls.push(['let', ['=', t, ['()', T + 'key', transform(node[1])]]])
    return { computed: t }
  }
  const items = classBodyItems(normalizeClassIdioms(body, typeof heritage === 'string' ? heritage : null), constText)
  // A store on the prototype that finds an accessor there, the class's own or one it inherits, runs its setter (or throws).
  for (const it of items) if (Array.isArray(it) && it[it.length - 1] === STORED) {
    const prop = constStringKey(it[1], constText)
    if (stmtList(body).some(m => isAccessor(m) && m[4] == null && constStringKey(m[1], constText) === prop) || heritage != null && [ACCESSOR_GET, ACCESSOR_SET].some(half => {
      const holds = declaresMember(heritage, prop + half, importedClass)
      return holds || holds === undefined && namesAccessor(prop)
    })) jzifyError(JC.storeOverAccessor)
  }
  // the static fields and blocks, which run once every method and accessor is there (ECMA-262 15.7.14)
  const late = []
  for (let ix = 0; ix < items.length; ix++) {
    const it = items[ix]
    if (typeof it === 'string') { fields.push([it, null]); continue }   // bare `x;`
    if (!Array.isArray(it)) continue
    // `static get x() {…}` / `static set x(v) {…}`
    if (it[0] === 'static' && Array.isArray(it[1]) && (it[1][0] === 'get' || it[1][0] === 'set')) {
      const acc = it[1]
      const key = constStringKey(acc[1], constText)
      if (key == null) jzifyError(JC.computedAccessor)
      recordAccessor(key, true)
      statics.push([accessorSlot(acc[0], key), ['function', null, acc[2], acc[3]], true])
      continue
    }
    if (it[0] === 'get' || it[0] === 'set') { methods.push(accessorMethod(it)); if (it[4] === PROTO_DATA || it[4] === PROTO_LIVE) dataGetters.add(methods[methods.length - 1][0]); if (it[4] === PROTO_LIVE) liveGetters.add(methods[methods.length - 1][0]); continue }
    // a bare field: `'x';`, `[k];`
    if (literalStringKey(it) != null || it[0] === '[]' && it.length === 2) { fields.push([keyOf(it), null]); continue }
    // A method `m() {}`, `async m() {}`, `*g() {}`, `async *g() {}`: the value
    // is a function node (memberFn); `this` is renamed like any method's.
    if (it[0] === ':' && memberFn(it[2])) {
      const key = keyOf(it[1])
      if (key == null) jzifyError(JC.computedMember)
      const fn = memberFn(it[2]), kind = memberKind(it[2], fn)
      if (key === 'constructor' && typeof it[1] === 'string') {
        if (kind) jzifyError('`constructor` cannot be a generator or async')
        const [cparams, cbody] = ownArguments(arrowParams(fn[2] ?? null), fn[3])
        ctorParams = cparams; ctorBody = cbody
      } else methods.push([key, fn[2], fn[3], kind])
      continue
    }
    if (it[0] === '=') {
      const lhs = it[1]
      if (Array.isArray(lhs) && lhs[0] === 'static') {
        const key = keyOf(lhs[1])
        if (key == null) jzifyError(JC.computedStaticField)
        late.push([key, it[2]])
        continue
      }
      const key = keyOf(lhs)
      if (key == null) jzifyError(JC.computedField)
      fields.push([key, it[2]])
      continue
    }
    // a bare static field: `static x;`, `static [k];`
    if (it[0] === 'static' && !(Array.isArray(it[1]) && (it[1][0] === ':' || it[1][0] === '{}'))) {
      const key = keyOf(it[1])
      if (key != null) {
        late.push([key, null])
        continue
      }
    }
    // `static m() {}` and its async/generator forms: [key, function node, kind]
    if (it[0] === 'static' && Array.isArray(it[1]) && it[1][0] === ':' && memberFn(it[1][2])) {
      const key = keyOf(it[1][1])
      if (key == null) jzifyError(JC.computedStaticMember)
      const fn = memberFn(it[1][2])
      statics.push([key, fn, memberKind(it[1][2], fn) ?? true])
      continue
    }
    if (it[0] === 'static' && Array.isArray(it[1]) && it[1][0] === '{}') {
      // static initialization block — runs in class-init order, `this` = class
      late.push([null, it[1], 'block'])
      continue
    }
    if (it[0] === 'static') jzifyError(JC.staticMember)
    jzifyError(`unsupported class member shape (jz recognizes fields, methods, and static fields/methods/blocks only): ${JSON.stringify(it).slice(0, 60)}`)
  }
  // A static property with a getter alone, where the program stores to its name.
  for (const prop of getterOnly(statics.map(([slot]) => slot)))
    if (written(prop) && !late.some(([slot]) => slot === prop)) statics.push([prop + ACCESSOR_SET, ['function', null, ...refusedStore(prop, `class ${name ?? ''}`)], true])
  statics.push(...late)
  // A field declared under an accessor's name is the instance's own property, which no accessor shows through.
  for (const [f] of fields) if (typeof f === 'string')
    for (let i = methods.length; i--;) if (methods[i][0] === f + ACCESSOR_GET || methods[i][0] === f + ACCESSOR_SET) methods.splice(i, 1)
  const superMethods = heritage == null ? new Set() : new Set([
    ...collectSuperMethodCalls(ctorBody),
    ...fields.flatMap(([, init]) => init == null ? [] : [...collectSuperMethodCalls(init)]),
    ...methods.flatMap(([, , mbody]) => [...collectSuperMethodCalls(mbody)])
  ])
  if (heritage != null) {
    const dummySuperVars = new Map([...superMethods].map((k, i) => [k, names.classSuper(i)]))
    const unsupportedSuperProp = node => node != null && hasSuperProp(rewriteSuperMethodCalls(node, dummySuperVars))
    if (
      unsupportedSuperProp(ctorBody) ||
      fields.some(([, init]) => unsupportedSuperProp(init)) ||
      methods.some(([, , mbody]) => unsupportedSuperProp(mbody))
    )
      jzifyError(JC.superProp)
  }
  const base = typeof heritage === 'string' ? resolveClass(heritage) : null
  if (base?.factory === NODE_BUFFER) jzifyError(JC.overBuffer)
  // A property the class's members leave a getter without a setter, where the
  // program stores into its name and no field of the instance holds it:
  // the store throws, as one to a getter-only property does in
  // strict code (a setter of its own that throws, which the store's dispatch
  // finds as any setter). A prototype's data property, folded to a getter
  // (foldPrototypeStores), is one an instance's store shadows with its own.
  const descriptors = new Map()   // property → 'data' | the accessor's halves
  for (const [mname] of methods) if (typeof mname === 'string') {
    const half = mname.endsWith(ACCESSOR_GET) ? 'get' : mname.endsWith(ACCESSOR_SET) ? 'set' : null
    const prop = half ? mname.slice(0, -ACCESSOR_GET.length) : mname, was = descriptors.get(prop)
    descriptors.set(prop, !half ? 'data' : { get: half === 'get' ? !dataGetters.has(mname) : was?.get ?? false, set: half === 'set' || (was?.set ?? false) })
  }
  for (const [prop, d] of descriptors) if (typeof d === 'object' && d.get && !d.set && written(prop) &&
      !fields.some(([f]) => f === prop) && !base?.fields?.includes(prop))
    methods.push([prop + ACCESSOR_SET, ...refusedStore(prop, `#<${name ?? 'Object'}>`)])
  const nativeCollection = base?.nativeCollection ??
    ((heritage === 'Map' || heritage === 'Set') && !shadowsBuiltin(heritage) ? heritage : null)
  // a member named at run time is no slot of a schema
  const computed = keyDecls.length > 0
  if (computed && nativeCollection) jzifyError(`a computed member name is not supported on a class extending ${nativeCollection}`)
  // statics, its own or its base's, are stored after the class's declaration
  const staticsPlaced = statics.length === 0 && !base?.chainStatics || trailers
  if (nativeCollection && hoists && staticsPlaced)
    return lowerStruct({ name, heritage, base, nativeCollection, ctorParams, ctorBody, methods, fields, statics, superMethods, dataGetters, liveGetters, hoists, trailers })
  // (a constructor that may return an Object makes instances no schema names: its factory tests the value)
  const returnsValue = mayReturnObject(ctorBody)
  const typed = base?.typed ?? (TYPED_CTORS.has(heritage) && !shadowsBuiltin(heritage) ? heritage : null)
  if (typed && structsOn && hoists && atModuleScope() && (trailers || name == null) && !computed && !returnsValue) {
    // (a class that is a value where it stands is bound to a name ahead of it, which its members make arrays by)
    const cls = name ?? names.classStatic(), placed = trailers ?? []
    const species = speciesMembers(cls, typed, base, methods, statics)
    for (const m of species) if (SPECIES.includes(m)) superMethods.add(m)
    const factory = lowerStruct({ name: cls, heritage, base, typed, species, ctorParams, ctorBody, methods, fields, statics, superMethods, dataGetters, liveGetters, hoists, trailers: placed })
    if (trailers) return factory
    hoists.push(['let', ['=', cls, factory]], ...placed)
    return cls
  }
  if (structsOn && hoists && atModuleScope() && (heritage == null || base && !base.nominal && !typed) && staticsPlaced && !computed && !returnsValue)
    return lowerStruct({ name, heritage, base, ctorParams, ctorBody, methods, fields, statics, superMethods, hoists, trailers })
  // The advisory names what kept the class from its schema lowering (`why`):
  // a class of closures reads and calls its members through the runtime.
  closureClasses.push(trailers ? name : null)
  if (structsOn) warn('class-generic', `class ${name ?? '(anonymous)'} is lowered to closures, not a schema: ${
    !atModuleScope() ? 'it is declared inside a function' : computed ? 'a member of it has a computed name' : returnsValue ? 'its constructor returns a value that may be an object' : heritage != null && !base ? typeof heritage === 'string' ? `its base \`${heritage}\` is not a class this module imports or declares` : 'its base is an expression' : 'its static members, or its base\'s, need a declaration, not an expression'}`, { fn: name ?? undefined }, here())
  if (base?.typed && (!base.bare || methods.some(([slot]) => typeof slot === 'string' && [propOf(slot), propOf(slot) + ACCESSOR_GET, propOf(slot) + ACCESSOR_SET].some(s => s !== slot && base.methods.has(s) && !methods.some(([m]) => m === s))))) jzifyError(JC.overTyped)
  // (an accessor of a schema class is no slot of the instance, which a value stored there would replace: the store runs it)
  if (heritage != null) for (const prop of new Set([...methods.map(([slot]) => dataGetters.has(slot) ? propOf(slot) : slot), ...fields.map(([slot]) => slot)]))
    if (typeof prop === 'string' && propOf(prop) === prop && !isPrivate(prop) && laidAccessor(heritage, prop, importedClass, resolveClass)) jzifyError(JC.overAccessor)
  return lowerClosures({ name, heritage, base, typed, ctorParams, ctorBody, methods, fields, statics, superMethods, dataGetters, liveGetters, descriptors, items, keyDecls, hoists, trailers })
}

// === a class of closures ===
//
// A class declared inside a function, one with a member named at run time, one over a base that is no class of the
// program's modules: its methods are closures over the instance and over what stands around the class, each a slot of
// the instance that enumeration leaves out.
//
//   class B extends A { z = 1; constructor(a) { super(a); this.y = a } m() { return super.m() + this.y } }
//   →
//   let B⟨all⟩ = (self) => { A⟨all⟩(self); let base = self.m; self.m = () => base.call(self) + self.y }
//   let B⟨make⟩ = (hand, a) => { let self = A⟨make⟩(hand, a); self.z = 1; self.y = a; return self }
//   let B = (a) => B⟨make⟩(B⟨all⟩, a)
//
// An instance is made where its chain of classes begins, and has the members of the class `new` names before any
// initializer or constructor of the chain runs (ECMA-262 10.2.2, 13.3.7.1: its prototype is that class's from the
// start): `hand` puts them on. A class that nothing derives is its own `make`, with its own `all`; one over a builtin
// (or a class of typed arrays, whose code runs none before) hands its members to what that makes. The two functions of a
// base are its declaration's, by name. Of a base
// that is a value (a parameter, a call's result) they are read off the class, once, where the deriving one is defined:
// where the program derives a class so, each class holds its two (`heldBases`).
//
// A member under the name of a field a base declares is not put on: the field, the instance's own, hides it.
function lowerClosures({ name, heritage, base, typed, ctorParams, ctorBody, methods, fields, statics, superMethods, dataGetters, liveGetters, descriptors, items, keyDecls, hoists, trailers }) {
  const cls = name || names.classStatic(), self = names.classSelf(), id = ctx.transform.classId = (ctx.transform.classId ?? 0) + 1
  const UNDEF = []                                  // the parser's node for `undefined`
  const memberRef = (obj, key) => typeof key === 'string' ? ['.', obj, key] : ['[]', obj, key.computed]
  const hide = (obj, key) => hideMember(obj, typeof key === 'string' ? ['str', key] : key.computed)
  const fnOf = (params, stmts) => ['=>', ['()', params], ['{}', [';', ...stmts]]]
  // A class its statement declares, which nothing assigns again: its functions stand beside it in its scope. Any other
  // is a value, and what it is made by stands with it in a function called where the class is defined.
  const declared = trailers != null && !reassigned(name)
  const derived = heritage != null, builtin = typeof heritage === 'string' && !classBindingScope(heritage)
  const whole = !derived ? false : builtin || base?.typed != null   // the base makes its object by a call of it
  const make = methodFn(cls, MAKE), all = methodFn(cls, ALL), hand = inherits(cls) ? names.hand() : null
  const ahead = [], after = []                      // the statements before the class's binding, and those after it
  const bind = (to, value) => { ahead.push(['let', ['=', to, value]]); return to }

  // The base's functions, then the names computed where the class is defined.
  let from = derived && !whole ? makersOf(heritage) : null, baseRef = heritage
  const held = derived && !whole && !from
  if (held) {
    if (!heldBases()) jzifyError(JC.baseHeld)
    baseRef = bind(names.classBase(), transform(heritage))
    // (a function that is no class of closures makes its object first and has the members put on it after)
    const to = names.genTemp('to'), args = names.genTemp('args'), made = names.genTemp('made')
    const plain = fnOf([',', to, ['...', args]], [['let', ['=', made, ['()', baseRef, ['...', args]]]], ['()', to, made], ['return', made]])
    from = { make: bind(names.genTemp('make'), transform(['??', ['?.', baseRef, MAKE], plain])), all: bind(names.genTemp('all'), transform(['?.', baseRef, ALL])) }
  }
  ahead.push(...keyDecls)

  // An own member replaces what the base has under its name, of whatever kind (the property is the nearest prototype's,
  // ECMA-262 10.1.8.1), and a declared field whatever stands there: the slots of the other kinds are emptied ahead of
  // it, the accessors a base that is a value may have (or, under a field, a class deriving this one as a value) where
  // they hold any. A value such a base may have stays, behind the class's getter: one with a setter alone is given a
  // getter that answers undefined, as the read does.
  if (derived && !whole) for (const prop of getterOnly(methods.map(([slot]) => slot), ACCESSOR_SET, ACCESSOR_GET))
    if (!isPrivate(prop) && declaresMember(heritage, prop, importedClass) === undefined) methods.push([prop + ACCESSOR_GET, null, ['return', UNDEF]])
  const own = new Set(methods.map(([slot]) => dataGetters.has(slot) && !liveGetters.has(slot) ? propOf(slot) : slot)), replaced = new Set()
  // (a getter alone has a setter that throws where the program stores to its name)
  const baseHolds = (slot) => {
    const holds = declaresMember(heritage, slot, importedClass)
    return holds === false && slot.endsWith(ACCESSOR_SET) && written(propOf(slot)) ? declaresMember(heritage, propOf(slot) + ACCESSOR_GET, importedClass) : holds
  }
  const emptied = (slot, field = false) => {
    if (typeof slot !== 'string' || isPrivate(slot) || !field && replaced.has(propOf(slot))) return []
    const prop = propOf(slot), late = field && hand != null && heldMember(prop)
    if (!field) replaced.add(prop)
    return [prop + ACCESSOR_GET, prop + ACCESSOR_SET, prop].flatMap(s => {
      if (field ? s === prop : own.has(s)) return []
      const holds = derived && !whole ? baseHolds(s) : null
      return holds ? [emptySlot(self, s)] : s !== prop && namesAccessor(prop) && (holds === undefined || late) ? [['if', ['!==', ['.', self, s], UNDEF], emptySlot(self, s)]] : []
    })
  }
  // Of a base that is a value the fields are asked at run time: they are stored once the members are there.
  const fieldOfBase = (slot) => derived && !whole && !held && typeof slot === 'string' && declaresField(heritage, propOf(slot), importedClass)
  // A prototype's data property (`C.prototype.k = 1`), which an instance reads until it stores its own (dataGetters):
  // the instance holds the value from the start. Where the value may come later than the instance (liveGetters), it is
  // read as it is by then, up to the instance's own store.
  const shared = [], lets = []
  for (let i = 0; i < methods.length; i++) {
    const [get, , body] = methods[i]
    if (!dataGetters.has(get)) continue
    const prop = propOf(get), value = stmtList(body)[0][1]
    if (!liveGetters.has(get)) { shared.push([prop, value]); methods.splice(i--, 1); descriptors.set(prop, 'data'); continue }
    const member = liveMember(value)
    lets.push(member.state)
    methods[i] = [get, null, member.get]
    methods.push([prop + ACCESSOR_SET, ...member.set])
  }
  for (const it of items)
    if (Array.isArray(it) && (it[0] === 'get' || it[0] === 'set'))
      (ctx.transform.literalAccessorNames ??= new Set()).add(constStringKey(it[1], constText))
  // An error keeps its message and its name in the instance (module/core/error-object.js), where a getter of a class
  // over one is what a read by a computed key and the error's text find: the instance takes what the getter gives,
  // once the constructor is done.
  const givesText = () => !derived ? [] : ['message', 'name'].flatMap((prop, slot) => methods.some(m => m[0] === prop + ACCESSOR_GET)
    ? [['()', '__error_text', [',', self, [null, slot], ['()', ['.', self, prop + ACCESSOR_GET], null]]]] : [])
  // `o.constructor` is the instance's class: the factory, bound for the slot to hold.
  const ctorMember = readsConstructor()

  // The statics a class deriving this one reads through it: the base's (a
  // class of the scope, of either lowering), those this class declares
  // replacing them by name (filled in as they lower, below).
  const baseStatics = base ?? (typeof heritage === 'string' ? staticsOf(heritage) : null)
  // (`unknown`: the base, or one behind it, is a value, whose statics are read as they are found)
  const dynamicBase = derived && typeof heritage !== 'string', unknown = derived && (baseStatics ? baseStatics.unknown === true : !builtin)
  const staticMembers = inheritedStatics(baseStatics), staticAccessors = new Set(baseStatics?.staticAccessors)
  if (unknown) for (const prop of getterOnly(statics.map(([slot]) => slot), ACCESSOR_SET, ACCESSOR_GET))
    if (!isPrivate(prop)) statics.unshift([prop + ACCESSOR_GET, ['function', null, null, ['return', UNDEF]], true])
  const shadows = ownStatics(statics, staticMembers, staticAccessors, unknown)
  const copies = [...staticMembers].filter(([, m]) => m.fn)
  // the base a name the class does not hold reads through: a class, or a value an expression or a binding holds
  const linked = derived && (dynamicBase || (baseStatics ? !!baseStatics.chainStatics : !builtin))
  // (Array and Date count their arguments: of one Number the first makes the length, the second the time)
  const passes = ctorParams != null || !derived ? null : baseStatics ? baseStatics.takes : linked || heritage === 'Array' || heritage === 'Date' ? TAKES_ANY : BUILTIN_TAKES
  const info = { staticMembers, staticAccessors, unknown, chainStatics: statics.length > 0 || storedOn(cls) || linked,
    takes: passes ?? takesOf(extractParams(ctorParams)) }
  // A class of the module's has an entry, and a hidden mark on its instances instead of a layout of its own; a class
  // deriving it leaves the mark there, on the same instance.
  let nominal = null
  if (atModuleScope() && (derived || declared)) {
    const brand = BRAND + id
    nominal = CLASS_T + 'instance' + id
    const entry = { brand, name: cls, module: ctx.module.currentPrefix, factory: cls,
      nominal, fields: [], methods: new Map(), base: base?.brand ?? null, ...hand && declared ? { make, all } : null, ...info }
    structClasses.set(cls, entry)
    ;(ctx.transform.classes ??= new Map()).set(brand, entry)
  } else if (declared) {
    const scope = classBindingScope(cls)
    if (scope) { let at = localStatics.get(scope); if (!at) localStatics.set(scope, at = new Map()); at.set(cls, info) }
  }

  // A field initializer and a method run in the class's scope, not the constructor's: where the constructor binds a
  // name one of them reads, they stand in a function of the class's scope.
  const inits = fields.map(([, init]) => init), code = methods.flatMap(([, mparams, mbody]) => [mparams, mbody])
  const ctorText = ctorBody, clash = (nodes) => readsCtorBinding(ctorParams, ctorText, nodes)
  let params = ctorParams ?? ['()', null]
  const stmts = []                                  // the make's statements: the instance, its fields, the constructor's body
  if (derived) {
    // What puts the members on an instance: its base's first, whose methods `super.m(…)` calls are read off it then.
    const put = [], supers = new Map(), inCtor = new Map()
    // (a message of the prototype's stands where the instance has none: the nearest class's, so ahead of the base's)
    for (const [k, value] of shared) if (k === 'message') put.push(['if', ['!', ['.', self, k]], ['=', ['.', self, k], value]])
    if (from) put.push(held ? ['if', from.all, ['()', from.all, self]] : ['()', from.all, self])
    let superIdx = 0
    for (const m of superMethods) {
      const v = names.classSuper(superIdx++)
      supers.set(m, v)
      put.push(['let', ['=', v, ['.', self, m]]])
      ;(ctx.transform.superReads ??= new Set()).add(m)
    }
    put.push(...lets)
    for (const [mname, mparams, mbody, kind] of methods) {
      if (typeof mname === 'string' && propOf(mname) !== mname) recordAccessor(propOf(mname), true)
      const value = methodValue(mparams, rewriteSuperMethodCalls(mbody, supers, self, true), kind, self)
      if (!fieldOfBase(mname)) put.push(...emptied(mname), ['=', memberRef(self, mname), value], hide(self, mname))
    }
    if (ctorMember) put.push(['=', ['.', self, 'constructor'], cls], hide(self, 'constructor'))
    for (const [k, value] of shared)
      if (k !== 'message' && !fieldOfBase(k)) put.push(...emptied(k), ['=', ['.', self, k], value], ...k === 'name' ? [] : [hide(self, k)])
    if (nominal) put.push(['=', ['.', self, nominal], [null, 1]], hide(self, nominal))
    // A leaf over a builtin puts them in place; any other class's stand in a function.
    const inline = whole && !hand && !clash([...inits, ...code])
    const asked = new Set([...collectSuperMethodCalls(ctorBody), ...inits.flatMap(init => init == null ? [] : [...collectSuperMethodCalls(init)])])
    for (const m of asked) {
      if (inline) { inCtor.set(m, supers.get(m)); continue }
      // the constructor and the fields find the base's method in a hidden slot of the instance (under a key of its own
      // where one class may stand twice in a chain: a function's, over the base it is given)
      const key = held ? { computed: bind(names.genTemp('sk'), ['()', 'Symbol', null]) } : CLASS_T + 'super' + id + CLASS_T + keyName(m)
      put.push(['=', memberRef(self, key), supers.get(m)], hide(self, key))
      inCtor.set(m, memberRef(self, key))
    }
    const split = splitCtorSuper(ctorBody)
    ctorBody = split.body
    // a constructor left out over `Array` makes the array of the arguments it is given, a rest's
    const counted = ctorParams == null && heritage === 'Array' && !base && !shadowsBuiltin('Array') ? names.classSuperArg(0) : null
    const defaultArgs = passes && passedOn(passes)
    const baseArgs = split.args ?? (defaultArgs ? defaultArgs.length < 2 ? [defaultArgs[0] ?? null] : [[',', ...defaultArgs]] : extractParams(ctorParams))
    // The statements before `super(…)` run first, in the scope of the rest.
    if (split.pre) {
      const pre = transform([';', ...split.pre])
      if (Array.isArray(pre) && pre[0] === ';') stmts.push(...pre.slice(1).filter(s => s != null))
      else if (pre != null) stmts.push(pre)
    }
    const only = ['[]', counted, [null, 0]], to = hand ?? all, args = baseArgs.map(transform)
    stmts.push(['let', ['=', self, counted ? ['?', ['&&', ['===', ['.', counted, 'length'], [null, 1]], ['===', ['typeof', only], [null, 'number']]], transform(['new', ['()', 'Array', only]]), counted]
      : from ? ['()', from.make, withReceiver(args.length > 1 ? [',', ...args] : args[0] ?? null, to)]
      : ['()', typed && !base ? typedMaker(typed, false) : heritage, ...args]]])
    if (inline) stmts.push(...put)
    else { bind(all, fnOf(self, put)); if (whole) stmts.push(['()', to, self]) }
    const stores = fields.flatMap(([fname, init]) => [...emptied(fname, true), ['=', memberRef(self, fname), init != null ? transform(renameThis(rewriteSuperMethodCalls(init, inCtor, self, true), self)) : UNDEF],
      ...isPrivate(fname) ? [hide(self, fname)] : []])
    if (!inline && clash(inits)) stmts.push(['()', bind(names.genTemp('cf'), fnOf(self, stores)), self])
    else stmts.push(...stores)
    ctorBody = rewriteSuperMethodCalls(ctorBody, inCtor, self, true)
    if (defaultArgs) params = ['()', defaultArgs.length === 0 ? null : defaultArgs.length === 1 ? defaultArgs[0] : [',', ...defaultArgs]]
  } else {
    // Object literal: every field, every method as its self-capturing arrow;
    // declaring all fields up front fixes the object shape. The field
    // initializers run in declaration order: inline, up to the first that reads
    // `this` or is named at run time, then assigned below. A field after a
    // computed one is no slot either: the instance's keys keep their order.
    let litProps = []
    const deferred = [], placed = new Set()
    const anyComputedField = fields.some(([f]) => typeof f !== 'string')
    let inline = true, named = true
    for (const [fname, init] of fields) {
      if (typeof fname !== 'string') named = false
      // (a class deriving this one as a value may have a member of the field's name: the field is stored over it)
      const over = named && hand != null && heldMember(fname)
      if (!named || over || init != null && usesThis(init)) inline = false
      if (inline) { litProps.push([':', fname, init == null ? UNDEF : transform(init)]); placed.add(fname) }
      else if (named) { litProps.push([':', fname, UNDEF]); if (init != null || over) deferred.push([fname, init]) }
      else deferred.push([fname, init])
    }
    // Those assigned without a declaration are declared `undefined` here (after a computed field, where the fields
    // are no slots, they are added as assigned). One under an accessor's name is a call of its setter, and no field.
    const made = anyComputedField ? [] : instanceFields(fields, ctorBody, methods).filter(f => typeof descriptors.get(f) !== 'object')
    if (made.length) litProps = made.flatMap(f => { const at = litProps.filter(p => p[1] === f); return at.length ? at : [[':', f, shared.find(([k]) => k === f)?.[1] ?? UNDEF]] })
    for (const [k, value] of shared) if (!litProps.some(p => p[1] === k)) litProps.push([':', k, value])
    // a method named at run time is a hidden property of the instance, as a derived class's methods are
    const installs = []
    for (const [mname, mparams, mbody, kind] of methods)
      if (placed.has(mname)) continue   // (the field of its name is the instance's own, which hides it)
      else if (typeof mname === 'string') litProps.push([':', mname, methodValue(mparams, mbody, kind, self)])
      else installs.push(['=', memberRef(self, mname), methodValue(mparams, mbody, kind, self)], hide(self, mname))
    if (ctorMember) litProps.push([':', 'constructor', cls])
    if (nominal) litProps.push([':', nominal, [null, 1]])
    // The instance holds its class's members as slots, which JS keeps on the
    // prototype: a brand gives the instance a layout of its own, whose members
    // enumeration hides (module/schema.js ctx.schema.hidden).
    if (methods.length || shared.length || ctorMember || nominal) {
      const brand = BRAND + id
      const slots = [...methods, ...shared].map(([mname]) => mname).filter(m => typeof m === 'string' && !made.includes(m) && !placed.has(m))
      ;(ctx.transform.classMembers ??= new Map()).set(brand, new Set([...slots, ...ctorMember ? ['constructor'] : [], ...nominal ? [nominal] : []]))
      litProps.push([':', brand, UNDEF])
    }
    const lit = ['{}', litProps.length === 0 ? null : litProps.length === 1 ? litProps[0] : [',', ...litProps]]
    // the instance, its methods named at run time, a deriving class's members, and the field initializers
    // that run after the literal, in declaration order, before the ctor
    const stand = [...lets, ['let', ['=', self, lit]], ...installs, ...hand ? [['()', hand, self]] : [],
      ...deferred.flatMap(([fname, init]) => [...emptied(fname, true), ['=', memberRef(self, fname), init == null ? UNDEF : transform(renameThis(init, self))]])]
    if (clash([...inits, ...code])) stmts.push(['let', ['=', self, ['()', bind(names.genTemp('cm'), fnOf(hand, [...stand, ['return', self]])), hand]]])
    else stmts.push(...stand)
    if (hand) bind(all, fnOf(self, []))
  }
  const ending = [...givesText(), ['return', self]], done = ending.length > 1 ? ['{}', [';', ...ending]] : ending[0]
  if (ctorBody != null) {
    // The body stands in the factory: each `return` of its own gives the instance, or the
    // Object it names, tested at run time.
    const isObject = (r) => ['||', ['&&', ['===', ['typeof', r], [null, 'object']], ['!==', r, [null, null]]], ['===', ['typeof', r], [null, 'function']]]
    const ends = (n) => {
      if (!Array.isArray(n) || FN_BOUNDARY_OPS.has(n[0])) return n
      if (n[0] !== 'return') return withLoc(n.map((c, i) => i ? ends(c) : c), n)
      const v = n[1]
      if (v == null || v === self || literal(v)) return withLoc(done.slice(), n)
      const r = names.genTemp('cr')
      return withLoc(['{}', [';', ['let', ['=', r, v]], ['if', isObject(r), ['return', r]], done]], n)
    }
    stmts.push(...bodyStmts(ends(renameThis(ctorBody, self))))
  }
  stmts.push(...ending)
  const list = arrowParams(params)
  if (hand) bind(make, fnOf(withReceiver(list[1], hand), stmts))
  const factory = hand ? forwardTo(make, all, params, names.classSuperArg) : ['=>', list, ['{}', [';', ...stmts]]]

  // Behind the class: its functions where a class may derive its value, its base and the
  // copies of the base's members that read their receiver, and its static parts
  if (hand && heldBases()) after.push(...heldMakers(cls, make, all, extractParams(params).length))
  const holder = { base: base?.brand, name: cls }
  if (linked) {
    after.push(['=', ['.', cls, STATIC_BASE], baseRef])
    ctx.linkDemand.staticBase = true
    for (const slot of shadows) after.push(['=', ['.', cls, slot], UNDEF])
    for (const [slot, m] of copies) {
      after.push(['=', ['.', cls, slot], forwardTo(m.fn, cls, m.params, names.classSuperArg)])
      staticCopy(holder, slot, m)
    }
  }
  const member = (slot) => { const m = baseStatics?.staticMembers.get(slot); if (m?.fn) staticCopy(holder, slot, m); return m }
  const ownCode = (node) => derived ? rewriteStaticSuper(node, baseRef, member) : node
  for (const [sname, value, kind] of statics) {
    if (kind === 'block') { after.push(...staticBlock(renameThis(ownCode(value), cls))); continue }
    const named = typeof sname === 'string'
    if (named && kind === true && (sname.endsWith(ACCESSOR_GET) || sname.endsWith(ACCESSOR_SET))) staticAccessors.add(sname)
    // A declared class's member that reads its receiver is also a function of
    // it, beside the class in its scope, as a schema class's is (a class
    // expression's, or a member named at run time, passes on its own alone).
    if (kind && named && declared && inherits(cls) && readsReceiver(value)) {
      const fn = methodFn(cls, CLASS_T + 'static' + sname)
      const [mparams, mbody] = ownArguments(...cloneNode([value[2], value[3]]))
      const code = (node) => renameThis(ownCode(node), self)
      bind(fn, receiverFn(self, kind === true ? undefined : kind, code(mparams), block(code(mbody))))
      staticMembers.set(sname, { fn, params: mparams, owner: info, method: true })
    } else if (named) staticMembers.set(sname, { fn: null, owner: info, method: !!kind })
    const rhs = kind ? methodValue(value[2] && ownCode(value[2]), ownCode(value[3]), kind === true ? undefined : kind, cls)
      : value == null ? UNDEF : transform(renameThis(ownCode(value), cls))
    if (!kind && named) after.push(...overAccessor(cls, sname, staticMembers, staticAccessors))
    after.push(['=', memberRef(cls, sname), rhs])
  }
  if (declared) { hoists.push(...ahead); trailers.push(...after); return factory }
  if (!ahead.length && !after.length && !ctorMember && !(name && items.some(it => spells(it, name)))) return factory
  return ['()', ['()', fnOf(null, [...ahead, ['let', ['=', cls, factory]], ...after, ['return', cls]])], null]
}

  /** The brand of a class lowered to a schema, by the name this module knows it by; null otherwise. */
  const classBrand = (name) => resolveClass(name)?.brand ?? null
  /** Whether the name denotes a class this module declares or imports. */
  const namesClass = (name) => declaredClass(name) || resolveClass(name) != null
  /** Whether the class the name denotes has the static accessor slot (`x__get` / `x__set`): by its declaration
   *  in this module, lowered yet or not, up to a base of another module; or as the class lowered under the name. */
  const classStaticAccessor = (name, slot) => declaresStatic(name, slot, importedClass) || resolveClass(name)?.staticAccessors.has(slot) === true
  /** The module's classes are its own: cleared at every jzify entry, with the
   *  module's imports for the classes of others; `structs` false keeps every class a closure. */
  let structsOn = true
  const resetClasses = (structs = true, imports = null) => { structClasses.clear(); protoReads = []; closureClasses = []; localClasses = new WeakMap(); localStatics = new WeakMap(); structsOn = structs; moduleImports = imports }
  return { closureClasses: () => closureClasses, receiving: (params, body, kind) => methodValue(params, body, kind), lowerClass, lowerObjectLiteralThis, lowerObjectLiteralAccessors, classBrand, namesClass, classStaticAccessor, prototypeOf, prototypeMember, prototypeReads, resetClasses }
}

// ── Prototype stores ─────────────────────────────────────────────────────────
// A getter standing for a prototype's data property carries this mark: an
// instance's store shadows it, where one to a declared getter alone throws.
const PROTO_DATA = CLASS_T + 'data'
// …and this one where an instance may be older than the store: it reads the value the prototype has by then.
const PROTO_LIVE = CLASS_T + 'live'
// `C.prototype.p = v` on a class `C` of the scope, in a static block of `C`
// (`this.prototype.p` there) or among the scope's statements, with
// `Object.assign(C.prototype, {…})` as its batch form, names a member of the
// class, as does `Object.defineProperty(C.prototype, 'p', {…})` with its
// descriptor written out, which may give an accessor. A function is a method.
// Any other value is a property every instance reads until it stores its own:
// a getter of the class. A literal stored once
// as the class is defined (in its static block, or in the statements right
// after its declaration) is the getter's result; any other value lives in a
// binding of the scope, assigned where the store stood. A name stored both as
// a function and as a value keeps its stores, as does one given an accessor and
// anything else, a function stored again once an instance may exist, and a
// class the scope reassigns or whose prototype it replaces whole.
export function foldPrototypeStores(stmts) {
  const declOf = (st) => !Array.isArray(st) ? null : st[0] === 'class' && typeof st[1] === 'string' ? st
    : st[0] === 'export' || st[0] === 'default' ? declOf(st[1]) : null
  const replaced = (name) => stmts.some(st => Array.isArray(st) && st[0] === '=' &&
    (st[1] === name || Array.isArray(st[1]) && st[1][0] === '.' && st[1][1] === name && st[1][2] === 'prototype'))
  const declared = new Set(stmts.map(declOf).filter(c => c && !replaced(c[1])).map(c => c[1]))
  if (!declared.size) return stmts

  const list = (n) => n == null ? [] : Array.isArray(n) && n[0] === ';' ? n.slice(1) : [n]
  const isBlock = (it) => Array.isArray(it) && it[0] === 'static' && Array.isArray(it[1]) && it[1][0] === '{}'
  const owner = (n, self) => !Array.isArray(n) || n[0] !== '.' || n[2] !== 'prototype' || typeof n[1] !== 'string' ? null
    : n[1] === 'this' ? self : declared.has(n[1]) ? n[1] : null
  // The members a statement stores on a prototype: { cls, props: [[name, value, accessor, stored], …] }, or null, `stored`
  // of a plain store. (One defined for `for…in` to list is left to the prototype itself.)
  const storesOf = (st, self) => {
    if (!Array.isArray(st)) return null
    if (st[0] === '=' && Array.isArray(st[1]) && st[1][0] === '.' && typeof st[1][2] === 'string') {
      const cls = owner(st[1][1], self)
      return cls ? { cls, props: [[st[1][2], lent(st[2]), null, true]] } : null
    }
    if (st[0] !== '()' || !Array.isArray(st[1]) || st[1][0] !== '.' || st[1][1] !== 'Object') return null
    const defined = definitions(st), of = defined && owner(defined.to, self)
    if (of) return defined.members.every(m => m.listed === false)
      ? { cls: of, props: defined.members.filter(m => m.key !== 'constructor' || m.value !== of).map(m => [m.key, m.accessor ? null : lent(m.value), m.accessor]) } : null
    const args = Array.isArray(st[2]) && st[2][0] === ',' ? st[2].slice(1) : [st[2]]
    if (st[1][2] === 'freeze' && args.length === 1 && owner(args[0], self)) return { cls: owner(args[0], self), props: [] }   // (as `Object.freeze` of anything does)
    if (st[1][2] !== 'assign') return null
    const cls = args.length === 2 ? owner(args[0], self) : null
    if (!cls || !Array.isArray(args[1]) || args[1][0] !== '{}') return null
    const props = objectLiteralEntries(args[1].slice(1)).map(p => typeof p === 'string' ? [p, p, null, true]
      : Array.isArray(p) && p[0] === ':' && typeof p[1] === 'string' ? [p[1], p[2], null, true] : null)
    return props.length && !props.includes(null) ? { cls, props } : null
  }

  const isFn = (v) => { const fn = Array.isArray(v) && v[0] === 'async' ? v[1] : v; return Array.isArray(fn) && (fn[0] === 'function' || fn[0] === 'function*') && !fn[1] }
  // A method of a class's prototype stored on one (`B.prototype.n = A.prototype.m`) is a method that calls it with its receiver.
  const lent = (v) => {
    const cls = Array.isArray(v) && v[0] === '.' ? owner(v[1], null) : null
    const m = cls && list(stmts.map(declOf).find(c => c?.[1] === cls)[3]).find(it => Array.isArray(it) && it[0] === ':' && it[1] === v[2] && isFn(it[2]))?.[2]
    if (!m) return v
    const [, , params, body] = m[0] === 'async' ? m[1] : m, plist = extractParams(params)
    // (its parameters by name up to a default or a rest, which make its length, the rest as given: forwardTo)
    const split = usesArguments(params) || usesArguments(body) ? 0 : plist.findIndex((p, i) => i >= MAX_CLOSURE_ARITY || Array.isArray(p) && (p[0] === '=' || p[0] === '...'))
    const args = plist.slice(0, split < 0 ? plist.length : split).map((_, i) => CLASS_T + 'a' + i)
    if (split >= 0) args.push(['...', CLASS_T + 'a'])
    return ['function', null, args.length > 1 ? [',', ...args] : args[0] ?? null, ['return', ['()', ['.', v, 'call'], args.length ? [',', 'this', ...args] : 'this']]]
  }

  // A minifier's statement is a sequence: where a part of one stores on a prototype, each part is a statement of its own.
  stmts = stmts.flatMap(st => Array.isArray(st) && st[0] === ',' && st.some((p, i) => i > 0 && storesOf(p, null)) ? st.slice(1) : [st])

  const isLiteral = (v) => Array.isArray(v) && (v[0] === 'bool' || v[0] == null && v.length === 2)

  // Every store of a name, in order; `early` where no instance precedes it: from the class's declaration on, only
  // declarations, constants and other such stores.
  const stores = new Map()   // class → name → [{ value, accessor, plain, early }]
  const note = (cls, name, value, accessor, plain, early) => {
    let byName = stores.get(cls)
    if (!byName) stores.set(cls, byName = new Map())
    let l = byName.get(name)
    if (!l) byName.set(name, l = [])
    l.push({ value, accessor, plain, early })
  }
  let any = false
  const noteAll = (st, self, early) => {
    const f = storesOf(st, self)
    if (f) { any = true; for (const [n, v, accessor, plain] of f.props) note(f.cls, n, v, accessor, plain, early.has(f.cls)) }
    return f
  }
  const plain = (v) => isLiteral(v) || Array.isArray(v) && (v[0] === 'function' || v[0] === '=>')
  const inert = (st) => !Array.isArray(st) || st[0] == null || st[0] === 'function' || (st[0] === 'export' || st[0] === 'default') && inert(st[1]) ||
    (st[0] === 'let' || st[0] === 'const' || st[0] === 'var') && st.every((d, i) => i === 0 || typeof d === 'string' || d[0] === '=' && typeof d[1] === 'string' && plain(d[2]))
  const fresh = new Set()   // the classes no instance can be of yet
  for (const st of stmts) {
    const c = declOf(st)
    if (c) {
      const made = list(c[3]).some(it => Array.isArray(it) && (it[0] === 'static' || it[0] === '=' && Array.isArray(it[1]) && it[1][0] === 'static'))
      if (made) fresh.clear()   // (its static parts run as it is declared)
      fresh.add(c[1])
      for (const it of list(c[3])) if (isBlock(it)) for (const s of list(it[1][1])) noteAll(s, declared.has(c[1]) ? c[1] : null, fresh)
    } else if (!noteAll(st, null, fresh) && !inert(st)) fresh.clear()
  }
  if (!any) return stmts

  const anon = (v) => v[0] === 'async' ? ['async', anon(v[1])] : [v[0], null, v[2], v[3]]
  const kindOf = (l) => l.some(s => s.accessor) ? (l.length === 1 ? 'accessor' : null) : l.every(s => isFn(s.value)) ? (l.length === 1 || l.every(s => s.early) ? 'method' : null) : l.some(s => isFn(s.value)) ? null
    : l.length === 1 && l[0].early && isLiteral(l[0].value) ? 'literal' : 'binding'
  const kind = (cls, name) => { const l = stores.get(cls)?.get(name); return l ? kindOf(l) : null }
  const binding = (cls, name) => cls + CLASS_T + 'proto' + CLASS_T + name

  // A statement with its folded stores taken out: a binding's assignment stays where the store stood.
  const folded = (st, self) => {
    const f = storesOf(st, self)
    if (!f) return [st]
    const out = [], left = []
    for (const p of f.props) {
      const k = kind(f.cls, p[0])
      if (k === 'binding') out.push(['=', binding(f.cls, p[0]), p[1]])
      else if (k == null) left.push(p)
    }
    if (left.length && (left.length === f.props.length || left.some(p => p[2]))) return [st]
    if (left.length) out.push(['()', ['.', 'Object', 'assign'], [',', ['.', f.cls, 'prototype'],
      ['{}', left.length === 1 ? [':', left[0][0], left[0][1]] : [',', ...left.map(p => [':', p[0], p[1]])]]]])
    return out
  }
  const bindings = []
  const withMembers = (c) => {
    const items = []
    for (const it of list(c[3])) {
      if (!isBlock(it)) { items.push(it); continue }
      const rest = list(it[1][1]).flatMap(s => folded(s, declared.has(c[1]) ? c[1] : null))
      if (rest.length) items.push(['static', ['{}', rest.length === 1 ? rest[0] : [';', ...rest]]])
    }
    // (each stands in place of what the class's text gave its name: classBodyItems)
    for (const [name, l] of stores.get(c[1]) ?? []) {
      const k = kindOf(l), mark = l[0].plain ? [STORED] : []   // (a later store finds what the first left)
      if (k === 'accessor') items.push(...l[0].accessor)
      else if (k === 'method') items.push([':', name, anon(l[l.length - 1].value), ...mark])
      else if (k === 'literal') items.push(['get', name, null, ['return', l[0].value], PROTO_DATA, ...mark])
      else if (k === 'binding') {
        bindings.push(binding(c[1], name))
        items.push(['get', name, null, ['return', binding(c[1], name)], l.every(s => s.early) ? PROTO_DATA : PROTO_LIVE, ...mark])
      }
    }
    return ['class', c[1], c[2], items.length === 0 ? null : items.length === 1 ? items[0] : [';', ...items]]
  }
  const redecl = (st, c) => st[0] === 'class' ? c : [st[0], redecl(st[1], c)]
  const out = stmts.flatMap(st => { const c = declOf(st); return c ? [redecl(st, withMembers(c))] : folded(st, null) })
  return bindings.length ? [['let', ...bindings], ...out] : out
}
