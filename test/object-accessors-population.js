// An object literal that holds functions: a getter, a setter, both, a method, an arrow, each reading a
// receiver, a parameter, the module's own variable or nothing; the literal bound each way a function
// binds one, and its member read, written, updated, copied and enumerated. What `o.x` answers is what
// the accessor's function answers, never the function: a body that reads nothing around it is a module
// function the slot names (prepare/lift-called.js), and a slot that names one looks like any value to a
// rule that keeps an object's fields in locals.
import test from 'tst'
import { population, sampled } from './_population.js'

// [name, the literal's members]: `x` the function's name, `y` and `v` fields, `n` the module's, `k` the parameter
const MEMBERS = [
  ['a getter', 'get x() { return 7 }'],
  ['a getter beside a field', 'y: 1, get x() { return 7 }'],
  ['a getter of its receiver', 'y: 3, get x() { return this.y * 2 }'],
  ['a getter of a parameter', 'get x() { return k + 1 }'],
  ['a getter that counts', 'get x() { n++; return n }'],
  ['a getter of a string', "y: 'a', get x() { return 's' + n }"],
  ['a getter under a computed name', "get ['x']() { return 5 }"],
  ['a setter', 'v: 1, set x(q) { this.v = q }'],
  ['a setter into the module', 'v: 1, set x(q) { n = q }'],
  ['a pair over a field', 'v: 1, get x() { return this.v }, set x(q) { this.v = q + 1 }'],
  ['a pair over the module', 'get x() { return n }, set x(q) { n = q + 1 }'],
  ['a method', 'y: 2, x() { return 7 }'],
  ['an arrow', 'x: () => 7'],
  ['an arrow over the module', 'v: 4, x: (q) => (n += 2, n)'],
]
// [name, what the module declares, how the function binds `o` to the literal L]
const BOUND = [
  ['a constant', '', (L) => `const o = ${L}`],
  ['one of two', '', (L) => `let o; if (k > 1) o = ${L}; else o = ${L}`],
  ['made again', '', (L) => `let o = ${L}; if (k > 1) o = ${L}`],
  ['null until it is made', '', (L) => `let o = null; o = ${L}`],
  ['by another name', '', (L) => `const p = ${L}; const o = p`],
  ['a field', '', (L) => `const h = { o: ${L} }; const o = h.o`],
  ['an element', '', (L) => `const a = [${L}]; const o = a[0]`],
  ['a pattern\'s', '', (L) => `const { o } = { o: ${L} }`],
  ['a function\'s result', (L) => `const make = (k) => (${L})`, () => 'const o = make(k)'],
  ['an argument', null, null],
  ['the module\'s', (L) => `const k0 = 2\nconst o = ${L.replace('k + 1', 'k0 + 1')}`, () => ''],
]
const USES = [
  ['read', 'o.x'], ['read by a string', "o['x']"], ['read where it is there', 'o?.x'], ['read twice', '[o.x, o.x]'],
  ['read by a pattern', '(() => { const { x } = o; return x })()'], ['told its kind', 'typeof o.x'], ['compared', 'o.x === undefined'],
  ['read in a loop', '(() => { let s = 0; for (let i = 0; i < 3; i++) s += o.x; return s })()'],
  ['a statement alone', '(() => { o.x; o.x; return n })()'],
  ['written', '(() => { o.x = 5; return [o.v, n, typeof o.x] })()'], ['updated', '(() => { o.x += 2; return [o.v, n] })()'],
  ['stepped', '(() => { o.x++; return [o.v, n] })()'], ['asked for', "'x' in o"], ['its keys', "Object.keys(o).join()"],
  ['copied', '(() => { const c = { ...o }; return typeof c.x })()'], ['written out', 'JSON.stringify(o)'], ['another field', '[o.y, o.v]'],
  ['called', "(() => { const g = o.x; return typeof g === 'function' ? g(1) : g })()"],
]

