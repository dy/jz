// A chain an optional link begins, continued by a member, a key or a call: where the link's receiver is
// missing the whole chain is undefined, and nothing to the right of the link runs, neither a key nor an
// argument (ECMA-262 13.3.9.1 OptionalExpression: a nullish base returns undefined before its chain is
// evaluated). A call past the link reads like any call, its arguments like any that run: what a rule may
// lift ahead of a statement, or make of a call of a known function, stands under the link's test.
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
const RUNS = [['an assignment', 'x = 2'], ['a first assignment', 'z = 2'], ['a step', 'x++'], ['a step of the module\'s', '(n += 2)'], ['a call', "note('a')"], ['a small call', 'add(1)'],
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
export const f = (k) => { n = 0; log = ''; mem[1] = 0; const o = k === 1 ? { a: ${O}, b: [${O}], 0: ${O} } : k ? undefined : null; let x = 1, z; ${P(E(R, R))}; return [r === undefined, typeof r, r === undefined ? 0 : r, x + 1, z === undefined, typeof z, n, log, mem[1]] }` })
}))))

// What an argument or a key past a link sets is set where the link is there alone: what reads it after the
// chain (an index and its range, a length, a kind, a first assignment) may not take it as made.
// [name, the receiver by `k`, the chain over what its argument does]
const LINKS = [
  ['a method past a link', 'const o = k ? { a: { m: (q) => q } } : null', (X) => `o?.a.m(${X})`],
  ['a key past a link', 'const o = k ? { a: { w: [1, 2, 3] } } : null', (X) => `o?.a.w[${X}]`],
  ['a call of a name', 'const h = k ? (q) => q : null', (X) => `h?.(${X})`],
  ['a call of a field', 'const o = { h: k ? (q) => q : null, z: 1 }', (X) => `o.h?.(${X})`],
  ["a call of a builtin's name", 'const b = k ? [4, 5, 6] : {}', (X) => `b.at?.(${X})`],
  ["a call of a builtin's name past a link", 'const b = k ? { s: "abc" } : null', (X) => `b?.s.at?.(${X})`],
]
const SETS = [
  ['an index', (E) => `const t = new Float64Array(8); t[0] = 7; let i = 0; ${E('i = 5')}; return String(t[i - 5])`],
  ['an index, its value read', (E) => `const t = new Float64Array(8); t[0] = 7; let i = 0; const r = ${E('i = 1')}; return String(t[i - 1]) + (r === undefined)`],
  ['a step', (E) => `const t = new Float64Array(8); let i = 0; ${E('i++')}; return String(t[i - 1])`],
  ["a loop's step", (E) => `const t = new Float64Array(8); let s = ''; for (let i = 0, n = 0; n < 4; n++) { ${E('i++')}; s += t[i - 1] + ',' } return s`],
  ['an index in a test', (E) => `let i = 0; const t = new Float64Array(4); if (${E('i = 2')}) t[i] = 1; return t.join() + ',' + String(t[i - 2])`],
  ['an element read before', (E) => `const t = [1.5, 2.5, 3.5]; let s = 0; for (let i = 0; i < 3; i++) { ${E('t[i]')}; s += t[i] } return s`],
  ['a field read before', (E) => `const p = { x: k + 2, y: 1 }; let s = 0; for (let i = 0; i < 3; i++) { ${E('p.x')}; s += p.x; p.x += 1 } return s`],
  ["an element's kind", (E) => `const t = [1, 2, 3]; ${E("t[1] = 'x'")}; return typeof t[1] + t[1]`],
  ['a length', (E) => `const t = []; ${E('t.push(4)')}; let s = 0; for (let i = 0; i < t.length; i++) s += t[i]; return s + ',' + t[0] + t.length`],
  ['a kind', (E) => `let v = 'a'; ${E('v = 2')}; return typeof v + (v + 1)`],
  ['an object', (E) => `let v; ${E('v = { q: 1 }')}; return typeof v + (v ? v.q : 0)`],
  ['a first assignment', (E) => `let g; ${E('g = 3')}; return typeof g + g`],
  ["the module's first assignment", (E) => `g = undefined; ${E('g = 3')}; return typeof g + g`],
  ['a divisor', (E) => `let d = 0; ${E('d = 4')}; return (10 / d) + ',' + ((10 % (d | 0)) | 0)`],
]
const past = []
for (const [link, decl, chain] of LINKS) for (const [what, body] of SETS)
  past.push({ name: `${what}, ${link}`, src: `let g\nexport const f = (k) => { ${decl}; ${body(chain)} }`, args: [[0], [1], [0]] })
// A group ends the chain, not its receiver: `(o?.m)(x)` calls `m` on `o`, and calls undefined where `o` is missing,
// after the argument has run. `delete` past a cut link deletes nothing and is true.
const GROUPS = ['(get()?.m)(arg())', '(get()?.[key])(arg())', '(get()?.m)?.(arg())', '(get()?.c?.m)(arg())', '(get()?.c.m)(arg())', '(get()?.c?.m)?.(arg())',
  '((get()?.c)?.m)(arg())', '(get()?.at)(arg())', '(get()?.at)?.(arg())', '(get()?.at?.(0))(arg())', '(get()?.m(1)).toFixed(arg())', 'delete get()?.[key]', 'delete get()?.c[key]', 'delete get()?.c?.[(arg(), key)]', 'delete get()?.m?.(arg())']
for (const E of GROUPS) past.push({ name: `\`${E}\``, args: [0, 1, 2, 3, 4, 5, 6, 7, 0].map(k => [k]),
  src: `export const f = (k) => { let log = ''; const key = k > 8 ? 'n' : 'm'; const own = { v: 40, m(x) { log += 'm'; return this.v + x } }
const all = [null, undefined, {}, own, { c: null }, { c: own }, 'abc', { get m() { log += 'g'; return own.m }, v: 50 }]
const get = () => { log += 'r'; return all[k] }, arg = () => { log += 'a'; return 2 }
try { return [${E}, log, Object.keys(own).length].join() } catch (e) { return [e.name, log].join() } }` })

// The receiver of a call is evaluated ahead of its key: a key that writes the receiver's name moves nothing.
const MOVED = ['xs[(xs = ys, k)]?.(3)', 'xs[to(k)]?.(3)', 'h.m[(h = g, k)]?.(3)', 'xs?.[(xs = ys, k)]?.(3)', 'xs[(xs = ys, k)]?.(xs[0](1))', 'h?.m[(h = g, k)]?.(h.m[0](1))', 'delete h?.m[(h = g, k)]']
for (const E of MOVED) past.push({ name: `\`${E}\``, args: [[0], [1], [2]],
  src: `export const f = (k) => { let xs = [(v) => v + 1, null], ys = [(v) => v + 20, null], h = { m: [(v) => v + 1, null] }, g = { m: [(v) => v + 20, null] }
const to = (at) => { xs = ys; return at }; const r = ${E}; return [String(r), xs === ys, h === g, typeof h.m[0]].join() }` })

test(sampled('an optional link and what continues it: as Node'), () => population('optional chains', all, { configs: ['speed'], chunk: 1 }))
test(sampled('an optional link and what continues it, at the other levels: as Node'), () => population('optional chains, by level', all.filter((_, i) => i % 4 === 0), { configs: [0, 2, 'size'], chunk: 1 }))
test(sampled('what is past an optional link has run where the link is there alone: as Node'), () => population('past an optional link', past, { configs: [0, 2, 'speed'], chunk: 1 }))
