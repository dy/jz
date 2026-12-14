// A builtin global jz resolves at compile time (a namespace such as Math, a
// constructor such as Map, a function such as parseInt) is a real binding
// whether or not jz holds a value for it. Unsupported value uses are
// rejected naming it, and a binding that takes a builtin's name (`(Number)
// => Number + 1`) is the binding, never the builtin.
import test from 'tst'
import { is, ok, throws } from 'tst/assert.js'
import { levels, onWasi } from './_matrix.js'
import { compile, oracle, jz } from './util.js'
import { STDLIB, hasModule } from '../src/autoload.js'

const agree = (cases, sweep = levels(0, 2, 3)) => {
  for (const [name, src, ...args] of cases) for (const optimize of sweep)
    is(jz(src, { optimize }).exports.f(...args), oracle(src).f(...args), `${name} O${optimize}`)
}

// Globals this host defines too, so Node answers for each.
const NAMES = ['Math', 'JSON', 'Atomics', 'console', 'crypto', 'navigator', 'performance',
  'Object', 'Array', 'String', 'Number', 'Boolean', 'Symbol', 'BigInt', 'Date', 'RegExp', 'Function',
  'Map', 'Set', 'WeakMap', 'WeakSet', 'Promise', 'ArrayBuffer', 'SharedArrayBuffer', 'DataView',
  'Error', 'TypeError', 'RangeError', 'Iterator', 'TextEncoder', 'TextDecoder', 'URLSearchParams',
  'isNaN', 'isFinite', 'parseInt', 'parseFloat', 'encodeURIComponent', 'decodeURIComponent', 'encodeURI', 'decodeURI',
  'atob', 'btoa', 'fetch', 'structuredClone', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval',
  'Float64Array', 'Event', 'WeakRef'].filter(n => typeof globalThis[n] !== 'undefined')

test('builtin globals: typeof answers what JS answers', () => agree(
  NAMES.flatMap(n => [
    [`typeof ${n}`, `export let f = () => typeof ${n}`],
    [`typeof ${n} compared`, `export let f = () => typeof ${n} === 'object'`],
  ])))

test('builtin globals: a namespace alias is the namespace', () => agree([
  ['module alias', `const M = Math\nexport let f = () => typeof M`],
  ['local alias', `export let f = () => { const M = Math; return typeof M }`],
  ['JSON alias', `export let f = () => { const J = JSON; return typeof J + J.stringify([1]) }`],
  ['constructor alias', `export let f = () => { const E = TypeError; return typeof E }`],
  ['module constructor alias', `const N = Number\nexport let f = () => typeof N + N.NEGATIVE_INFINITY`],
  ['module Array alias', `const A = Array\nexport let f = () => typeof A + A.isArray([1])`],
  ['feature detection', `export let f = () => typeof Math !== 'undefined' ? Math.sqrt(4) : 0`],
  ['timer detection', `export let f = () => typeof setTimeout === 'function'`],
]))

test('builtin globals: a binding that takes the name is the binding', () => agree([
  ['module value', `let Math = 5\nexport let f = () => typeof Math`],
  ['parameter', `let g = (console) => typeof console\nexport let f = () => g(1)`],
  ['block value', `export let f = () => { let JSON = 1; return typeof JSON }`],
  ['module function', `let Map = (x) => x\nexport let f = () => typeof Map`],
  ['parameter Number', `export let f = (Number) => Number + 1`, 2],
  ['local Number', `export let f = (x) => { let Number = x * 2; return Number + 1 }`, 2],
  ['local Boolean', `export let f = (x) => { let Boolean = x; return Boolean }`, 2],
  ['module Number', `let Number = 7\nexport let f = () => Number`],
  ['typeof a parameter Number', `export let f = (Number) => typeof Number`, 2],
  ['module function Boolean', `let Boolean = (x) => 'b'\nexport let f = () => [1].map(Boolean)`],
  ['module function parseInt', `let parseInt = (s) => 42\nexport let f = () => ['1'].map(parseInt)`],
  ['typeof a module function parseInt', `let parseInt = (s) => 42\nexport let f = () => typeof parseInt`],
]))

// A builtin's name is seeded with the module that serves it (`parseFloat` →
// number, `Math` → math, `fetch` → web, `TypeError` → Error): a binding of the
// program spelled as that module is the program's, and the builtin stays the
// builtin (a call of parseFloat called the program's `number`).
const NUMBER = `[parseFloat(s), parseInt(s), isNaN(s), isFinite(s), typeof parseFloat]`
const MATH = `[Math.sqrt(x), Math.max(x, 2), Math.PI, Math.max(...[x, 3, 1]), Math.min(...[x, 3, 1])]`
const FETCH = `typeof fetch('data:text/plain,jz')`
const SWEEP = levels(0, 1, 2, 3, 'speed', 'size')

