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
// of mixed kinds, with a hole, held in a field, a module's, under a name or in a field that holds
// null until it is given the array; a Float64Array, an Int32Array, a Uint8Array.
//
// The access: a read, a store and the read after it, a compound store, an increment, `in`. Each
// answers the value, then the length and the elements around it.
//
// And the key a loop's own (a counter down and up over an array of fixed length, a cursor a
// record holds over an array its loop shrinks): the last section.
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

// [name, what stands before the export, the statement that gives the array, typed, how the access names it (`a`)]
const ARRAYS = [
  ['a literal of Numbers', '', 'const a = [10, 11, 12, 13]'],
  ['one pushed', '', 'const a = []; for (let i = 0; i < 4; i++) a.push(10 + i)'],
  ['one made by new Array and filled', '', 'const a = new Array(4); for (let i = 0; i < 4; i++) a[i] = 10 + i'],
  ['of strings', '', "const a = ['p', 'q', 'r', 's']"],
  ['of mixed kinds', '', "const a = [10, 'q', null, 13.5]"],
  ['with a hole', '', 'const a = [10, , 12, 13]'],
  ['held in a field', '', 'const hold = { a: [10, 11, 12, 13] }; const a = hold.a'],
  ["a module's", 'const MA = [10, 11, 12, 13]', 'const a = MA'],
  // (the receiver null until it is given its array: the access goes through the name, or the field, as it stands)
  ['under a name that holds null first', '', 'let a = null; if (n >= 0) a = [10, 11, 12, 13]'],
  ['in a field that holds null first', 'const LATE = { a: null }', 'LATE.a = [10, 11, 12, 13]', false, 'LATE.a'],
  ['a Float64Array', '', 'const a = new Float64Array([10, 11, 12, 13])', true],
  ['an Int32Array', '', 'const a = new Int32Array([10, 11, 12, 13])', true],
  ['a Uint8Array', '', 'const a = new Uint8Array([10, 11, 12, 13])', true],
]

// [name, the access (of the key `K` and the array `A`), whether it stores]
const ACCESSES = [
  ['a read', (K, A) => `x = ${A}[${K}]`, false],
  ['a store', (K, A) => `${A}[${K}] = 77; x = ${A}[${K}]`, true],
  ['a compound store', (K, A) => `${A}[${K}] += 5; x = ${A}[${K}]`, true],
  ['an increment', (K, A) => `${A}[${K}]++; x = ${A}[${K}]`, true],
  ['in', (K, A) => `x = ${K} in ${A}`, false],
]

const SHOW = "const show = (x) => x === undefined ? 'undef' : x === null ? 'null' : typeof x === 'number' && x === 0 && 1 / x < 0 ? '-0' : '' + x"
const AROUND = (A) => `show(${A}.length) + '|' + show(${A}[0]) + ',' + show(${A}[1]) + ',' + show(${A}[3]) + ',' + show(${A}[4]) + ',' + show(${A}[7])`
const out = ([kn, k], [an, apre, make, typed], [cn, access, stores]) =>
  cn === 'in' && an === 'with a hole' || stores && !typed && kn === '2^31' || stores && typed && kn === 'length'
const P = []
const prog = (key, array, acc, binding) => {
  if (out(key, array, acc)) return
  const [kn, k] = key, [an, apre, make, , A = 'a'] = array, [cn, access] = acc
  if (binding === HANDED) return P.push({ name: `${kn}, ${HANDED}, ${an}, ${cn}`, args: [[0], [1]],
    src: `${SHOW}\n${apre}\nconst use = (a, k) => { let x; ${access('k', 'a')}; return show(x) }\nexport let f = (n) => { ${make}; const r = use(${A}, ${k}); return r + '|' + ${AROUND(A)} }` })
  const [bn, bind] = binding, [kpre, kin, K] = bind(k)
  P.push({ name: `${kn}, ${bn}, ${an}, ${cn}`, args: [[0], [1]],
    src: `${SHOW}\n${apre}\n${kpre}\nexport let f = (n) => { ${make}; ${kin}; let x; ${access(K, A)}; return show(x) + '|' + ${AROUND(A)} }` })
}
const FORMS = [...BINDINGS, HANDED]
KEYS.forEach((key, i) => ARRAYS.forEach((array, j) => ACCESSES.forEach((acc, c) => prog(key, array, acc, FORMS[(i + j * 3 + c) % FORMS.length]))))
KEYS.forEach((key, i) => FORMS.forEach((form, b) => ACCESSES.slice(0, 2).forEach((acc, c) => prog(key, ARRAYS[(i * 5 + b * 3 + c) % ARRAYS.length], acc, form))))

