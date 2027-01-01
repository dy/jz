/**
 * jzify — Transform JS AST into jz-compatible form.
 *
 * Crockford-aligned: eliminates bad parts, enforces good practices.
 * Runs before prepare() as an AST→AST pass.
 *
 * @module jzify
 */

import { JZIFY_CLASS_ERRORS as JC } from '../src/op-policy.js'
import { createAsyncLowering, assignCensus, splitDirectAsync } from './async.js'
import { STD_GLOBALS, STD_NODE_MODULES, STD_SOURCES } from '../src/std/index.js'
import { TYPED_CTORS, TYPED_BYTES } from '../src/std/typed.js'
import { createNames } from './names.js'
import { foldStaticExportHelpers, foldStaticBundlerHelpers, canonicalizeObjectIdioms } from './bundler.js'
import { linkCommonJS } from './link-cjs.js'
import { runOnce } from '../src/prepare/run-once.js'
import { createSwitchLowering, normalizeCaseBody } from './switch.js'
import { createOpenModel } from './open-model.js'
import { openBuiltins } from './open-builtins.js'
import { dropAttributes } from './attributes.js'
import { createClassLowering, foldPrototypeStores, classBodyItems, constStringKey, literalStringKey } from './classes.js'
import { bindReceivers, definitions, foldConstructors, linksPrototypes, namedPrototypes } from './es5.js'
import { classBinding, hoistVars, prependDecls, readsValue } from './hoist-vars.js'
import { settleVars } from './settle-vars.js'
import { sequences } from '../src/prepare/sequences.js'
import { renameThis, receiverless, usesThis } from '../src/prepare/rename.js'
import { createArgumentsLowering } from './arguments.js'
import { HELD, MAKER, ASKED, UNTOLD, createTransform, bindGenerators } from './transform.js'
import { createGeneratorLowering, closesOnReturn, FN_BOUNDARY_OPS } from './generators.js'
import { isResourceDecl } from './using.js'
import { ACCESSOR_GET, ACCESSOR_SET, alwaysLeaves, bodyAt, collectParamNames, extractParams, isPrivate, literalString, MUTATE_OPS, paramsAt, REFS_IN_EXPR, refsName, rewriteChildren, some, withLoc } from '../src/ast.js'
import { ctx, err } from '../src/ctx.js'
import { NS_CTORS, hostGlobalName } from '../src/prepare/state.js'
import { HOST_GLOBALS } from '../src/autoload.js'
import { wellKnownSymbol } from '../src/well-known.js'

