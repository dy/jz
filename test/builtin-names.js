// The names a program shares with what serves the builtins. A builtin's name is seeded with
// the module that serves it (`parseFloat` → number, `Math` → math, `fetch` → web,
// `TypeError` → Error), and a module's key is `@math` (src/ctx.js modKey), a spelling no
// binding has: a binding of the program named as a module, or as a builtin, is the
// program's, and the builtin stays the builtin. Beside test/builtin-globals.js, which the
// quick tier runs: these sweep the module names and the levels.
import test from 'tst'
import { is, throws } from 'tst/assert.js'
import { levels, onWasi } from './_matrix.js'
import { oracle, jz, compile } from './util.js'
import { STDLIB, hasModule } from '../src/autoload.js'

const agree = (cases, sweep) => {
  for (const [name, src, ...args] of cases) for (const optimize of sweep)
    is(jz(src, { optimize }).exports.f(...args), oracle(src).f(...args), `${name} O${optimize}`)
}

const NUMBER = `[parseFloat(s), parseInt(s), isNaN(s), isFinite(s), typeof parseFloat]`
const MATH = `[Math.sqrt(x), Math.max(x, 2), Math.PI, Math.max(...[x, 3, 1]), Math.min(...[x, 3, 1])]`
const FETCH = `typeof fetch('data:text/plain,jz')`
const SWEEP = levels(0, 1, 2, 3, 'speed', 'size')

test('builtin names: a binding named as the module serving a builtin is the binding', () => {
  agree([
    ['variable number', `let number = 5\nexport let f = (s) => [...${NUMBER}, number].join('|')`, '12.5px'],
    ['function number', `function number(s) { return 'n' + s }\nexport let f = (s) => [...${NUMBER}, number(s)].join('|')`, '12.5px'],
    ['arrow number', `const number = (s) => 'n' + s\nexport let f = (s) => [...${NUMBER}, number(s)].join('|')`, '12.5px'],
    ['class number', `class number { constructor(v) { this.v = v } }\nexport let f = (s) => [...${NUMBER}, new number(s).v].join('|')`, '12.5px'],
    ['object number', `const number = { a: 1 }\nexport let f = (s) => [...${NUMBER}, number.a].join('|')`, '12.5px'],
    ['variable math', `let math = 7\nexport let f = (x) => [...${MATH}, math].join('|')`, 16],
    ['function math', `function math(x) { return -x }\nexport let f = (x) => [...${MATH}, math(x)].join('|')`, 16],
    ['class math', `class math { constructor(v) { this.v = v } }\nexport let f = (x) => [...${MATH}, new math(x).v].join('|')`, 16],
    ['object math', `const math = { PI: 3, sqrt: (x) => -x }\nexport let f = (x) => [...${MATH}, math.PI, math.sqrt(x)].join('|')`, 16],
    ['an alias of parseFloat beside a function number', `const number = (s) => 'n' + s\nconst P = parseFloat\nexport let f = (s) => [P(s), number(s)].join('|')`, '12.5px'],
    ['the program\'s parseFloat exported', `const parseFloat = (s) => 'own ' + s\nexport { parseFloat as f }`, '1'],
    ['a binding named Error beside TypeError', `const Error = 3\nexport let f = (s) => { try { throw new TypeError(s) } catch (e) { return [e.name, e.message, Error].join('|') } }`, 'x'],
  ], SWEEP)
  if (onWasi()) return   // fetch is the JS host's
  agree([
    ['variable web', `let web = 5\nexport let f = () => [${FETCH}, web].join('|')`],
    ['function web', `function web(s) { return 'w' + s }\nexport let f = () => [${FETCH}, web('x')].join('|')`],
    ['class web', `class web { constructor(v) { this.v = v } }\nexport let f = () => [${FETCH}, new web('x').v].join('|')`],
    ['object web', `const web = { a: 2 }\nexport let f = () => [${FETCH}, web.a].join('|')`],
  ], SWEEP)
})

