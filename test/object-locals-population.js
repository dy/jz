// An object a local holds, wherever it comes from (a literal, a call, an element a loop or a test keeps within its
// array), in every frame a body can stand in, read as a value: its keys, its text, a key known at run time, another
// holder. The local may keep the bare address (src/compile/analyze/ptr-eligibility.js), so what reads the value
// must be given its layout again: another object is made first, whose layout would be read in its place.
import test from 'tst'
import { population, sampled } from './_population.js'

const FIRST = 'const first = { a: 3, z: 4 }\n'
const HELPERS = {
  B: 'class B { constructor(p, q) { this.p = p; this.q = q } }',
  KEYS: "const KEYS = ['p', 'q']",
  make: 'const make = (n) => ({ q: n, r: n * 2, p: n + 1 })',
  many: 'const many = (n) => { const out = []; for (let i = 0; i < n; i++) out.push({ w: i, p: i * 2, q: i + 1 }); return out }',
  mixed: 'const mixed = (n) => { const out = []; for (let i = 0; i < n; i++) out.push(i & 1 ? { q: i, p: 7 } : { p: i, q: 5, t: 1 }); return out }',
  names: "const names = (o) => { let s = ''; for (const k in o) s += k + o[k]; return s }",
  sum: 'const sum = (o) => o.a !== undefined ? -1 : o.p * 10 + o.q',
}
const program = text => FIRST + Object.entries(HELPERS).filter(([name]) => new RegExp(`\\b${name}\\b`).test(text)).map(([, h]) => h + '\n').join('') + text
// how the local is made: the use stands where the local does
const FROM = {
  'a literal': use => `const o = { p: n, q: n + 1 }; r += ${use}`,
  'a call': use => `const o = make(n); r += ${use}`,
  'an instance': use => `const o = new B(n, n + 1); r += ${use}`,
  'an element, by a count': use => `const rows = many(n); for (let i = 0; i < rows.length; i++) { const o = rows[i]; r += ${use} }`,
  'an element, by for-of': use => `for (const o of many(n)) r += ${use}`,
  'an element, under a test': use => `const rows = many(n), i = n - 1; if (i >= 0 && i < rows.length) { const o = rows[i]; r += ${use} }`,
  'an element of an array in a Map': use => `const m = new Map(); for (let i = 0; i < n; i++) { let l = m.get(i % 2); if (!l) m.set(i % 2, l = []); l.push({ w: i, p: i * 2, q: i + 1 }) } for (const [, l] of m) for (const o of l) r += ${use}`,
  'one of two layouts': use => `for (const o of mixed(n)) r += ${use}`,
}
const USE = {
  'text and keys': 'JSON.stringify(o) + Object.keys(o).join()',
  'callees': 'names(o) + sum(o)',
  'a key known at run time and tests of a name': 'o[KEYS[n & 1]] + ("q" in o) + ("a" in o)',
  'another holder and a spread': '[o, first].map(names).join() + names({ ...o, z: 1 })',
}
// where the body stands
const IN = {
  'a function': b => `export let f = (n) => { let r = ''; ${b}; return r }`,
  'a closure over a count': b => `export let f = (n) => { let count = 0; const h = (n) => { count++; let r = ''; ${b}; return r }; return h(n) + h(n - 1) + count }`,
  'a closure held as a value': b => `const table = [(n) => { let r = ''; ${b}; return r }, (n) => n]\nexport let f = (n) => table[n > 9 ? 1 : 0](n)`,
  'a callback': b => `export let f = (n) => [n, n - 1].map((n) => { let r = ''; ${b}; return r }).join('/')`,
}
const all = Object.entries(IN).flatMap(([where, frame]) => Object.entries(FROM).flatMap(([from, made]) =>
  Object.entries(USE).map(([how, use]) => ({ name: `${from} in ${where}, read by ${how}`, src: program(frame(made(use))), args: [[1], [4]] }))))

test(sampled('an object a local holds, read as a value'), () => population('object locals', all, { configs: [2], chunk: 1 }))
test(sampled('an object a local holds, read as a value, at the other levels'), () =>
  population('object locals, by level', all.filter((_, i) => i % 8 === 0), { configs: [0, 'size', 'speed'], chunk: 1 }))
