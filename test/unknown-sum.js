// A sum with a side the program cannot type (a host object's field, an
// element of a host array, a method's result) may be a string, and the `+`
// emitter concatenates it at run time. Such a sum is a number only where the
// program cannot concatenate (kind/val-type-of.js addsAsNumber); a numeric
// export parameter keeps its contract.
import test from 'tst'
import { is, ok } from 'tst/assert.js'
import { levels, belowOpt, onWasi } from './_matrix.js'
import { oracle, jz, compile } from './util.js'

const show = (v) => JSON.stringify(v, (k, x) => x === undefined ? '<undefined>' : x)
const hostObject = (v) => v !== null && typeof v === 'object'
const agree = (cases) => {
  for (const [name, src, ...args] of cases) for (const optimize of levels(0, 2, 3)) {
    if (onWasi() && args.some(hostObject)) continue   // the hostless WASI boundary passes no object in
    is(show(jz(src, { optimize }).exports.f(...args)), show(oracle(src).f(...args)), `${name} O${optimize}`)
  }
}

test('unknown sum: a sum that may be a string stays one', () => agree([
  ['a host field', `export let f = (o) => o.name + 1 + 2`, { name: 'x' }],
  ['a product after it', `export let f = (o) => (o.name + 1) * 1`, { name: 'x' }],
  ['through a binding', `export let f = (o) => { let s = o.name + 1; return s + 2 }`, { name: 'x' }],
  ['a number field', `export let f = (o) => o.n + 1 + 2`, { n: 5 }],
  ['a dictionary', `export let f = (k) => { let r = {}; r[k] = 1; r.a = 1; r.c = 3; return Object.keys(r).join() + r.a + r.c }`, 'b'],
  ['a join', `export let f = (a) => a.join() + 1 + 2`, [1, 2]],
  ['a join through a binding', `export let f = (a) => { let x = a.join(); return x + 1 + 2 }`, [1, 2]],
  ['module values', `let g = (o) => o.name + 1 + 2\nexport let f = (c) => g(c ? { name: 'x' } : { name: 3 })`, 1],
  ['module values, a number', `let g = (o) => o.name + 1 + 2\nexport let f = (c) => g(c ? { name: 'x' } : { name: 3 })`, 0],
]))

// A program that spells no string concatenates all the same: a heap value beside a number under one name, a field, a
// result or a choice joins the sum as text where it is what the run holds (ECMA-262 13.15.3: ToPrimitive, then a string).
const HEAP = { 'an array': '[2]', 'an object': '({ a: 1 })', 'a typed array': 'new Float64Array([1, 2])', 'a Map': 'new Map([[1, 2]])', 'an array of arrays': '[[1], [2, 3]]' }
const HELD = {
  'a parameter': (H) => `const g = (t, i) => { if (i > 1) t = ${H}; return t + 1 }\nexport let f = (i) => g(5, i)`,
  "a parameter's sum behind a conversion": (H) => `const g = (t, i) => { if (i > 1) t = ${H}; return t + 1 }\nexport let f = (i) => String(g(i > 0, i))`,
  'a boolean beside': (H) => `const g = (t, i) => { if (i > 1) t = ${H}; return t + 1 }\nexport let f = (i) => g(i > 0, i + 1)`,
  'a choice': (H) => `export let f = (i) => (i > 1 ? ${H} : 2) + 1`,
  'a result': (H) => `const g = (i) => i > 1 ? ${H} : 2\nexport let f = (i) => 1 + g(i)`,
  'two results': (H) => `const g = (i) => i > 1 ? ${H} : 2\nexport let f = (i) => g(i) + g(i + 1)`,
  'a field': (H) => `const o = { p: 2 }\nexport let f = (i) => { if (i > 1) o.p = ${H}; return o.p + 1 }`,
  'a missing value beside': (H) => `const g = (i) => i > 1 ? ${H} : null\nexport let f = (i) => g(i) + 1`,
  'an accumulation': (H) => `const g = (i) => i > 1 ? ${H} : 2\nexport let f = (i) => { let s = 0; for (let k = 0; k < 3; k++) s += g(k); return s }`,
  'a local': (H) => `export let f = (i) => { let t = 5; if (i > 1) t = ${H}; t += 1; return t }`,
}
test('unknown sum: a heap value beside a number joins as text where the program spells no string', () =>
  agree(Object.entries(HELD).flatMap(([held, P]) => Object.entries(HEAP).flatMap(([heap, H]) => [0, 2].map((i) => [`${heap} in ${held}, ${i}`, P(H), i])))))

test('unknown sum: a numeric export parameter still adds as a number', () => {
  const src = `export let f = (x) => x + 1 + 2`
  for (const optimize of levels(0, 2, 3)) is(jz(src, { optimize }).exports.f(5), 8, `O${optimize}`)
  if (belowOpt(2)) return
  ok(!/\$__is_str_key/.test(compile(src, { wat: true })), 'no run-time string test')
})
