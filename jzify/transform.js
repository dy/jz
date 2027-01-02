/**
 * AST transform handlers — function/class/control-flow lowering after hoisting.
 * @module jzify/transform
 */

import { cloneNode, ownsReceiver, rewriteChildren, withLoc, ACCESSOR_GET, ACCESSOR_SET, MUTATE_OPS, objectLiteralEntries, ungroup } from '../src/ast.js'
import { ctx, err, here } from '../src/ctx.js'
import { classBinding, isDestructurePat } from './hoist-vars.js'
import { literalStringKey } from './classes.js'
import { ERR_CLASS_NAMES } from '../err-codes.js'
import { JZIFY_CLASS_ERRORS as JC } from '../src/op-policy.js'
import { TYPED_ELEM_NAMES, PTR } from '../layout.js'
import { hostGlobalName } from '../src/prepare/state.js'
import { HOST_GLOBALS } from '../src/autoload.js'
import { isResourceDecl, resourceSteps } from './using.js'
import { rename, usesThis } from '../src/prepare/rename.js'

const TYPED_ARRAYS = new Set(['Float64Array','Float32Array','Float16Array','Int32Array','Uint32Array',
  'Int16Array','Uint16Array','Int8Array','Uint8Array','Uint8ClampedArray',
  'ArrayBuffer','BigInt64Array','BigUint64Array','DataView'])

// Runtime tags distinguish these constructors, including sibling Error classes.
// Keep them in prepare/emit instead of folding them by broad object shape.
const CORE_INSTANCEOF_ALLOW = new Set(['Array', 'Map', 'Set', 'ArrayBuffer', 'DataView', 'RegExp', 'Date', ...TYPED_ELEM_NAMES, 'Float16Array', 'Uint8ClampedArray', ...ERR_CLASS_NAMES])

// What the program constructs (ctx.transform.constructs): a value that may be any function, and a function a `new` of
// which makes an instance. One of each and the closed model, where `new` of a value calls it, is not the program's.
// So with what it tests: a value `instanceof` asks of, and a class of closures some value holds, whose instances nothing tells.
export const HELD = 1, MAKER = 2, ASKED = 4, UNTOLD = 8
// Notes one of them; of a value constructed or asked of, where the program first does.
const note = (what) => {
  const t = ctx.transform
  if (t.constructs & what) return
  t.constructs |= what
  if (what === HELD) t.heldAt = here()
  if (what === ASKED) t.askedAt = here()
}
// A binding as the source spells it, of the name its scope holds it under (index.js nameOf: `frame.name` of a frame's field).
const spelled = (name) => name.slice(name.indexOf('.') + 1)
// Whether the code stores to a member of its `this` (its arrows' too).
const storesThis = (n) => Array.isArray(n) && (MUTATE_OPS.has(n[0]) && Array.isArray(n[1]) && (n[1][0] === '.' || n[1][0] === '[]') && n[1][1] === 'this' ||
  n.some((c, i) => i > 0 && (i === 1 || !ownsReceiver(n[0])) && storesThis(c)))
// `2n`, `BigInt(x)`, and an operator's value over one.
const writesBigInt = (n) => Array.isArray(n) && (n[0] === 'bigint' || n[0] === '()' && (n.length === 2 ? writesBigInt(n[1]) : n[1] === 'BigInt') ||
  (n[0] === '+' || n[0] === '-' || n[0] === '*' || n[0] === '/' || n[0] === '%' || n[0] === '**' || n[0] === 'u-') && (writesBigInt(n[1]) || writesBigInt(n[2])))
const isProto = n => Array.isArray(n) && n[0] === '.' && Array.isArray(n[1]) && n[1][0] === '.' && n[1][2] === 'prototype'
// Builtins `new` rejects (builtinNonCtor in createTransform): the namespaces
// themselves are no functions at all.
const NON_CTOR_GLOBALS = new Set(['Symbol', 'BigInt', 'parseInt', 'parseFloat', 'isNaN', 'isFinite',
  'encodeURI', 'encodeURIComponent', 'decodeURI', 'decodeURIComponent', 'escape', 'unescape',
  'Math', 'JSON', 'Reflect', 'Atomics'])
const NON_CTOR_MEMBER_ROOTS = new Set(['Math', 'JSON', 'Reflect', 'Atomics', 'Number', 'Object', 'Array',
  'String', 'Symbol', 'BigInt', 'Promise', 'Date', 'ArrayBuffer'])
const groupedName = node => typeof node === 'string' ? node
  : Array.isArray(node) && node[0] === '()' && node.length === 2 ? groupedName(node[1]) : null

function dedupeRedecls(stmts) {
  const declName = d => typeof d === 'string' ? d
    : Array.isArray(d) && d[0] === '=' && typeof d[1] === 'string' ? d[1] : null
  const seen = new Set(), out = []
  for (const s of stmts) {
    if (!Array.isArray(s) || (s[0] !== 'let' && s[0] !== 'const' && s[0] !== 'var')) { out.push(s); continue }
    const keep = [s[0]], reassign = []
    for (let i = 1; i < s.length; i++) {
      const d = s[i], n = declName(d)
      if (n == null) { keep.push(d); continue }
      if (seen.has(n)) { if (Array.isArray(d) && d[0] === '=') reassign.push(['=', d[1], d[2]]) }
      else { seen.add(n); keep.push(d) }
    }
    if (keep.length > 1) out.push(withLoc(keep, s))
    for (const r of reassign) out.push(r)
  }
  return out
}

// A name declared by several functions of one scope is bound to the last of
// them before any code runs (§10.2.11 FunctionDeclarationInstantiation): the
// earlier ones never become its value.
function lastDeclared(decls) {
  const nameOf = d => Array.isArray(d) && d[0] === 'const' && Array.isArray(d[1]) && d[1][0] === '=' && typeof d[1][1] === 'string' ? d[1][1] : null
  const last = new Map()
  decls.forEach((d, i) => { const n = nameOf(d); if (n != null) last.set(n, i) })
  return last.size === decls.length ? decls : decls.filter((d, i) => { const n = nameOf(d); return n == null || last.get(n) === i })
}

function functionBodyBlock(body) {
  if (Array.isArray(body) && body[0] === '{}') return body
  if (Array.isArray(body) && body[0] === ';') return withLoc(['{}', body], body)
  return withLoc(['{}', [';', body]], body)
}

const arrowParams = params => Array.isArray(params) && params[0] === '()' ? params : ['()', params]

/**
 * @param {object} opts
 * @param {ReturnType<import('./names.js').createNames>} opts.names
 * @param {Function} opts.lowerArguments
 * @param {Function} opts.transformPattern
 * @param {Function} opts.normalizeCaseBody
 * @param {Function} opts.transformSwitch
 * @param {() => Function} opts.lowerClass
 * @param {() => Function} opts.lowerObjectLiteralThis
 * @param {(name:string) => boolean} opts.shadowsBuiltin
 * @param {(name:string) => boolean} opts.isValue  its nearest declaration binds a value
 * @param {(node:any) => string|null} opts.nameOf  the name a scope holds a binding under, null of what is no binding
 * @param {(node:Array) => any} opts.enterBuiltinScope  enter the node's builtin scope; returns the prior
 * @param {(prior:any) => void} opts.leaveBuiltinScope
 */
let _gen = null
const isNamePath = (n) => typeof n === 'string' || Array.isArray(n) && n[0] === '.' && typeof n[2] === 'string' && isNamePath(n[1])
export const bindGenerators = (g) => { _gen = g }

