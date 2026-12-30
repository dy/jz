// Arrays made in a loop the compiler copies: a copy's construction keeps its cell (type/clone.js, summary/query.js
// `copied`), so its elements are stored as its reads take them. The rounds of a count written out, a loop held or
// lifted beside the loop as written, which runs where the arrays end first; the array read at once, in a name, stored
// into, pushed to, filled, and one that outlives its round.
import test from 'tst'
import { population, sampled } from './_population.js'

const MADE = {
  'a literal read at once': 'r += w[[n++ & 1, 1][1]]',
  'a literal in a name': 'const q = [n++ & 3, 1, i & 3]; r += w[q[0]] + w[q[2]] * 3 + q[1]',
  'a literal stored into': 'const q = [0, 1, 2]; q[i & 1] = q[2]; q[2] = i & 3; r += w[q[0]] + w[q[1]] * 2 + w[q[2]] * 5',
  'new Array(n) filled': 'const q = new Array(4); for (let k = 0; k < 4; k++) q[k] = (k * 3 + i) & 3; r += w[q[1]] + w[q[2]] * 2 + w[q[3]] * 3',
  'one pushed to': 'const q = []; q.push(i & 3); q.push(2); r += w[q[0]] * 2 + w[q[1]]',
  'a fraction beside words': 'const q = [i & 3, 0.5, n]; r += w[q[0]] + q[1] + q[2]',
  'one kept past its round': 'const q = [-1 - i, i & 3]; r += w[q[1]] + q[0]; last = q',
}
const COPIED = {
  'four rounds': (B) => `for (let i = 0; i < 4; i++) { ${B} }`,
  'k rounds': (B) => `for (let i = 0; i < k; i++) { ${B} }`,
  'over a typed array': (B) => `for (let i = 0; i < k; i++) { ${B}; out[i] = out[i] + r }`,
  'reads of both sides': (B) => `for (let i = from; i < k; i++) { ${B}; out[i] = out[i - 1] + out[i + 1] * r }`,
  'three cells a round': (B) => `for (let i = 0; i < k; i++) { ${B}; for (let c = 0; c < 3; c++) out[c] += src[i * 3 + c] * (r & 7) }`,
  'a round of three, first': (B) => `for (let i = 0; i < k; i++) { for (let j = 0; j < 3; j++) out[i * 3 + j] += j * r; ${B} }`,
  'a nest': (B) => `for (let j = 0; j < 3; j++) for (let i = 0; i < k; i++) { ${B}; out[j] += r }`,
  'a while': (B) => `let i = 0; while (i < k) { ${B}; i++ }`,
  'counting down': (B) => `for (let i = k; i > 0; i--) { ${B}; out[i] = r }`,
  'a way out': (B) => `for (let i = 0; i < k; i++) { ${B}; if (out[i] > 50) break; out[i] += r }`,
  'the first apart': (B) => `for (let i = 0; i < k; i++) { ${B}; if (i > 0) r += out[i - 1]; else r += 2; out[i] = r % 97 }`,
}
const copies = Object.entries(MADE).flatMap(([made, B]) => Object.entries(COPIED).map(([loop, L]) => ({
  name: `${made}, ${loop}`, args: [[0], [1], [2], [5], [9], [27], [70]],
  src: `let n = 0, last = [7]
const w = [3, 1, 4, 1, 5]
const run = (out, src, k, from) => { let r = 0; ${L(B)}; return r }
export const f = (k) => {
  n = 0; last = [7]
  const out = new Int32Array(64), src = new Int32Array(80)
  for (let i = 0; i < 80; i++) { src[i] = i % 5; if (i < 64) out[i] = i % 7 }
  let h = run(out, src, k, 1) % 100003 + run(src.subarray(3), src, k & 7, 2)
  for (let i = 0; i < 64; i++) h = (h * 3 + out[i]) % 1000003
  return h * 100 + last[0] + n
}`,
})))

test(sampled('arrays made in a loop the compiler copies: 77 programs, 2 configurations'), () =>
  population('copied constructions', copies, { configs: [2, 'speed'], own: ['n', 'last', 'w', 'run'], chunk: 1 }))
