// A builtin global jz resolves at compile time (a namespace such as Math, a
// constructor such as Map, a function such as parseInt) is a real binding
// whether or not jz holds a value for it. Unsupported value uses are
// rejected naming it, and a binding that takes a builtin's name (`(Number)
// => Number + 1`) is the binding, never the builtin.
import test from 'tst'
import { is, ok, throws } from 'tst/assert.js'
import { levels, onWasi } from './_matrix.js'
import { compile, oracle, jz } from './util.js'

const agree = (cases) => {
  for (const [name, src, ...args] of cases) for (const optimize of levels(0, 2, 3))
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

// A function declaration stands above the module's statements, its body prepared before
// them. The scan ahead binds the names it reads of a builtin (a member of a function of the
// target too, an alias of that name), so no global holds one (test/builtin-names.js has
// the answers against Node).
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