test('builtin names: a binding of a builtin\'s own name still shadows it beside the others', () => agree([
  ['own parseInt', `let parseInt = (s) => 42\nexport let f = (s) => [parseInt(s), parseFloat(s), isNaN(s)].join('|')`, '7'],
  ['own Math', `let Math = { sqrt: (x) => -x, max: (a, b) => a * b }\nexport let f = (x) => [Math.sqrt(x), Math.max(x, 2)].join('|')`, 16],
  ['own Math, its constant and constant calls', `let Math = { PI: 3, max: (a, b) => 'own ' + a + b, sqrt: (x) => -x }\nexport let f = (x) => [Math.PI, Math.PI * x, Math.max(3, 4), Math.max(x, 1), Math.sqrt(4)].join('|')`, 16],
  ['own Number, its constants', `let Number = { MAX_SAFE_INTEGER: 1, EPSILON: 2 }\nexport let f = (x) => Number.MAX_SAFE_INTEGER + Number.EPSILON * x`, 3],
  ['own parseFloat called and exported', `const parseFloat = (s) => 'own ' + s\nexport { parseFloat }\nexport let f = (s) => parseFloat(s)`, '1'],
  ['own parseInt function called', `function parseInt(s) { return 'own ' + s }\nexport let f = (s) => parseInt(s)`, '1'],
  ['own isNaN called', `const isNaN = (x) => 'own ' + x\nexport let f = (x) => isNaN(x)`, 1],
  ['an Error subclass', `class Error2 extends Error { constructor(m) { super(m); this.name = 'Error2' } }\nexport let f = (s) => { try { throw new Error2(s) } catch (e) { return [e instanceof Error2, e instanceof Error, e.name, e.message].join('|') } }`, 'x'],
  ['a held parseInt', `const P = parseInt\nexport let f = (s) => P(s, 8)`, '17'],
], SWEEP))

// A module's key is `@math` (src/ctx.js modKey), a spelling no binding has: an object
// of the program named as any module, its destructure and its members are the object's,
// and an alias of a namespace is the namespace beside a binding of its module's name.
const MODULE_NAMES = [...STDLIB, 'Number', 'Array', 'Object', 'Map', 'Symbol', 'JSON', 'Date', 'BigInt', 'Error',
  'TextEncoder', 'TextDecoder', 'Atomics', 'performance', 'f32x4', 'i32x4', 'f64x2', 'v128'].filter(hasModule)

test('builtin names: an object named as a module is the object, destructured too', () => agree(
  MODULE_NAMES.map(m => [`object ${m}`, `const ${m} = { sqrt: 5, PI: 2 }\nconst { sqrt } = ${m}\nexport let f = (x) => [${m}.sqrt, sqrt, ${m}.PI + x].join('|')`, 1]), SWEEP))

test('builtin names: a namespace alias is the namespace beside a binding of its module\'s name', () => agree([
  ['an alias of Math beside a function math', `const M = Math\nfunction math(x) { return -x * x }\nexport let f = (x) => [M.sqrt(x), M.max(x, 2), M.PI, math(x)].join('|')`, 16],
  ['an alias of JSON beside an object json', `const J = JSON\nconst json = { stringify: 1 }\nexport let f = (x) => [J.stringify([x]), json.stringify].join('|')`, 16],
  ['a destructure of Math beside a variable math', `const { sqrt, max } = Math\nlet math = 3\nexport let f = (x) => [sqrt(x), max(x, math)].join('|')`, 16],
  ['an alias of a function\'s beside a binding of the alias\'s name', `let M = 7\nconst g = (x) => { const M = Math; return M.sqrt(x) }\nexport let f = (x) => [g(x), M].join('|')`, 16],
  ['a member called by an optional link', `export let f = (x) => [Math.sqrt?.(x), Math?.max?.(x, 2), (Math.min)?.(x, 2)].join('|')`, 16],
], SWEEP))