const names = createNames()
const SHADOW_SENSITIVE = new Set([
  'Array', 'Map', 'Set', 'SharedArrayBuffer', 'URLSearchParams', 'Promise', 'queueMicrotask', 'process',
  'Function', 'Iterator', 'Symbol', 'URL', 'RegExp', 'Object',
])
// The scope a node opens, and the visit that reads the scopes of a node's text off it (`scopeBuilder`).
let builtinScopes = new WeakMap(), readScopes = null
let activeBuiltinScope = null
// Every declared name: the shadow test filters by SHADOW_SENSITIVE, the
// class lowering also resolves the nearest lexical declaration scope.
// (counting, the scopes that declare each name: declarationCounts)
let declTally = null
const addBuiltinName = (scope, name) => {
  if (typeof name !== 'string') return
  if (declTally && !scope.names.has(name)) declTally.set(name, (declTally.get(name) ?? 0) + 1)
  scope.names.add(name)
}
// A variable or parameter binds a value; a class, function or import names itself.
const addPatternNames = (scope, pattern) => {
  const bound = collectParamNames([pattern])
  for (const name of bound) { addBuiltinName(scope, name); scope.values.add(name) }
}
// A declarator whose value is a class or function literal names it, as a
// declaration does (`const g = function* () {}`; a `var` is hoisted apart
// from its value by then).
const addDeclarator = (scope, d) => {
  if (!Array.isArray(d) || d[0] !== '=') return addPatternNames(scope, d)
  const name = nameOf(d[1])
  if (name === null) return addPatternNames(scope, d[1])
  addBuiltinName(scope, name)
  scope.values.add(name)
  if (!Array.isArray(d[2])) return
  const lit = d[2][0] === 'async' && Array.isArray(d[2][1]) ? d[2][1][0] : d[2][0]
  if (lit === 'class' || lit === 'function' || lit === 'function*' || lit === '=>') scope.values.delete(name)
  const init = d[2]
  scope.inits.set(name, init)
  if (callableNonCtor(init)) scope.nonCtors.add(name)
  else if (init[0] === '{}') {
    // an object literal's members that are such functions (`{ m() {}, f: () => 1 }`)
    const keys = new Set()
    for (const p of init[1]?.[0] === ',' ? init[1].slice(1) : [init[1]])
      if (Array.isArray(p) && p[0] === ':' && typeof p[1] === 'string' && callableNonCtor(p[2])) keys.add(p[1])
    if (keys.size) scope.nonCtorMembers.set(name, keys)
  }
  else if (init[0] === 'class') { scope.classes.add(name); addClassMembers(scope, name, init[3]); addMembers(scope, name, init) }
}
// The name a binding's scope holds it under: its own, or, of one a machine keeps in a field of its frame (generators.js
// `frames`), the field's (`frame.name`).
const nameOf = (n) => typeof n === 'string' ? n : Array.isArray(n) && n[0] === '.' && n.length === 3 && frames.has(n[1]) ? n[1] + '.' + n[2] : null
const isField = (name) => name.includes('.')
// The text a constant of the scopes open there holds, which a member's computed key names (`[KEY]() {}`); null of any other name.
const constText = (name, scope = activeBuiltinScope) => {
  for (let s = scope; s; s = s.parent) if (s.names.has(name)) return literalStringKey(s.consts.get(name))
  return null
}
// A class's methods and arrow fields: its own members (`static`) and its
// instances' (inherited ones are not followed).
// A key any other member of the same name holds stays unknown, and an instance
// is the class's own only where its constructor returns no other object.
const addClassMembers = (scope, name, body) => {
  const own = new Set(), proto = new Set(), other = new Set()
  let instance = true
  for (const m of classBodyItems(body, (key) => constText(key, scope))) {
    if (!Array.isArray(m)) continue
    const stat = m[0] === 'static', e = stat ? m[1] : m
    if (!Array.isArray(e)) continue
    const fieldStatic = e[0] === '=' && Array.isArray(e[1]) && e[1][0] === 'static'
    const key = e[0] === ':' ? e[1] : e[0] === '=' ? (fieldStatic ? e[1][1] : e[1]) : e[0] === 'get' || e[0] === 'set' ? e[1] : null
    if (key === 'constructor' && e[0] === ':' && Array.isArray(e[2]) && returnsValue(e[2][3])) instance = false
    if (typeof key !== 'string' || key === 'constructor') continue
    if (e[0] !== 'get' && e[0] !== 'set' && callableNonCtor(e[2])) (stat || fieldStatic ? own : proto).add(key)
    else other.add(key)
  }
  for (const k of other) { own.delete(k); proto.delete(k) }
  if (own.size) scope.nonCtorMembers.set(name, own)
  if (proto.size && instance) scope.protoNonCtors.set(name, proto)
}
// What a class declares: its statics and its instance's members, an accessor's as the slots it lowers to (`x__get`,
// `x__set`), the instance's fields, and the name its heritage spells: code above a class in the text names what it
// declares as code below it does.
const addMembers = (scope, name, [, , base, body]) => {
  const own = new Set(), fields = new Set(), members = new Set(), textOf = (key) => constText(key, scope)
  for (const m of classBodyItems(body, textOf)) {
    if (m == null) continue
    const fixed = Array.isArray(m) && (m[0] === 'static' ? m[1] : m[0] === '=' && Array.isArray(m[1]) && m[1][0] === 'static' ? m[1][1] : null)
    const e = fixed || m, kind = Array.isArray(e) ? e[0] : null
    const slot = kind === 'get' || kind === 'set' || kind === ':', key = constStringKey(slot || kind === '=' ? e[1] : e, textOf)
    if (key !== null) (fixed ? own : slot ? members : fields).add(kind === 'get' ? key + ACCESSOR_GET : kind === 'set' ? key + ACCESSOR_SET : key)
  }
  scope.declared.set(name, { own, fields, members, base })
}
// What the class `name` denotes says to `own`, read off its declaration (in the scope `s`), or where that is undefined the class it
// derives (one of another module's, as it was lowered there, to `imported`); null where the chain of declarations ends
// (at a class of the language's, or at none), undefined where it leaves them.
const askClass = (name, own, imported, from = activeBuiltinScope, depth = 0) => {
  if (name == null) return null
  if (typeof name !== 'string' || census.names.has(name) || depth > 64) return undefined
  for (let s = from; s; s = s.parent) if (s.names.has(name)) {
    const c = s.declared.get(name), held = s.consts.get(name)
    if (c) { const said = own(c, s, name); return said !== undefined ? said : askClass(c.base, own, imported, s, depth + 1) }
    if (held !== undefined) return held === name ? undefined : askClass(held, own, imported, s, depth + 1)
    return s.parent ? undefined : imported(name)
  }
  return null
}
// Whether it holds the static slot: its own, or its base's where it declares no static of the property.
const declaresStatic = (name, slot, imported) => {
  const prop = slot.slice(0, -ACCESSOR_GET.length)
  return askClass(name, c => c.own.has(slot) || ([prop, prop + ACCESSOR_GET, prop + ACCESSOR_SET].some(p => c.own.has(p)) ? false : undefined),
    n => imported(n)?.staticAccessors.has(slot)) === true
}
// Whether it or a class it derives declares the field.
const declaresField = (name, field, imported) => askClass(name, c => c.fields.has(field) || undefined, n => imported(n)?.declared?.has(field)) === true
// Whether an instance of it holds the member's slot, its own or the nearest base's that has one of the name;
// undefined where the declarations do not say.
const declaresMember = (name, slot, imported) => {
  const prop = slot.endsWith(ACCESSOR_GET) || slot.endsWith(ACCESSOR_SET) ? slot.slice(0, -ACCESSOR_GET.length) : slot
  return askClass(name, c => c.members.has(slot) || (c.fields.has(prop) || [prop, prop + ACCESSOR_GET, prop + ACCESSOR_SET].some(p => c.members.has(p)) ? false : undefined),
    n => { const entry = imported(n); return entry == null || entry.nominal && !entry.nativeCollection ? undefined : entry.methods.has(slot) })
}
// Whether an instance of it may be answered for `prop` by an accessor of a class laid out as a schema, a function of the
// class's and no slot of the instance's: one its module's level declares, or, of a class the declarations do not say,
// any written at such a level. `entryOf`: the class of a name as it was lowered (one of closures has slots).
const laidAccessor = (name, prop, imported, entryOf) => {
  const halves = [prop + ACCESSOR_GET, prop + ACCESSOR_SET], slots = (e) => e?.nominal != null && !e.nativeCollection
  const said = askClass(name, (c, s, n) => !s.parent && halves.some(p => c.members.has(p)) && !slots(entryOf(n)) || undefined,
    n => { const e = imported(n); return e == null || slots(e) ? undefined : halves.some(p => e.methods.has(p)) })
  return said === undefined ? defines.placed.has(prop) : said === true
}
// A function body's `return` of a value, nested functions aside.
const returnsValue = (n) => {
  if (!Array.isArray(n) || FN_BOUNDARY_OPS.has(n[0])) return false
  if (n[0] === 'return' && n[1] != null) return true
  for (let i = 1; i < n.length; i++) if (returnsValue(n[i])) return true
  return false
}
// A function that is no constructor (ECMA-262 10.2.4 MakeConstructor runs for
// function declarations, expressions and classes alone): an arrow, a method
// (an object literal's or a class's shorthand, parsed with no name), an async
// function or a generator of any form. `new` of one throws a TypeError.
const callableNonCtor = (n) => {
  while (Array.isArray(n) && n[0] === '()' && n.length === 2) n = n[1]
  return Array.isArray(n) && (n[0] === '=>' || n[0] === 'async' || n[0] === 'function*' || n[0] === 'function' && n[1] === null)
}
const addImportBindings = (scope, node, std = false) => {
  if (typeof node === 'string') { addBuiltinName(scope, node); scope.imports.add(node); if (std) scope.std.set(node, node); return }
  if (!Array.isArray(node)) return
  if (node[0] === 'as') { addBuiltinName(scope, node[2]); scope.imports.add(node[2]); if (std) scope.std.set(node[2], node[1]); return }
  if (node[0] === 'import' || node[0] === 'from') { addImportBindings(scope, node[1], node[0] === 'from' && Array.isArray(node[2]) && STD_SOURCES[node[2][1]] !== undefined); return }
  if (node[0] === '{}' || node[0] === ',')
    for (let i = 1; i < node.length; i++) addImportBindings(scope, node[i], std)
}
// The export of a standard module the name is an import of, else null.
const stdExport = (name) => { for (let s = activeBuiltinScope; s; s = s.parent) if (s.names.has(name)) return s.std.get(name) ?? null; return null }
const scopeHasBuiltin = (scope, name) => {
  for (let s = scope; s; s = s.parent) if (s.names.has(name)) return true
  return false
}
const shadowsJzifyBuiltin = name => SHADOW_SENSITIVE.has(name) && scopeHasBuiltin(activeBuiltinScope, name)
const classBindingScope = (name, from = activeBuiltinScope) => { for (let s = from; s; s = s.parent) if (s.names.has(name)) return s; return null }
const atModuleScope = () => activeBuiltinScope != null && activeBuiltinScope.parent == null
// The name a const holds the value of (`const B = A`), where nothing assigns the
// const's name: what `A` denotes there, `B` denotes (unless a nearer scope binds an `A` of its own).
const aliasOf = (name) => {
  if (census.names.has(name)) return null
  for (let s = activeBuiltinScope; s; s = s.parent) if (s.names.has(name)) {
    const value = s.consts.get(name)
    return typeof value === 'string' && value !== name && classBindingScope(value) === classBindingScope(value, s) ? value : null
  }
  return null
}
// The nearest declaration of `name` from the active scope is a class.
const declaredClass = (name) => {
  for (let s = activeBuiltinScope; s; s = s.parent) if (s.names.has(name)) return s.classes.has(name)
  return false
}
// `new` of a callee that is no constructor: a function literal of such a form,
// a name whose nearest declaration binds one, or an object literal's member of
// one, where nothing in the module assigns the name or writes the member.
// A binding's value (`const M = o.m`, `let B = A.bind(null)`, `const c = new
// C()`), which nothing reassigns, resolves from that declaration's scope
// (`from`); a bound function is a constructor only of a constructor
// (ECMA-262 10.4.1.3 BoundFunctionCreate).
const declaredNonCtor = (callee, from = activeBuiltinScope, depth = 0) => {
  while (Array.isArray(callee) && callee[0] === '()' && callee.length === 2) callee = callee[1]
  if (callableNonCtor(callee)) return true
  if (depth > 8 || !Array.isArray(callee) && typeof callee !== 'string') return false
  if (callee[0] === '()') return Array.isArray(callee[1]) && callee[1][0] === '.' && callee[1][2] === 'bind' && declaredNonCtor(callee[1][1], from, depth + 1)
  const own = nameOf(callee), member = own === null && Array.isArray(callee) && callee[0] === '.' && typeof callee[1] === 'string' && typeof callee[2] === 'string'
  const name = member ? callee[1] : own
  if (typeof name !== 'string' || census.names.has(name) || member && census.props.has(callee[2])) return false
  for (let s = from; s; s = s.parent) if (s.names.has(name)) {
    const value = s.inits.get(name)
    if (!member) return s.nonCtors.has(name) || value !== undefined && declaredNonCtor(value, s, depth + 1)
    if (s.nonCtorMembers.get(name)?.has(callee[2])) return true
    // an instance of a class whose constructor returns no other object
    const made = Array.isArray(value) && value[0] === 'new' ? (Array.isArray(value[1]) && value[1][0] === '()' ? value[1][1] : value[1]) : null
    if (typeof made !== 'string' || census.names.has(made)) return false
    for (let c = s; c; c = c.parent) if (c.names.has(made)) return c.protoNonCtors.get(made)?.has(callee[2]) === true
    return false
  }
  return false
}
// The nearest declaration of `name` binds an ordinary function (a declaration,
// a `function` expression), which nothing in the module reassigns: `new` of
// one calls it, so jz models none of its instances.
const functionOf = (name) => {
  if (census.names.has(name)) return null
  for (let s = activeBuiltinScope; s; s = s.parent) if (s.names.has(name)) {
    if (s.fns.has(name)) return s.fns.get(name)
    const value = s.inits.get(name)
    return Array.isArray(value) && value[0] === 'function' && value[1] !== null ? value : null
  }
  return null
}
const declaredFunction = (name) => functionOf(name) !== null
// `new` of it makes an instance a call does not: it reads `this`, or some way through it returns nothing.
const makes = (f) => usesThis(f[2]) || usesThis(f[3]) || !alwaysLeaves(f[3])
const makesInstance = (name) => { const f = functionOf(name); return f !== null && makes(f) }
// Whether some name `new` stands before is given such a function by a variable (`var F = function () { return this }`).
const constructsHeld = (ast) => {
  const made = new Set(), given = new Set()
  const walk = (n) => {
    if (!Array.isArray(n) || n[0] == null || n[0] === 'str') return
    if (n[0] === 'new') { const c = Array.isArray(n[1]) && n[1][0] === '()' ? n[1][1] : n[1]; if (typeof c === 'string') made.add(c) }
    else if (n[0] === '=' && typeof n[1] === 'string' && Array.isArray(n[2]) && n[2][0] === 'function' && n[2][1] !== null && makes(n[2])) given.add(n[1])
    for (let i = 1; i < n.length; i++) walk(n[i])
  }
  walk(ast)
  for (const name of made) if (given.has(name)) return true
  return false
}
// The nearest declaration of `name` binds a value (`var OBJECT = Object`, a
// parameter, a frame's field no literal is declared to): its spelling names no constructor.
const declaredValue = (name) => {
  for (let s = activeBuiltinScope; s; s = s.parent) if (s.names.has(name)) return s.values.has(name) && !s.classes.has(name)
  return isField(name)
}
// Whether `n`, read in scope `from`, is a value the program makes: a class, a
// function, an import, a builtin the target resolves (`Function`, `Map`), a
// const holding one, or one chosen among them (`const K = cond ? A : B`). A
// parameter, a variable or a host global may hold the host's.
const programCallable = (n, from = activeBuiltinScope, depth = 0) => {
  while (Array.isArray(n) && n[0] === '()' && n.length === 2) n = n[1]
  if (depth > 8) return false
  const name = nameOf(n)
  if (name !== null) {
    for (let s = from; s; s = s.parent) if (s.names.has(name)) {
      if (!s.values.has(name) || s.classes.has(name)) return true
      return s.consts.has(name) && programCallable(s.consts.get(name), s, depth + 1)
    }
    return !isField(name) && !hostGlobalName(name) && !HOST_GLOBALS.has(name)
  }
  if (!Array.isArray(n)) return false
  if (n[0] === '?' || n[0] === '?:') return programCallable(n[2], from, depth + 1) && programCallable(n[3], from, depth + 1)
  if (n[0] === '||' || n[0] === '??' || n[0] === '&&') return programCallable(n[1], from, depth + 1) && programCallable(n[2], from, depth + 1)
  const lit = n[0] === 'async' && Array.isArray(n[1]) ? n[1][0] : n[0]
  return lit === '=>' || lit === 'function' || lit === 'function*' || lit === 'class'
}
// A node's builtin scope is entered around its own rewrite and left after
// it: a pair, not a wrapper taking a closure, so a walk allocates nothing
// per node (the self-compile makes a closure record for each). A node a lowering
// wrote anew (a method's body over its receiver, a field's value) opens the scopes
// its text reads, where it stands.
const enterBuiltinScope = (node) => {
  const prior = activeBuiltinScope
  let own = builtinScopes.get(node)
  if (own === undefined && prior !== null && Array.isArray(node) && opensScope(node)) { readScopes(node, prior); own = builtinScopes.get(node) }
  if (own) activeBuiltinScope = own
  return prior
}
const leaveBuiltinScope = (prior) => { activeBuiltinScope = prior }
// Named function expressions own an immutable self binding. Declarations and
// parameters in nearer scopes shadow it, including inside nested closures.
const functionNameWrite = name => {
  for (let s = activeBuiltinScope; s; s = s.parent)
    if (s.names.has(name)) return s.self === name ? !!activeBuiltinScope.strict : undefined
}

