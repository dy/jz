// A function's properties are the function value's own: they live in the table
// its pointer keys (module/collection.js __dyn_set), so a function read as a
// value stays callable, `typeof` says 'function', and every name for it sees
// one set of properties. Where the function never escapes, the plan dissolves
// them into module globals (plan/scope.js flattenFuncNamespaces).
import test from 'tst'
import { is, ok, throws } from 'tst/assert.js'
import { levels, belowOpt, onWasi, onKernel } from './_matrix.js'
import { oracle, jz, compile } from './util.js'
import { population, sampled } from './_population.js'

const show = (v) => JSON.stringify(v, (k, x) => x === undefined ? '<undefined>' : x)
const agree = (cases) => {
  for (const [name, src, ...args] of cases) for (const optimize of levels(0, 2, 3))
    is(show(jz(src, { optimize }).exports.f(...args)), show(oracle(src).f(...args)), `${name} O${optimize}`)
}

test('function properties: a function with a property stays a function read as a value', () => agree([
  ['called through a binding', `function g(x) { return g.k * x }\nlet set = () => { g.k = 3 }\nexport let f = () => { set(); let v = g; return v(4) }`],
  ['a property set at the top', `function g(x) { return g.k * x }\ng.k = 3\nexport let f = () => { let v = g; return [typeof v, v.k, v(4)] }`],
  ['typeof by name', `function g(x) { return x * 2 }\ng.k = 3\nexport let f = () => [typeof g, g.k, g(4)]`],
  ['an arrow at the top', `let g = (x) => g.k * x\ng.k = 3\nexport let f = () => { let v = g; return v(4) }`],
  ['a callback', `function g(x) { return g.k * x }\ng.k = 3\nexport let f = () => [1, 2].map(g)`],
  ['in a literal', `function g(x) { return g.k * x }\ng.k = 3\nlet o = () => ({ g })\nexport let f = () => [o().g(4), o().g.k, typeof o().g]`],
  ['in an array', `function g(x) { return x }\ng.k = 3\nlet arr = [g]\nexport let f = () => [arr[0].k, arr[0](5), typeof arr[0]]`],
  ['stored through an alias', `function g(x) { return x }\ng.k = 3\nexport let f = () => { let h = g; h.k = 7; return [g.k, h.k] }`],
  ['a counter', `function g(x) { return x }\ng.count = 0\nlet inc = () => { g.count++ }\nexport let f = () => { inc(); inc(); let v = g; return [g.count, v.count] }`],
  ['a computed key', `function g(x) { return x }\ng.k = 3\nexport let f = (key) => [g[key], g.k, 'k' in g, 'z' in g]`, 'k'],
  ['an argument', `function g(x) { return x }\ng.k = 3\nlet h = (fn) => fn.k\nexport let f = () => h(g)`],
]))

// What every function has of its own or inherits (ECMA-262 20.2.3, 20.2.4) is a member no store of the program reaches,
// whatever table of properties stands beside it: a class with a static member is a function with one.
const OWN = `const one = (x, y) => y === undefined ? x : -97\nfunction two(x) { return x * 2 }\nclass P { constructor(v) { this.v = v } m(x) { return x } static s(x) { return x + 5 } }\n`
test('function properties: the members a function has of its own stand beside a table of properties', () => agree([
  ['length', `${OWN}export let f = (n) => [one.length, two.length, P.s(n)]`, 3],
  ['call and apply', `${OWN}export let f = (n) => [one.call(null, n), two.apply(null, [n]), P.s(n)]`, 3],
  ['bind', `${OWN}export let f = (n) => { const g = one.bind(null, n), h = two.bind(null); return [g(), h(n), P.s(n)] }`, 3],
  ['a bound function called where it is made', `${OWN}export let f = (n) => { let k = 0; return [one.bind((k++, null))(n), k, new P(n).m(n)] }`, 3],
  ['bound functions in a list', `${OWN}export let f = (n) => { const l = [two.bind(null), P.s]; return [l[n & 1](5), l[0](n)] }`, 3],
  ['typeof of each', `${OWN}export let f = (n) => [typeof one.call, typeof one.apply, typeof one.bind, typeof one.toString(), P.s(n)]`, 3],
  ['valueOf and hasOwnProperty', `${OWN}one.q = 5\nexport let f = (n) => [one.valueOf() === one, one.hasOwnProperty('q'), one.hasOwnProperty('zz'), P.s(n)]`, 3],
  ['a member the program gives its own', `${OWN}one.bind = (x) => x + 1\nexport let f = (n) => [one.bind(n), one(n), P.s(n)]`, 3],
]))

