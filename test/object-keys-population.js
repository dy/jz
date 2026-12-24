// A value stored in an object under a key of every kind and read back by every other: the object's own
// layout holds the name, or the entry stands beside it; the store goes through the object's name, a
// helper's parameter, a value of several kinds, a closure or a method. The read answers what Node
// answers, by its kind too: what a sum makes of a string is no number's.
import test from 'tst'
import { population, sampled } from './_population.js'

// [name, what the module declares, how the program names the object]
const OBJECTS = [
  ['an empty one', 'const o = {}', 'o'],
  ['one with a field', 'const o = { a: 1 }', 'o'],
  ['one with a number for a name', 'const o = { 0: 5, a: 1 }', 'o'],
  ['one a function returns', 'const same = (q) => { q.made = 1; return q }\nconst o = same({})', 'o'],
  ['one held in an array', 'const all = [{}, { a: 1 }]', 'all[on]'],
  ['one held in a field', 'const holder = { at: { b: 2 } }', 'holder.at'],
  ['an instance', 'class Box { constructor() { this.n = 1 } }\nconst o = new Box()', 'o'],
  ['one with fields of other kinds', "const o = { a: 'p', b: [7, 8], 0: true }", 'o'],
  ['one held in a field, its own of other kinds', "const holder = { at: { b: 'q', a: new Float64Array(2) } }", 'holder.at'],
]
// [name, what the module declares, the store of `V` under `K` in `O`]
const STORES = [
  ['by its name', '', (O, K, V) => `${O}[${K}] = ${V}`],
  ['by a helper', 'const put = (q, k, v) => { q[k] = v }', (O, K, V) => `put(${O}, ${K}, ${V})`],
  ['by a helper at that key', null, (O, K, V) => [`const put = (q, i, k) => { q[${K}] = ${V} }`, `put(${O}, i, k)`]],
  ['by a helper that is handed an array too', 'const list = [1, 2, 3]\nconst put = (q, k, v) => { q[k] = v }', (O, K, V) => `put(list, 1, 9); put(${O}, ${K}, ${V})`],
  ['by a closure', '', (O, K, V) => `const put = (v) => { ${O}[${K}] = v }; put(${V})`],
]
// a key as the store and the read name it: a number and a name, each in place, held and computed
const KEYS = [['a number', '0'], ['a number held', 'i'], ['a sum', 'i + i'], ['a name', "'b'"], ['a name held', 'k'], ['a number\'s name', "'0'"], ['one or the other', '(on ? i : k)']]
const VALUES = [['a string', "'A'"], ['a number', '7'], ['a boolean', 'true'], ['an array', '[1, 2]'], ['null', 'null']]

const all = []
OBJECTS.forEach(([object, D, O], a) => STORES.forEach(([store, H, put], b) => KEYS.forEach(([key, K], n) => KEYS.forEach(([read, R], m) => {
  if ((n + m * 2 + a + b * 3) % 4) return
  const [value, V] = VALUES[(n * 3 + m) % VALUES.length], made = put(O, K, V)
  const [helper, body] = Array.isArray(made) ? made : [H, made]
  all.push({ name: `${object}, ${value} stored ${store} under ${key}, read by ${read}`, args: [[0, 'b'], [1, 'a']],
    src: `const on = 1\n${D}\n${helper}\nexport const f = (i, k) => { ${body}; const x = ${O}[${R}]; return typeof x + ' ' + (x + 1) + ' ' + (x === ${V[0] === '[' ? 'null' : V}) }` })
}))))

// (every store under every read, a quarter of the pairs an object and a route; a program a module: what one stores
// through a value of any kind is another's too)
test(sampled('a value stored in an object under a key: as Node'), () => population('object keys', all, { configs: [2], chunk: 1 }))
test(sampled('a value stored in an object under a key, at the other levels: as Node'), () => population('object keys, by level', all.filter((_, i) => i % 5 === 0), { configs: [0, 'size', 'speed'], chunk: 1 }))