// Whether a node opens a scope of its own. (A list of one statement is that statement: its block has read what it declares.)
const opensScope = (n) => {
  const op = n[0]
  return bodyAt(n) > 0 || op === ';' && n.length > 2 || op === '{}' || op === 'class' || op === 'catch' || op === 'switch' || (op === 'for' || op === 'for await') && headDecl(n) !== null
}
// The declaration a loop's head makes its own (`for (const x of xs)`), or null.
const headDecl = (n) => {
  const head = n[1], decl = !Array.isArray(head) ? null : head[0] === ';' || head[0] === 'of' || head[0] === 'in' ? head[1] : head
  return Array.isArray(decl) && (decl[0] === 'let' || decl[0] === 'const') ? decl : null
}

// Build the lexical scope chain before rewriting. A program-wide name census
// made a parameter in one function suppress unrelated builtin lowering in
// every other function. The builder scopes nodes into `map`: a function's node
// has the scope of its parameters, its body the one inside. A node read before
// keeps the scope it was read in, but for a machine's copies, read `anew`.
const scopeBuilder = (map, anew = false) => {
  const childScope = parent => ({ parent, names: new Set(), values: new Set(), classes: new Set(), named: new Set(), imports: new Set(), fns: new Map(), consts: new Map(), inits: new Map(), nonCtors: new Set(), nonCtorMembers: new Map(), protoNonCtors: new Map(), declared: new Map(), std: new Map(), strict: parent?.strict ?? false, machine: parent?.machine ?? false, self: null })
  const functionDecls = new WeakSet(), suspending = new WeakSet()
  // (`named`: the classes lowered as declarations, whose functions stand beside them; what a machine's states share is
  // spelled by its frame)
  const nameClass = (scope, name) => { if (!scope.machine) scope.named.add(name) }
  const strictBody = body => {
    if (Array.isArray(body) && body[0] === '{}') body = body[1]
    const list = Array.isArray(body) && body[0] === ';' ? body.slice(1) : [body]
    for (const n of list) {
      if (!Array.isArray(n) || n[0] != null || typeof n[1] !== 'string') break
      if (n[1] === 'use strict') return true
    }
    return false
  }
  const declarations = (node, scope) => {
    const list = Array.isArray(node) && node[0] === ';' ? node.slice(1) : [node]
    for (let stmt of list) {
      if (!Array.isArray(stmt)) continue
      if (stmt[0] === 'export') stmt = stmt[1]
      // `export default class C {}` / `function f() {}` declares its name as well
      if (Array.isArray(stmt) && stmt[0] === 'default') stmt = stmt[1]
      if (!Array.isArray(stmt)) continue
      const op = stmt[0]
      if (op === 'let' || op === 'const' || op === 'var' || op === 'using' || op === 'await using') {
        const bound = classBinding(stmt)
        if (bound !== null) nameClass(scope, bound[1])
        for (let i = 1; i < stmt.length; i++) {
          const d = stmt[i]
          addDeclarator(scope, d)   // (a class expression's binding names a class too: `const C = class {}`)
          // a const's value, which `programCallable` reads
          if (op === 'const' && Array.isArray(d) && d[0] === '=' && nameOf(d[1]) !== null) scope.consts.set(nameOf(d[1]), d[2])
        }
      } else if ((op === 'function' || op === 'function*' || op === 'class') && typeof stmt[1] === 'string') {
        addBuiltinName(scope, stmt[1])
        if (op === 'class') { scope.classes.add(stmt[1]); nameClass(scope, stmt[1]); addClassMembers(scope, stmt[1], stmt[3]); addMembers(scope, stmt[1], stmt) }
        if (op === 'function*') scope.nonCtors.add(stmt[1])
        if (op === 'function') scope.fns.set(stmt[1], stmt)
        functionDecls.add(stmt)
      } else if (op === 'async' && Array.isArray(stmt[1]) &&
          (stmt[1][0] === 'function' || stmt[1][0] === 'function*')) {
        addBuiltinName(scope, stmt[1][1])
        scope.nonCtors.add(stmt[1][1])
        functionDecls.add(stmt[1])
      } else if (op === 'import' || op === 'from' ||
          op === ',' && Array.isArray(stmt[1]) && stmt[1][0] === 'import') addImportBindings(scope, stmt)
    }
  }
  const vars = (node, scope) => {
    if (!Array.isArray(node)) return
    const op = node[0]
    if (bodyAt(node) > 0) return
    if (op === 'var') {
      for (let i = 1; i < node.length; i++) {
        const d = node[i]
        addPatternNames(scope, Array.isArray(d) && d[0] === '=' ? d[1] : d)
      }
    }
    for (let i = 1; i < node.length; i++) vars(node[i], scope)
  }
  const unread = (node) => Array.isArray(node) && (anew || !map.has(node))
  const visit = (node, scope, reuseSequence = false) => { if (unread(node)) read(node, scope, reuseSequence) }
  const read = (node, scope, reuseSequence) => {
    let here = scope
    const op = node[0], at = paramsAt(op)
    if (at > 0) {
      const name = op === 'function' || op === 'function*' ? node[1] : null, params = node[at], body = node[at + 1]
      let outer = scope
      if (name && !functionDecls.has(node)) {
        outer = childScope(scope)
        outer.self = name
        addBuiltinName(outer, name)
      }
      const fn = childScope(outer)
      fn.strict ||= strictBody(body)
      fn.machine = op === 'function*' || suspending.has(node)
      for (const param of extractParams(params)) addPatternNames(fn, param)
      const local = childScope(fn)
      declarations(body, local)
      vars(body, local)
      map.set(node, fn)
      visit(params, fn, true)
      if (unread(body)) { map.set(body, local); read(body, local, true) }
      return
    }
    // a static block is a function of no parameters to the `var`s in it
    if (bodyAt(node) > 0) {
      here = childScope(scope)
      vars(node[1], here)
      map.set(node, here)
      visit(node[1], here, true)
      return
    }
    if (op === ';') {
      if (!reuseSequence) here = childScope(scope)
      declarations(node, here)
      map.set(node, here)
      for (let i = 1; i < node.length; i++) visit(node[i], here)
      return
    }
    // braces scope what they declare: a block's names, an object's none
    if (op === '{}') {
      if (!reuseSequence) here = childScope(scope)
      declarations(node[1], here)
      map.set(node, here)
      for (let i = 1; i < node.length; i++) visit(node[i], here, true)
      return
    }
    if (op === 'async' && Array.isArray(node[1])) suspending.add(node[1])
    if (op === 'class') {
      here = childScope(scope)
      here.strict = true
      // (a class's own name is bound in its body, an expression's nowhere else)
      if (typeof node[1] === 'string') { addBuiltinName(here, node[1]); here.named.add(node[1]); addMembers(here, node[1], node) }
    }
    if (op === 'catch') {
      here = childScope(scope)
      addPatternNames(here, node[1])
      declarations(node[2], here)
      map.set(node, here)
      visit(node[2], here, true)
      return
    }
    if (op === 'for' || op === 'for await') {
      const decl = headDecl(node)
      if (decl !== null) {
        here = childScope(scope)
        declarations(decl, here)
      }
    } else if (op === 'switch') {
      here = childScope(scope)
      for (let i = 2; i < node.length; i++) {
        const c = node[i]
        if (Array.isArray(c)) declarations(c[0] === 'case' ? c[2] : c[1], here)
      }
    }
    if (here !== scope) map.set(node, here)
    for (let i = 1; i < node.length; i++) visit(node[i], here)
  }
  return { childScope, strictBody, declarations, vars, visit, read }
}
/** How many scopes of the module declare each name. */
const declarationCounts = (root) => { declTally = new Map(); try { scopesOf(root); return declTally } finally { declTally = null } }
const buildBuiltinScopes = (root) => { const { map, visit } = scopesOf(root); readScopes = visit; return map }
const scopesOf = root => {
  const map = new WeakMap(), { childScope, strictBody, declarations, vars, visit, read } = scopeBuilder(map)
  const program = childScope(null)
  program.strict = strictBody(root)
  declarations(root, program)
  vars(root, program)
  if (Array.isArray(root)) { map.set(root, program); read(root, program, true) }
  return { map, visit }
}
// A generator or async body lowers to a machine whose states share one scope:
// resolveLocals (jzify/generators.js) hoists each binding of its blocks there,
// spelled apart. Its states lower in that scope, a child of the function's
// own with every binding the machine hoists, the nodes the machine copied
// scoped under it (`copies`; a body not yet spelled apart declares its names
// as written, and scopes nothing).
const enterMachineScope = (body, stmts, copies = true) => {
  const { childScope, declarations, vars, visit } = scopeBuilder(builtinScopes, true)
  const machine = childScope(Array.isArray(body) && builtinScopes.get(body) || activeBuiltinScope)
  // every binding outside the body's nested functions: a list's or a block's
  // declarations, a declaration standing alone (a for head's), a catch's
  const hoist = (n) => {
    if (!Array.isArray(n)) return
    const op = n[0]
    if (paramsAt(op) > 0 || op === 'class') return
    if (op === ';') declarations(n, machine)
    else if (op === '{}') declarations(n[1], machine)
    else if (op === 'let' || op === 'const' || op === 'using' || op === 'await using') declarations(n, machine)
    else if (op === 'catch') addPatternNames(machine, n[1])
    for (let i = 1; i < n.length; i++) hoist(n[i])
  }
  const list = [';', ...stmts]
  hoist(list)
  vars(list, machine)
  if (copies) for (const st of stmts) visit(st, machine)
  const prior = activeBuiltinScope
  activeBuiltinScope = machine
  return prior
}
const { lowerArguments, transformPattern, bindTransform } = createArgumentsLowering(names)