// The key a loop's own: a counter over a module's array of fixed length, down from a start the
// argument masks and up to it (a descending fill stored through address zero at levels 2, 3 and
// 'speed' until 8d1a45ba9), and a cursor a record holds from one call to the next, under an array
// the record holds too, in a loop that shrinks the array (the cursor was read past the end until
// 227b6da17).
const LIST = Array.from({ length: 64 }, (_, i) => i % 7).join(', ')
const COUNTERS = [
  ['a counter down from a masked start', B => `for (let i = n & 63; i >= 0; i--) { ${B} }`],
  ['a counter down to one', B => `for (let i = n & 63; i >= 1; i--) { ${B} }`],
  ['a counter up to a masked end', B => `for (let i = 0; i <= (n & 63); i++) { ${B} }`],
  ['a counter down in a while', B => `{ let i = n & 63; while (i >= 0) { ${B}; i-- } }`],
]
const ROUNDS = [
  ['a constant stored', 'V[i] = 4'], ['a parameter stored', 'V[i] = n'], ['an expression stored', 'V[i] = n * 2 + i'],
  ['a compound store', 'V[i] = V[i] + n'], ['a copy', 'W[i] = V[i]'], ['a product stored', 'W[i] = V[i] * n + 1'], ['a sum read', 's += V[i]'],
]
for (const [cn, loop] of COUNTERS) for (const [rn, round] of ROUNDS) P.push({ name: `${cn}, a module's array of fixed length, ${rn}`, args: [[0], [1], [5], [63], [64], [70]],
  src: `const V = [${LIST}], W = [${LIST}]
const sum = (a) => { let h = 0; for (let i = 0; i < a.length; i++) h = (h * 31 + a[i]) | 0; return h }
const work = (n) => { let s = 0; ${loop(round)}; return s }
export let f = (n) => { const s = work(n); return s + '|' + sum(V) + '|' + sum(W) + '|' + V.length }` })

const MISS = '(x === undefined ? 100 : x)'
const SHRINKS = [
  ['a pop, then a read at the cursor', `for (let i = 0; i < data.length; i++) { if (i === 2) mem.pop(); const x = mem[ptr]; s += ${MISS} } return s`],
  ['a length stored, then a read', `for (let i = 0; i < data.length; i++) { if (i === 2) mem.length = 1; const x = mem[ptr]; s += ${MISS} } return s`],
  ['a length stored under a key, then a read', `for (let i = 0; i < data.length; i++) { if (i === 2) mem[key] = 1; const x = mem[ptr]; s += ${MISS} } return s`],
  ['two pops, then a store at the cursor', `for (let i = 0; i < data.length; i++) { if (i === 1) { mem.pop(); mem.pop() } mem[ptr] = data[i] } return mem.length * 1000 + (mem[2] === undefined ? 500 : mem[2])`],
  ['a splice, then a read', `for (let i = 0; i < data.length; i++) { if (i === 2) mem.splice(0, 2); const x = mem[ptr]; s += ${MISS} } return s`],
  ['a callee that pops, then a read', `for (let i = 0; i < data.length; i++) { if (i === 2) drop(mem); const x = mem[ptr]; s += ${MISS} } return s`],
  ['nothing that shrinks', `for (let i = 0; i < data.length; i++) { const x = mem[ptr]; s += ${MISS}; mem[ptr] = data[i] } return s`],
]
for (const [sn, arm] of SHRINKS) P.push({ name: `a cursor a record holds, an array the record holds, ${sn}`, args: [[0], [1]],
  src: `const drop = (a) => { a.pop() }
const avg = (data, p, key) => { let ptr = p.ptr, mem = p.memory
  if (ptr == null) { if (!mem) mem = 8; if (typeof mem === 'number') mem = new Array(mem).fill(7); ptr = p.ptr = 3; p.memory = mem }
  let s = 0
  ${arm} }
export let f = (n) => { const p = { memory: 4 + n }, d = new Float64Array([1, 2, 3, 4, 5, 6]); const first = avg(d, p, 'length'); return first * 100000 + avg(d, p, 'length') }` })

test(sampled(`key population: ${P.length} keyed accesses, ${CONFIGS.length} configurations`), () =>
  population('key', P, { configs: CONFIGS, own: ['show', 'KS', 'KO', 'MA', 'LATE', 'use', 'V', 'W', 'sum', 'work', 'drop', 'avg'], chunk: 60 }))
