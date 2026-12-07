// A population of keyed accesses, each program answering what Node answers at every level
// (.work/architecture.md, phase 13: "a key of every kind (integer, fraction, negative, past 2^32, a
// numeric string) under a name of every binding form on an array of every form").
//
// The key: an index inside the array, the last, one past the end and further; a negative, a
// fraction, -0, NaN, Infinity; 2^31, 2^32 - 1, 2^32 and past it; a string that is an index, one
// with a leading zero, of a fraction, of a negative, a name, `length`.
//
// How the program holds it: written in place; a `const`; a `let` an arm assigns; a conditional; a
// parameter of a helper; an element of an array of keys; an object's field; a name a closure reads.
//
// The array: a literal of Numbers, one pushed, one made by `new Array(n)` and filled, of strings,
// of mixed kinds, with a hole, held in a field, a module's; a Float64Array, an Int32Array, a
// Uint8Array.
//
// The access: a read, a store and the read after it, a compound store, an increment, `in`. Each
// answers the value, then the length and the elements around it.
//
// Every key meets every array under every access, the binding rotating; and every key every
// binding under a read and a store, the array rotating. Left out, each the README's ("Where
// behaviour differs"): a store at 2^31 into an array (`32-bit element indices`: the allocation's
// RangeError where JavaScript makes a sparse array), and `in` of an array with a hole (`No holes`).
// And one that is the compiler's, in no README: a store under `length` into a typed array, which
// JavaScript's strict code throws at. Written in place it is refused where it is compiled
// ("Typed arrays are fixed-size"); under a key read at run time it stores a property.
import test from 'tst'
import { population, sampled } from './_population.js'

const CONFIGS = [0, 1, 2, 3, 'size', 'speed']
const N = 4

// [name, the key's source]
const KEYS = [
  ['zero', '0'], ['one', '1'], ['the last', `${N - 1}`], ['one past the end', `${N}`], ['three past the end', `${N + 3}`],
  ['a negative', '-1'], ['a half', '0.5'], ['one and a half', '1.5'], ['negative zero', '-0'], ['NaN', 'NaN'], ['Infinity', 'Infinity'],
  ['2^31', '2147483648'], ['2^32 - 1', '4294967295'], ['2^32', '4294967296'], ['past 2^32', '4294967301'],
  ['a string that is an index', "'1'"], ['a string with a leading zero', "'01'"], ['a string of a fraction', "'1.5'"], ['a string of a negative', "'-1'"],
  ['a name', "'x'"], ['length', "'length'"],
]

// [name, what stands before the export, what stands in it before the access, how the access names the key]
const BINDINGS = [
  ['written in place', k => ['', '', `(${k})`]],
  ['a const', k => ['', `const k = ${k}`, 'k']],
  ['a let an arm assigns', k => ['', `let k = 0; if (n >= 0) k = ${k}`, 'k']],
  ['a conditional', k => ['', '', `(n >= 0 ? ${k} : 0)`]],
  ['an element of an array of keys', k => [`const KS = [0, ${k}]`, '', 'KS[1]']],
  ["an object's field", k => [`const KO = { k: ${k} }`, '', 'KO.k']],
  ['a name a closure reads', k => ['', `const k = ${k}; const key = () => k`, 'key()']],
]
// (a parameter of a helper: the access stands in the helper)
const HANDED = 'a parameter of a helper'

// [name, what stands before the export, the statement that gives `a`, typed]
const ARRAYS = [
  ['a literal of Numbers', '', 'const a = [10, 11, 12, 13]'],
  ['one pushed', '', 'const a = []; for (let i = 0; i < 4; i++) a.push(10 + i)'],
  ['one made by new Array and filled', '', 'const a = new Array(4); for (let i = 0; i < 4; i++) a[i] = 10 + i'],
  ['of strings', '', "const a = ['p', 'q', 'r', 's']"],
  ['of mixed kinds', '', "const a = [10, 'q', null, 13.5]"],
  ['with a hole', '', 'const a = [10, , 12, 13]'],
  ['held in a field', '', 'const hold = { a: [10, 11, 12, 13] }; const a = hold.a'],
  ["a module's", 'const MA = [10, 11, 12, 13]', 'const a = MA'],
  ['a Float64Array', '', 'const a = new Float64Array([10, 11, 12, 13])', true],
  ['an Int32Array', '', 'const a = new Int32Array([10, 11, 12, 13])', true],
  ['a Uint8Array', '', 'const a = new Uint8Array([10, 11, 12, 13])', true],
]

// [name, the access (of `a` and the key `K`), whether it stores]
const ACCESSES = [
  ['a read', K => `x = a[${K}]`, false],
  ['a store', K => `a[${K}] = 77; x = a[${K}]`, true],
  ['a compound store', K => `a[${K}] += 5; x = a[${K}]`, true],
  ['an increment', K => `a[${K}]++; x = a[${K}]`, true],
  ['in', K => `x = ${K} in a`, false],
]

const SHOW = "const show = (x) => x === undefined ? 'undef' : x === null ? 'null' : typeof x === 'number' && x === 0 && 1 / x < 0 ? '-0' : '' + x"
const AROUND = "show(a.length) + '|' + show(a[0]) + ',' + show(a[1]) + ',' + show(a[3]) + ',' + show(a[4]) + ',' + show(a[7])"
const out = ([kn, k], [an, apre, make, typed], [cn, access, stores]) =>
  cn === 'in' && an === 'with a hole' || stores && !typed && kn === '2^31' || stores && typed && kn === 'length'
const P = []
const prog = (key, array, acc, binding) => {
  if (out(key, array, acc)) return
  const [kn, k] = key, [an, apre, make] = array, [cn, access] = acc
  if (binding === HANDED) return P.push({ name: `${kn}, ${HANDED}, ${an}, ${cn}`, args: [[0], [1]],
    src: `${SHOW}\n${apre}\nconst use = (a, k) => { let x; ${access('k')}; return show(x) }\nexport let f = (n) => { ${make}; const r = use(a, ${k}); return r + '|' + ${AROUND} }` })
  const [bn, bind] = binding, [kpre, kin, K] = bind(k)
  P.push({ name: `${kn}, ${bn}, ${an}, ${cn}`, args: [[0], [1]],
    src: `${SHOW}\n${apre}\n${kpre}\nexport let f = (n) => { ${make}; ${kin}; let x; ${access(K)}; return show(x) + '|' + ${AROUND} }` })
}
const FORMS = [...BINDINGS, HANDED]
KEYS.forEach((key, i) => ARRAYS.forEach((array, j) => ACCESSES.forEach((acc, c) => prog(key, array, acc, FORMS[(i + j * 3 + c) % FORMS.length]))))
KEYS.forEach((key, i) => FORMS.forEach((form, b) => ACCESSES.slice(0, 2).forEach((acc, c) => prog(key, ARRAYS[(i * 5 + b * 3 + c) % ARRAYS.length], acc, form))))

test(sampled(`key population: ${P.length} keyed accesses, ${CONFIGS.length} configurations`), () =>
  population('key', P, { configs: CONFIGS, own: ['show', 'KS', 'KO', 'MA', 'use'], chunk: 60 }))