let closureClasses, receiving, lowerClass, lowerObjectLiteralThis, lowerObjectLiteralAccessors, classBrand, namesClass, classStaticAccessor, prototypeOf, prototypeMember, prototypeReads, resetClasses, transformSwitch
let transform, transformScope, transformStatement, transformParams

;({ transform, transformScope, transformStatement, transformParams } = createTransform({
  names,
  lowerArguments,
  transformPattern,
  normalizeCaseBody,
  transformSwitch: (...a) => transformSwitch(...a),
  lowerClass: () => lowerClass,
  classBrand: (name) => classBrand(name),
  classStaticAccessor: (name, slot) => classStaticAccessor(name, slot),
  namesClass: (name) => namesClass(name),
  receiving: (params, body, kind) => receiving(params, body, kind),
  isClass: declaredClass,
  nameOf,
  prototypeOf: (name) => prototypeOf(name),
  prototypeMember: (cls, member, call) => prototypeMember(cls, member, call),
  ordinaryFunction: (name) => declaredFunction(name),
  makesInstance,
  outside: (msg) => outside(msg),
  hostTicks: () => ticks.on,
  builtinRoot: (n) => { while (Array.isArray(n) && (n[0] === '.' || n[0] === '?.' || n[0] === '()' && n.length === 2)) n = n[1]; return typeof n === 'string' && n !== 'this' && !scopeHasBuiltin(activeBuiltinScope, n) },
  isValue: declaredValue,
  programCallable: (name) => programCallable(name),
  nonConstructor: (callee) => declaredNonCtor(callee),
  assigned: (name) => census.names.has(name),
  lowerObjectLiteralThis: () => lowerObjectLiteralThis,
  lowerObjectLiteralAccessors: () => lowerObjectLiteralAccessors,
  shadowsBuiltin: shadowsJzifyBuiltin,
  stdExport,
  isBound: (name) => scopeHasBuiltin(activeBuiltinScope, name),
  enterBuiltinScope, leaveBuiltinScope,
}))
bindTransform(transform)
const openModel = createOpenModel({ genTemp: (t) => names.genTemp(t), enterScope: enterBuiltinScope, leaveScope: leaveBuiltinScope, isBound: (name) => scopeHasBuiltin(activeBuiltinScope, name) })

;({ closureClasses, receiving, lowerClass, lowerObjectLiteralThis, lowerObjectLiteralAccessors, classBrand, namesClass, classStaticAccessor, prototypeOf, prototypeMember, prototypeReads, resetClasses } = createClassLowering({ transform, transformStatement, names, JC, constText, atModuleScope, aliasOf, lowerArguments, shadowsBuiltin: shadowsJzifyBuiltin, classBindingScope, readsConstructor: () => ctorUse.on, inherits: (name) => inherits(name), heldBases: () => heritage.held, heldMember: (name) => heldMember(name), storedOn: (name) => census.receivers.has(name), written: (prop) => census.stored.has(prop), declaresStatic, declaresField, declaresMember, laidAccessor, namesAccessor: (name) => namesAccessor(name), declaredClass, reassigned: (name) => census.names.has(name) }))
const generatorNames = new Set()
// the ones whose return() runs code (closesOnReturn): loops over them close
const generatorCloses = new Set()
// A call of `name` calls the module's generator declaration: no nearer scope
// binds the name, and nothing in the module assigns it another value.
const isGenerator = (name) => generatorNames.has(name) && !classBindingScope(name)?.parent && !census.names.has(name)
// The module async functions an await calls with its machine, by name: the
// name of the body that takes it (jzify/async.js splitDirectAsync).
let directAsync = new Map()
const direct = (name) => directAsync.get(name) ?? null
// Program mints iterator objects (generators anywhere, hand-rolled `next()`
// members, `[Symbol.iterator]` methods) — gates the for-of protocol fork so
// programs without iterator producers compile byte-identically.
// Iterator producers gate the protocol lowerings (a for-of that probes for a
// provider, decorated iterators). `program` spans the compile's whole graph
// (`witness`): a module iterates what another one mints. `std` marks the
// compiler's own `jz:` modules, whose member calls the iterator rewrite leaves.
const iterProto = { on: false, helpers: false, program: false, programHelpers: false, std: false }
// Whether the program reads a `constructor` member (`new this.constructor(…)`,
// `a.constructor === C`): its classes then carry the member (classes.js).
const ctorUse = { on: false, program: false }
// The classes the program derives (`class B extends A`, in any module), by
// the name the heritage spells: their statics that read the receiver are
// functions of it, each derived class calling them with itself (classes.js).
// A heritage naming anything but a class its scope declares (an import, a
// variable, an expression) may be any class; one bound nowhere is the
// language's (`Error`, `Map`) or a standard module's. `held`: some class is
// derived by a value (no import, which names a class of its module): the
// functions a deriving class calls are then read off each class. `members`: the
// names the members of the deriving classes have, null among them for one the
// text does not tell.
const heritage = { names: new Set(), any: false, held: false, members: new Set() }, programHeritage = { names: new Set(), any: false, held: false, members: new Set() }
const inherits = (name) => heritage.any || heritage.names.has(name)
/** Whether a class deriving one as a value may have a member of the name, which stands on the instance ahead of the fields. */
const heldMember = (name) => heritage.held && !isPrivate(name) && (heritage.members.has(null) || heritage.members.has(name))
// What gives a property an accessor while the program runs (src/std/objects.js): a descriptor's field
// (`get` or `set` of a literal) beside a name of `Object.defineProperty`, in any of its modules. `placed`: the names of
// the accessors written in no function, which a class laid out as a schema may answer by.
const defines = { named: false, fields: false, accessors: new Set(), placed: new Set() }
const DEFINES = new Set(['defineProperty', 'defineProperties']), DESCRIPTOR = new Set(['get', 'set', 'enumerable', 'configurable'])
const accessorField = (name) => name === 'get' || name === 'set'
// An object literal whose fields are an accessor descriptor's (ECMA-262 6.2.6), one of them `get` or `set`.
const describes = (node) => {
  const items = Array.isArray(node[1]) && node[1][0] === ',' ? node[1].slice(1) : [node[1]]
  const keys = items.map(p => typeof p === 'string' ? p : Array.isArray(p) && p[0] === ':' ? p[1] : null)
  return keys.some(accessorField) && items.every((p, i) => DESCRIPTOR.has(keys[i]) || Array.isArray(p) && p[0] === '...')
}
// What the closed model of classes settles before the program runs, and may refuse (jzify.reopens)
const PROTOTYPES = new Set(['prototype', '__proto__', 'setPrototypeOf', 'getPrototypeOf', 'isPrototypeOf', 'create', 'construct', 'constructor'])
let namesPrototypes = false, namesClasses = false
// Whether a call `x.nextTick(…)` may be Node's: some module of the program names `process`, which `x` then may hold
const ticks = { called: false, on: false }
// A refusal of what the closed model settles: the open one takes the program (src/compiler.js)
const outside = (msg) => { if (iterProto.std) return; namesPrototypes = true; err('jzify: ' + msg) }
const noText = () => null
const listOf = (n) => Array.isArray(n) && (n[0] === ';' || n[0] === ',') ? n.slice(1) : [n]
const witnessDefines = (node) => {
  const op = node[0], member = op === '.' || op === '?.'
  if (op === 'class') namesClasses = true
  if (op === 'class' || op === 'new.target' || op === 'instanceof' || op === 'function' && node[1] || op === 'get' || op === 'set' || member && PROTOTYPES.has(node[2]) || op === ':' && PROTOTYPES.has(node[1])) namesPrototypes = true
  if (member && DEFINES.has(node[2]) || op === ':' && DEFINES.has(node[1]) || (op === '{}' || op === ',') && node.some((n, i) => i > 0 && DEFINES.has(n))) defines.named = true
  if (op === 'get' || op === 'set') defines.accessors.add(constStringKey(node[1], noText))
  // (a class has a scope of its own)
  if ((op === 'class' || op === '{}') && !activeBuiltinScope?.parent?.parent) for (const it of listOf(op === 'class' ? node[3] : node[1]))
    if (Array.isArray(it) && (it[0] === 'get' || it[0] === 'set')) defines.placed.add(constStringKey(it[1], noText))
  if (op === '()' && !activeBuiltinScope?.parent) for (const { key, accessor } of definitions(node)?.members ?? []) if (accessor) defines.placed.add(key)
  if (member && node[2] === 'nextTick') ticks.called = true
  if (op === '{}' && describes(node) || op === '=' && Array.isArray(node[1]) && node[1][0] === '.' && accessorField(node[1][2])) defines.fields = true
}
// The names of the members of a class that derives another (`heritage.members`): those of its body, and those a statement
// gives a prototype.
const isPrototype = (n) => Array.isArray(n) && n[0] === '.' && n[2] === 'prototype'
const witnessMembers = (node) => {
  const op = node[0], to = op === '=' ? node[1] : null, add = (key) => heritage.members.add(constStringKey(key, noText))
  if (op === 'class' && node[2] != null) { for (const it of listOf(node[3])) if (Array.isArray(it) && (it[0] === ':' || it[0] === 'get' || it[0] === 'set')) add(it[1]) }
  else if (Array.isArray(to) && to.length === 3 && isPrototype(to[1])) add(to[0] === '.' ? to[2] : ['[]', to[2]])
  else if (linksPrototypes(node) || op === '=' && (isPrototype(to) || isPrototype(node[2])) ||
    op === '()' && Array.isArray(node[1]) && givesMembers(node[1]) && listOf(node[2]).some(isPrototype)) heritage.members.add(null)
}
const genErr = (msg) => err('jzify: ' + msg)
// What the module assigns and the program writes by key (async.js
// assignCensus): a suspension's hoisting reads what another activation may
// change first. The program's keys come from every module the witness reads.
let census = { names: new Map(), props: new Set(), receivers: new Set(), stored: new Set() }, programProps = new Set(), programStored = new Set(), witnessed = new WeakSet()
const { lowerAsync, lowerAsyncGen, hoistSuspensions, hoistExpr, enterBody, leaveBody } = createAsyncLowering({ genTemp: (t) => names.genTemp(t), err: genErr, censusOf: () => census })
const { lowerGenerator, desugarForOfGenerator, desugarForOfProtocol, unwindChain, fuseTerminal, fusedLoop, bindTo, isTerminal, frames } = createGeneratorLowering({ transform, transformStatement, transformParams, err: genErr, isGenerator, direct, generatorCloses, genTemp: (t) => names.genTemp(t), iterProto, lowerArguments, hoistSuspensions, hoistExpr, enterBody, leaveBody, enterMachineScope, leaveBuiltinScope })
bindGenerators({ lowerGenerator, desugarForOfGenerator, desugarForOfProtocol, lowerAsync, lowerAsyncGen, isGenerator, iterProto, unwindChain, fuseTerminal, fusedLoop, bindTo, isTerminal })
transformSwitch = createSwitchLowering(transform, transformStatement, names)


