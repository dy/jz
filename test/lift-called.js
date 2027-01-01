// The functions a function declares and only ever calls are module functions (src/prepare/lift-called.js):
// what each read of the functions around it arrives as leading arguments, by value. A function stays a
// closure where that would not be what the closure reads (a capture assigned somewhere, a nearer
// declaration of its spelling at a call, a declaration of it again inside the body), where a capture is
// what the compiler resolves by its binding (a regex, a builtin's namespace under a name, a function),
// where its name is a value anywhere, and where its body reads its receiver. One called only where it is
// declared, of a body that goes in place of its call, is the local splice's (src/compile/plan/inline.js).
// Every program answers as Node does; the text says which functions are closures still.
//
// (The functions under test here return from two places, or are called from another function: the
// splice takes neither.)
import test from 'tst'
import { is, ok } from 'tst/assert.js'
import { oracle, jz, compile, sums } from './util.js'
import { liftCalled } from '../src/prepare/lift-called.js'

// (`total`: of a float sum the answer carries, util.js sums)
const same = (src, calls, name = 'f', total = 0) => {
  const want = oracle(src)[name]
  for (const optimize of [undefined, false, 'speed', 'size']) {
    const got = jz(src, optimize === undefined ? {} : { optimize }).exports[name]
    for (const a of calls) ok(sums(got(...a), want(...a), optimize, total), `${JSON.stringify(optimize) ?? 'the leg'}: ${name}(${a.join(', ')}) is ${want(...a)}, got ${got(...a)}`)
  }
}
const text = (src, optimize = false) => compile(src, { optimize, wat: true })
// The parameters of the module function the lift made of `name`, null where it made none.
const paramsOf = (src, name) => {
  const m = new RegExp('\\(func \\$' + name + '[^\\s()\\w][^\\s()]*lf\\d+((?:\\s*\\(param [^()]*\\))*)').exec(text(src))
  return m ? (m[1].match(/\(param /g) ?? []).length : null
}
// The closure bodies a program holds, and the module functions the lift named.
const closures = (src, optimize) => [...text(src, optimize).matchAll(/\(func \$[^\s()]*closure\d+\s/g)].length
const lifted = (src) => [...new Set([...text(src).matchAll(/\(func \$([A-Za-z_]\w*)[^\s()\w][^\s()]*lf\d+/g)].map(m => m[1]))].sort().join()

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
  same(spectral, [[1], [7], [40]], 'f', 60)
  is(lifted(spectral), 'A,Atu,Au', 'each function another function calls is a module function')
  // (`AtAu`, called where it is declared: the splice's, a closure where no level splices)
  is(closures(spectral), 1, 'the one called where it is declared is left')
  is(closures(spectral, true), 0, 'and spliced at the default level: no closure')
})

test('a function called only where it is declared, of a body that goes in place of its call, is the splice\'s', () => {
  // a harness's arrow over a kernel, called at two sites
  const sweep = `const kernel = (v) => v * v + 1
    export let f = (n) => {
      const out = new Float64Array(4), x = new Float64Array([1, 2, 3, n])
      const sweep = () => { for (let i = 0; i < 4; i++) out[i] = kernel(x[i]) }
      sweep(); sweep()
      return out[3]
    }`
  same(sweep, [[1], [5]])
  is(lifted(sweep), '', 'no module function is made of it')
  is(closures(sweep, true), 0, 'no closure is left of it at the default level')
  // the same body returning from two places is no splice's: a module function
  const two = sweep.replace('const sweep = () => {', 'const sweep = () => { if (n < 0) return;')
  same(two, [[1], [5]])
  is(lifted(two), 'sweep')
  // and so is one declared beside another name, one with a default, one that another function calls
  is(lifted(`export let f = (n) => { const k = n, g = (x) => x + k; return g(1) }`), 'g')
  is(lifted(`export let f = (n) => { const k = n; const g = (a, b = 2) => a + b + k; return g(1) }`), 'g')
  is(lifted(`export let f = (n) => { const k = n; const g = (x) => x + k; const h = (x) => g(x) * 2; return h(1) }`), 'g')
})

test('a loop\'s body called where the splice does not reach is a module function', () => {
  // (the splice takes a block body where its call is a statement it reaches, or a body small and
  // loop-free anywhere: a permutation's flip count called under `+=`, in a test, as a declaration's
  // value inside a `do`, stayed a closure)
  const flips = (call, around = (s) => s) => `export let f = (m) => {
    const n = +m, perm = [], from = []
    for (let i = 0; i < n; i++) from[i] = (i * 3 + 1) % n
    const count = () => {
      for (let i = 0; i < n; i++) perm[i] = from[i]
      let c = 0, k = perm[0]
      while (k !== 0 && c < 20) { for (let i = 0, j = k; i < j; i++, j--) { const t = perm[i]; perm[i] = perm[j]; perm[j] = t } c++; k = perm[0] }
      return c
    }
    let s = 0
    ${around(call)}
    return s
  }`
  const left = {
    'under a compound assignment': flips('s += count(); s += count()'),
    'in a test': flips('if (count() > 1) s = 5'),
    'the value of a declaration inside a do': flips('const c = count(); s += c; from[0] = 0', (b) => `do { ${b} } while (s < 0)`),
    'one declaration of two': flips('const a = count(), b = count(); s = a + b'),
  }
  for (const [what, src] of Object.entries(left)) {
    same(src, [[1], [5], [8]])
    is(lifted(src), 'count', `${what}: lifted`)
  }
  const taken = {
    'a statement': flips('count(); s = perm[0]'),
    'the value of a lone declaration': flips('const c = count(); s = c'),
    'the value of an assignment, in a loop\'s arm': flips('for (let r = 0; r < 2; r++) { if (r < 9) s = count() }'),
  }
  for (const [what, src] of Object.entries(taken)) {
    same(src, [[1], [5], [8]])
    is(lifted(src), '', `${what}: the splice's`)
    is(closures(src, true), 0, `${what}: spliced at the default level`)
  }
  // a small body with no loop goes in place of its call wherever the call stands
  const small = `export let f = (n) => { const k = n * 2; const sq = (x) => { const y = x + k; return y * y }; let s = 0; s += sq(1) + sq(n); return s }`
  same(small, [[1], [5]])
  is(lifted(small), '', 'a small body under a compound assignment: the splice\'s')
})

test('captures: a parameter, a constant, through a lifted function it calls, in a loop', () => {
  const rows = [
    // a parameter of the function around, and a constant made of it
    [`export let f = (a, b) => { const k = a * 2; const g = (x) => { if (x < 0) return 0; return x + k + b }; return g(1) + g(2) }`, [[3, 4], [0, -1]]],
    // h reads nothing itself: what g reads arrives through it
    [`export let f = (a) => { const k = a + 1; const g = (x) => x * k; const h = (x) => { if (x < 0) return 0; return g(x) + g(x + 1) }; return h(2) }`, [[1], [5]]],
    // a constant of each round
    [`export let f = (n) => { let s = 0; for (let i = 0; i < n; i++) { const sq = i * i; const add = (x) => { if (x < 0) return 0; return x + sq }; s += add(i) } return s }`, [[0], [5]]],
    // recursion, and two that call each other
    [`export let f = (n) => { const fact = (x) => x <= 1 ? 1 : x * fact(x - 1); return fact(n) }`, [[1], [6]]],
    [`export let f = (n) => { const even = (x) => x === 0 ? 1 : odd(x - 1); const odd = (x) => x === 0 ? 0 : even(x - 1); return even(n) * 10 + odd(n) }`, [[0], [7], [10]]],
    // fewer arguments than parameters, a default, a rest: the captures stand first
    [`export let f = (a) => { const k = a; const g = (x, y) => { if (y === undefined) return x + k; return x + y + k }; return g(1) + g(1, 2) }`, [[10]]],
    [`export let f = (a) => { const k = a; const g = (x, y = 5) => x + y + k; return g(1) + g(1, 2) }`, [[10]]],
    [`export let f = (a) => { const k = a; const g = (...xs) => xs.length + k; return g() + g(1, 2, 3) }`, [[10]]],
    // a function declared inside a lifted one, reading both
    [`export let f = (a) => { const k = a; const g = (x) => { const m = x * 2; const h = (y) => { if (y < 0) return 0; return y + m + k }; return h(1) + h(2) }; return g(3) }`, [[1], [4]]],
    // a function declaration, hoisted: called above where it stands
    [`export let f = (a) => { const r = twice(a); function twice(x) { if (x < 0) return 0; return x * 2 } return r + twice(1) }`, [[4]]],
  ]
  for (const [src, calls] of rows) {
    same(src, calls)
    is(closures(src), 0, `no closure is left: ${src.slice(0, 60)}`)
  }
})

test('a function stays a closure where an argument would not be what it reads', () => {
  const rows = [
    // a capture assigned: a callee writes it while the function runs
    [`export let f = (n) => { let c = 0; const bump = () => { c++ }; const get = () => c; const both = (q) => { if (q) return -1; const a = get(); bump(); return a * 10 + get() }; bump(); return both(0) + n }`, [[0], [3]]],
    // a capture written by a loop over it, or by a pattern, inside a function called on the way
    [`export let f = (n) => { let x = 0; const set = () => { for (x of [n]) {} }; const g = (q) => { if (q) return -1; const a = x; set(); return a * 10 + x }; return g(0) }`, [[7]]],
    [`export let f = (n) => { let a = 1, b = n; const swap = () => { [a, b] = [b, a] }; const g = (q) => { if (q) return -1; const p = a; swap(); return p * 100 + a * 10 + b }; return g(0) }`, [[5]]],
    // a capture given its value after the declaration
    [`export let f = (n) => { let k; const g = (x) => { if (x < 0) return 0; return x + k }; k = n * 2; return g(1) }`, [[4]]],
    // the name is a value: stored, passed, returned
    [`export let f = (n) => { const k = n; const g = (x) => { if (x < 0) return 0; return x + k }; const fs = [g]; return fs[0](1) + g(2) }`, [[5]]],
    [`export let f = (n) => { const k = n; const g = (x) => { if (x < 0) return 0; return x + k }; return [1, 2, 3].map(g).reduce((a, b) => a + b, 0) }`, [[5]]],
    // a nearer declaration of the capture's spelling at a call
    [`export let f = (a) => { const k = a + 1; const g = (x) => { if (x < 0) return 0; return x + k }; { const k = 100; return g(1) + k } }`, [[1], [7]]],
    // the body declares the capture's spelling again further in
    [`export let f = (a) => { const t = a * 2; const g = (x) => { if (x < 0) return 0; let s = t; for (let i = 0; i < x; i++) { const t = i; s += t } return s }; return g(3) }`, [[5]]],
  ]
  for (const [src, calls] of rows) {
    same(src, calls)
    ok(closures(src) > 0, `a closure is left: ${src.slice(0, 60)}`)
  }
})

test('a capture the compiler resolves by its binding keeps its function a closure', () => {
  // (an argument is no binding of a regex, of a builtin's namespace, of a function: each was
  // refused or called through a value where the closure resolved it)
  const rows = [
    ['a regex', `export let f = (n) => { const RE = /^a+b/; const hit = (s) => { if (s === '') return 0; return RE.test(s) ? 1 : 0 }; return hit('aab') * 10 + hit('b') + n }`, 1],
    ['a builtin\'s namespace under a name', `export let f = (n) => { const m = Math; const g = (x) => { if (x < 0) return 0; return m.floor(x) + 1 }; return g(n + 0.5) }`, 1],
    ['a function of the module under a name', `const twice = (x) => x * 2; export let f = (n) => { const t = twice; const g = (x) => { if (x < 0) return 0; return t(x) + 1 }; return g(n) }`, 1],
    ['a function held as a value', `export let f = (n) => { const h = (x) => x * 2; const keep = [h]; const g = (x) => { if (x < 0) return 0; return h(x) + 1 }; return g(n) + keep.length }`, 2],
    ['a name of such a name', `export let f = (n) => { const h = (x) => x * 2; const keep = [h]; const again = h; const g = (x) => { if (x < 0) return 0; return again(x) + 1 }; return g(n) + keep.length }`, 2],
  ]
  for (const [what, src, kept] of rows) {
    same(src, [[1], [4]])
    is(closures(src), kept, `${what}: the closures left`)
  }
  // a name of a value is a value
  const alias = `export let f = (n) => { const k = n * 2; const j = k; const g = (x) => { if (x < 0) return 0; return x + j }; return g(1) }`
  same(alias, [[1], [4]])
  is(closures(alias), 0, 'a name of a parameter\'s product crosses as an argument')
})

test('a constant written out is written again where the function reads it', () => {
  const mask = `export let f = (n) => { const MASK = 255; const g = (y) => { if (y < 0) return 0; return y & MASK }; return g(n + 256) }`
  same(mask, [[1], [300]])
  is(paramsOf(mask, 'g'), 1, 'the function takes its own parameter alone')
  const str = `export let f = (n) => { const sep = '-', on = true; const g = (a, b) => { if (a === '') return b; return on ? a + sep + b : a }; return g('x', '' + n) }`
  same(str, [[1], [7]])
  is(paramsOf(str, 'g'), 2, 'a string and a Boolean the same')
  // a name that is a key as well stays a name: it crosses as an argument
  const key = `export let f = (n) => { const tag = 7; const g = (y) => { if (y < 0) return null; return { tag, y } }; const o = g(n); return o.tag * 10 + o.y }`
  same(key, [[1], [4]])
  is(paramsOf(key, 'g'), 2, 'the constant and the parameter')
  // one assigned later is no constant
  const later = `export let f = (n) => { let k = 5; const g = (y) => { if (y < 0) return 0; return y + k }; const a = g(1); k = n; return a }`
  same(later, [[1], [4]])
  ok(closures(later) > 0, 'a closure is left')
})

test('a member of Math under a name is written again where the function reads it, and called directly', () => {
  // (handed over as an argument, `w(h, k)` was a call through a pointer below the levels that splice the function)
  const hash = (decl, body, rest = '') => `export let f = (n) => {
    ${decl}
    const hash = (n) => { let h = 1; for (let i = 0; i < n; i++) ${body}; return h }
    ${rest}
    return hash(n) + ${rest ? 'other(n)' : 'hash(n + 1)'}
  }`
  const shadow = 'const other = (n) => { let w = 3; w = w + n | 0; return w }'
  for (const src of [
    hash('let w = Math.imul', 'h = w(h, 16777619) ^ i'),
    hash('const w = Math.imul', 'h = w(h, 16777619) ^ i', shadow),
    hash('const { imul, floor: fl } = Math', 'h = imul(h, 16777619) ^ fl(i / 3)'),
    hash('const { PI } = Math, half = Math.SQRT1_2', 'h = h * half + PI * i'),
    hash('const w = Math.imul', 'h = ((g) => g(h, 5) + w(i, 3))(w)'),
    hash('const imul = Math.imul', '{ const o = { imul }; h = o.imul(h, 3) + 1 | 0 }'),
  ]) same(src, [[0], [1], [9]])
  for (const optimize of [false, 'size', 'speed']) for (const src of [
    hash('let w = Math.imul', 'h = w(h, 16777619) ^ i', shadow),
    hash('const { imul, floor: fl } = Math', 'h = imul(h, 16777619) ^ fl(i / 3)'),
  ]) ok(!/call_indirect/.test(text(src, optimize)), `${optimize}: no call through a pointer of ${src}`)
  // (a `Math` of the program's own, at the declaration or where the function reads the name, is not the builtin)
  same(hash('const Math = { min: (a, b) => a - b }, w = Math.min', 'h = w(h, i)'), [[0], [4]])
  same(hash('const w = Math.min', '{ const Math = { min: (a, b) => a + b }; h = w(h, 3) + Math.min(1, i) | 0 }'), [[0], [4]])
})

test('a function that reads its receiver stays where it is', () => {
  // (jzify leaves a method's receiver as a node of its own, read where the method starts: no arrow
  // inside holds one today, and the lift must not move one that does. `g` is called from `h`.)
  const body = (value) => [';', ['const', ['=', 'f', ['=>', null, ['{}', [';', ['const', ['=', 'g', ['=>', null, value]]],
    ['const', ['=', 'h', ['=>', null, ['()', 'g', null]]]], ['return', ['()', 'h', null]]]]]]]]
  const held = body(['this']), moved = body([null, 1])
  is(liftCalled(held), held, 'a body that holds the receiver is left')
  ok(liftCalled(moved) !== moved, 'one that holds a number is lifted')
})

test('two functions around with one spelling: the callee that would name the nearer one stays', () => {
  // g reads f's x; k, inside another function with an x of its own, calls g and reads that nearer x
  const src = `export let f = (a) => {
    const x = a
    const g = (y) => y + x
    const other = (b) => { const x = b * 2; const k = (p) => { if (p < 0) return 0; return g(p) * 1000 + x }; return k(1) }
    return other(3)
  }`
  same(src, [[1], [5]])
  ok(closures(src) > 0, 'a closure is left')
})

test('a name spelled as a local of its own is no capture', () => {
  // both functions count with `i` and `t`; the inner reads neither of the outer
  const src = `export let f = (n) => {
    const sum = (u) => { if (u.length === 0) return 0; let t = 0; for (let i = 0; i < u.length; i++) t += u[i]; return t }
    const u = []
    let t = 1
    for (let i = 0; i < n; i++) { u.push(i * t); t += 1 }
    return sum(u) + t
  }`
  same(src, [[0], [6]])
  is(closures(src), 0, 'no closure is left')
  is(paramsOf(src, 'sum'), 1, 'it takes its own parameter alone')
})

// jzify writes some text of a program more than once: a for-of beside an iterator has a loop for each kind of source,
// `new` of a value one call for the host's constructors and one for the program's, a class its parameters' defaults in
// its initializer and in its factory. Each takes nodes of its own, or the lift, which writes a call and its function
// where they stand, would hand the captures over twice.
test('a function declared in text the lowering writes more than once takes its captures once', () => {
  const own = `const it = () => { let i = 0; return { next: () => i < 3 ? { value: i++, done: false } : { value: undefined, done: true }, [Symbol.iterator]() { return this } } }`
  const sum = (x) => `(q) => { let r = 0; for (let i = 0; i < q; i++) r += ${x}; return r }`
  same(`${own}
    const b = (xs, c) => { let t = 0; for (const u of xs) { const g = ${sum('u')}; t += g(c) * 10 + g(1) } return t }
    export const f = (c) => b([1, 4, c], c) + b(it(), c) * 1000`, [[7], [0]])
  same(`const a = function* (u) { yield u }
    const b = (c) => { let t = 0; for (const u of [c * 2, 1, 5]) { const g = (k) => { if (k > 5) return u; return 7 }; if (g(c) > 10) return g(c + 1) + g(1); t += g(c) } return t }
    export const f = (c) => a(c).next().value + b(c)`, [[7], [5], [1]])
  same(`${own}
    const b = (xs, ys) => { let t = 0; for (const u of xs) for (const v of ys()) { const g = ${sum('u * v')}; const h = (k) => g(k) + g(1); t += h(2) + h(3) } return t }
    export const f = (c) => b([1, 4, c], it) + b(it(), () => [2, c])`, [[7], [2]])
  same(`${own}
    const b = (xs, c) => { let t = 0; for (const u of xs) { const h = (w) => { const g = ${sum('u * w')}; return g(c) + g(1) }; t += h(2) + h(3) } return t }
    export const f = (c) => b([1, 4, c], c) + b(it(), 2)`, [[7], [3]])
  same(`class K { constructor(o) { this.r = o.cb(3) } }
    class L { constructor(o) { this.r = o.cb(4) } }
    const LIST = [K, L], make = (T, u) => new T({ cb: (n) => { const g = ${sum('u')}; return g(n) + g(1) }, q: 2 }).r
    export const f = (c) => make(LIST[c & 1], c) * 1000 + make(LIST[0], 2)`, [[7], [2]])
  same(`class A { constructor(x = (k) => { const g = ${sum('k')}; return g(2) + g(3) }) { this.x = x } again() { return new this.constructor() } }
    class B extends A { constructor(y = (k) => { const g = ${sum('k + 1')}; return g(2) + g(3) }) { super(); this.y = y } }
    export const f = (c) => { const b = new B(), a = new A(); return b.x(c) * 1000 + b.y(c) + a.again().x(2) }`, [[7], [1]])
})
