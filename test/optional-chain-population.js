// A chain an optional link begins, continued by a member, a key or a call: where the link's receiver is
// missing the whole chain is undefined, and nothing to the right of the link runs, neither a key nor an
// argument (ECMA-262 13.3.9.1 OptionalExpression: a nullish base returns undefined before its chain is
// evaluated). A call past the link reads like any call, its arguments like any that run: what a rule may
// lift ahead of a statement, or make of a call of a known function, stands under the link's test.
// Left out: a first assignment of a variable in an argument (`o?.a.m(z = 2)`), which the readers after the
// chain take as made (summary/definite.js; an index' range alike, type/interval-proof.js).
import test from 'tst'
import { population, sampled } from './_population.js'

// [name, what the module declares, an object of `v`, `m`, `w` and `c`]
const HOLDS = [
  ['a literal', '', '{ v: 2, m(a) { return a + 1 }, w: [1, 2, 3], c: { m(a) { return a + 2 } } }'],
  ['an instance', 'class C { m(a) { return a + 2 } }\nclass P { constructor() { this.v = 2; this.w = [1, 2, 3]; this.c = new C() } m(a) { return a + this.v } get g() { return this.v } }', 'new P()'],
]
// [name, the chain over a key K and an argument A]
const CHAINS = [
  ['a call', (K, A) => `o?.a.m(${A})`], ['a deeper call', (K, A) => `o?.a.c.m(${A})`], ['an element', (K) => `o?.a.w[${K}]`],
  ['a call on an element', (K, A) => `o?.b[${K} & 0].m(${A})`], ['a call on a result', (K, A) => `o?.a.m(${A}).toFixed(1)`],
  ['a second link', (K, A) => `o?.a?.m(${A})`], ['a link to an element', (K, A) => `o?.[${K} & 0]?.m(${A})`],
  ['a call of two', (K, A) => `Math.max(o?.a.m(${A}) ?? 9, o?.a.m(3) ?? 8)`], ['a helper\'s', (K, A) => `o?.a.w.map((q) => q + 1)[${K}]`],
  ['a call of a chain', (K, A) => `o?.a.m(o?.a.m(${A}))`],
]
// what a key or an argument does
const RUNS = [['an assignment', 'x = 2'], ['a step', 'x++'], ['a step of the module\'s', '(n += 2)'], ['a call', "note('a')"], ['a small call', 'add(1)'],
  ['a call of one that stores', 'keep(1)'], ['an element of a list', '[n++, 1][1]'], ['a constant', '1']]
const PLACES = [
  ['its value', (E) => `const r = ${E}`], ['a statement', (E) => `let r = 0; ${E}`], ['a loop\'s', (E) => `let r = 0; for (let i = 0; i < 2; i++) r = ${E}`],
  ['a test\'s', (E) => `let r = 0; if (${E}) r = 1; else r = 2`], ['one side of a sum', (E) => `const r = 1 + (${E})`],
]

const all = []
HOLDS.forEach(([held, D, O], a) => CHAINS.forEach(([chain, E], b) => RUNS.forEach(([run, R], c) => PLACES.forEach(([place, P], d) => {
  if ((a + b + c * 3 + d * 2) % 3) return
  all.push({ name: `${chain} on ${held}, ${run}, ${place}`, args: [[0], [1], [2]],
    src: `let n = 0, log = ''\nconst mem = [0, 0]\nconst note = (s) => { log += s; return 1 }\nconst add = (q) => { n++; return q }\nconst keep = (q) => { mem[1] = mem[1] + q; return q }\n${D}
export const f = (k) => { n = 0; log = ''; mem[1] = 0; const o = k === 1 ? { a: ${O}, b: [${O}], 0: ${O} } : k ? undefined : null; let x = 1; ${P(E(R, R))}; return [r === undefined, typeof r, r === undefined ? 0 : r, x + 1, n, log, mem[1]] }` })
}))))

test(sampled('an optional link and what continues it: as Node'), () => population('optional chains', all, { configs: ['speed'], chunk: 1 }))
test(sampled('an optional link and what continues it, at the other levels: as Node'), () => population('optional chains, by level', all.filter((_, i) => i % 4 === 0), { configs: [0, 2, 'size'], chunk: 1 }))