const symbolProp = n => Array.isArray(n) && n[0] === '.' && n[1] === 'Symbol' && wellKnownSymbol(n[2])
// Iterator-helper method names (ES2025) — a CALL of one of these on any
// receiver, in a program that mints iterators, gates decorated generator
// objects (__it_mk). Fusable chains still fuse; this covers value positions.
const ITER_HELPER_NAMES = new Set(['map', 'filter', 'take', 'drop', 'flatMap',
  'toArray', 'reduce', 'forEach', 'some', 'every', 'find'])
// Entry walk, two jobs in one pass:
// 1. Canonicalize well-known-symbol shapes to reserved literal props. A
//    fixed-shape object has no symbol slots, so `[Symbol.iterator]` becomes
//    the '@@iterator' prop in BOTH key position (computed member/method) and
//    access position (`x[Symbol.iterator]`).
// 2. Detect iterator producers for the protocol-fork gate, and helper-method
//    use / `instanceof Iterator` for the decorated-iterator gate.
function canonSymbols(node, bindings = false) {
  if (!Array.isArray(node)) return node
  const prior = enterBuiltinScope(node)
  try {
    const [op] = node
    if (op === 'function*') iterProto.on = true
    // (a member `next` alone makes no iterable: `for (x of { next() {} })` throws, and a lexer's or a random source's is its own)
    if (op === ':' && node[1] === '@@iterator' &&
        Array.isArray(node[2]) && (node[2][0] === '=>' || node[2][0] === 'function' || node[2][0] === 'function*'))
      iterProto.on = true
    if (op === '()' && Array.isArray(node[1]) && node[1][0] === '.' && ITER_HELPER_NAMES.has(node[1][2]))
      iterProto.helpers = true
    if (op === 'instanceof' && node[2] === 'Iterator' && !shadowsJzifyBuiltin('Iterator')) iterProto.helpers = true
    if ((op === '.' || op === '?.') && node[2] === 'constructor') ctorUse.on = true
    witnessDefines(node)
    // (a constructor's prototype linked to its base's, es5.js: in a machine both are values of its frame)
    if (linksPrototypes(node)) { heritage.any = true; heritage.held ||= activeBuiltinScope?.machine === true }
    if (op === 'class' && node[2] != null) {
      const base = node[2], at = typeof base === 'string' ? classBindingScope(base) : null
      if (typeof base === 'string' && (at === null || at.classes.has(base))) heritage.names.add(base)
      else heritage.any = true
      if (typeof base !== 'string' || at !== null && !at.named.has(base) && !at.imports.has(base)) heritage.any = heritage.held = true
    }
    // a well-known symbol is a reserved prop with no slot to assign: the
    // polyfill `Symbol.dispose ||= Symbol('dispose')` is a no-op statement
    if (!shadowsJzifyBuiltin('Symbol') && (op === '||=' || op === '??=' || op === '=') &&
        symbolProp(node[1])) { node.splice(0, node.length, null); return node }
    // Computed data, method and accessor keys share the same symbol name.
    if (!shadowsJzifyBuiltin('Symbol') && (op === ':' || op === 'get' || op === 'set') && Array.isArray(node[1]) && node[1][0] === '[]' && node[1].length === 2) {
      const prop = symbolProp(node[1][1])
      if (prop) { node[1] = prop; if (prop === '@@iterator') iterProto.on = true }
    }
    // access: ['[]', obj, Symbol.X] → ['.', obj, '@@X']
    if (!shadowsJzifyBuiltin('Symbol') && op === '[]' && node.length === 3) {
      const prop = symbolProp(node[2])
      if (prop) { node[0] = '.'; node[2] = prop; if (prop === '@@iterator') iterProto.on = true }
    }
    // membership: ['in', Symbol.X, obj] → ['in', '@@X', obj]
    if (!shadowsJzifyBuiltin('Symbol') && op === 'in' && node.length === 3) {
      const prop = symbolProp(node[1])
      if (prop) node[1] = [, prop]
    }
    if (op === 'typeof' && symbolProp(node[1])) return node   // (a feature test: no key)
    // Anywhere else the symbol is a value, the prop's name (prepare): a key only the run knows may be it.
    if (symbolProp(node) === '@@iterator' && !shadowsJzifyBuiltin('Symbol')) iterProto.on = true
    for (let i = 1; i < node.length; i++) canonSymbols(node[i], bindings)
    witnessMembers(node)
    // Do this before lowerings copy function bodies: the source scope census
    // owns immutable self bindings, including those in async/generator bodies.
    if (bindings && MUTATE_OPS.has(op) && typeof node[1] === 'string') {
      const strict = functionNameWrite(node[1])
      if (strict !== undefined) {
        const temp = names.genTemp('self'), value = node.slice()
        value[1] = temp
        const reject = ['throw', ['new', ['()', 'TypeError', [null, 'Assignment to an immutable function name']]]]
        let result = ['return', value]
        if (strict) {
          const logical = op === '&&=' || op === '||=' || op === '??='
          result = logical
            ? ['return', [op.slice(0, -1), temp, ['()', ['=>', null, ['{}', [';', value, reject]]], null]]]
            : [';', value, reject]
        }
        node.splice(0, node.length, '()', ['=>', null, ['{}', [';',
          ['let', ['=', temp, node[1]]], result,
        ]]], null)
      }
    }
    return node
  } finally { leaveBuiltinScope(prior) }
}