// A function declaration stands above the module's statements, its body prepared before
// them: the name it reads is the builtin the declaration below gives it, whether the scan
// ahead bound it as an alias or the read left it a variable (`ctx.scope.early`).
test('builtin names: a name a function declaration reads holds the builtin declared below it', () => agree([
  ['a constant of Number', `var PINF = Number.POSITIVE_INFINITY\nfunction g(x) { return x === PINF }\nexport let f = (x) => [g(x), g(1 / 0)].join('|')`, 16],
  ['through a second name', `var PINF = Number.POSITIVE_INFINITY\nvar d = PINF\nfunction g(x) { return x === d }\nexport let f = (x) => [g(x), g(1 / 0)].join('|')`, 16],
  ['through three names', `var EPS = Number.EPSILON\nvar e1 = EPS\nvar e2 = e1\nfunction g(x) { return x + e2 }\nexport let f = (x) => g(x)`, 1],
  ['a function of Number through two names', `var isnan = Number.isNaN\nvar d = isnan\nfunction g(x) { return d(x) ? 1 : 0 }\nexport let f = (x) => [g(x), g(0 / 0)].join('|')`, 16],
  ['a function of Math through two names', `var abs = Math.abs\nvar d = abs\nfunction g(x) { return d(x) }\nexport let f = (x) => g(x)`, -3],
  ['a let through two names', `let P = Math.PI\nlet d = P\nfunction g(x) { return x * d }\nexport let f = (x) => g(x)`, 2.5],
  ['an arrow above the declarations', `export let f = (x) => x * d\nlet P = Math.PI\nlet d = P`, 2.5],
  ['members destructured off Number', `const { MAX_VALUE, isInteger } = Number\nexport let f = (x) => isInteger(x) ? MAX_VALUE : x`, 16],
  ['members destructured off Number, renamed', `const { MAX_SAFE_INTEGER, isFinite: fin } = Number\nfunction g(x) { return fin(x) ? MAX_SAFE_INTEGER : -1 }\nexport let f = (x) => [g(x), g(1 / 0)].join('|')`, 16],
], SWEEP))

// A name holds a builtin and no value only where nothing stores to it: the store was lost, and the builtin called on.
test('builtin names: a name bound to a builtin and stored over later is the last stored', () => {
  agree([
    ['a member', `export let f = (x) => { let R = Math.abs; if (x) R = (v) => 7; return R(-2) }`, 1],
    ['a member, a module\'s', `let R = Math.abs\nexport let f = (x) => { if (x) R = (v) => 7; return R(-2) }`, 1],
    ['a constructor', `export let f = (x) => { let R = Number; if (x) R = (v) => 7; return R('2') }`, 1],
  ], levels(0, 2))
  // (jz holds no function object for one of these: the name's first value is refused)
  for (const src of [`export let f = (x) => { let R = parseInt; if (x) R = (v) => 7; return R('2') }`,
    `let R = parseInt\nexport let f = (x) => { R = (v) => 7; return R('2') }`,
    `let v = 0\n{ let R = parseInt; if (v === 0) R = (x) => 7; v = R('2') }\nexport let f = (x) => v`])
    throws(() => jz(src).exports.f(1), /'parseInt' as a value is not supported/, src)
})

// jz calls its own function where a builtin's member is named, so a store over one was ignored: it is refused where it
// would run (jzify/index.js sealBuiltins). A polyfill's guard stores nothing over a member jz has.
test('a store over a builtin\'s member is refused, a polyfill\'s guard is not', () => {
  for (const [name, src] of [['Object.keys', `Object.keys = () => 5; export const f = () => Object.keys({})`],
    ['Math.random', `export const f = () => { Math.random = () => 0.5; return Math.random() }`],
    ['Array.of', `const kept = Array.of; Array.of = (x) => 7; export const f = () => Array.of(1)`]])
    throws(() => jz(src).exports.f(), new RegExp('store over `' + name.replace('.', '\\.') + '`'), name)
  const src = `if (!Object.assign) Object.assign = () => 5
Object.keys ||= () => 5; Object.assign ??= () => 6
const held = (Object.entries = Object.entries || (() => 7))
export const f = () => { const Object2 = {}; { const Math = {}; Math.max = 3; Object2.m = Math.max } return JSON.stringify([Object.keys({ a: 1 }), Object.assign({}, { b: 1 }), held({ c: 2 }), Object2, Math.max(1, 2)]) }`
  is(jz(src).exports.f(), oracle(src).f())
})
test('a test of whether a builtin is there calls nothing', () => {
  const src = `export const f = () => JSON.stringify([!Object.groupBy, !Map.groupBy, !Object.assign, !Object.keys, !Math.max, !Array.from, !Object.fromEntries, !Date.now, typeof Object.groupBy])
export const g = () => { const m = Map.groupBy, o = Object.groupBy; return JSON.stringify([[...m([1, 2, 3], (x) => x % 2)], o([1, 2, 3], (x) => x % 2 ? 'a' : 'b')]) }`
  const want = oracle(src), got = jz(src).exports
  for (const name of ['f', 'g']) is(got[name](), want[name](), name)
})
