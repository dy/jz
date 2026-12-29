// A population of members stored under a key the run gives, into a receiver older than the call, the round or the
// callback that stores them, each program answering what Node answers.
//
// What the runtime files a member in (the table beside a typed array's elements, a Map's entries, an instance's slots)
// may grow in the call that stores it, and holds the key's own text: memory the call made and must not give back. A
// typed array takes a number in place under a key that is one, and under any other key files a member as every receiver
// does; a buffer, which has no elements, under any key. The frame census read the first and not the rest, so a frame
// that asks the escape flag, or a loop that gives back each round, freed the table under its receiver: `a[name + i] = 1`
// over a Float32Array the caller made trapped ("memory access out of bounds") at the default level and the speed tier
// of 1.0.3 and 1.0.4, and a text the host's second call stored in place of its first's was gone at every level.
//
// Read back after the heap was written over: a freed table answers what stands there now.
import test from 'tst'
import { everyPair, population, sampled } from './_population.js'

const RECV = {
  'a Float32Array': 'new Float32Array(8)', 'a Uint8Array': 'new Uint8Array(8)', 'an ArrayBuffer': 'new ArrayBuffer(8)', 'a view': 'new Float32Array(16).subarray(4, 12)', 'an array': '[1, 2, 3]', 'a record': '{ first: 1, second: 2 }',
  'an empty object': '{}', 'a Map': 'new Map([[1, 2]])', 'a Set': 'new Set([1])', 'an instance': 'new P(3)',
}
const KEY = {
  'a text made there': "'the name of ' + (i % 9)", 'a text of a list': 'ks[i % 9]', 'a text or a number': '(i % 3 ? ks[i % 9] : i % 8)', 'a literal': "'a name with blanks'", 'an index': 'i % 8', 'a fraction': 'i % 4 + 0.5', 'a negative': '-1 - i % 3',
  'no number': '0 / 0', 'no number or no finite one': '(i % 3) / 0',
}
const VAL = { 'a number': 'i * 0.5', 'a text': "'a value ' + i % 11", 'an object': '{ at: i % 13 }' }
const KEYS = "const ks = []; for (let i = 0; i < 9; i++) ks.push('the name of ' + i)"
const BUSY = 'let s = 0; for (let j = 0; j < 4; j++) { s = (s * 31 + i + j) % 1009 } if (s > 500) s -= 500'
const JUNK = "const junk = []; for (let i = 0; i < 40; i++) junk.push('junk text ' + i)", told = "(v !== null && typeof v === 'object' ? 'o' + v.at : v) + ','"
const back = (k) => `${JUNK}; let out = ''; for (let i = 0; i < 12; i++) { const v = a[${k}]; out += ${told} } return out + junk.length`
// [what stands beside `f`, the body of `f` between the receiver made and the reads]
const PLACE = {
  'a loop': (k, v) => ['', `for (let i = 0; i < n; i++) { a[${k}] = ${v} }`],
  'a loop in a loop': (k, v) => ['', `for (let i = 0; i < n; i++) { const t = 'round ' + i; for (let j = 0; j < 2; j++) { a[${k}] = ${v} } if (t.length < 2) return 'no' }`],
  'a function': (k, v) => [`let put = (a, ks, i) => { ${BUSY}; a[${k}] = ${v}; return s }`, 'let t = 0; for (let i = 0; i < n; i++) t += put(a, ks, i); for (let i = 0; i < 3; i++) t += put(a, ks, i)'],
  "a function's arm": (k, v) => [`let put = (a, ks, i, on) => { ${BUSY}; if (on) a[${k}] = ${v}; return s }`, 'let t = 0; for (let i = 0; i < n; i++) t += put(a, ks, i, i % 2 === 0); for (let i = 0; i < 3; i++) t += put(a, ks, i, true)'],
  'an export': (k, v) => [`export let put = (a, ks, i) => { ${BUSY}; a[${k}] = ${v}; return s }`, 'let t = 0; for (let i = 0; i < n; i++) t += put(a, ks, i); for (let i = 0; i < 3; i++) t += put(a, ks, i)'],
  "a function's loop": (k, v) => [`let put = (a, ks, n) => { let s = 0; for (let i = 0; i < n; i++) { a[${k}] = ${v}; s += i % 3 } return s }`, 'let t = put(a, ks, n); t += put(a, ks, 9)'],
  'a callback': (k, v) => ['', `const xs = []; for (let i = 0; i < n; i++) xs.push(i); xs.forEach((i) => { a[${k}] = ${v} })`],
  'a closure held': (k, v) => ['', `const fs = [(i) => { ${BUSY}; a[${k}] = ${v}; return s }, (i) => i]; let t = 0; for (let i = 0; i < n; i++) t += fs[0](i) + fs[1](i)`],
}
const P = 'class P { constructor(x) { this.x = x } }'
const ALL = Object.entries(RECV).flatMap(([recv, r]) => Object.entries(KEY).flatMap(([key, k]) => Object.entries(VAL).flatMap(([val, v]) => [...Object.entries(PLACE).map(([place, at]) => {
  const [beside, body] = at(k, v)
  return { name: `${val} under ${key} of ${recv}, by ${place}`, sides: [recv, key, val, place], args: [[60], [400]], src: `${P}\n${beside}\nexport let f = (n) => { ${KEYS}; const a = ${r}; ${body}; ${back(k)} }` }
}), {
  // (one key three times over, the table with room for it and the value made anew: `g` reads what `f` stored, a call later)
  name: `${val} under ${key} of ${recv}, by calls of the host`, sides: [recv, key, val, 'calls of the host'], args: [[7], [43], [79]],
  src: `${P}\n${KEYS}\nconst held = ${r}\nexport let f = (i) => { held[${k}] = ${v}; return i }\nexport let g = (i) => { ${JUNK}; const v = held[${k}]; return ${told} + junk.length }`,
}])))

test(sampled('members filed under a key the run gives outlive the call, the round and the callback that filed them'), () => {
  population('filed members', everyPair(ALL), { configs: [2, 'size', 'speed'], own: ['P', 'put', 'ks', 'held'], chunk: 6 })
})