// A typed-array constructor named as a value (`{ Float32Array }`, an argument,
// `=== Float32Array`) is the function `jz:typed` makes of it. `new`,
// `instanceof`, a class's heritage and a static member name the constructor
// itself, where the compiler resolves it; `Float32Array.BYTES_PER_ELEMENT` is its number.
// `Float32Array.of(...items)` (ECMA-262 23.2.2.2) is `Float32Array.from([...items])`:
// both evaluate the items in order, then convert each into its element, so `of`
// is no name of its own to any later stage. `E.constructor` asks `__ctor` of the
// same module, which answers a typed array's function and reads any other value's
// member; `this.constructor` is the member a class's instance carries (classes.js).
function typedCtorValues(node, constructed = false) {
  if (!Array.isArray(node) || node[0] == null || node[0] === 'str') return node
  const prior = enterBuiltinScope(node)
  try {
    const op = node[0]
    const named = (n) => typeof n === 'string' && TYPED_CTORS.has(n) && !scopeHasBuiltin(activeBuiltinScope, n)
    if (op === '.' && named(node[1]) && node[2] === 'BYTES_PER_ELEMENT') { node.splice(0, node.length, null, TYPED_BYTES[node[1]]); return node }
    // (the parser's call is `['()', callee, args]` and its array literal `['[]', args]`, one args form;
    // under `new` the call is a construction of `of` itself, a TypeError in JavaScript: left as written)
    if (!constructed && op === '()' && node.length === 3 && Array.isArray(node[1]) && node[1][0] === '.' && named(node[1][1]) && node[1][2] === 'of') {
      node[1] = withLoc(['.', node[1][1], 'from'], node[1])
      node[2] = withLoc(['[]', node[2]], node)
    }
    // a shorthand property `{ Float32Array }` keeps its name
    if (op === '{}' || op === ',') for (let i = 1; i < node.length; i++) if (op === '{}' ? named(node[i]) : node.shorthand && named(node[i])) node[i] = [':', node[i], '__' + node[i]]
    if (op === '{}' && Array.isArray(node[1]) && node[1][0] === ',') node[1].shorthand = true
    const target = MUTATE_OPS.has(op) || op === 'delete'
    // `x.constructor === Object` is a shape test the bundler folds (bundler.js), not a read of the constructor
    const compared = (op === '===' || op === '!==' || op === '==' || op === '!=') && (node[1] === 'Object' || node[2] === 'Object' || node[1] === 'Array' || node[2] === 'Array' || node[1] === 'Function' || node[2] === 'Function')
    for (let i = 1; i < node.length; i++) {
      const c = node[i]
      if (typeof c === 'string') {
        if (named(c) && !(op === 'new' || op === 'class' && i === 2 || op === 'instanceof' && i === 2 || op === '.' || op === '?.' || op === '()' && i === 1 || op === ':' && i === 1)) node[i] = '__' + c
        continue
      }
      typedCtorValues(c, op === 'new' && i === 1)
      if (Array.isArray(c) && c[0] === '.' && c[2] === 'constructor' && c[1] !== 'this' && c[1] !== 'super' && !(target && i === 1) && !compared)
        node[i] = ['()', '__ctor', c[1]]
    }
    return node
  } finally { leaveBuiltinScope(prior) }
}

// `import('x')` with a literal specifier: 'x' joins the compile-time graph (the
// resolver bundles it too, src/resolve.js dynImportRe) under a namespace import
// hoisted to the module's top. Awaited at module level it is a static import
// in all but syntax (top-level await is otherwise unsupported): the namespace
// reads in place, `(await import('m')).default` → `__dynN.default`, and a `try`
// around the optional load stays around a plain assignment. Anywhere else the
// import is lazy and the call is the promise of the namespace object, read in
// a job: a module only such imports reach evaluates at the first read
// (prepare/module-eval.js). A computed specifier stays a reject (transform.js).
const isImportCall = (n) => Array.isArray(n) && n[0] === '()' && n[1] === 'import' && Array.isArray(n[2]) && n[2][0] == null && typeof n[2][1] === 'string'
const isAwaitedImport = (n) => Array.isArray(n) && n[0] === 'await' && isImportCall(n[1])
function hoistDynamicImports(ast) {
  if (!Array.isArray(ast)) return ast
  const hoisted = [], lazy = new Map()
  const hoist = (spec, at, flag) => {
    const ns = names.genTemp('dyn'), st = ['import', ['from', ['as', '*', ns], [null, spec]], ...flag]
    if (at.loc != null) st.loc = at.loc
    hoisted.push(st)
    return ns
  }
  const walk = (n, top) => {
    if (!Array.isArray(n)) return n
    if (n[0] === '=>' || n[0] === 'function' || n[0] === 'function*' || n[0] === 'class' || n[0] === 'async') top = false
    const dyn = !top ? null : isAwaitedImport(n) ? n : n[0] === '()' && n.length === 2 && isAwaitedImport(n[1]) ? n[1] : null   // `(await import('x'))`
    if (dyn) return hoist(dyn[1][2][1], dyn[1], [])
    if (isImportCall(n)) {
      const spec = n[2][1]
      if (!lazy.has(spec)) lazy.set(spec, hoist(spec, n, ['lazy']))
      return ['()', ['.', ['()', ['.', 'Promise', 'resolve'], null], 'then'], ['=>', ['()', null], lazy.get(spec)]]
    }
    for (let i = 1; i < n.length; i++) n[i] = walk(n[i], top)
    return n
  }
  const out = walk(ast, true)
  if (!hoisted.length) return ast
  const stmts = Array.isArray(out) && out[0] === ';' ? out.slice(1) : [out]
  return [';', ...hoisted, ...stmts]
}
/** The literal specifiers of the module's `import()` calls, awaited at its top or not. */
const dynamicImportsOf = (ast) => {
  const out = []
  const walk = (n) => { if (!Array.isArray(n)) return; if (isImportCall(n)) out.push(n[2][1]); for (let i = 1; i < n.length; i++) walk(n[i]) }
  walk(ast)
  return out
}

// The module's imports in source order, each specifier with the local names
// it binds (`import D from`, `import { a, b as c } from`; a namespace or bare
// import binds none): the class lowering resolves a base class or an
// `instanceof` operand imported from another module through them.
function importsOf(ast) {
  return importStmts(Array.isArray(ast) && ast[0] === ';' ? ast.slice(1) : [ast]).map(({ src, names }) => ({ spec: src[1], names }))
}
/** The statements' imports: `src`, the node of the specifier, and `names`. */
function importStmts(stmts) {
  const list = []
  const add = (spec, src, names = new Map()) => {
    if (!Array.isArray(src) || src[0] != null || typeof src[1] !== 'string') return
    if (typeof spec === 'string') names.set(spec, 'default')
    else if (Array.isArray(spec) && spec[0] === '{}')
      for (const it of (Array.isArray(spec[1]) && spec[1][0] === ',' ? spec[1].slice(1) : [spec[1]]))
        if (typeof it === 'string') names.set(it, it); else if (Array.isArray(it) && it[0] === 'as') names.set(it[2], it[1])
    list.push({ src, names })
  }
  for (const st of stmts) {
    if (!Array.isArray(st)) continue
    if (st[0] === 'import') { if (Array.isArray(st[1]) && st[1][0] === 'from') add(st[1][1], st[1][2]); else add(null, st[1]) }
    else if (st[0] === ',' && st.length === 3 && Array.isArray(st[1]) && st[1][0] === 'import' && typeof st[1][1] === 'string' && Array.isArray(st[2]) && st[2][0] === 'from')
      add(st[2][1], st[2][2], new Map([[st[1][1], 'default']]))
  }
  return list
}