test('function properties: a namespace written inside functions reads as module globals', () => {
  const src = `function g(x) { return g.k * x }\nlet set = () => { g.k = 3 }\nexport let f = () => { set(); return g(4) }`
  for (const optimize of levels(0, 2, 3)) is(jz(src, { optimize }).exports.f(), 12, `O${optimize}`)
  if (belowOpt(2)) return
  ok(!/\$__dyn_(get|set)/.test(compile(src, { wat: true })), 'no property table')
})

test('function properties: a function lists no properties to Object.keys, as a closure does not', () => {
  throws(() => compile(`function g(x) { return x }\ng.k = 3\nexport let f = () => Object.keys(g)`), /Object\.keys\/getOwnPropertyNames on a function value is not supported/)
})

test('function properties: a lazily imported module sets a property on its own function', async () => {
  if (onWasi() || onKernel()) return   // the promise crosses to the host
  const modules = { './m.js': `export function g(x) { return g.k * x }\ng.k = 3\nexport let set = () => { g.k = 5 }` }
  for (const optimize of levels(0, 2, 3)) {
    const { f } = jz(`export let f = async () => { const m = await import('./m.js'); const a = m.g(4) + m.g.k; m.set(); return [a, m.g(2)] }`, { modules, optimize }).exports
    is(await f(), [15, 10], `O${optimize}`)
  }
})

// A property written once at top level with a function (`kw.scale = function`)
// is the function prepare lifted (`kw$scale`): a call of it is a direct call
// from the plan on, so its parameters take their callers' kinds.
test('function properties: a call of a property defined once is a call of its function', () => {
  const src = `const kw = function (d) { return d }
    kw.scale = function (a, k) { let s = 0; for (let i = 0; i < a.length; i++) { s += a[i] * k; if (s > 1e9) s = 0 } return s }
    let A = new Float32Array(16)
    for (let i = 0; i < 16; i++) A[i] = i * 0.25
    export let f = (k) => kw.scale(A, k) + kw.scale(A, 2)`
  const want = oracle(src).f(3)
  for (const optimize of levels(0, 2, 3)) is(jz(src, { optimize }).exports.f(3), want, `O${optimize}`)
  if (belowOpt(2)) return
  ok(!/\$__typed_idx/.test(compile(src, { wat: true, optimize: { sourceInline: false, inlineFns: false } })), 'the element reads take the callers\' Float32Array')
})

// A property defined once that is also read as a value (`parse.prop && parse.prop(x)`,
// subscript's keyword guard) is a module global its one store writes: undefined
// where it is read before the store runs, the function after; its calls stay direct.
test('function properties: a property read as a value and called reads a global, undefined before its store', () => {
  const src = `function parse(x) { return parse.prop ? parse.prop(x) : -1 }
    const before = parse(3)
    parse.prop = (x) => x * 2
    const after = parse(3)
    export let f = (x) => [before, after, parse(x), parse.prop && parse.prop(x + 1)]`
  // only tested (a condition, `!`, a chain a test reads): the global holds 1, the
  // function a callee alone; read as a value (`typeof`, `||`'s result), it holds the function
  const tested = `function parse(x) { return parse.prop ? parse.prop(x) : -1 }
    const before = [parse(3), !parse.prop, (parse.prop && 2) || 3]
    parse.prop = (x) => x * 2
    export let f = (x) => [before, parse(x), !parse.prop, (parse.prop && 2) || 3, parse.prop && parse.prop(x)]`
  const valued = `function parse(x) { return parse.prop ? parse.prop(x) : -1 }
    parse.prop = (x) => x * 2
    export let f = (x) => [parse(x), typeof parse.prop, typeof (parse.prop || 0)]`
  agree([['before and after its store', src, 5], ['a fraction', src, 0.5], ['only tested', tested, 4], ['read as a value', valued, 4]])
  if (belowOpt(2)) return
  ok(!/\$__dyn_(get|set)/.test(compile(src, { wat: true })), 'no property table')
})