const all = []
MEMBERS.forEach(([member, M], a) => BOUND.forEach(([bound, D, bind], b) => USES.forEach(([use, U], c) => {
  if ((a + b * 2 + c * 3) % 4) return
  const L = `{ ${M} }`
  // (a read-only accessor's store throws in a module: ECMA-262 10.1.9.2 step 7.b, 13.15.2)
  if (/^a getter/.test(member) && /^(written|updated|stepped)$/.test(use)) return
  // (a function's own text is the host's to write)
  if (/^(a method|an arrow)/.test(member) && use === 'read in a loop') return
  const src = bind == null
    ? `let n = 0\nconst use = (o) => { return ${U} }\nexport const f = (k) => { n = 0; const r = use(${L}); return [r, n] }`
    : `let n = 0\n${typeof D === 'function' ? D(L) : D}\nexport const f = (k) => { n = 0; ${bind(L)}; const r = ${U}; return [r, n] }`
  all.push({ name: `${member}, ${bound}, ${use}`, src, args: [[1], [3]] })
})))

// What a setter is handed: a value of every kind, and one of either of two kinds, through each owner a
// setter has. The setter keeps it, and the assignment is worth it: each answered with its type (a boolean
// beside a number travels as the number it is raw, a BigInt as its raw bits: src/bridge.js `storedValue`).
const HANDED = ['false', 'k > 1', '!k', 'k > 0 && k > 1', 'k > 1 ? true : 5', '(k > 1) || 5', 'big(k)', 'BigInt(k)', 'k > 1 ? 7n : 5', 'null', 'undefined', "'s'", 'k + 1', 'h.b']
// [name, what the module declares, how the function makes `o`]
const OWNERS = [
  ['a class', 'class C { set x(v) { this.z = v } }', 'const o = new C()'],
  ['a class inside the function', '', 'class C { set x(v) { this.z = v } }\nconst o = new C()'],
  ['a literal', '', 'const o = { z: 0, set x(v) { o.z = v } }'],
  ['a literal, by its receiver', '', 'const o = { z: 0, set x(v) { this.z = v } }'],
  ['a literal with a getter', '', 'const o = { z: 0, get x() { return 1 }, set x(v) { o.z = v } }'],
  ['a literal a function returns', 'const mk = () => { const o = { z: 0, set x(v) { o.z = v } }; return o }', 'const o = mk()'],
  ['the class itself', 'class C { static set x(v) { C.z = v } }', 'const o = C'],
  ['one of two classes', 'class C { set x(v) { this.z = v } }\nclass D { set x(v) { this.z = [v] } }', 'const o = k > 5 ? new D() : new C()'],
]
const HANDS = [
  ['a statement', (v) => `o.x = ${v}; const r = 0`], ['its value read', (v) => `const r = (o.x = ${v})`],
  ['a closure\'s', (v) => `const put = (v) => { o.x = v }; put(${v}); const r = 0`], ['a function\'s', (v) => `set(o, ${v}); set(q, 3); const r = q.x`],
]
const handed = []
OWNERS.forEach(([owner, D, bind], a) => HANDED.forEach((v, b) => HANDS.forEach(([hand, H], c) => {
  if ((a + b + c) % 2) return
  handed.push({ name: `${v} handed to the setter of ${owner}, ${hand}`, args: [[0], [1], [2]],
    src: `const big = (k) => k > 1\nconst h = { b: true }\nconst set = (q, v) => { q.x = v }\n${D}\nexport const f = (k) => { const q = { x: 1 }; ${bind}; ${H(v)}; return [typeof o.z, String(o.z), typeof r, String(r)].join() }` })
})))

test(sampled('an object literal that holds functions: as Node'), () => population('object accessors', all, { configs: [2], chunk: 1 }))
test(sampled('an object literal that holds functions, at the other levels: as Node'), () => population('object accessors, by level', all.filter((_, i) => i % 5 === 0), { configs: [0, 'size', 'speed'], chunk: 1 }))
test(sampled('a value handed to a setter: as Node'), () => population('setter values', handed, { configs: [2], chunk: 1 }))
test(sampled('a value handed to a setter, at the other levels: as Node'), () => population('setter values, by level', handed.filter((_, i) => i % 3 === 0), { configs: [0, 'size', 'speed'], chunk: 1 }))