// A module referencing a standard-module global (`Event`, `EventTarget`) it
// does not declare at top level gets the import implicitly:
// `import { Event, EventTarget } from 'jz:events'` (src/std). The bundler
// prepares a specifier once, so every module shares one class identity.
function implicitStdImports(ast) {
  if (!Array.isArray(ast)) return ast
  const stmts = ast[0] === ';' ? ast.slice(1) : [ast]
  // `node:buffer`, unless the program supplies its own
  for (const { src } of importStmts(stmts)) {
    const served = STD_NODE_MODULES[src[1]]
    if (served !== undefined && !ctx.module.hostImports?.[src[1]] && !ctx.module.importSources?.[src[1]]) src[1] = served
  }
  const declared = new Set()
  const bindImport = (spec) => {
    if (typeof spec === 'string') declared.add(spec)
    else if (Array.isArray(spec) && spec[0] === 'as') declared.add(spec[2])
    else if (Array.isArray(spec) && spec[0] === '{}')
      for (const it of (Array.isArray(spec[1]) && spec[1][0] === ',' ? spec[1].slice(1) : [spec[1]]))
        if (typeof it === 'string') declared.add(it); else if (Array.isArray(it) && it[0] === 'as') declared.add(it[2])
  }
  const declare = (st) => {
    if (!Array.isArray(st)) return
    if (st[0] === 'export' || st[0] === 'default' || st[0] === 'async') return declare(st[1])
    if (st[0] === 'import' && Array.isArray(st[1]) && st[1][0] === 'from') return bindImport(st[1][1])
    if ((st[0] === 'class' || st[0] === 'function' || st[0] === 'function*') && typeof st[1] === 'string') declared.add(st[1])
    if (st[0] === 'const' || st[0] === 'let' || st[0] === 'var')
      for (let i = 1; i < st.length; i++) { const d = st[i]; if (typeof d === 'string') declared.add(d); else if (Array.isArray(d) && d[0] === '=' && typeof d[1] === 'string') declared.add(d[1]) }
  }
  for (const st of stmts) declare(st)
  const used = new Set()
  const ref = (n) => { if (STD_GLOBALS[n] && !declared.has(n)) used.add(n) }
  // `globalThis.Event` is the same global (feature probes: `globalThis.DOMException || Error`)
  const viaGlobalThis = (n) => Array.isArray(n) && (n[0] === '.' || n[0] === '?.') && n[1] === 'globalThis'
    && typeof n[2] === 'string' && STD_GLOBALS[n[2]] && !declared.has(n[2]) && !declared.has('globalThis')
  // `globalThis.X = globalThis.X || Y`, `globalThis.X ??= Y`: a library's stand-in for a global jz gives. It is given.
  const standIn = (n) => Array.isArray(n) && (n[0] === '=' && Array.isArray(n[2]) && (n[2][0] === '||' || n[2][0] === '??') && viaGlobalThis(n[2][1]) && n[2][1][2] === n[1]?.[2] || n[0] === '||=' || n[0] === '??=') && viaGlobalThis(n[1])
  const walk = (n) => {
    if (typeof n === 'string') return ref(n)
    if (!Array.isArray(n) || n[0] === 'str' || n[0] == null) return
    // property names are literal keys: `o.Event`, `{ Event: v }`, `import { Event as E }`
    if (n[0] === '.' || n[0] === '?.') return walk(n[1])
    if (n[0] === ':') return walk(n[2])
    for (let i = 1; i < n.length; i++) {
      if (standIn(n[i])) n[i] = n[i][1]
      if (viaGlobalThis(n[i])) n[i] = n[i][2]
      walk(n[i])
    }
  }
  walk(ast)
  if (!used.size) return ast
  const byModule = new Map()
  for (const nm of used) { const mod = STD_GLOBALS[nm]; (byModule.get(mod) ?? byModule.set(mod, []).get(mod)).push(nm) }
  const imports = [...byModule].map(([mod, names]) => ['import', ['from', ['{}', names.length === 1 ? names[0] : [',', ...names]], [null, mod]]])
  return [';', ...imports, ...stmts]
}

/**
 * Transform AST in-place. Returns transformed AST.
 * @param {Array} ast - the parser's AST
 * @param {object} [opts]
 * @param {boolean} [opts.structs=true] - lower a module-scope class to a schema
 *   and functions of the receiver (jzify/classes.js lowerStruct). The dispatch
 *   is the compiler's (its class registry), so source that must stand alone
 *   (the source-level lowering) keeps every class as per-instance closures.
 * @returns {Array} Transformed AST
 */
// An `await using` declaration (parsed `['await', ['using', …]]`) is a
// resource declaration of its own, `['await using', …]` (jzify/using.js).
// `for (using x of src) body` takes each value in a constant of its own and
// declares the resource in the iteration's block, `for (const t of src)
// { using x = t; body }`, which the using lowering disposes as each
// iteration leaves (a for await's, and an `await using`'s, too).
const awaitUsing = (n) => Array.isArray(n) && n[0] === 'await' && Array.isArray(n[1]) && n[1][0] === 'using' ? withLoc(['await using', ...n[1].slice(1)], n) : n
const forUsing = (n) => {
  if (!Array.isArray(n) || n[0] == null) return n
  let out = awaitUsing(n)
  for (let i = 1; i < out.length; i++) {
    const c = forUsing(out[i])
    if (c !== out[i]) { if (out === n) out = withLoc(n.slice(), n); out[i] = c }
  }
  const lhs = out[0] === 'for' || out[0] === 'for await' ? Array.isArray(out[1]) && out[1][0] === 'of' && out[1][1] : null
  if (!isResourceDecl(lhs)) return out
  const t = names.genTemp('us')
  return withLoc([out[0], ['of', ['const', t], out[1][2]], ['{}', [';', withLoc([lhs[0], ['=', lhs[1], t]], out[1]), ...(out[2] == null ? [] : [out[2]])]]], n)
}

/**
 * A store over a member of a builtin named where it stands (`Object.keys = f`, `Math.random = () => 0.5`): jz calls its own
 * there, so none is kept, and one that runs throws. A polyfill that asks first (`if (!Object.groupBy) Object.groupBy = f`,
 * `Object.groupBy ||= f`, `Object.groupBy = Object.groupBy || f`) finds the member and stores nothing. What V8 alone keeps
 * on Error (`Error.stackTraceLimit = 0`) says how a stack is made, which jz makes none of.
 */
const sealBuiltins = (ast) => {
  const ungroup = (n) => { while (Array.isArray(n) && n[0] === '()' && n.length === 2) n = n[1]; return n }
  const member = (n) => { n = ungroup(n); const key = Array.isArray(n) ? n[0] === '.' ? n[2] : n[0] === '[]' && n.length === 3 ? literalString(n[2]) : null : null; return typeof key === 'string' && typeof n[1] === 'string' && n[1] !== 'Error' && (NS_CTORS.has(n[1]) || NAMESPACES.has(n[1])) ? `${n[1]}.${key}` : null }
  const stored = (n) => MUTATE_OPS.has(n[0]) ? member(n[1]) : null
  if (!some(ast, n => stored(n) !== null, { skipArrow: false })) return ast
  activeBuiltinScope = null
  builtinScopes = buildBuiltinScopes(ast)
  const walk = (n, statement) => {
    if (!Array.isArray(n) || n[0] == null || n[0] === 'str') return n
    const prior = enterBuiltinScope(n)
    try {
      let out = n
      for (let i = 1; i < n.length; i++) { const c = walk(n[i], n[0] === ';' || n[0] === '{}' || n[0] === 'if' && i > 1); if (c !== n[i]) { if (out === n) out = withLoc(n.slice(), n); out[i] = c } }
      const name = stored(out)
      if (name === null || scopeHasBuiltin(activeBuiltinScope, name.slice(0, name.indexOf('.')))) return out
      if (name.startsWith('Symbol.') && symbolProp(['.', 'Symbol', name.slice(7)])) return out   // (a polyfill's: dropped below)
      const value = ungroup(out[2]), kept = statement ? [null, undefined] : out[1]
      if (out[0] === '||=' || out[0] === '??=' || out[0] === '=' && Array.isArray(value) && (value[0] === '||' || value[0] === '??') && member(value[1]) === name) return kept
      const refuse = ['()', ['=>', ['()', null], ['{}', ['throw', ['new', ['()', 'TypeError', [null, `a store over \`${name}\` is not supported: jz calls its own where a builtin's member is named`]]]]]], null]
      return withLoc(['()', out.length > 2 ? [',', out[2], refuse] : refuse], out)
    } finally { leaveBuiltinScope(prior) }
  }
  try { return walk(ast, true) } finally { activeBuiltinScope = null }
}
const NAMESPACES = new Set(['Math', 'JSON', 'Atomics', 'Reflect', 'console'])

// The constructor functions and the prototype stores of each list of statements below the module's are the classes they
// spell, as the module's own are (es5.js, classes.js): ahead of the scopes' census and of every lowering, so what asks
// either finds a class. One a function declaration spelled stands at the head of its list, where the function was bound,
// but where a base makes it: a `new` of it above its declaration finds it.
const foldClasses = (node, below = false) => {
  if (!Array.isArray(node) || node[0] == null || node[0] === 'str') return node
  const out = rewriteChildren(node, foldClasses, true)
  if (!below || out[0] !== ';') return out
  const list = out.slice(1), stmts = foldPrototypeStores(foldConstructors(namedPrototypes(list)))
  if (stmts === list) return out
  const functions = new Set(), head = [], rest = []
  for (const st of list) if (Array.isArray(st) && st[0] === 'function' && st[1]) functions.add(st[1])
  for (const st of stmts) (Array.isArray(st) && st[0] === 'class' && st[2] == null && functions.has(st[1]) || !rest.length && isDirective(st) ? head : rest).push(st)
  return withLoc([';', ...head, ...rest], node)
}
const isDirective = (st) => Array.isArray(st) && st[0] == null && typeof st[1] === 'string'

/** Whether a class is called by its name without `new`: one the module declares by `class`, under a name nothing else has. */
const callsClass = (ast) => {
  const classes = new Set(), called = new Set()
  const walk = (n) => {
    if (!Array.isArray(n) || n[0] == null || n[0] === 'str') return
    if (n[0] === 'class' && typeof n[1] === 'string') classes.add(n[1])
    if (n[0] === '()' && n.length > 2 && typeof n[1] === 'string') called.add(n[1])
    const made = n[0] === 'new' && Array.isArray(n[1]) && n[1][0] === '()'   // (the call a `new` is written as)
    for (let i = 1; i < n.length; i++) if (made && i === 1) n[1].forEach((c, j) => j > 0 && walk(c)); else walk(n[i])
  }
  walk(ast)
  const both = [...classes].filter(name => called.has(name))
  if (!both.length) return false
  const declared = declarationCounts(ast)
  return both.some(name => declared.get(name) === 2)   // (its scope and its own body, where the name stands too)
}
/** Whether the module names a prototype and calls an `Object` of its own by a member the classes are folded by (what
 *  gives them their members, or freezes them) where it is the language's: read in the scope of each call. */