// A namespace property becomes a module global; read while the module initializes,
// ahead of its first store, it is undefined there.
test('function properties: a property read during initialization before its first store is undefined', () => agree([
  ['stored twice', `function parse(x) { return parse.p ? parse.p(x) : -1 }\nconst before = parse(3)\nparse.p = (x) => x * 2\nparse.p = (x) => x * 3\nconst after = parse(3)\nexport let f = (x) => [before, after, parse(x)]`, 5],
  ['through a callback', `function parse(x) { return parse.p ? parse.p(x) : -1 }\nconst before = [3].map((x) => parse(x))[0]\nparse.p = (x) => x * 2\nparse.p = (x) => x * 4\nexport let f = (x) => [before, parse(x)]`, 5],
  ['through a closure an object holds', `function parse(x) { return parse.p ? parse.p(x) : -1 }\nconst o = { run: (x) => parse(x) }\nconst before = o.run(3)\nparse.p = (x) => x * 2\nparse.p = (x) => x * 4\nexport let f = (x) => [before, o.run(x)]`, 5],
  ['a first store by ??=', `function g() { return g.cfg.k }\ng.cfg ??= { k: 4 }\nexport let f = () => [g(), g.cfg.k]`],
  ['through a getter', `function parse(x) { return parse.p ? parse.p(x) : -1 }\nclass P { get v() { return parse(3) } }\nconst before = new P().v\nparse.p = (x) => x * 2\nparse.p = (x) => x * 4\nexport let f = (x) => [before, parse(x)]`, 5],
  ['through a conversion', `function parse(x) { return parse.p ? parse.p(x) : -1 }\nclass Q { valueOf() { return parse(3) } }\nconst before = new Q() + 0\nparse.p = (x) => x * 2\nparse.p = (x) => x * 4\nexport let f = (x) => [before, parse(x)]`, 5],
]))

// The builtin calls initialization makes ahead of a property's first store: a
// method of an element, of an assignment's or a choice's value, of a receiver
// holding an own member of the name, a for-of, an object a builtin calls a
// member of. Each but the last two reaches the reader, so the property is
// undefined there; the last two run nothing of the program.
test('function properties: initialization reaches a reader through a builtin call on an element, a choice or an own member', () => {
  const p = `function parse(x) { return parse.p ? parse.p(x) : -1 }\n`, after = `parse.p = (x) => x * 2\nparse.p = (x) => x * 4\n`
  agree([
    ['an element\'s method', p + `const hs = [{ run: (x) => parse(x) }]\nconst before = hs[0].run(3)\n` + after + `export let f = (x) => [before, hs[0].run(x)]`, 5],
    ['an element of a table built by stores', p + `const by = []\nby[2] = { run: (x) => parse(x) }\nconst before = by[2].run(3)\n` + after + `export let f = (x) => [before, by[2].run(x)]`, 5],
    ['an assignment\'s value', p + `let o\nconst before = (o ||= { run: (x) => parse(x) }).run(3)\n` + after + `export let f = (x) => [before, o.run(x)]`, 5],
    ['a choice\'s second arm', p + `const a = { run: (x) => 0 }, b = { run: (x) => parse(x) }\nlet on = 0\nconst before = (on ? a : b).run(3)\n` + after + `export let f = (x) => [before, b.run(x)]`, 5],
    ['a logical\'s right operand', p + `const b = { run: (x) => parse(x) }\nlet z = null\nconst before = (z || b).run(3)\n` + after + `export let f = (x) => [before, b.run(x)]`, 5],
    ['an own member named like a table method', p + `const hs = []\nhs.push = (x) => parse(x)\nconst before = hs.push(3)\n` + after + `export let f = (x) => [before, hs.push(x)]`, 5],
    ['an own member named like a builtin method', p + `const hs = []\nhs.map = (x) => parse(x)\nconst before = hs.map(3)\n` + after + `export let f = (x) => [before, hs.map(x)]`, 5],
    ['an own member of an element', p + `const by = [[]]\nby[0].push = (x) => parse(x)\nconst before = by[0].push(3)\n` + after + `export let f = (x) => [before, by[0].push(x)]`, 5],
    ['a for-of over closures', p + `const hs = [(x) => parse(x)]\nlet before = 0\nfor (const h of hs) before = h(3)\n` + after + `export let f = (x) => [before, hs[0](x)]`, 5],
    ['a for-of over an iterable of the program', p + `const it = { *[Symbol.iterator]() { yield parse(3) } }\nlet before = 0\nfor (const v of it) before = v\n` + after + `export let f = (x) => [before, parse(x)]`, 5],
    ['a callback over a table built by stores', p + `const by = []\nby[2] = [(x) => parse(x)]\nlet before = 0\nby.forEach(l => { before = l[0](3) })\n` + after + `export let f = (x) => [before, by[2][0](x)]`, 5],
    ['a closure pushed, then called', p + `const hs = []\nhs.push((x) => parse(x))\nconst before = hs[0](3)\n` + after + `export let f = (x) => [before, hs[0](x)]`, 5],
    ['an object a builtin calls a member of', p + `const o = { toJSON: () => parse(3) }\nconst before = JSON.stringify(o)\n` + after + `export let f = (x) => [before, parse(x)]`, 5],
    ['a closure pushed, never called', p + `const hs = []\nhs.push((x) => parse(x))\nconst before = hs.length\n` + after + `export let f = (x) => [before, hs[0](x)]`, 5],
    ['a number handed to a string method', p + `let i = 1\nconst before = 'abc'.charCodeAt(i)\n` + after + `export let f = (x) => [before, parse(x)]`, 5],
  ])
})

