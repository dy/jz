// A builtin's method that answers a BigInt: a DataView's 64-bit read, `at`, `find` and `reduce` of a BigInt typed
// array, `pop`, `shift` and `at` of an array that holds BigInts, a Map's `get`. The answer is what the program's own
// text would hold: a BigInt wherever it is handed (a slot beside a number, an argument, a binding that holds other kinds,
// a sum, a template), and undefined where the element is missing.
//
// The compiler carries such an answer as its 64 bits where every value there is a BigInt, and in a box where another
// kind may stand beside it (src/ir/bigint.js); the bits taken for a number, or the box's address for the bits, gave
// `typeof v` "number" and 9221823924482868312 for -9007199254740988.
import test from 'tst'
import { everyPair, population, sampled } from './_population.js'

const MAKE = {
  'a DataView': 'const mk = () => { const d = new DataView(new ArrayBuffer(24)); d.setBigInt64(0, 5n); d.setBigInt64(8, -9007199254740993n, true); d.setBigInt64(16, 0n); return d }',
  'signed words': 'const mk = () => new BigInt64Array([5n, -9007199254740993n, 0n])',
  'unsigned words': 'const mk = () => new BigUint64Array([5n, 9007199254740993n, 0n])',
  'an array': 'const mk = () => [5n, -9007199254740993n, 0n]',
  'a Map': "const mk = () => new Map([['a', 5n], ['b', -9007199254740993n], ['c', 0n]])",
}
// the call, by its receiver
const CALLS = {
  'getBigInt64(0)': 'a DataView', 'getBigInt64(8, true)': 'a DataView', 'getBigInt64(n > 5 ? 8 : 0, n > 5)': 'a DataView', 'getBigUint64(0)': 'a DataView', 'getBigUint64(16)': 'a DataView',
  'at(1)': 'signed words', 'at(n)': 'signed words', 'at(-2)': 'unsigned words', 'find((v) => v < 1n)': 'signed words', 'findLast((v) => v !== 0n)': 'signed words', 'find((v) => v === 77n)': 'signed words',
  'reduce((s, v) => s + v)': 'signed words', 'reduce((s, v) => s + v, 1n)': 'unsigned words', 'reduceRight((s, v) => s + v)': 'signed words',
  'at(2)': 'an array', 'pop()': 'an array', 'shift()': 'an array', 'find((v) => v < 0n)': 'an array', 'reduce((s, v) => v + s)': 'an array', "get(n > 5 ? 'b' : 'a')": 'a Map', "get('z')": 'a Map',
}
// how the receiver is known where the call stands: [ahead of f, in f, the receiver]
const HELD = {
  'made here': ['', 'const r = mk();', 'r'], 'a parameter': ['q', 'const r = mk();', 'r'], 'a parameter of any kind': ['q any', 'const r = mk();', 'r'], 'a field': ['const box = { r: null, z: 1 };', 'box.r = mk();', 'box.r'],
  'an element': ['', 'const list = [mk(), mk()];', 'list[n > 5 ? 1 : 0]'], 'beside a text': ['', "const r = n > 90 ? 's' : mk();", 'r'],
}
const USES = {
  'its type': e => `return typeof ${e}`, 'as text': e => `return String(${e})`, 'held': e => `const v = ${e}; return typeof v + String(v)`, 'given later to a name that held a number': e => `let v = 1; if (n < 50) v = ${e}; return typeof v + String(v)`,
  'plus one': e => `return String((${e} ?? 0n) + 1n)`, 'compared': e => `return ${e} === 5n ? 'y' : 'n'`, 'compared loosely': e => `return ${e} == 5 ? 'y' : 'n'`, 'less': e => `return ${e} > 3n ? 'y' : 'n'`, 'as a number': e => `return Number(${e} ?? 9n)`,
  'its low byte': e => `return String(BigInt.asIntN(8, ${e} ?? 9n))`, 'in an array': e => `const v = [${e}, 1]; return typeof v[0] + String(v[0])`, 'in an object': e => `const v = { a: ${e}, b: 1 }; return typeof v.a + String(v.a)`,
  'an argument': e => `return show(${e})`, "a closure's argument": e => `const h = n > 60 ? (v) => 'z' : (v) => typeof v + String(v); return h(${e})`, 'or a number': e => `const v = n > 60 ? 7 : ${e}; return typeof v + String(v)`,
  'its truth': e => `return ${e} ? 'y' : 'n'`, 'summed': e => `let s = 0n; for (let i = 0; i < 3; i++) s += ${e} ?? 2n; return String(s)`, 'in a Map': e => `const v = new Map([['k', ${e}]]).get('k'); return typeof v + String(v)`,
  'or seven': e => `const v = ${e} ?? 7; return typeof v + String(v)`, 'in a template': e => 'return `<${' + e + '}>`', 'returned': e => `return ${e}`,
}
// what else of the program may be the method's: none, a store under a key only the run knows, another object's own, the receiver's own
const OWN = {
  'no own member': () => ['', ''], 'numbers stored under any key': () => ['const u8 = new Uint8Array(4); const store = (s, k, v) => { s[k] = v }; export let g = (n) => { store(u8, n, 7); return u8[n] }', ''],
  'an own member of another': m => [`const spare = mk(); spare.${m} = () => 'own'; export let g = (n) => spare.${m}(n)`, ''],
  'an own member under a key': m => [`const spare = mk(); export let g = (n) => { spare[n > 5 ? '${m}' : 'x'] = () => 'own'; return typeof spare }`, ''],
  'an own member of its own': m => ['', `if (n > 7) r.${m} = () => 'own';`],
}
const own = ['mk', 'show', 'q', 'other', 'box', 'u8', 'store', 'spare']
const grid = (owners) => owners.flatMap(o => Object.entries(CALLS).flatMap(([call, kind]) => Object.entries(HELD).flatMap(([held, [top, first, r]]) => Object.entries(USES).map(([use, u]) => {
  const [ahead, mine] = OWN[o](call.slice(0, call.indexOf('('))), q = top[0] === 'q', e = q ? 'q(r, n)' : `${r}.${call}`
  return { name: `${call} of ${kind}, ${held}, ${use}, ${o}`, sides: [call, held, use, o], args: [[1], [8]],
    src: [MAKE[kind], 'const show = (v) => typeof v + String(v)', q ? `const q = (r, n) => r.${call}` : top, top === 'q any' ? 'export let other = (z, n) => q(z, n)' : '', ahead, `export let f = (n) => { ${first} ${mine} ${u(e)} }`].filter(Boolean).join('\n') }
}).filter(() => o !== 'an own member of its own' || r === 'r'))))

test(sampled('bigint answers: what a builtin answers is a BigInt wherever it is handed'), () => {
  population('no own member', everyPair(grid(['no own member'])), { configs: [0, 'size', 'speed'], own, chunk: 6 })
})

test(sampled('bigint answers: beside a member of the program\'s own under the method\'s name'), () => {
  population('own members', everyPair(grid(Object.keys(OWN).slice(1))), { configs: [0, 'size', 'speed'], own, chunk: 6 })
})