export function createTransform(opts) {
  const { names, lowerArguments, transformPattern, normalizeCaseBody, transformSwitch } = opts
  // `test` of a value it reads twice: a name as it is, any other evaluated once, as the argument of a function called in place
  const asked = (val, test) => {
    const v = ungroup(transform(val))
    if (typeof v === 'string') return test(v)
    const t = names.genTemp('is')
    return ['()', ['=>', t, test(t)], v]
  }
  // The global a constructor callee is rooted at, through parentheses and member reads.
  const hostRoot = (n) => {
    for (;;) {
      if (Array.isArray(n) && n[0] === '()' && n.length === 2) n = n[1]
      else if (Array.isArray(n) && (n[0] === '.' || n[0] === '?.') && typeof n[2] === 'string') n = n[1]
      else return typeof n === 'string' ? n : null
    }
  }
  const hostCtor = (callee) => {
    const root = hostRoot(callee)
    if (root == null || opts.isBound?.(root) || !ctx.transform.targetProfile?.envImports || ctx.transform.strict) return false
    const bare = typeof callee === 'string' || Array.isArray(callee) && callee[0] === '()' && callee.length === 2 && hostRoot(callee) === root && typeof callee[1] === 'string'
    return bare ? hostGlobalName(root) : HOST_GLOBALS.has(root) || hostGlobalName(root)
  }
  // A builtin that is no constructor: a global function (ECMA-262 19.2, `Symbol`
  // and `BigInt`) or any member of a namespace or of a constructor that holds
  // only functions and constants (`Math.max`, `JSON.parse`, `Array.from`).
  const builtinNonCtor = (n) => {
    while (Array.isArray(n) && n[0] === '()' && n.length === 2) n = n[1]
    if (typeof n === 'string') return NON_CTOR_GLOBALS.has(n) && !opts.isBound?.(n)
    return Array.isArray(n) && n[0] === '.' && typeof n[1] === 'string' && n[2] !== 'prototype' &&
      NON_CTOR_MEMBER_ROOTS.has(n[1]) && !opts.isBound?.(n[1])
  }
  const calleeText = (n) => {
    while (Array.isArray(n) && n[0] === '()' && n.length === 2) n = n[1]
    return typeof n === 'string' ? n : Array.isArray(n) && n[0] === '.' && typeof n[2] === 'string' ? `${calleeText(n[1])}.${n[2]}` : 'expression'
  }
  // A class lowered to a schema and shared method functions (jzify/classes.js)
  // hoists those functions to the module's statement list; the class value
  // itself stays where the class was.
  const classHoists = []
  // (into a list of its own until it is lowered: a statement list inside a member, a generator's machine, places what the shared one holds)
  const lowerClass = (name, heritage, body) => {
    const own = [], value = opts.lowerClass()(name, heritage, body, own)
    classHoists.push(...own)
    return value
  }
  /** A class declaration's statements: its functions, the binding, then its static members (at the module's level behind
   *  the functions of a class its heritage spells as an expression). */
  const lowerClassDecl = (name, heritage, body) => {
    const hoists = [], trailers = [], value = opts.lowerClass()(name, heritage, body, hoists, trailers)
    return [';', ...fnDepth === 0 ? classHoists.splice(0) : [], ...hoists, ['let', ['=', name, value]], ...trailers]
  }
  // A binding of a class expression that nothing assigns again declares the class:
  // `const C = class {}`, `var C = class {}` (the form bundlers and compilers to
  // JS write). The class is then the one its binding's name denotes, as a
  // declaration's is: one a class can extend. An expression with a name of its own
  // (`var C = class _C {}`, which a bundler writes for a class that names itself)
  // takes its binding's name for it, where the class spells that name nowhere.
  const boundClass = (stmt) => {
    const d = classBinding(stmt)
    if (d === null || opts.assigned?.(d[1])) return null
    const own = d[2][1]
    return own == null || own === d[1] ? d : ['=', d[1], rename(d[2], new Map([[own, d[1]]]), false)]
  }
  const lowerObjectLiteralThis = (...a) => opts.lowerObjectLiteralThis()(...a)
  const shadowsBuiltin = opts.shadowsBuiltin
  const { enterBuiltinScope, leaveBuiltinScope } = opts
  /** What `lower` makes of the parts of a function, or of a loop, in the scope it opens. */
  const within = (node, lower) => { const prior = enterBuiltinScope(node); try { return lower() } finally { leaveBuiltinScope(prior) } }

  // transformScopeInner recurses while its parent still reads operands, so
  // retain one reusable tail array per active depth rather than allocating a
  // rest-destructure array at every AST node.
  const scopeArgPool = []
  let scopeArgDepth = 0
  const takeScopeArgs = (node) => {
    let args = scopeArgPool[scopeArgDepth]
    if (!args) scopeArgPool[scopeArgDepth] = args = []
    scopeArgDepth++
    args.length = node.length - 1
    for (let i = 1; i < node.length; i++) args[i - 1] = node[i]
    return args
  }
  const releaseScopeArgs = (args) => {
    args.length = 0
    scopeArgDepth--
  }

  // (a method of a class of the module is a value to compare)
  const isLent = (n) => isProto(n) && !prototypeRead(n)
  const methodOverrideHasOwn = (a, b) => {
    const proto = isProto(a) ? a : isProto(b) ? b : null
    if (!proto) return null
    const other = proto === a ? b : a
    if (!Array.isArray(other) || other[0] !== '.' || other[2] !== proto[2]) return null
    if (prototypeRead(a) && prototypeRead(b)) return null
    // `o.m` is bound to `o` and equal to no method of a class: whether `o`'s class overrides `m` is not told
    if (prototypeRead(proto)) err('jzify: ' + JC.prototypeCompare)
    return ['()', ['.', transform(other[1]), 'hasOwnProperty'], [null, proto[2]]]
  }

  // Function nesting depth: a class's shared functions hoist to the module's
  // statement list, the list at depth 0.
  let fnDepth = 0
  const inFunction = (fn) => { fnDepth++; try { return fn() } finally { fnDepth-- } }
  // Parameter defaults are expressions of the function's scope: a method
  // shorthand, a `function` expression or a class in a default value lowers
  // as one in the body does. Pattern targets stay as they are.
  const transformParams = (params) => inFunction(() =>
    Array.isArray(params) && params[0] === '()' ? ['()', transformPattern(params[1])] : transformPattern(params))
  // An arrow, a method or an async function has no `prototype` (ECMA-262
  // 10.2.4 MakeConstructor runs for function declarations and expressions,
  // classes and generators): its parameter list says so, and the closure it
  // makes keeps that (compile/emit/class-dispatch.js valueInstanceof). A
  // factory of a function that has one (an async generator's) says `proto`.
  // A list that is no node (a method's none, an arrow's one bare name, whose
  // shape later passes read) leaves the mark to the body, and where that is a
  // bare name too (`x => x`), the list is written out.
  const prototypeless = (arrow, src) => {
    if (Array.isArray(src) && src.proto) return arrow
    if (!Array.isArray(arrow[1]) && !Array.isArray(arrow[2])) arrow[1] = ['()', arrow[1]]
    ;(Array.isArray(arrow[1]) ? arrow[1] : arrow[2]).noProto = true
    return arrow
  }
  // A function body stands where its source did: the position a fault in the function falls back to (ctx.js here).
  function wrapArrowBody(body) { return withLoc(arrowBodyBlock(body), body) }
  function arrowBodyBlock(body) {
    const t = inFunction(() => transformScope(body))
    if (!Array.isArray(t)) return ['{}', [';', t]]
    if (t[0] === ';') return ['{}', t]
    if (t[0] !== '{}') return ['{}', [';', t]]
    if (t.length === 2 && !(Array.isArray(t[1]) && t[1][0] === ';')) return ['{}', [';', t[1]]]
    return t
  }

  // Whether an identifier token appears anywhere in `node` outside literals and
  // property keys (a conservative free-variable test: any mention keeps the binding).
  function mentions(node, name) {
    if (node === name) return true
    if (!Array.isArray(node) || node[0] == null) return false
    if (node[0] === '.' || node[0] === '?.') return mentions(node[1], name)
    if (node[0] === ':') return mentions(node[2], name)
    for (let i = 1; i < node.length; i++) if (mentions(node[i], name)) return true
    return false
  }

  const namedFunction = (name, value) => ['()', ['()', ['=>', null, ['{}', [';',
    ['let', name], ['=', name, value], ['return', name]
  ]]]], null]

  // A declared function's binding (`const name = value`, a `let` where the
  // module assigns the name another value) stands where the declaration `fn` does.
  const bindFn = (name, value, fn) => withLoc([opts.assigned?.(name) ? 'let' : 'const', withLoc(['=', name, withLoc(value, fn)], fn)], fn)
  // A function that reads `this` takes what its call hands it, as an object's method does (classes.js methodValue)
  const receives = (params, body) => usesThis(params) || usesThis(body)
  function hoistFnDecl(name, params, body, fn) {
    if (receives(params, body)) maker(params, body)
    if (receives(params, body)) return Object.assign(bindFn(name, withLoc(opts.receiving(params, body, 'function'), fn), fn), { _hoisted: true })
    const [p2, b2] = lowerArguments(params, functionBodyBlock(body))
    const decl = bindFn(name, within(fn, () => ['=>', transformParams(p2), withLoc(wrapArrowBody(b2), fn)]), fn)
    decl._hoisted = true
    return decl
  }

  /** The value of a generator ('gen') or an async function ('async', 'asyncgen'): the function that makes its machine. */
  const machine = (kind, params, body) => receives(params, body) ? opts.receiving(params, body, kind)
    : kind === 'gen' ? _gen.lowerGenerator(params, body)
    : transform(kind === 'async' ? _gen.lowerAsync(params, body) : _gen.lowerAsyncGen(params, body))
  const machineKind = (node) => node[0] === 'function*' ? 'gen' : node[1][0] === 'function*' ? 'asyncgen' : 'async'
  /** The binding of a declared generator or async function, or null for any other node. */
  const hoistMachine = (node) => {
    const fn = Array.isArray(node) && node[0] === 'async' ? node[1] : node
    if (!_gen || !Array.isArray(fn) || !fn[1] || fn[0] !== 'function*' && (fn === node || fn[0] !== 'function')) return null
    return bindFn(fn[1], within(fn, () => machine(machineKind(node), fn[2], fn[3])), node)
  }

  // A `using` declaration (ERM) lowers over the REST of its scope: a try whose
  // finally disposes its resources, last first, however the scope exits
  // (jzify/using.js). An `await using` belongs to an async body, which the
  // machine lowers (generators.js usingList): one reaching here is a module's.
  function lowerUsing(decl, remaining) {
    if (decl[0] === 'await using') err('`await using` outside an async function is not supported: it would need top-level await')
    return transformScope([';', ...resourceSteps(decl, remaining, null, true, names.genTemp)])
  }

  // A statement's position: a list's member, a body, a program. Here a colon labels
  // and braces are a block, whatever follows them (`L: f()`, `{ x }`, `{ L: f() }`);
  // an object's colons and braces take the expression path.
  function transformStatement(node) {
    if (isLabel(node)) {
      const labels = []
      let loop = node
      for (; isLabel(loop); loop = loop[2]) labels.push(loop[1])
      const made = Array.isArray(loop) && loop[0] === 'for' ? within(loop, () => iterated(loop[1], loop[2], labels)) : null
      return withLoc(made ?? ['label', node[1], transformStatement(node[2])], node)
    }
    if (Array.isArray(node) && node[0] === '{}') return transformBlock(node)
    // a block of one resource declaration, which the parser keeps as the declaration
    if (isResourceDecl(node)) return withLoc(['{}', lowerUsing(node, [])], node)
    return transform(node)
  }

  const isLabel = (n) => Array.isArray(n) && n[0] === ':' && typeof n[1] === 'string'

  // A for-of whose source makes its values as it goes: the steps and the loops over them, each loop under `labels`,
  // the statement's, outermost first (a `continue` of one goes on with the loop it stands in). Undefined for any other loop.
  function iterated(head, body, labels) {
    if (!_gen || !Array.isArray(head) || head[0] !== 'of') return
    const [, decl, source] = head
    if (Array.isArray(source)) {
      // for-of over a KNOWN generator call → while-next desugar (the generator
      // object is plain closures + a fixed-shape result record).
      if (source[0] === '()' && typeof source[1] === 'string' && _gen.isGenerator(source[1]))
        return transform(_gen.desugarForOfGenerator(decl, transform(source), body, names.genTemp, labels))
      // for-of over an iterator-HELPER CHAIN rooted at a known generator call
      // → one fused while-next loop (map/filter/take/drop compose in place).
      const chain = _gen.unwindChain(source)
      if (chain && chain.stages.length && chain.stages.every(st => !_gen.isTerminal(st.h))) {
        const x = names.genTemp('gx'), stmts = Array.isArray(body) && body[0] === ';' ? body.slice(1) : [body]
        return transform(_gen.fusedLoop(chain.root, chain.stages, names.genTemp, x, () => [_gen.bindTo(decl, x), ...stmts], [], [], labels))
      }
    }
    // for-of over an UNKNOWN source in an iterator-minting program → runtime
    // protocol fork (probe once, drive next() lazily, else indexed path).
    if (_gen.iterProto?.on) return transform(_gen.desugarForOfProtocol(decl, source, body, names.genTemp, labels))
  }

  // A block's statements lower as a list in the block's scope.
  function transformBlock(node) {
    const prior = enterBuiltinScope(node), outer = ctx.error.loc
    if (node.loc != null) ctx.error.loc = node.loc
    try {
      const inner = node[1]
      return withLoc(['{}', inner == null ? null : transformScope(Array.isArray(inner) && inner[0] === ';' ? inner : [';', inner])], node)
    } finally { leaveBuiltinScope(prior); ctx.error.loc = outer }
  }

  // A node is the current position while it lowers (ctx.js), and what it lowers to stands at its place.
  function transformScope(node) {
    const prior = enterBuiltinScope(node), outer = ctx.error.loc
    if (Array.isArray(node) && node.loc != null) ctx.error.loc = node.loc
    try { return withLoc(transformScopeInner(node), node) } finally { leaveBuiltinScope(prior); ctx.error.loc = outer }
  }

  function transformScopeInner(node) {
    if (!Array.isArray(node)) return transform(node)

    const op = node[0]
    const args = takeScopeArgs(node)
    try {
    if (op === 'function' && args[0]) return hoistFnDecl(args[0], args[1], args[2], node)
    const made = hoistMachine(node)
    if (made) return made
    if (op === 'class' && args[0]) return lowerClassDecl(...args)
    if (op === 'using' || op === 'await using') return lowerUsing([op, ...args], [])
    const bound = boundClass(node)
    if (bound) return lowerClassDecl(bound[1], bound[2][2], bound[2][3])

    if (op === ';') {
      const hoisted = [], rest = []
      for (let i = 0; i < args.length; i++) {
        const stmt = args[i]
        if (Array.isArray(stmt) && stmt[0] === 'function' && stmt[1]) {
          hoisted.push(hoistFnDecl(stmt[1], stmt[2], stmt[3], stmt))
          continue
        }
        const made = hoistMachine(stmt)
        if (made) {
          hoisted.push(made)
          continue
        }
        if (Array.isArray(stmt) && stmt[0] === 'class' && stmt[1]) {
          rest.push(...lowerClassDecl(stmt[1], stmt[2], stmt[3]).slice(1))
          continue
        }
        const bound = boundClass(stmt)
        if (bound) {
          rest.push(...lowerClassDecl(bound[1], bound[2][2], bound[2][3]).slice(1))
          continue
        }
        // `using` consumes the REST of the scope into its try body (disposal
        // runs at scope exit however the scope exits).
        if (isResourceDecl(stmt)) {
          rest.push(lowerUsing(stmt, args.slice(i + 1)))
          break
        }
        const t = transformStatement(stmt)
        if (fnDepth === 0) rest.push(...classHoists.splice(0))   // a class expression's shared functions
        if (t == null) continue
        if (Array.isArray(t) && (t[0] === 'const' || t[0] === 'let') && t._hoisted) {
          hoisted.push(t)
        } else if (Array.isArray(t) && t[0] === ';') {
          for (const s of t.slice(1)) {
            if (s != null) {
              if (Array.isArray(s) && (s[0] === 'const' || s[0] === 'let') && s._hoisted) hoisted.push(s)
              else rest.push(s)
            }
          }
        } else {
          rest.push(t)
        }
      }
      // ES hoists every import binding above any function body. jzify mirrors
      // that by floating imports ahead of hoisted function decls. A combo import
      // `import d, { n } from 'm'` parses as `[',', ['import',…], ['from',…]]`, so
      // match the comma-wrapped form too — otherwise its bindings land after the
      // hoisted functions that reference them ("X is not in scope").
      const isImportStmt = s => Array.isArray(s) &&
        (s[0] === 'import' || (s[0] === ',' && Array.isArray(s[1]) && s[1][0] === 'import'))
      const imports = rest.filter(isImportStmt)
      const nonImports = rest.filter(s => !isImportStmt(s))
      const all = dedupeRedecls([...imports, ...lastDeclared(hoisted), ...nonImports])
      return all.length === 0 ? null : all.length === 1 ? all[0] : [';', ...all]
    }

    const t = transformStatement(node)
    return classHoists.length && fnDepth === 0 ? [';', ...classHoists.splice(0), t] : t
    } finally {
      releaseScopeArgs(args)
    }
  }

  // Promise statics → the injected plain-jz runtime helpers.
  const P_STATIC = {
    resolve: '__p_resolve', reject: '__p_reject', all: '__p_all', race: '__p_race',
    allSettled: '__p_allSettled', any: '__p_any', try: '__p_try', withResolvers: '__p_withResolvers',
  }

  // Spread of a possibly-iterator value (iterator-minting programs only):
  // `...E` → `...__drain(E)` — pass-through for arrays/strings, materializes
  // machines/@@iterator providers. Array literals skip (statically safe).
  const wrapSpreadDrain = (e) => {
    if (!_gen?.iterProto?.on) return null
    const v = e[1]
    if (Array.isArray(v) && (v[0] === '[]' || v[0] == null)) return null
    return ['...', ['()', '__it_drain', transform(v)]]
  }
  const wrapArg = (a) => (Array.isArray(a) && a[0] === '...' && wrapSpreadDrain(a)) || transform(a)

  // A static accessor (classes.js: the `x__get` / `x__set` functions on the
  // class) named on its class, `S.x`, `S['x']` or `S?.x` (a class is never
  // missing): `['.', class, property]`, or null for any other node. A read
  // calls the getter. A store calls the setter with the value it assigns and
  // yields that value, as an assignment expression does; a compound or logical
  // store reads through the getter first (undefined without one), an increment
  // through a local's own `++` (the old number postfix, the new prefix).
  // Without a setter the store throws, as one to a getter-only property does
  // in strict code.
  const staticAccessorOf = (n, set) => {
    if (!Array.isArray(n) || typeof n[1] !== 'string') return null
    const prop = n[0] === '.' || n[0] === '?.' ? n[2] : n[0] === '[]' || n[0] === '?.[]' ? literalStringKey(n[2]) : null
    return typeof prop === 'string' && (opts.classStaticAccessor(n[1], prop + ACCESSOR_GET) || set && opts.classStaticAccessor(n[1], prop + ACCESSOR_SET)) ? ['.', n[1], prop] : null
  }
  const storeStatic = ([, cls, prop], op, rhs, postfix) => {
    const set = (v) => opts.classStaticAccessor(cls, prop + ACCESSOR_SET) ? ['()', ['.', cls, prop + ACCESSOR_SET], v]
      : ['throw', ['new', ['()', 'TypeError', [null, `Cannot set property ${prop} of a class which has only a getter`]]]]
    const call = (param, stmts, arg) => ['()', ['=>', ['()', param], ['{}', [';', ...stmts]]], arg]
    const v = names.genTemp('sv')
    const assigned = (value) => call(v, [set(v), ['return', v]], value)
    const read = ['.', cls, prop]
    if (op === '=') return transform(assigned(rhs))
    if (op === '||=' || op === '&&=' || op === '??=') return transform([op.slice(0, -1), read, assigned(rhs)])
    if (op === '++' || op === '--') {
      const r = names.genTemp('sv')
      return transform(postfix ? call(v, [['const', ['=', r, [op, v, null]]], set(v), ['return', r]], read)
        : call(v, [[op, v], set(v), ['return', v]], read))
    }
    return transform(assigned([op.slice(0, -1), read, rhs]))
  }

  // the class `n` reads the prototype of (`C.prototype`), or null
  const prototypeOf = (n) => Array.isArray(n) && n[0] === '.' && n[2] === 'prototype' && typeof n[1] === 'string' ? opts.prototypeOf(n[1]) : null
  // `C.prototype.m` and `C.prototype['m']`, `C` a class of the module (classes.js prototypeMember): [class, member], or null
  const prototypeRead = (n) => {
    if (!Array.isArray(n) || n.length !== 3 || n[0] !== '.' && n[0] !== '?.' && n[0] !== '[]' && n[0] !== '?.[]') return null
    const member = n[0] === '[]' || n[0] === '?.[]' ? literalStringKey(n[2]) : n[2], cls = typeof member === 'string' ? prototypeOf(n[1]) : null
    return cls === null ? null : [cls, member]
  }
  const member = (n) => {
    const read = prototypeRead(n)
    if (read) return read[1] === 'constructor' ? read[0] : opts.prototypeMember(read[0], read[1])
    if (prototypeOf(n)) opts.outside(JC.prototypeRead)
    if ((n[0] === '.' || n[0] === '?.') && n[2] === 'prototype' && !opts.builtinRoot(n[1])) opts.outside(JC.prototypeValue)
    if ((n[0] === '.' || n[0] === '?.') && n[2] === '__proto__') opts.outside(JC.protoValue)
    if (n[0] === '.' && n[1] === 'Reflect' && !ctx.transform.open && !shadowsBuiltin('Reflect')) opts.outside(JC.reflect)
  }
  // `{ __proto__: p }` names what the literal inherits from, no property of its own (ECMA-262 B.3.1): null is nothing.
  const withoutProto = (args) => {
    const items = Array.isArray(args[0]) && args[0][0] === ',' ? args[0].slice(1) : args
    const at = items.findIndex(p => Array.isArray(p) && p[0] === ':' && p[1] === '__proto__')
    if (at < 0) return args
    if (!(Array.isArray(items[at][2]) && items[at][2][0] == null && items[at][2][1] === null)) opts.outside(JC.protoValue)
    const rest = items.filter((_, i) => i !== at)
    return rest.length > 1 ? [[',', ...rest]] : rest.length ? rest : [null]
  }
  // A function that stores to its `this` may be a constructor: one that only its name's `new` or a value's tells.
  const maker = (params, body) => { if (storesThis(params) || storesThis(body)) note(MAKER) }

  const handlers = {
    'delete'(target) { if (staticAccessorOf(ungroup(target), true)) opts.outside(JC.accessorRemoved) },
    '.'(obj, prop) { return obj === 'Symbol' && prop === 'for' && _gen && !_gen.iterProto?.std && !shadowsBuiltin('Symbol') ? '__sym_for' : member(['.', obj, prop]) },
    '?.'(obj, prop) { return member(['?.', obj, prop]) },
    '?.[]'(obj, key) { return member(['?.[]', obj, key]) },

    // async function/arrow → (a, b) => (function* (a, b) …)(a, b), a machine driving itself
    'async'(inner) {
      if (!_gen || !Array.isArray(inner)) return
      if (inner[0] === 'function*' || inner[0] === 'function') {
        const [, name, params, body] = inner
        const value = within(inner, () => machine(inner[0] === 'function*' ? 'asyncgen' : 'async', params, body))
        return name && (mentions(body, name) || mentions(params, name)) ? namedFunction(name, value) : value
      }
      if (inner[0] === '=>') {
        const params = Array.isArray(inner[1]) && inner[1][0] === '()' ? inner[1][1] : inner[1]
        // A CONCISE arrow body (`async () => expr`, no braces) is an implicit
        // return of `expr` — but the machine factory below is a real `function*`,
        // whose body is always statement-shaped (real generators have no concise
        // form). A block body (`{ … }`, always parsed with a leading '{}' node —
        // even a parenthesized object literal `({x:1})` parses as `['()', obj]`,
        // never bare '{}') passes through untouched; anything else gets wrapped
        // into an explicit `return`, the same shape a single-statement function
        // body already carries (prepare/parse strip its '{}' too — see async.js's
        // header). Without this, the bare expression spliced straight into the
        // state machine runs as a discarded expression-statement: the settled
        // value is silently lost (concise-body heap/number resolves undefined).
        const body = Array.isArray(inner[2]) && inner[2][0] === '{}' ? inner[2] : ['return', inner[2]]
        return transform(_gen.lowerAsync(params, body))
      }
    },

    '()'(callee, ...rest) {
      if (callee === '__ctor' && prototypeOf(rest[0])) return rest[0][1]
      if (prototypeRead(callee)) err('jzify: ' + JC.prototypeRead)   // called on the prototype itself
      if (Array.isArray(callee) && callee[0] === '.' && (callee[2] === 'call' || callee[2] === 'apply') && typeof callee[1] === 'string' && opts.namesClass(callee[1])) err('jzify: ' + JC.classOnReceiver)
      const read = Array.isArray(callee) && callee[0] === '.' && callee[2] === 'call' ? prototypeRead(callee[1]) : null
      if (read && read[1] !== 'constructor' && rest.length === 1) {
        const args = Array.isArray(rest[0]) && rest[0][0] === ',' ? rest[0].slice(1) : [rest[0] ?? []]
        if (!(Array.isArray(args[0]) && args[0][0] === '...'))
          return transform(['()', opts.prototypeMember(...read, true), args.length === 1 ? args[0] : [',', ...args]])
      }
      // an `import()` of a literal specifier hoisted (index.js hoistDynamicImports);
      // a specifier computed at run time names no module of the graph
      if (callee === 'import' && !shadowsBuiltin('import'))
        err('jzify: import() takes one string literal – jz resolves the module graph at compile time, so a specifier computed at run time names no module (and import options are unsupported); write `import(\'./x.js\')`')
      // Promise API rides the async runtime (`jz:async`): new Promise(fn)
      // arrives here as a plain call (the `new` handler unwraps unknown
      // ctors), statics by name.
      if (_gen) {
        if (callee === 'Promise' && !shadowsBuiltin('Promise') && rest.length) {
          return ['()', '__p_exec', ...rest.map(a => a == null ? a : transform(a))]
        }
        if (Array.isArray(callee) && callee[0] === '.' && callee[1] === 'Promise' &&
            !shadowsBuiltin('Promise') && P_STATIC[callee[2]]) {
          return ['()', P_STATIC[callee[2]], ...rest.map(a => a == null ? a : transform(a))]
        }
        // queueMicrotask(fn) IS the runtime's job queue: a job of its own
        // (`__job(fn, 0, …)`, called with no arguments), drained at the same
        // boundaries promise jobs are; the arguments after fn are evaluated in
        // the slot the job ignores. Evaluates to undefined per spec.
        if (callee === 'queueMicrotask' && !shadowsBuiltin('queueMicrotask') && rest.length) {
          const args = rest[0] == null ? ['undefined'] : Array.isArray(rest[0]) && rest[0][0] === ',' ? rest[0].slice(1).map(transform) : [transform(rest[0])]
          const [fn, ...extra] = args
          return ['()', [',', ['()', '__job', [',', fn, [null, 0], extra.length ? [',', ...extra, 'undefined'] : 'undefined']], 'undefined']]
        }
      }
      // `x.nextTick(f, …args)` where `x` may be the host's `process` is the runtime's (src/std/tick.js): the ticks
      // run ahead of the promise jobs, and an argument stays the program's own value, not the host's copy of it.
      if (_gen && !_gen.iterProto?.std && opts.hostTicks() && Array.isArray(callee) && callee[0] === '.' && callee[2] === 'nextTick' && isNamePath(callee[1]) && rest.length) {
        const named = callee[1] === 'process', own = named && !shadowsBuiltin('process'), items = rest[0] == null ? [] : Array.isArray(rest[0]) && rest[0][0] === ',' ? rest[0].slice(1) : [rest[0]]
        if (own || !named && !(Array.isArray(items[0]) && items[0][0] === '...')) {
          const [fn = [null, undefined], ...given] = items.map(transform), at = transform(callee[1])
          return ['()', '__tick', [',', own ? [null, true] : ['===', at, 'process'], own ? [null, null] : at, fn, ['[]', given.length === 0 ? null : given.length === 1 ? given[0] : [',', ...given]]]]
        }
      }
      // `Object.defineProperties(o, { k: d, … })` with a literal map is each
      // property's `Object.defineProperty(o, 'k', d)` in order, and `o`; with
      // another, each of the keys the map has when the call runs.
      if (Array.isArray(callee) && callee[0] === '.' && callee[1] === 'Object' && callee[2] === 'defineProperties' && !shadowsBuiltin('Object')) {
        const a = rest.length === 1 && Array.isArray(rest[0]) && rest[0][0] === ',' ? rest[0].slice(1) : rest
        const entries = a.length === 2 && Array.isArray(a[1]) && a[1][0] === '{}' ? objectLiteralEntries(a[1].slice(1)) : null
        if (entries && entries.every(e => Array.isArray(e) && e[0] === ':' && typeof e[1] === 'string')) {
          const t = names.genTemp('dps')
          return transform(['()', ['=>', ['()', t], ['{}', [';',
            ...entries.map(e => ['()', ['.', 'Object', 'defineProperty'], [',', t, [null, e[1]], e[2]]]),
            ['return', t]]]], a[0]])
        }
        if (a.length === 2 && !a.some(x => Array.isArray(x) && x[0] === '...')) {
          const t = names.genTemp('dps'), map = names.genTemp('dpm'), k = names.genTemp('dpk')
          return transform(['()', ['=>', ['()', [',', t, map]], ['{}', [';',
            ['for', ['of', ['const', k], ['()', ['.', 'Object', 'keys'], map]], ['()', ['.', 'Object', 'defineProperty'], [',', t, k, ['[]', map, k]]]],
            ['return', t]]]], [',', ...a]])
        }
        err('jzify: `Object.defineProperties(o, map)` takes two arguments')
      }
      // A description no literal fixes rides the jz-source std module
      // `jz:symbol` (src/std/symbol.js), which makes the identity itself; a
      // literal one is a constant of the identity (module/symbol.js).
      if (callee === 'Symbol' && _gen && !_gen.iterProto?.std && !shadowsBuiltin('Symbol')) {
        const first = Array.isArray(rest[0]) && rest[0][0] === ',' ? rest[0][1] : rest[0]
        if (first != null && first !== 'undefined' && !(Array.isArray(first) && first[0] == null && first.length === 2))
          return ['()', '__sym_new', ...rest.map(a => a == null ? a : transform(a))]
      }
      // A key only the run knows is interned there too.
      if (Array.isArray(callee) && callee[0] === '.' && callee[1] === 'Symbol' && callee[2] === 'for' && _gen && !_gen.iterProto?.std && !shadowsBuiltin('Symbol')) {
        const first = Array.isArray(rest[0]) && rest[0][0] === ',' ? rest[0][1] : rest[0]
        return Array.isArray(first) && first[0] === 'str' || Array.isArray(first) && first[0] == null && typeof first[1] === 'string' ? ['()', callee, ...rest]
          : ['()', '__sym_for', ...rest.map(a => a == null ? a : transform(a))]
      }
      // `RegExp(x)` makes a pattern as `new` does (22.2.4.1)
      if (callee === 'RegExp' && !shadowsBuiltin('RegExp')) return ['new', ['()', 'RegExp', ...rest.map(a => a == null ? a : transform(a))]]
      // URLSearchParams rides the jz-source std module `jz:usp` (src/std/usp.js);
      // `new URLSearchParams(x)` unwraps to this same call via the `new` handler.
      if (callee === 'URLSearchParams' && !shadowsBuiltin('URLSearchParams') && _gen) {
        return ['()', '__usp_new', ...rest.map(a => a == null ? a : transform(a))]
      }
      // `Buffer(x)` and `new Buffer(x)`, which Node deprecates (std/buffer.js `__buffer`)
      if (typeof callee === 'string' && opts.stdExport?.(callee) === 'Buffer') return ['()', '__buffer', ...rest.map(a => a == null ? a : transform(a))]
      // Constructors consume protocol values one entry at a time: entry errors
      // close the iterator before its next step. The runtime retains native copies.
      // An empty constructor (`new Map()`, the parser's lone null) consumes
      // nothing and keeps its own allocation: the helper's result is one cell
      // every call shares, and a program's every empty collection in it would
      // read as one.
      if (_gen?.iterProto?.on && !_gen.iterProto.std && (callee === 'Map' || callee === 'Set') && !shadowsBuiltin(callee) && rest.some(a => a != null))
        return transform(['()', callee === 'Map' ? '__it_map' : '__it_set', ...rest])
      // Terminal iterator helper (toArray/reduce/forEach/some/every/find) on a
      // chain rooted at a known generator call → fused IIFE loop.
      if (_gen && Array.isArray(callee) && callee[0] === '.') {
        const chain = _gen.unwindChain(['()', callee, ...rest])
        if (chain && chain.stages.length && _gen.isTerminal(chain.stages[chain.stages.length - 1].h)) {
          const fused = _gen.fuseTerminal(chain, names.genTemp)
          if (fused) return transform(fused)
        }
      }
      // `E[Symbol.iterator]()` is the iterator over E (`__it_from`): an
      // indexed value's own (an array, a string, a typed array, a collection's
      // snapshot view), a provider's `@@iterator` result, a machine itself.
      // The protocol desugars' own probe calls stay member calls (`probe`:
      // the member was found), and so do the runtime's (`jz:` modules), where
      // __it_from is defined.
      if (_gen && !_gen.iterProto?.std && Array.isArray(callee) && callee[0] === '.' && callee[2] === '@@iterator' &&
          !callee.probe && rest.every(a => a == null))
        return ['()', '__it_from', transform(callee[1])]
      // Array.from over iterator values (iterator-minting programs only):
      // protocol values materialize via __it_arr; arrays copy; array-likes
      // build by length. `Array.from(x, fn)` maps the materialized array.
      if (_gen?.iterProto?.on && Array.isArray(callee) && callee[0] === '.' &&
          callee[1] === 'Array' && !shadowsBuiltin('Array') && callee[2] === 'from' && rest.length === 1) {
        const args = Array.isArray(rest[0]) && rest[0][0] === ',' ? rest[0].slice(1) : [rest[0]]
        const drained = ['()', '__it_arr', transform(args[0])]
        if (args.length >= 2) return ['()', ['.', drained, 'map'], transform(args[1])]
        return drained
      }
      // spread ARG of a possibly-iterator value → __drain (iterator programs only)
      if (_gen?.iterProto?.on && rest.length === 1 && Array.isArray(rest[0])) {
        const args = rest[0]
        if (args[0] === ',' && args.slice(1).some(x => Array.isArray(x) && x[0] === '...'))
          return ['()', transform(callee), [',', ...args.slice(1).map(wrapArg)]]
        if (args[0] === '...') {
          const w = wrapSpreadDrain(args)
          if (w) return ['()', transform(callee), w]
        }
      }
      // (a call of a named function written there, its parentheses around the function or around the call:
      // `(function f() {…})(x)`, `(function f() {…}(x))`. A node of one operand is the parentheses alone, no call:
      // read as one, the second form's call was taken for the function and the function came back uncalled.)
      const written = Array.isArray(callee) && callee[0] === '()' && callee.length === 2 ? callee[1] : callee
      if (rest.length && Array.isArray(written) && written[0] === 'function' && written[1]) {
        const [, name, params, body] = written
        const [p2, b2] = lowerArguments(params, functionBodyBlock(body))
        // `(function name(){…})(args)` — the named binding must be lowered as a
        // self-contained EXPRESSION (it can sit in concise-arrow-body / argument
        // position), so wrap the `let name = arrow; name(args)` in a block IIFE
        // rather than emitting a bare `;`-sequence. A statement-sequence in
        // expression position never reaches the `'=>'` handler's block-wrap (that
        // runs before this transform), and emit miscompiles a `let`-closure decl in
        // a concise `;`-body. Mirrors the bare-`function name` lowering below.
        return ['()', ['=>', null, ['{}', [';',
          ['let', ['=', name, within(written, () => ['=>', transformParams(arrowParams(p2)), wrapArrowBody(b2)])]],
          ['return', ['()', name, ...rest.map(transform)]],
        ]]], null]
      }
    },

    'function'(name, params, body) {
      const own = receives(params, body), [p2, b2] = own ? [] : lowerArguments(params, functionBodyBlock(body))
      // (a method's shorthand parses with no name: it has no `prototype`)
      if (own && name !== null) maker(params, body)
      const arrow = own ? opts.receiving(params, body, 'function') : ['=>', transformParams(p2), wrapArrowBody(b2)]
      if (name === null) prototypeless(arrow, params)
      // The name of a named function expression binds only inside its body. A
      // body that never mentions it (`fn.coefs = function coefs () {}`, named
      // for stack traces) is the plain arrow, which keeps the property lift.
      if (name && !mentions(body, name) && !mentions(params, name)) return arrow
      if (name) {
        return namedFunction(name, arrow)
      }
      return arrow
    },

    '=>'(params, body) {
      let b = body
      if (Array.isArray(b) && b[0] === '{}' && b.length === 2) {
        const inner = b[1]
        if (inner != null && !(Array.isArray(inner) && inner[0] === ';')) {
          b = ['{}', [';', inner]]
        }
      }
      const [p2, b2] = lowerArguments(params, b)
      // `=> {` opens a body (an object the arrow returns comes parenthesized), and so
      // do the braces lowerArguments puts around an expression it binds parameters ahead of
      const block = Array.isArray(b2) && b2[0] === '{}' && (b2 !== b || Array.isArray(b) && b[0] === '{}')
      return prototypeless(['=>', transformParams(p2), inFunction(() => block ? transformBlock(b2) : transform(b2))], params)
    },

    'class'(name, heritage, body) { return lowerClass(name, heritage, body) },

    'var'(...args) {
      return ['let', ...args.map(transform)]
    },

    'function*'(name, params, body, agen) {
      // Expression form (`let g = function* () {…}`). Named statement forms are
      // hoisted in transformScope like plain function declarations. An async
      // generator's body arrives as `['function*', null, params, body, 'async']`.
      if (!_gen) return
      const value = agen == null ? machine('gen', params, body) : _gen.lowerGenerator(params, body, agen === 'async', true)
      return name && (mentions(body, name) || mentions(params, name)) ? namedFunction(name, value) : value
    },

    '[]'(payload, idx) {
      // 2-arg form is INDEXING (obj[key]) — not ours. The 1-arg form is the
      // array LITERAL: rewrite a spread of a generator / helper chain into a
      // spread of the FUSED toArray (a plain array) — the existing
      // array-spread machinery takes it from there. In an iterator-minting
      // program, any OTHER spread of a non-literal wraps in __drain (returns
      // the value untouched unless it's an iterator — then materializes it).
      if (idx !== undefined) return member(['[]', payload, idx])
      if (!_gen) return
      const rewrite = (e) => {
        if (!Array.isArray(e) || e[0] !== '...') return null
        if (Array.isArray(e[1])) {
          const chain = _gen.unwindChain(e[1])
          if (chain && (!chain.stages.length || !_gen.isTerminal(chain.stages[chain.stages.length - 1].h))) {
            const fused = _gen.fuseTerminal({ root: chain.root, stages: [...chain.stages, { h: 'toArray', args: [] }] }, names.genTemp)
            if (fused) return ['...', transform(fused)]
          }
        }
        return wrapSpreadDrain(e)
      }
      if (payload === undefined) return
      if (Array.isArray(payload) && payload[0] === ',') {
        // Keep the completed walk even when no spread rewrites: falling back
        // to the generic walk would lower every nested literal a second time.
        return ['[]', rewriteChildren(payload, e => rewrite(e) ?? transform(e))]
      }
      const one = rewrite(payload)
      if (one) return ['[]', one]
    },

    '='(lhs, rhs) {
      if (isDestructurePat(lhs)) return ['=', transformPattern(lhs), transform(rhs)]
      // a store the prototype fold left (classes.js foldPrototypeStores): a class, lowered either way, has no prototype to take it
      if (Array.isArray(lhs) && (lhs[0] === '.' || lhs[0] === '[]') && Array.isArray(lhs[1]) && lhs[1][0] === '.' && lhs[1][2] === 'prototype'
          && typeof lhs[1][1] === 'string' && opts.isClass(lhs[1][1]) || prototypeOf(lhs))
        err('jzify: ' + JC.prototypeStore)
    },

    'switch'(disc, ...cases) {
      const clean = cases.map(c => {
        if (c[0] === 'case') return ['case', c[1], normalizeCaseBody(c[2])]
        if (c[0] === 'default') return ['default', normalizeCaseBody(c[1])]
        return c
      })
      return transformSwitch(disc, clean)
    },

    '=='(a, b) { const own = methodOverrideHasOwn(a, b); if (own) return ['!', own]; return isLent(a) || isLent(b) ? 1 : ['==', transform(a), transform(b)] },
    '!='(a, b) { const own = methodOverrideHasOwn(a, b); if (own) return own; return isLent(a) || isLent(b) ? 0 : ['!=', transform(a), transform(b)] },
    '==='(a, b) { const own = methodOverrideHasOwn(a, b); if (own) return ['!', own]; if (isLent(a) || isLent(b)) return 1 },
    '!=='(a, b) { const own = methodOverrideHasOwn(a, b); if (own) return own; if (isLent(a) || isLent(b)) return 0 },

    'new'(ctor, ...cargs) {
      const name = Array.isArray(ctor) && ctor[0] === '()' && ctor.length > 2
        ? groupedName(ctor[1]) : groupedName(ctor)
      // A URL the run gives the text of is the host's to read; `new URL('./x', import.meta.url)` is a text of the build.
      if (name === 'URL' && !shadowsBuiltin('URL') && ctx.transform.targetProfile?.envImports && !ctx.transform.strict) {
        const given = Array.isArray(ctor) && ctor[0] === '()' ? ctor[2] : null, args = given == null ? [] : Array.isArray(given) && given[0] === ',' ? given.slice(1) : [given]
        const base = args[1]
        if (!(Array.isArray(base) && base[0] === '.' && base[2] === 'url' && Array.isArray(base[1]) && base[1][0] === '.' && base[1][1] === 'import' && base[1][2] === 'meta'))
          return ['()', '__host_new', [',', transform(['.', 'globalThis', 'URL']), ...args.map(transform)]]
      }
      // Preserve `new` for native constructors the compiler resolves under its own
      // `new` handler (prepare/index.js): typed arrays/Array/RegExp need the `new`
      // form, and `new URL(rel, import.meta.url)` lowers to a static href string there.
      // User classes (lowered to factory arrows by jzify) become plain calls below.
      if (typeof name === 'string' && (TYPED_ARRAYS.has(name) || name === 'Array' ||
          name === 'SharedArrayBuffer' || name === 'RegExp' || name === 'URL'))
        return ['new', name === 'RegExp' && Array.isArray(ctor) ? ['()', 'RegExp', ...ctor.slice(2).map(a => a == null ? a : transform(a))] : transform(ctor), ...cargs.map(transform)]
      // paren-less `new URLSearchParams` (ctor arrives as a bare string —
      // the call-node form unwraps through the '()' handler below)
      if (name === 'URLSearchParams' && !shadowsBuiltin('URLSearchParams') && typeof ctor === 'string' && _gen) {
        return ['()', '__usp_new']
      }
      // A host constructor (a global no scope of the module declares, or a member
      // of a host global): constructed on the host (module/web.js `__host_new`).
      const callee = Array.isArray(ctor) && ctor[0] === '()' && ctor.length > 2 ? ctor[1] : ctor
      const argNode = Array.isArray(ctor) && ctor[0] === '()' ? ctor[2] : cargs.length === 1 ? cargs[0] : cargs.length ? [',', ...cargs] : null
      const items = argNode == null ? [] : Array.isArray(argNode) && argNode[0] === ',' ? argNode.slice(1) : [argNode]
      if (hostCtor(callee))
        return ['()', '__host_new', items.length ? [',', transform(callee), ...items.map(transform)] : transform(callee)]
      // A callee that is no constructor (an arrow, a method, an async function,
      // a generator, a builtin function) throws a TypeError once the callee
      // and the arguments are evaluated (ECMA-262 13.3.5.1.1 EvaluateNew).
      // (a builtin is read with no effect: not evaluated)
      const builtin = builtinNonCtor(callee)
      if (builtin || opts.nonConstructor?.(callee))
        return ['()', ['=>', ['()', null], ['{}', [';', ...(builtin ? [] : [transform(callee)]),
          ...items.map(a => Array.isArray(a) && a[0] === '...' ? ['[', transform(a)] : transform(a)),
          ['throw', ['new', ['()', 'TypeError', [null, `${calleeText(callee)} is not a constructor`]]]]]]], null]
      // A constructor a variable or parameter holds (`const R = Response`, a
      // class the host passes in): the host constructs one that is a host
      // value, as `new` does; a value of the program (a class's factory) is
      // called. Each arm evaluates the arguments once, after the callee.
      // A binding of a generator's or an async function's machine is a field of
      // its frame (`nameOf`): read twice, which reads nothing else.
      const bound = opts.nameOf(callee)
      if (bound !== null && opts.isValue(bound) && !opts.programCallable(bound) && !opts.classBrand(spelled(bound))
          && ctx.transform.targetProfile?.envImports && !ctx.transform.strict) {
        note(HELD)
        const args = items.map(transform)
        return ['?', ['__ptr_is', callee, [null, PTR.EXTERNAL]],
          ['()', '__host_new', [',', cloneNode(callee), ...args]],
          ['()', cloneNode(callee), args.length ? [',', ...args.map(cloneNode)] : null]]
      }
      if (typeof name === 'string' && opts.makesInstance(name)) opts.outside(JC.newOrdinary)
      if (typeof name !== 'string' || opts.isValue?.(name) && !opts.classBrand(name) && !opts.ordinaryFunction(name)) note(HELD)
      if (Array.isArray(ctor) && ctor[0] === '()') return transform(ctor)
      return ['()', transform(ctor), ...(cargs.length ? cargs.map(transform) : [null])]
    },

    'instanceof'(val, ctor) {
      const rawName = groupedName(ctor) ?? opts.nameOf(ctor)
      // A known user class keeps its identity even when named like a builtin.
      const brand = typeof rawName === 'string' ? opts.classBrand(spelled(rawName)) : null
      if (brand) return ['instanceof', transform(val), brand]
      // One whose instances jz does not model: an ordinary function the module
      // declares (`new F()` calls it) or a class it lowers to plain objects (a
      // nested one, one of a dynamic base): nothing tells its instances apart.
      if (typeof rawName === 'string' && (opts.isClass(rawName) || opts.ordinaryFunction?.(rawName)))
        err(`instanceof: unsupported right-hand side (got "${spelled(rawName)}"); jz models no instances of ${opts.isClass(rawName) ? 'a class it lowers to plain objects' : 'an ordinary function: `new` of one calls it'}`)
      if (typeof rawName !== 'string' || opts.isValue(rawName) || opts.isBound(rawName)) note(ASKED)
      // Other shadowed values have no builtin prototype authority.
      if (typeof rawName === 'string' && shadowsBuiltin(rawName))
        return ['instanceof', transform(val), transform(ctor)]
      // promise-shape probe — promises are fixed-shape objects, no ctor chain
      if (ctor === 'Promise' && _gen)
        return asked(val, (v) => ['&&', ['!=', v, [null, null]], ['==', ['.', v, '__p'], [null, 1]]])
      // iterator-shape probe — anything driving the protocol (a callable next)
      // is an Iterator to jz; arrays/strings probe false (no `next` prop).
      if (ctor === 'Iterator' && _gen)
        return asked(val, (v) => ['&&', ['&&', ['!=', v, [null, null]], ['===', ['typeof', v], [null, 'object']]], ['!=', ['.', v, 'next'], [null, null]]])
      // Every representable callable reports typeof 'function'.
      if (ctor === 'Function') {
        const t0 = transform(val)
        return ['===', ['typeof', t0], [null, 'function']]
      }
      const t = transform(val)
      const name = rawName
      // Array/Map/Set/TypedArray/ArrayBuffer/Error-family: hand off to the sound
      // core machinery instead of guessing here (see CORE_INSTANCEOF_ALLOW above)
      // — same op, same RHS, same answer as strict mode.
      if (name === 'Object' || name === 'SharedArrayBuffer' || typeof name === 'string' && CORE_INSTANCEOF_ALLOW.has(name))
        return ['instanceof', t, name]
      // Prepare owns namespace aliases and rejects unsupported constructor values.
      return ['instanceof', t, transform(ctor)]
    },

    // A power of BigInts, told by what is written: a multiplication a bit of the exponent (src/std/bigint.js)
    '**'(a, b) { if (writesBigInt(a) || writesBigInt(b)) return ['()', '__big_pow', [',', transform(a), transform(b)]] },
    '**='(a, b) { if (typeof a === 'string' && writesBigInt(b)) return ['=', a, ['()', '__big_pow', [',', a, transform(b)]]] },

    'if'(cond, then, els) {
      const out = ['if', transform(cond), transformStatement(then)]
      if (els != null) out.push(transformStatement(els))
      return out
    },
    'while'(cond, body) { return ['while', transform(cond), transformStatement(body)] },
    'try'(body, ...clauses) {
      return ['try', transformStatement(body), ...clauses.map((c) => {
        if (c[0] !== 'catch') return ['finally', transformStatement(c[1])]
        // (what it catches is the clause's own, around a body of one statement too)
        const prior = enterBuiltinScope(c)
        try { return ['catch', transform(c[1]), transformStatement(c[2])] } finally { leaveBuiltinScope(prior) }
      })]
    },

    'do'(body, cond) { return ['do', transformStatement(body), transform(cond)] },

    // The classic for-head `[';', init, cond, step]` is a fixed 3-slot structure,
    // NOT a statement sequence. Transform each slot individually and keep null slots
    // in place. Without this handler, `for` falls to the generic recurse, the head
    // hits the `;` handler (transformScope), and an empty `init` (null) is dropped as
    // an empty statement — shifting cond→init/step→cond and miscompiling the loop
    // (`for (; i < n; i++)` ran zero/garbage iterations). for-of/for-in heads aren't
    // `;`-lists, so they pass through transform unchanged.
    'for'(head, body) {
      const made = iterated(head, body)
      if (made) return made
      // 'of-idx' — the protocol fork's array arm: plain indexed for-of, no re-fork.
      // (the other arm has the body too: what is lowered from it here stands in nodes of its own)
      if (Array.isArray(head) && head[0] === 'of-idx')
        return ['for', cloneNode(transform(['of', head[1], head[2]])), cloneNode(transformStatement(body))]
      if (Array.isArray(head) && head[0] === ';' && isResourceDecl(head[1]))
        return lowerUsing(head[1], [['for', [';', null, head[2], head[3]], body]])
      if (Array.isArray(head) && head[0] === ';')
        return ['for', [';', ...head.slice(1).map(s => s == null ? s : transform(s))], transformStatement(body)]
      // for-in with a DESTRUCTURING decl head (`for (let [x, y = d] in o)` —
      // the KEY STRING destructures): bind the key to a temp and let the
      // ordinary let-pattern lowering handle it at the body top. Patterns are
      // jzify's job — prepare's for-in lowering synthesizes a raw
      // `let PATTERN = key` that nothing downstream destructures ('x' is not
      // in scope; test262 for-in scope-body-lex-*).
      if (Array.isArray(head) && head[0] === 'in') {
        const decl = head[1]
        const isDecl = Array.isArray(decl) && (decl[0] === 'let' || decl[0] === 'const')
        const pat = isDecl ? decl[1] : null
        if (pat && isDestructurePat(pat)) {
          const t = names.genTemp('fkp')
          const bodyStmts = Array.isArray(body) && body[0] === ';' ? body.slice(1) : [body]
          return transform(['for', ['in', [decl[0], t], head[2]],
            [';', [decl[0], ['=', pat, t]], ...bodyStmts]])
        }
      }
      return ['for', transform(head), transformStatement(body)]
    },

    // A bare statement sequence is a block scope too. `parse` only wraps
    // function/arrow bodies in `{}`; loop/conditional bodies arrive as a raw
    // `;`. Route them through transformScope so `function` declarations nested
    // in a loop/if body get hoisted (→ block-top `const f = arrow`) instead of
    // falling to the discard-IIFE path, which would scope the name inside the
    // IIFE and leave later `f()` references dangling.
    ';'(...args) { return transformScope([';', ...args]) },

    // Braces in an expression's position: an object literal (a statement's go to transformBlock).
    '{}'(...args) {
      args = withoutProto(args)
      const withAccessors = opts.lowerObjectLiteralAccessors?.()(args)
      if (withAccessors) args = withAccessors
      const loweredObject = lowerObjectLiteralThis(args)
      if (loweredObject) return loweredObject

      return ['{}', ...args.map(a => transform(a) ?? a)]
    },

    'export'(inner) {
      if (Array.isArray(inner) && inner[0] === 'function' && inner[1]) {
        return ['export', hoistFnDecl(inner[1], inner[2], inner[3], inner)]
      }
      // `export function* g` / `export async function f` / `export async function* g`:
      // the same const bindings the statement-level hoist makes, exported
      const made = hoistMachine(inner)
      if (made) return ['export', made]
      const bound = boundClass(inner), cls = bound ? [, bound[1], bound[2][2], bound[2][3]] : Array.isArray(inner) && inner[0] === 'class' && inner[1] ? inner : null
      if (cls) {
        const decl = lowerClassDecl(cls[1], cls[2], cls[3])
        return [';', ...decl.slice(1).map(s => Array.isArray(s) && s[0] === 'let' && s[1][1] === cls[1] ? ['export', s] : s)]
      }
      if (Array.isArray(inner) && inner[0] === 'default' && Array.isArray(inner[1]) && inner[1][0] === 'function' && inner[1][1]) {
        // Route a named default-export function through the named-export path: a bare
        // `const NAME` lifted in a bundled module loses its recursive self-reference
        // (the default-alias resolver renames the func but not in-body call sites),
        // so the function is dropped. Exporting NAME as a named binding makes prepare
        // mangle it and resolve self-calls correctly; alias `default` to it.
        const decl = hoistFnDecl(inner[1][1], inner[1][2], inner[1][3], inner[1])
        return [';', ['export', decl], ['export', ['{}', ['as', inner[1][1], 'default']]]]
      }
      if (Array.isArray(inner) && inner[0] === 'default' && Array.isArray(inner[1]) && inner[1][0] === 'class') {
        // (one with no name takes one: an import then finds the class its binding holds, as a named one's)
        const name = inner[1][1] || names.genTemp('class')
        return [';', ...lowerClassDecl(name, inner[1][2], inner[1][3]).slice(1), ['export', ['default', name]]]
      }
      return ['export', transform(inner)]
    },
  }

  function transform(node) {
    const prior = enterBuiltinScope(node), outer = ctx.error.loc
    if (Array.isArray(node) && node.loc != null) ctx.error.loc = node.loc
    try { return withLoc(transformInner(node), node) } finally { leaveBuiltinScope(prior); ctx.error.loc = outer }
  }

  function transformInner(node) {
    if (node == null || typeof node !== 'object' || !Array.isArray(node)) return node
    const op = node[0]
    if (op == null) return node
    // a static accessor, stored through its setter (a postfix step carries a third slot, null) or read through its getter
    const write = MUTATE_OPS.has(op), at = staticAccessorOf(write ? node[1] : node, write)
    if (at) return write ? storeStatic(at, op, node[2], node[2] === null) : ['()', ['.', at[1], at[2] + ACCESSOR_GET], null]
    const h = handlers[op]
    let result
    if (h) {
      switch (node.length) {
        case 1: result = h(); break
        case 2: result = h(node[1]); break
        case 3: result = h(node[1], node[2]); break
        case 4: result = h(node[1], node[2], node[3]); break
        case 5: result = h(node[1], node[2], node[3], node[4]); break
        default: result = h(...node.slice(1))
      }
      if (result != null) return result
    }
    return rewriteChildren(node, transform)
  }

  return { transform, transformScope, transformStatement, transformParams }
}