// The parser's operator table (subscript's dispatcher filed by second char):
// a call during initialization that runs none of the program's code keeps a
// later property initialized, and a for-in over it unrolls. Each of these
// calls made the walk take every function made so far as run, the comment
// reader among them, and the property nullable everywhere.
test('function properties: a builtin call during initialization that runs nothing of the program keeps a later property initialized', () => {
  const reader = `const parse = (s) => parse.space(s)\nparse.space = (s) => s.length\n`
  const tail = `const run = build(['+=', '++', '-'])\nparse.comment = { '//': 1, '/*': 2 }\nconst space = parse.space\nparse.space = (s) => { let n = space(s); for (const k in parse.comment) n += parse.comment[k] * k.length; return n }\nexport let f = (s) => run(s)\n`
  const table = (body) => reader + `const build = (ops) => { ${body} }\n` + tail
  const rows = [
    ['an element\'s method', table(`const by = []; for (let i = 0; i < ops.length; i++) { const c = ops[i].charCodeAt(0); if (!by[c]) by[c] = []; by[c].push(ops[i]) } return (s) => parse(s) + by.length`), 'ab'],
    ['an assignment\'s value', table(`const by = []; for (let i = 0; i < ops.length; i++) (by[ops[i].charCodeAt(0)] ||= []).push(ops[i]); return (s) => parse(s) + by.length`), 'ab'],
    ['a for-of over an array', table(`const by = [[], []]; for (const l of by) l.push(ops[0]); return (s) => parse(s) + by.length`), 'ab'],
    ['a table method handed an object', table(`const by = []; for (let i = 0; i < ops.length; i++) { const d = { op: ops[i] }; (by[ops[i].length] ||= []).push(d) } return (s) => parse(s) + by.length`), 'ab'],
    ['a number handed to a string method', table(`let n = 0; for (let i = 0; i < ops.length; i++) { const s = ops[i]; for (let k = 0; k < s.length; k++) n += s.charCodeAt(k) } return (s) => parse(s) + n`), 'ab'],
  ]
  agree(rows)
  if (onKernel() || belowOpt(1)) return   // the unroll is an optimization pass
  for (const [name, src] of rows) ok(!/call \$__(prop_order|keys_ro|keys_dyn)\b/.test(compile(src, { wat: true })), `${name}: the for-in unrolls`)
})

