// A population of receivers that hold nothing yet, made last before a call, a loop or a host's call that hands them
// something new: each program answers what Node answers.
//
// Whether storage was made before a mark (a frame's base, a loop's floor, the host's own between two calls) is asked by
// its address: made before it, below it. A block that ended at its header had its pointer at the heap's top, which is
// the next mark, so the call that filled an empty array took it for its own and gave back what it had stored there:
// `rows = data.filter(…)`, none of them, and then `add(x)` writing `rows[0]`. Silent, or a trap, at the default level
// and the speed and size tiers of every release to 1.0.4. A block owns a word past its header (module/core.js).
//
// Read back after the heap was written over: what was given back answers what stands there now.
import test from 'tst'
import { everyPair, population, sampled } from './_population.js'

const RECV = {
  'an empty Float64Array': 'new Float64Array(z)', 'an empty Uint8Array': 'new Uint8Array(z)', 'an empty ArrayBuffer': 'new ArrayBuffer(z)',
  'an array sized to none': 'new Array(z)', 'an empty literal': '[]', 'a filter that keeps none': 'src.filter((x) => x > 50 + z)', 'a slice past the end': 'src.slice(9)',
  'the keys of none': 'Object.keys(none)', 'a spread of none': '[...nil]', 'an array drained': '(() => { const q = [z]; q.shift(); return q })()',
  'an instance of no fields': 'new Bare()',
}
const NO_LIST = new Set(['an empty Float64Array', 'an empty Uint8Array', 'an empty ArrayBuffer', 'an instance of no fields'])
// [the store of `v` into `r`, the read of it]
const HAND = {
  'a member': (r, v) => [`${r}.tag = ${v}`, `${r}.tag`], 'its first element': (r, v) => [`${r}[0] = ${v}`, `${r}[0]`],
  'a push': (r, v) => [`${r}.push(${v})`, `${r}[0]`], 'a member under a key': (r, v) => [`${r}[ks[z]] = ${v}`, `${r}[ks[z]]`],
}
// [the value, how it is read back]
const VAL = {
  'a text': ["'the value ' + i", (e) => e], 'an object': ['{ at: i }', (e) => `(${e} ?? { at: 'none' }).at`],
  'a BigInt': ['BigInt(i) * 1234567890123n', (e) => `String(${e})`], 'an array': ['[i, i + 1]', (e) => `(${e} ?? ['none', 'none'])[1]`],
}
const HEAD = `class Bare {}
const src = [1, 2, 3], nil = [1].filter((x) => x > 5), none = {}, ks = ['one key', 'another']
let z = 0
const junk = () => { const j = []; for (let i = 0; i < 40; i++) j.push('junk text ' + i); return j.length }
const work = (i) => { let s = 0; for (let j = 0; j < 4; j++) { s = (s * 31 + i + j) % 1009 } if (s > 500) s -= 500; return s }`
// (a function called twice stays one, with a frame of its own)
const PLACE = {
  'the next call': (m, put, get) => `let rows = ${m}
const add = (i) => { const s = work(i); ${put('rows')}; return s }
export let f = (n) => { z = n - n; rows = ${m}; const t = add(n); return t + ' ' + junk() + ' ' + ${get('rows')} }
export let g = (n) => add(n) + add(n + 1)`,
  'a call it is handed to': (m, put, get) => `const add = (rows, i) => { const s = work(i); ${put('rows')}; return s }
export let f = (n) => { z = n - n; const rows = ${m}; const t = add(rows, n); return t + ' ' + junk() + ' ' + ${get('rows')} }
export let g = (n) => { const rows = ${m}; return add(rows, n) + add(rows, n + 1) }`,
  "the host's next call": (m, put, get) => `let rows = ${m}
export let pre = (n) => { z = n - n; rows = ${m}; return 1 }
export let f = (i) => { const s = work(i); ${put('rows')}; return s }
export let g = (n) => junk() + ' ' + ${get('rows')}`,
  "a field, by the next call": (m, put, get) => `const o = { rows: ${m}, n: 0 }
const add = (i) => { const s = work(i); ${put('o.rows')}; return s }
export let f = (n) => { z = n - n; o.rows = ${m}; const t = add(n); return t + ' ' + junk() + ' ' + ${get('o.rows')} }
export let g = (n) => add(n) + add(n + 1)`,
  'a field, by a loop': (m, put, get) => `const o = { rows: ${m}, n: 0 }
export let f = (n) => { z = n - n; o.rows = ${m}; let t = 0; for (let i = 0; i < n * 400; i++) { const w = 'a text of the round ' + i; t = (t + w.length + work(i)) % 1009; if (i % 500 === 0) { ${put('o.rows')} } } return t + ' ' + junk() + ' ' + ${get('o.rows')} }`,
}
const ALL = Object.entries(RECV).flatMap(([recv, m]) => Object.entries(HAND).filter(([hand]) => hand === 'a member' || !NO_LIST.has(recv)).flatMap(([hand, h]) =>
  Object.entries(VAL).flatMap(([val, [v, read]]) => Object.entries(PLACE).map(([place, at]) => ({
    name: `${val} as ${hand} of ${recv}, in ${place}`, sides: [recv, hand, val, place], args: [[7], [8]],
    src: `${HEAD}\n${at(m, (r) => h(r, v)[0], (r) => read(h(r, v)[1]))}`,
  })))))

test(sampled('what an empty array, a typed one or a bare instance is first given outlives the call that gave it'), () => {
  population('empty receivers', everyPair(ALL), { configs: [2, 'size', 'speed'], own: ['Bare', 'src', 'nil', 'none', 'ks', 'z', 'junk', 'work', 'rows', 'add', 'o'], chunk: 6 })
})