const GIVES_MEMBERS = new Set(['assign', 'create', 'defineProperty', 'defineProperties', 'freeze', 'setPrototypeOf'])
const givesMembers = (n) => n[0] === '.' && n[1] === 'Object' && GIVES_MEMBERS.has(n[2])
const ownsObject = (ast) => {
  if (!some(ast, givesMembers, { skipArrow: false }) || !some(ast, n => n[0] === '.' && n[2] === 'prototype', { skipArrow: false }) || !declarationCounts(ast).has('Object')) return false
  builtinScopes = buildBuiltinScopes(ast)
  const walk = (n) => {
    if (!Array.isArray(n) || n[0] == null || n[0] === 'str') return false
    const prior = enterBuiltinScope(n)
    try { return givesMembers(n) ? scopeHasBuiltin(activeBuiltinScope, 'Object') : n.some((c, i) => i > 0 && walk(c)) } finally { leaveBuiltinScope(prior) }
  }
  return walk(ast)
}

export default function jzify(ast, { structs = true, importedBinding = null, std = false } = {}) {
  const entry = ast
  names.reset()
  // A module's own `this` is undefined (ECMA-262 16.2.1.6.4: a module's environment binds it so), in its
  // statements and through its arrows: `(function main(n) { … }).call(this, n)`, a script's last line.
  // A member of it (`this.x`) throws wherever it runs: it stays the name prepare refuses, with what to write.
  // So is the `this` of a function no call hands a receiver (src/prepare/rename.js receiverless).
  // One handed its receiver where it is written reads it by name (es5.js bindReceivers).
  const noReceiver = (member) => member ? 'this' : [null, undefined]
  const open = ctx.transform.open && !std
  if (std) ast = sequences(ast)   // (the program's own modules come so, src/prepare/lift-iife.js)
  if (!std) ast = sealBuiltins(ast)
  if (open) { activeBuiltinScope = null; builtinScopes = buildBuiltinScopes(ast); ast = openModel(ast, ctx.transform.openMembers ??= new Set(), ctx.transform.openBuiltins ??= openBuiltins()) }
  else if (!std) ast = dropAttributes(ast)
  ast = bindReceivers(ast, () => names.genTemp('rv'))
  ast = receiverless(renameThis(forUsing(ast), noReceiver), noReceiver)
  activeBuiltinScope = null
  builtinScopes = buildBuiltinScopes(ast)
  generatorNames.clear()
  frames.clear()
  generatorCloses.clear()
  iterProto.on = iterProto.program
  iterProto.helpers = iterProto.programHelpers
  iterProto.std = std
  ctorUse.on = ctorUse.program
  heritage.names = new Set(programHeritage.names); heritage.members = new Set(programHeritage.members); heritage.any = programHeritage.any; heritage.held = programHeritage.held
  ast = canonSymbols(ast, true)
  if (!std) ast = typedCtorValues(ast)
  ast = hoistDynamicImports(ast)
  ast = implicitStdImports(ast)
  resetClasses(structs, importedBinding ? { list: importsOf(ast), importedBinding } : null)
  if (Array.isArray(ast)) {
    const stmts = ast[0] === ';' ? ast.slice(1) : [ast]
    for (const st of stmts) {
      const gen = Array.isArray(st) && st[0] === 'export' ? st[1] : st
      if (Array.isArray(gen) && gen[0] === 'function*' && typeof gen[1] === 'string' && gen[1]) {
        generatorNames.add(gen[1])
        if (closesOnReturn(gen[3])) generatorCloses.add(gen[1])
      }
    }
  }
  const hoisted = new Set()
  ast = settleVars(ast)
  ast = hoistVars(ast, hoisted)
  if (hoisted.size) ast = prependDecls(ast, hoisted)
  // esbuild's CommonJS modules stand at the module level where they can (link-cjs.js): ahead of
  // every lowering, which then reads their classes and functions as the module's own, a function
  // a linked body calls once among them (src/prepare/run-once.js)
  ast = runOnce(linkCommonJS(ast))
  if (!open && !std && callsClass(ast)) outside(JC.classCalled)
  if (!open && !std && ownsObject(ast)) outside(JC.prototypeRead)
  if (!open) ast = foldClasses(ast)
  if (!open && Array.isArray(ast) && ast[0] === ';') ast = [';', ...foldConstructors(namedPrototypes(ast.slice(1)))]
  if (!open && Array.isArray(ast)) { const stmts = foldPrototypeStores(ast[0] === ';' ? ast.slice(1) : [ast]); ast = stmts.length === 1 ? stmts[0] : [';', ...stmts] }
  ;({ ast, direct: directAsync } = splitDirectAsync(ast, (t) => names.genTemp(t), declarationCounts))
  builtinScopes = buildBuiltinScopes(ast)
  census = assignCensus(ast, true)
  if (witnessed.has(entry)) { for (const key of programProps) census.props.add(key); for (const key of programStored) census.stored.add(key) }
  const constructs = ctx.transform.constructs
  let out = prototypeReads(transformScope(ast))
  if (closureClasses().some((name) => name === null || readsValue(ast, name))) ctx.transform.constructs |= UNTOLD
  if (std || open) ctx.transform.constructs = constructs   // (none of the program's, or told apart while it runs)
  // The lowerings reference runtime helpers (`__p_new`, `__it_drain`,
  // `__usp_new`) as free names: each resolves to its std module through the
  // same implicit import as a user-visible global. A sync program references
  // none and compiles byte-identically.
  out = implicitStdImports(out)
  if ((ctx.transform.constructs & (HELD | MAKER)) === HELD && !open && constructsHeld(entry)) ctx.transform.constructs |= MAKER
  out = foldStaticExportHelpers(canonicalizeObjectIdioms(out))
  // (the open model makes the helpers' prototypes and descriptors as they are)
  return ctx.transform.open ? out : foldStaticBundlerHelpers(out)
}
/** The module's imports before it is transformed (the implicit standard ones
 *  included): prepare brings each bundled one in, in this order, ahead of the
 *  module's own lowering, so a class extending an imported class finds its
 *  base lowered without the lowering re-entering itself. */
jzify.imports = (ast) => importsOf(implicitStdImports(ast))
/** The specifiers the module's `import()` calls name: modules of the graph
 *  that only a lazy namespace import reaches (prepare/module-eval.js). */
jzify.dynamicImports = dynamicImportsOf
// Prepare resolves namespace aliases after this same graph-wide witness.
jzify.iteratorProtocol = () => iterProto.program
/** Refuses what the closed model settles wrong once every module is read: a `new` of a value that may meet a function
 *  that makes instances, an `instanceof` a value that may be a class of closures, a descriptor asked of a property that
 *  may be a class's or a literal's accessor. */
jzify.settle = () => {
  iterProto.std = false   // (the last module lowered may have been one of jz's own, of which nothing is refused)
  const { constructs, describes, heldAt, askedAt } = ctx.transform, both = (a, b) => (constructs & (a | b)) === (a | b)
  const refuse = (at, why) => { ctx.error.loc = at; outside(why) }
  if (both(HELD, MAKER)) refuse(heldAt, JC.newHeld)
  if (both(ASKED, UNTOLD)) refuse(askedAt, JC.testHeld)
  if (describes !== null && ctx.transform.accessorNames && !ctx.transform.open) refuse(describes.at, JC.describedAccessor)
}
/** Whether a program refused with `message` is one for the open model, where its prototypes are values (open-model.js): it
 *  names a class, a constructor function or a prototype. The name of a function that model has where a class made it: of
 *  a program without one the refusal says so, where its read would be undefined. */
jzify.reopens = (message) => !ctx.transform.open && namesPrototypes &&
  (namesClasses || !/^\.\w+ is not supported on a function value/.test(message))
/** Whether some module of the program may give a property an accessor by a descriptor. */
jzify.definesAccessors = () => ctx.transform.open || defines.named && defines.fields
/** Whether some class or literal of the program may have an accessor of the name. */
const namesAccessor = (name) => defines.named || defines.accessors.has(null) || defines.accessors.has(name)
/** The program's iterator producers, read off every module's parsed AST
 *  before any is lowered: each module then lowers for-of and spreads under
 *  the graph's producers, not its own. Resets the witness per compile. */
jzify.witness = (asts) => {
  // an empty module's tree is no object: nothing to witness
  witnessed = new WeakSet(asts.filter(ast => ast !== null && typeof ast === 'object'))
  programProps = new Set(); programStored = new Set()
  for (const ast of asts) assignCensus(ast, true, new Map(), programProps, new Set(), programStored)
  iterProto.program = false
  iterProto.programHelpers = false
  ctorUse.program = false
  programHeritage.names = new Set(); programHeritage.members = new Set(); programHeritage.any = programHeritage.held = false
  defines.named = false; defines.fields = false; defines.accessors = new Set(); defines.placed = new Set(); namesPrototypes = namesClasses = false; ticks.called = ticks.on = false
  for (const ast of asts) {
    activeBuiltinScope = null
    builtinScopes = buildBuiltinScopes(ast)
    iterProto.on = false
    iterProto.helpers = false
    ctorUse.on = false
    heritage.names = programHeritage.names; heritage.members = programHeritage.members; heritage.any = heritage.held = false
    canonSymbols(ast)
    iterProto.program ||= iterProto.on
    iterProto.programHelpers ||= iterProto.helpers
    ctorUse.program ||= ctorUse.on
    programHeritage.any ||= heritage.any
    programHeritage.held ||= heritage.held
  }
  ticks.on = ticks.called && asts.some(ast => refsName(ast, 'process', REFS_IN_EXPR))
}