// A property flattened to a module global and holding `{}` the program writes keys into is the
// dictionary the summary types it (summary/index.js dictLiteral): its readers, where it may still
// be undefined (a call ran before `W.b = {}`), read it as a HASH. The literal was allocated as an
// OBJECT, which the dictionary read (`__hash_get_local`) answers undefined for: a cache stored a
// value and read undefined back at level 0, 1 and size (web-audio-api's `PeriodicWave._builtIn`,
// an oscillator's wavetable lost every render quantum), at every level through `Object.assign`.
test('function properties: a flattened `{}` written by key is the dictionary its readers read', () => {
  const head = (store, read = 'W.b[type]') => `function W () {}
    W.get = function (type) { if (!W.b) return null; if (${read}) return ${read}; const t = [type.length, 7]; ${store}; return ${read} }
    const early = W.get('none')
    W.b = {}`
  const tail = `export let f = () => { const a = W.get('saw'), b = W.get('saw'); return (a ? a[0] : -1) * 10 + (a === b ? 1 : 0) + (early === null ? 100 : 0) }`
  const cases = {
    'a computed key': head('W.b[type] = t') + '\n' + tail,
    'a literal key': head('W.b.saw = t', 'W.b.saw') + '\n' + tail,
    'a literal key written, a computed one read': head("if (type === 'saw') W.b.saw = t; else W.b[type] = t") + '\n' + tail,
    'Object.assign': head('Object.assign(W.b, { [type]: t })') + '\n' + tail,
    'for-in': head('W.b[type] = t') + `\nexport let f = () => { W.get('saw'); W.get('sine'); let s = ''; for (const k in W.b) s += k + ':' + W.b[k][0] + ' '; return s + (early === null) }`,
    'in and delete': head('W.b[type] = t') + `\nexport let f = () => { W.get('saw'); const k = 'saw'; const had = k in W.b; delete W.b[k]; return String(had) + (k in W.b) + (early === null) }`,
    'Object.keys': head('W.b[type] = t') + `\nexport let f = () => { W.get('saw'); W.get('tri'); return Object.keys(W.b).join(',') + (early === null) }`,
  }
  for (const [name, src] of Object.entries(cases)) {
    const want = show(oracle(src).f())
    for (const optimize of levels(0, 1, 2, 3, 'speed', 'size')) is(show(jz(src, { optimize }).exports.f()), want, `${name} at ${optimize}`)
  }
})

// A member the program reads by a computed key is a value: `f[k]` is the property's value
// (ECMA-262 13.3.3 EvaluatePropertyAccessWithExpressionKey, 10.1.8 [[Get]]), which the reader may
// call with anything (20.2.3.3 Function.prototype.call, 23.1.3.21 Array.prototype.map). Only a
// computed read that is itself a call's callee names its targets to the call census; any other
// left the member's address untaken, so its parameters were what its calls by name pass: `m(0.75)`
// answered `dbl(2)` at level 0, 1, 2 and size, and the module named a function it lacked at the
// default, 3 and speed.
test('function properties: a member read by a computed key takes what its reader calls it with', () => {
  const ns = `const N = (x) => x\nN.inc = (a) => a + 1\nN.dbl = (a) => a * 2\nlet byName = () => N.inc(1) + N.dbl(2)\n`
  const cls = `class S { static f() { return 1 } }\nclass T extends S { static g(a) { return a + 1 } static h(a, b) { return a * 2 + b } }\nlet byName = () => T.g(1) + T.h(2, 3)\n`
  const cases = {
    'held in a binding': [ns + `export let f = (k, v) => { const m = N[k]; return [byName(), m(v)] }`, 'dbl', 0.75],
    'an optional call': [ns + `export let f = (k, v) => [byName(), N[k]?.(v)]`, 'dbl', 0.75],
    'through call': [ns + `export let f = (k, v) => [byName(), N[k].call(null, v)]`, 'dbl', 0.75],
    'a callback': [ns + `export let f = (k, v) => [byName(), [v].map(N[k])[0]]`, 'dbl', 0.75],
    'a choice': [ns + `export let f = (k, v) => [byName(), (N[k] || N.inc)(v)]`, 'dbl', 0.75],
    'returned': [ns + `export let f = (k, v) => { const pick = () => N[k]; return [byName(), pick()(v)] }`, 'dbl', 0.75],
    'typeof': [ns + `export let f = (k) => [byName(), typeof N[k], N[k] === undefined]`, 'inc'],
    'a function declaration': [`function P(x) { return x }\nP.inc = function (a) { return a + 1 }\nP.dbl = function (a) { return a * 2 }\nlet byName = () => P.inc(1) + P.dbl(2)\nexport let f = (k, v) => { const m = P[k]; return [byName(), m(v)] }`, 'dbl', 0.75],
    'a static of a derived class': [cls + `export let f = (k, v) => { const m = T[k]; return [byName(), m(v, 0.5)] }`, 'h', 1.25],
    'a static tested': [cls + `export let f = (k) => [byName(), T[k] ? 1 : 0, typeof T[k]]`, 'g'],
  }
  for (const [name, [src, ...args]] of Object.entries(cases)) {
    const want = show(oracle(src).f(...args))
    for (const optimize of levels(0, 1, 2, 3, 'speed', 'size')) is(show(jz(src, { optimize }).exports.f(...args)), want, `${name} at ${optimize}`)
  }
})