test('builtin globals: a binding named as the module serving a builtin is the binding', () => {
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

test('builtin globals: a binding of a builtin\'s own name still shadows it beside the others', () => agree([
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

test('builtin globals: an object named as a module is the object, destructured too', () => agree(
  MODULE_NAMES.map(m => [`object ${m}`, `const ${m} = { sqrt: 5, PI: 2 }\nconst { sqrt } = ${m}\nexport let f = (x) => [${m}.sqrt, sqrt, ${m}.PI + x].join('|')`, 1]), SWEEP))

test('builtin globals: a namespace alias is the namespace beside a binding of its module\'s name', () => agree([
  ['an alias of Math beside a function math', `const M = Math\nfunction math(x) { return -x * x }\nexport let f = (x) => [M.sqrt(x), M.max(x, 2), M.PI, math(x)].join('|')`, 16],
  ['an alias of JSON beside an object json', `const J = JSON\nconst json = { stringify: 1 }\nexport let f = (x) => [J.stringify([x]), json.stringify].join('|')`, 16],
  ['a destructure of Math beside a variable math', `const { sqrt, max } = Math\nlet math = 3\nexport let f = (x) => [sqrt(x), max(x, math)].join('|')`, 16],
], SWEEP))

// A function declaration stands above the module's statements, its body prepared before
// them: the name it reads is the builtin the declaration below gives it, whether the scan
// ahead bound it as an alias or the read left it a variable (`ctx.scope.early`).
test('builtin globals: a name a function declaration reads holds the builtin declared below it', () => agree([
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

// The scan ahead binds each of them, so the function reads the builtin and no global holds it.
test('builtin globals: a member of a builtin function a function declaration reads is no variable', () => {
  const wat = compile(`var PINF = Number.POSITIVE_INFINITY\nvar d = PINF\nvar isnan = Number.isNaN\nfunction g(x) { return isnan(x) || x === d }\nexport let f = (x) => g(x) ? 1 : 0`, { wat: true, optimize: false })
  ok(!/\(global \$/.test(wat), 'no global: ' + (wat.match(/\(global \$[\w$]+/g) || []).join(' '))
})

test('builtin globals: a held callable alias calls the builtin', () => agree([
  ['local parseInt', `export let f = () => { const P = parseInt; return P('12') }`],
  ['module parseInt', `const P = parseInt; export let f = () => P('12', 8)`],
]))

// An optional chain on such a name is the plain member: the name is always
// there, and there is no object to test.
test('builtin globals: an optional chain on a namespace is the member', () => agree([
  ['call', `export let f = (k) => Math?.max(k, 2) + Math?.PI`, 5],
  ['nested', `export let f = (k) => JSON?.stringify([k, Math?.floor(k)]).length`, 2.5],
  ['constructors', `export let f = (k) => Number?.isInteger(k) ? Object?.keys({ a: k, b: 1 }).length : -1`, 3],
  ['statics', `export let f = (k) => String?.fromCharCode(65 + k).length + Array?.isArray([k]) * 2`, 1],
  ['a literal key', `export let f = (k) => Math?.["min"](k, 2) + Math?.["PI"]`, 5],
  ['grouped', `export let f = (k) => (Math?.max)(k, 2)`, 5],
  ['console', `export let f = (k) => { console?.log; return k }`, 1],
  // a binding that takes the name is tested as any value is
  ['a binding of the name', `export let f = (k) => { const Math = k > 1 ? { max: (a, b) => a - b } : null; return Math?.max(k, 2) ?? -1 }`, 5],
  ['a binding of the name, null', `export let f = (k) => { const Math = k > 1 ? { max: (a, b) => a - b } : null; return Math?.max(k, 2) ?? -1 }`, 0],
  ['an object', `export let f = (k) => { const o = k > 1 ? { a: 7 } : null; return o?.["a"] ?? -1 }`, 0],
]))

test('builtin globals: unsupported value uses are rejected naming it', () => {
  for (const [name, src] of [
    ['Math', `let g = (m) => m.sqrt(9)\nexport let f = () => g(Math)`],
    ['Math', `export let f = () => [Math].length`],
    ['Math', `export let f = () => { const M = Math; return [M].length }`],
    // a binding spelled as the namespace's module is another binding
    ['Math', `let math = [1, 2, 3]\nlet g = (m) => m.sqrt(9)\nexport let f = () => g(Math) + math.length`],
    ['Math', `const math = { sqrt: (x) => x }\nexport let f = () => [Math].length + math.sqrt(1)`],
    ['JSON', `let json = 1\nlet g = (j) => j.stringify(1)\nexport let f = () => g(JSON) + json`],
    ['JSON', `export let f = () => JSON === JSON`],
    ['console', `export let f = () => [console].length`],
    ['Map', `let g = (c) => new c()\nexport let f = () => g(Map)`],
    ['parseInt', `export let f = () => ['1', '2'].map(parseInt)`],
    ['isNaN', `export let f = () => [1].filter(isNaN)`],
    ['setTimeout', `export let f = () => [setTimeout].length`],
  ]) throws(() => jz(src), new RegExp(`'${name}' as a value is not supported`), `${name}: ${src.split('\n').pop()}`)
  // A name no builtin holds and nothing declares is the host's global, a
  // ReferenceError where the host has none (test/host-globals.js); without a
  // JS host it stays an unresolved reference.
  if (!onWasi()) throws(() => jz(`export let f = () => [nothing].length`).exports.f(), /nothing is not defined/)
  throws(() => jz(`export let f = () => [nothing].length`, { host: 'wasi' }), /'nothing' is not in scope/)
})
