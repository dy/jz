// A function that reads `this` and is no method where it is written (a declaration, a function
// expression, a generator, an async function) takes the object its call is made on, however it got
// there: stored on an object, held in an array, handed over by `call`, `apply` and `bind`
// (jzify/transform.js receives). And an object whose member is called stays an object where a
// function of the program reads its receiver (src/compile/plan/literals.js calledOn). Every
// program answers what the host answers.
import test from 'tst'
import { is, ok } from 'tst/assert.js'
import { levels } from './_matrix.js'
import { compile, jz, oracle } from './util.js'

// Every body its own program (whether one reads a receiver is a fact of the program): { name: [head, body] }.
const answers = (group, programs) => {
  for (const [name, [head, body]] of Object.entries(programs)) {
    const src = `${head}\nexport let run = () => { ${body} }`, want = oracle(src).run()
    for (const optimize of levels(0, 2, 3)) is(jz(src, { optimize }).exports.run(), want, `${group}, ${name} at ${optimize}`)
  }
}

const PLAIN = `function plain(x) { return this === undefined ? -x : this.k + x }`
test('receivers: a declared function takes what call, apply and bind hand it', () => {
  answers('declared', {
    'no receiver': [PLAIN, `return plain(4)`],
    'call': [PLAIN, `return plain.call({ k: 7 }, 2)`],
    'apply': [`${PLAIN}\nconst o = { k: 5 }`, `return plain.apply(o, [3])`],
    'bind': [PLAIN, `return plain.bind({ k: 100 })(1)`],
    'primitives and arrays': [`function f() { return this }`, `return [f.call(3) + 1, f.call('ab').length, f.call([1, 2]).length, typeof f()].join()`],
    'its own arrows read its receiver': [`function f() { const g = () => () => this.v; return g()() + [1, 2].map(x => x * this.v).join() }`, `return f.call({ v: 4 })`],
    'a function inside has its own': [`function outer() { const self = this; return function () { return (self === undefined ? 1 : 2) + (this === undefined ? 10 : 20) } }`, `return outer.call(3)()`],
    'a default reads it': [`function f(a = this.k) { return a }`, `return f.call({ k: 2 }) + f.call({ k: 2 }, 5)`],
    'arguments beside it': [`const f = function () { return arguments.length + this.k }`, `return f.call({ k: 2 }, 1, 2, 3)`],
    'a named expression calls itself': [`const f = function self(n) { return n ? self.call(this, n - 1) + this.k : 0 }`, `return f.call({ k: 2 }, 3)`],
    'a walk hands its second argument': [`function T() { return this.a.map(function (x) { return x + this.d }, this) }`, `return T.call({ a: [1, 2], d: 10 }).join()`],
    'a member of nothing throws': [`function f() { const s = (() => this.v)(); return s }\nfunction g() { this.v = 3 }`, `let n = 0; for (const h of [f, g]) try { h() } catch (e) { n += e instanceof TypeError ? 1 : 0 }; return n`],
  })
})

test('receivers: a function stored on an object is its method', () => {
  answers('stored', {
    'chained': [`const p = {}\np.add = function (v) { this.t = (this.t || 0) + v; return this }`, `return p.add(2).add(3).t`],
    'a mixin': [`const mix = (t) => { t.on = function (e, f) { (this.l = this.l || {})[e] = f; return this }; t.emit = function (e, ...a) { const f = this.l && this.l[e]; return f ? f.apply(this, a) : null }; return t }`,
      `const q = mix({ id: 3 }); q.on('x', function (a, b) { return this.id * a + b }); return q.emit('x', 10, 4)`],
    'in an array': [`const list = [1, function () { return this.length }]`, `return list[1]()`],
    'a counter': [``, `const q = { n: 1 }; q.inc = function () { return ++this.n }; q.inc(); q.inc(); return q.n`],
  })
})

test('receivers: an object that would dissolve stays one for the member called on it', () => {
  const M = `const src = { m(k = 0) { return this.v + k } }`
  answers('whole', {
    'a slot given a method': [`const src = { m() { return ++this.n } }`, `const q = { n: 1, inc: null }; q.inc = src.m; q.inc(); q.inc(); return q.n`],
    'a member added': [`const src = { m() { return ++this.n } }`, `const q = { n: 1 }; q.inc = src.m; q.inc(); q.inc(); return q.n`],
    'an array': [`const src = { m() { return this.length } }`, `const q = [src.m, 1, 2]; return q[0]()`],
    'an element stored': [`const src = { m() { return this[1] } }`, `const q = [0, 41]; q[0] = src.m; return q[0]()`],
    'a constant of the module': [`${M}\nconst o = { v: 9, f: src.m }`, `return o.f()`],
    'a constant by its shorthand': [`${M}\nconst m = src.m, o = { v: 9, m }`, `return o.m()`],
    'an alias and a key': [M, `const q = { v: 5, f: src.m }, p = q; return p.f() + p['f']()`],
    'made in each round': [M, `let s = 0; for (let i = 0; i < 3; i++) { const q = { v: i, f: src.m }; s += q.f(10) } return s`],
    'made by a function': [`${M}\nconst mk = (v) => ({ v, f: src.m })`, `return mk(3).f(1) + mk(4).f(2)`],
    'taken apart and put in': [M, `const { m } = src, q = { v: 8, m }; return q.m()`],
    'an arrow of the method': [`function f() { const s = (() => this.v)(); return s }\nconst o = { v: 9, f }`, `return o.f()`],
    'a method of another': [`const o = { v: 9, f() { const s = (() => this.v)(); return s } }, p = { v: 3, f: o.f }`, `return p.f()`],
  })
})

test('receivers: generators and async functions', () => {
  answers('generator', {
    'called on': [`function* g(n) { for (let i = 0; i < n; i++) yield this.v + i }`, `return [...g.call({ v: 4 }, 3)].join()`],
    'a method': [`const o = { v: 3, *g(n) { for (let i = 0; i < n; i++) yield this.v + i } }`, `return [...o.g(3)].join()`],
    'stored': [`const o = { v: 3 }\no.g = function* (n) { for (let i = 0; i < n; i++) yield this.v + i }`, `return [...o.g(3)].join()`],
  })
  for (const optimize of levels(0, 2, 3)) {
    const e = jz(`async function f(x) { await null; return this.v + x }
      const o = { v: 3 }; o.g = async function (n) { return this.v * n }
      let out = 0
      export const start = () => { f.call({ v: 4 }, 1).then(v => { out += v }); o.g(100).then(v => { out += v }) }
      export const read = () => out`, { optimize }).exports
    e.start()
    is(e.read(), 305, `async at ${optimize}`)
  }
})

// What no function reads costs nothing: the program is the one it was.
test('receivers: a program that reads none passes none', () => {
  const wat = compile(`const o = { v: 1, f: (x) => x + 1 }; export let run = (n) => { const q = { f: o.f }; return q.f(n) + o.f(n) }`, { wat: true, optimize: 2 })
  ok(!/__this/.test(wat), 'no receiver slot')
})