// The store that defines a member (`f.prop = f$prop`) stands where the function keeps its table: a
// derived class's (its base's link, jzify/classes.js STATIC_BASE), a namespace a computed call or a
// choice of receivers reads. The call census released the member's address, and where no call
// reached it the function was no part of the module while its store still made its value: the
// module named a function it lacked (`'T$g' is not a known function`) wherever some other function
// was held as a value. A static method is the class's own property (ECMA-262 15.7.14
// ClassDefinitionEvaluation, 20.1.3.2 Object.prototype.hasOwnProperty), whoever calls it.
// A receiver that may be one of two functions, one of which code the summary does not follow may have reached (`at` reads
// what `h` holds under any name): what is stored through it is each one's.
test('function properties: a store through a receiver that may be one of two functions reaches both', () => agree([
  ['by name', `const a = () => 1, b = () => 2, h = () => 3\na.k = () => 5; b.k = () => 6; h.fn = a\nconst K = ['fn', 'z'], at = (o, i) => o[K[i]], put = (o, v) => { o.k = v }
    export let f = () => { const g = at(h, 0); put(a, () => 7); put(b, () => 8); return [g(), b.k(), a.k()] }`],
  ['under a key of the run', `const a = () => 1, b = () => 2, h = () => 3\na.k = () => 5; b.k = () => 6; h.fn = a\nconst K = ['fn', 'z', 'k'], at = (o, i) => o[K[i]], put = (o, i, v) => { o[K[i]] = v }
    export let f = () => { const g = at(h, 0); put(a, 2, () => 7); put(b, 2, () => 8); return [g(), b.k(), a.k()] }`],
  ['deleted', `const a = () => 1, b = () => 2, h = () => 3\na.k = () => 5; b.k = () => 6; h.fn = a\nconst K = ['fn', 'z', 'k'], at = (o, i) => o[K[i]], cut = (o, i) => { delete o[K[i]] }
    export let f = () => { const g = at(h, 0); cut(a, 2); cut(b, 2); return [g(), typeof b.k, typeof a.k] }`],
]))

test('function properties: a member nothing calls is no function its store names', () => {
  const held = `const id = (x) => x\nlet viaId = () => { const g = id; return g(3) }\n`
  const cases = {
    'a static of a derived class': [`class S { static f() { return 1 } }\nclass T extends S { static g() { return 2 } }\n` + held + `export let f = () => viaId()`],
    'a static that reads super': [`class S { static f() { return 1 } }\nclass T extends S { static f() { return super.f() + 1 } }\n` + held + `export let f = () => viaId()`],
    'an inherited static, two hierarchies': [`class A { static make(v) { return new this(v) } constructor(x) { this.x = x } }
      class B extends A { static make(v) { const o = super.make(v); o.y = -1; return o } }
      class C extends B { }
      class P { static mk(v) { return new P(v) } static twice(v) { return this.mk(v * 2) } constructor(x) { this.x = x } }
      class Q extends P { }
      class R extends Q { static mk(v) { return new R(v + 1) } }
      export let f = () => { const c = C.make(4); return [new C(3).x, c.x, c.y, c instanceof C, P.twice(2).x, Q.twice(2).x, R.twice(2).x, R.twice(2) instanceof R] }`],
    'a namespace only a function nothing calls indexes': [`const N = (x) => x\nN.inc = (a) => a + 1\nN.dbl = (a) => a * 2\nconst unused = (k, v) => N[k](v)\n` + held + `export let f = () => viaId()`],
    'a namespace only a function nothing calls picks': [`const N = (x) => x\nN.inc = (a) => a + 1\nconst M = (x) => x\nM.inc = (a) => a + 10\nconst unused = (c, v) => (c ? N : M).inc(v)\n` + held + `export let f = () => viaId()`],
    'a namespace a computed call reads': [`const N = (x) => x\nN.inc = (a) => a + 1\nN.dbl = (a) => a * 2\n` + held + `export let f = (k, v) => [viaId(), N[k](v)]`, 'dbl', 0.75],
    'an own static the class is asked for': [`class S { static f() { return 1 } }\nclass T extends S { static g() { return 2 } static h() { return 9 } }\n` + held + `export let f = (k) => [viaId(), T.hasOwnProperty(k), T.hasOwnProperty('f'), T.h()]`, 'g'],
  }
  for (const [name, [src, ...args]] of Object.entries(cases)) {
    const want = show(oracle(src).f(...args))
    for (const optimize of levels(0, 1, 2, 3, 'speed', 'size')) is(show(jz(src, { optimize }).exports.f(...args)), want, `${name} at ${optimize}`)
  }
})

