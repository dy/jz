// The functions a function declares and only ever calls are module functions (src/prepare/lift-called.js):
// what each read of the functions around it arrives as leading arguments, by value, so a function stays a
// closure where that would not be what the closure reads (a capture assigned somewhere, a nearer declaration
// of its spelling at a call, a declaration of it again inside the body), where its name is a value anywhere,
// and where its body reads `this` or `arguments`. Every program answers as Node does; the text says which
// functions are closures still.
import test from 'tst'
import { is, ok } from 'tst/assert.js'
import { oracle, jz, compile } from './util.js'
import { liftCalled } from '../src/prepare/lift-called.js'

const same = (src, calls, name = 'f') => {
  const want = oracle(src)[name]
  for (const optimize of [undefined, 'speed', 'size']) {
    const got = jz(src, optimize === undefined ? {} : { optimize }).exports[name]
    for (const a of calls) ok(Object.is(got(...a), want(...a)), `${JSON.stringify(optimize) ?? 'the leg'}: ${name}(${a.join(', ')}) is ${want(...a)}, got ${got(...a)}`)
  }
}
// The closure bodies a program holds, and the module functions the lift named.
const closures = (src) => [...compile(src, { optimize: false, wat: true }).matchAll(/\(func \$[^\s()]*closure\d+\s/g)].length
const lifted = (src) => new Set([...compile(src, { optimize: false, wat: true }).matchAll(/\(func \$([A-Za-z_]\w*)[^\s()\w][^\s()]*lf\d+/g)].map(m => m[1]))

test('a function only called is a module function: its captures arrive as arguments', () => {
  // a program written as the body of a function: the size a name of its top level
  const spectral = `export let f = (n) => {
    const A = (i, j) => 1 / ((i + j) * (i + j + 1) / 2 + i + 1)
    const Au = (u, v) => { for (let i = 0; i < n; i++) { let t = 0; for (let j = 0; j < n; j++) t += A(i, j) * u[j]; v[i] = t } }
    const Atu = (u, v) => { for (let i = 0; i < n; i++) { let t = 0; for (let j = 0; j < n; j++) t += A(j, i) * u[j]; v[i] = t } }
    const AtAu = (u, v, w) => { Au(u, w); Atu(w, v) }
    const u = new Float64Array(n), v = new Float64Array(n), w = new Float64Array(n)
    for (let i = 0; i < n; i++) u[i] = 1
    for (let i = 0; i < 10; i++) { AtAu(u, v, w); AtAu(v, u, w) }
    let vBv = 0, vv = 0
    for (let i = 0; i < n; i++) { vBv += u[i] * v[i]; vv += v[i] * v[i] }
    return Math.sqrt(vBv / vv)
  }`
  same(spectral, [[1], [7], [40]])
  is(closures(spectral), 0, 'no closure is left')
  is([...lifted(spectral)].sort().join(), 'A,AtAu,Atu,Au', 'each is a module function')
})

test('captures: a parameter, a constant, through a lifted function it calls, in a loop', () => {
  const rows = [
    // a parameter of the function around, and a constant made of it
    [`export let f = (a, b) => { const k = a * 2; const g = (x) => x + k + b; return g(1) + g(2) }`, [[3, 4], [0, -1]]],
    // h reads nothing itself: what g reads arrives through it
    [`export let f = (a) => { const k = a + 1; const g = (x) => x * k; const h = (x) => g(x) + g(x + 1); return h(2) }`, [[1], [5]]],
    // a constant of each round
    [`export let f = (n) => { let s = 0; for (let i = 0; i < n; i++) { const sq = i * i; const add = (x) => x + sq; s += add(i) } return s }`, [[0], [5]]],
    // recursion, and two that call each other
    [`export let f = (n) => { const fact = (x) => x <= 1 ? 1 : x * fact(x - 1); return fact(n) }`, [[1], [6]]],
    [`export let f = (n) => { const even = (x) => x === 0 ? 1 : odd(x - 1); const odd = (x) => x === 0 ? 0 : even(x - 1); return even(n) * 10 + odd(n) }`, [[0], [7], [10]]],
    // fewer arguments than parameters, a default, a rest: the captures stand first
    [`export let f = (a) => { const k = a; const g = (x, y) => y === undefined ? x + k : x + y + k; return g(1) + g(1, 2) }`, [[10]]],
    [`export let f = (a) => { const k = a; const g = (x, y = 5) => x + y + k; return g(1) + g(1, 2) }`, [[10]]],
    [`export let f = (a) => { const k = a; const g = (...xs) => xs.length + k; return g() + g(1, 2, 3) }`, [[10]]],
    // a function declared inside a lifted one, reading both
    [`export let f = (a) => { const k = a; const g = (x) => { const m = x * 2; const h = (y) => y + m + k; return h(1) + h(2) }; return g(3) }`, [[1], [4]]],
    // a function declaration, hoisted: called above where it stands
    [`export let f = (a) => { const r = twice(a); function twice(x) { return x * 2 } return r + twice(1) }`, [[4]]],
  ]
  for (const [src, calls] of rows) {
    same(src, calls)
    is(closures(src), 0, `no closure is left: ${src.slice(0, 60)}`)
  }
})

test('a function stays a closure where an argument would not be what it reads', () => {
  const rows = [
    // a capture assigned: a callee writes it while the function runs
    [`export let f = (n) => { let c = 0; const bump = () => { c++ }; const get = () => c; const both = () => { const a = get(); bump(); return a * 10 + get() }; bump(); return both() + n }`, [[0], [3]]],
    // a capture written by a loop over it, or by a pattern, inside a function called on the way
    [`export let f = (n) => { let x = 0; const set = () => { for (x of [n]) {} }; const g = () => { const a = x; set(); return a * 10 + x }; return g() }`, [[7]]],
    [`export let f = (n) => { let a = 1, b = n; const swap = () => { [a, b] = [b, a] }; const g = () => { const p = a; swap(); return p * 100 + a * 10 + b }; return g() }`, [[5]]],
    // a capture given its value after the declaration
    [`export let f = (n) => { let k; const g = (x) => x + k; k = n * 2; return g(1) }`, [[4]]],
    // the name is a value: stored, passed, returned
    [`export let f = (n) => { const k = n; const g = (x) => x + k; const fs = [g]; return fs[0](1) + g(2) }`, [[5]]],
    [`export let f = (n) => { const k = n; const g = (x) => x + k; return [1, 2, 3].map(g).reduce((a, b) => a + b, 0) }`, [[5]]],
    // a nearer declaration of the capture's spelling at a call
    [`export let f = (a) => { const k = a + 1; const g = (x) => x + k; { const k = 100; return g(1) + k } }`, [[1], [7]]],
    // the body declares the capture's spelling again further in
    [`export let f = (a) => { const t = a * 2; const g = (x) => { let s = t; for (let i = 0; i < x; i++) { const t = i; s += t } return s }; return g(3) }`, [[5]]],
  ]
  for (const [src, calls] of rows) {
    same(src, calls)
    ok(closures(src) > 0, `a closure is left: ${src.slice(0, 60)}`)
  }
})

test('a function that reads its receiver stays where it is', () => {
  // (jzify leaves a method's receiver as a node of its own, read where the method starts: no arrow
  // inside holds one today, and the lift must not move one that does)
  const body = (value) => [';', ['const', ['=', 'f', ['=>', null, ['{}', [';', ['const', ['=', 'g', ['=>', null, value]]], ['return', ['()', 'g', null]]]]]]]]
  const held = body(['this']), moved = body([null, 1])
  is(liftCalled(held), held, 'a body that holds the receiver is left')
  ok(liftCalled(moved) !== moved, 'one that holds a number is lifted')
})

test('two functions around with one spelling: the callee that would name the nearer one stays', () => {
  // g reads f's x; k, inside another function with an x of its own, calls g and reads that nearer x
  const src = `export let f = (a) => {
    const x = a
    const g = (y) => y + x
    const other = (b) => { const x = b * 2; const k = (p) => g(p) * 1000 + x; return k(1) }
    return other(3)
  }`
  same(src, [[1], [5]])
})

test('a name spelled as a local of its own is no capture', () => {
  // both functions count with `i` and `t`; the inner reads neither of the outer
  const src = `export let f = (n) => {
    const sum = (u) => { let t = 0; for (let i = 0; i < u.length; i++) t += u[i]; return t }
    const u = []
    let t = 1
    for (let i = 0; i < n; i++) { u.push(i * t); t += 1 }
    return sum(u) + t
  }`
  same(src, [[0], [6]])
  is(closures(src), 0, 'no closure is left')
})