// A function's own property is one `hasOwnProperty` finds (ECMA-262 20.1.3.2, 10.1.5.1
// OrdinaryGetOwnProperty), on a function used as a namespace as on a class: the call reads the
// table by a key, which the namespace keeps (analyze/func-namespaces.js KEY_READS). A table no
// value reads was dissolved into globals, and the call of `N.hasOwnProperty` read one never
// written: "is not a function".
test('function properties: hasOwnProperty finds a namespace\'s own properties', () => {
  const src = `const N = (x) => x\nN.a = (x) => x + 1\nclass C { static a(x) { return x + 2 } }\nexport let f = (k) => [N.hasOwnProperty(k), N.hasOwnProperty('b'), N.a(1), C.hasOwnProperty(k), C.a(1)]`
  const want = show(oracle(src).f('a'))
  for (const optimize of levels(0, 1, 2, 3, 'speed', 'size')) is(show(jz(src, { optimize }).exports.f('a')), want, `O${optimize}`)
})

// A function of the program is no object of the host's, in its own body and ahead of its declaration as after it:
// asked for one, `parse.enter?.()` inside `parse` took the function as a value, which a caller unseen may call, and
// the text and the position it stores in the module's names lost their kinds.
test('function properties: an optional call of its own member leaves a function its callers', () => {
  const code = 'code = (i) => cur.charCodeAt(idx + i)', use = "export let f = () => parse('ab') + n"
  const cases = {
    'in its own body': `let idx, cur, n = 0, parse = s => (idx = 0, cur = s, parse.enter?.(), code(0) + code(1)), ${code}\n${use}`,
    'one the program stores': `let idx, cur, n = 0, parse = s => (idx = 0, cur = s, parse.enter?.(), code(0) + code(1)), ${code}\nparse.enter = () => { n += 1000 }\n${use}`,
    'a function declared': `let idx, cur, n = 0\nfunction parse(s) { idx = 0; cur = s; parse.enter?.(); return code(0) + code(1) }\nconst ${code}\n${use}`,
    'ahead of its declaration': `let idx, cur, n = 0, open = (s) => (idx = 0, cur = s, parse.enter?.(s)), parse = s => (open(s), code(0) + code(1)), ${code}\n${use}`,
  }
  for (const [name, src] of Object.entries(cases)) {
    const want = oracle(src).f()
    for (const optimize of levels(0, 1, 2, 3, 'speed', 'size')) is(jz(src, { optimize }).exports.f(), want, `${name} at ${optimize}`)
    if (!belowOpt(2)) ok(!/\$__(ext|dyn|to_num)/.test(compile(src, { wat: true })), `${name}: the text is read as text`)
  }
  const m = "let idx, cur\nexport const parse = s => (idx = 0, cur = s, parse.enter?.(), code(0) + code(1)), code = (i) => cur.charCodeAt(idx + i)"
  const opts = { modules: { './m.js': m } }, main = "import { parse } from './m.js'\nexport let f = () => (parse.leave?.(), parse('ab'))"
  is(jz(main, opts).exports.f(), 195, 'a function of an imported module')
  if (!belowOpt(2)) ok(!/\$__(ext|dyn|to_num)/.test(compile(main, { ...opts, wat: true })), 'an imported module: the text is read as text')
})

// A property of a function is a variable of the program's, which every module writes: the layout the statements of one
// give it is no other's. A parser's table of comments, given by one module and emptied by the next, was read as given.
test('function properties: a record one module keeps on a function, written again by another', () => {
  const given = { 'as it is': 'P.t = { a: 1, b: 2 }', 'where there is none': 'P.t ??= { a: 1, b: 2 }', 'with a method': 'P.t = { a: () => 1, b: 2 }' }
  const again = { 'an empty one': '{}', 'one key of it': '{ b: 5 }', 'the keys turned': '{ b: 5, a: 6 }', 'another key': '{ c: 7 }' }
  const read = "P.keys = () => { let ks = ''; for (const k in P.t) ks += k; return ks }"
  const ask = "export let f = () => [Object.keys(P.t).join(), P.keys(), typeof P.t.a, P.t.b].join('|')"
  for (const [how, give] of Object.entries(given)) for (const [what, value] of Object.entries(again)) {
    const want = oracle(`const P = (x) => x\n${give}\n${read}\nP.t = ${value}\n${ask}`).f()
    const main = `import { P } from './p.js'\nimport './a.js'\nP.t = ${value}\n${ask}`
    const modules = { './p.js': 'export const P = (x) => x', './a.js': `import { P } from './p.js'\n${give}\n${read}` }
    for (const optimize of levels(0, 1, 2, 3, 'speed', 'size')) is(jz(main, { modules, optimize }).exports.f(), want, `given ${how}, then ${what}, at ${optimize}`)
  }
})

// A branch that reads several properties of one name is copied for the one layout that has them all
// (compile/emit/control-flow.js): a function's own name holds no object, and the copy read a local nobody declared.
test('function properties: several read in one branch, an object of the program holding the same names', () => {
  const src = `function F(x) { return x }
F.kind = 'f'; F.size = 3; F.from = (x) => x + 1
const o = (n) => ({ kind: 'o', size: n, from: (x) => x * 2 })
const g = (r, n) => { if (n > 2) { return r.kind + r.size + r.from(n) } return '-' }
export let f = (n = 5) => { let s = ''; if (n > 3) { s += F.kind; s += F.size; s += F.from(n) } return s + g(F, n) + g(o(4), n) }`
  for (const optimize of levels(0, 1, 2, 3, 'speed', 'size')) is(jz(src, { optimize }).exports.f(), oracle(src).f(), `at ${optimize}`)
})

// Where the plan takes out the last code that named a function (a walk of an empty object, a dead arm), nothing reaches it
// and it is no part of the module: a store on it, a class's static initializer among them, is the value it stores. Kept, it
// asked for the function as a value: "'A' is not a known function or built-in, asked for in '$tramp_A'".
const UNREACHED = {
  'a function': 'const A = () => 5; A.s = 1', 'a class': 'class A { static s = 1; m() { return 2 } }', 'a function declared': 'function A() { return 5 } A.s = 1; A.t = () => 9',
  'a call stored': 'const A = () => 5; A.s = h()', 'two stores': 'const A = () => 5; A.s = 1; A.t = A.s + 1', 'an object stored': 'const A = () => 5; A.s = { a: 1 }',
}
const NAMED = {
  'by a walk of {}': 'for (const x in {}) k++; const K = A; return k', 'by a walk of []': 'for (const x of []) k++; const K = A; return k', 'by nothing else': 'const K = A; return 4', 'by a read': 'const K = A; return K.s ? 1 : 2',
  'by a dead read': 'if (false) return A.s; return 3', 'by a value kept': 'const o = { a: A }; return o.a ? 7 : 8', 'by typeof': "const K = A; return typeof K === 'function' ? 1 : 2", 'by a store beside': 'A.s = 2; const K = A; for (const x in {}) k++; return k',
  'by a store used': 'const v = (A.s = 3); const K = A; for (const x in {}) k++; return k + v', 'by a store in an if': 'if (m) A.s = 4; const K = A; for (const x in {}) k++; return k', 'by a compound': 'A.s += 1; const K = A; for (const x in {}) k++; return k',
  'by a step': 'A.s++; const K = A; for (const x in {}) k++; return k', 'by a store of a call': 'A.s = h(); const K = A; for (const x in {}) k++; return k + hs', 'by a chain': 'A.s = A.u = h(); const K = A; for (const x in {}) k++; return k + hs',
  'by a key': "A['s'] = 5; const K = A; for (const x in {}) k++; return k", 'by a key of a name': 'A[key] = 5; const K = A; for (const x in {}) k++; return k', "by an arrow's store": 'const q = () => A.s = 6; const K = A; for (const x in {}) k++; return k + q()',
}
const unreached = Object.entries(UNREACHED).flatMap(([head, decl]) => Object.entries(NAMED).map(([how, body]) => ({
  name: `${head}, named ${how}`, args: [[1], [0]], src: `let hs = 0; const h = () => { hs++; return 7 }; const key = 'w'\n${decl}\nexport const f = (m) => { let k = 0; ${body} }`,
})))
test(sampled('function properties: a store on a function nothing reaches is its value'), () => {
  population('unreached store', unreached, { configs: levels(0, 2, 'size', 'speed'), own: ['A', 'h', 'hs', 'key'], chunk: 6 })
})
