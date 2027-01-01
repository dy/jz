// A member of a class is met under a key only the run knows as it is under its name: `o[k]` runs the getter, the setter
// and the method `k` names, inherited ones too (ECMA-262 13.3.3, 10.1.8.1, 10.1.9.2), once each and in the order written.
import test from 'tst'
import { is } from 'tst/assert.js'
import { everyPair, population, sampled } from './_population.js'
import { jz, oracle } from './util.js'

const grid = (table) => Object.entries(table)
// The member `m` of the class `A`, whose instances hold `a` and a count `n`.
const MEMBERS = {
  'a method': 'm(x) { return this.a + (x ?? 10) }',
  'a method of a rest': 'm(...xs) { return this.a + xs.length }',
  'a getter': 'get m() { this.n++; return this.a * 2 }',
  'a setter': 'set m(x) { this.a = x + 1 }',
  'an accessor': 'get m() { this.n++; return this.a * 2 }\nset m(x) { this.n += 10; this.a = x + 1 }',
  'a getter of a function': 'get m() { this.n++; return (x) => (x ?? 10) + 1 }',
  'a field': 'm = 5;',
  none: '',
}
// What is done with it: `o` the object, `k` the key.
const USES = {
  read: 'show(o[k])',
  'read twice': 'show(o[k]) + show(o[k])',
  tested: "o[k] ? 'yes' : 'no'",
  'its kind asked': 'typeof o[k]',
  compared: 'o[k] === undefined',
  called: 'o[k](3)',
  'called with nothing': 'o[k]()',
  'called with a spread': 'o[k](...[3, 4])',
  'called with what counts': 'o[k](o.n++ + 1)',
  'held, then called on it': '((g) => g.call(o, 2))(o[k])',
  'called as a tag': 'o[k]`t`',
  stored: '(o[k] = 7, show(o[k]))',
  "a store's value": '(o[k] = 7)',
  multiplied: '(o[k] *= 2, show(o[k]))',
  stepped: '[o[k]++, show(o[k])].join()',
  'stepped ahead': '--o[k]',
  'stored where false': '(o[k] ||= 4, show(o[k]))',
  'stored where missing': '(o[k] ??= 4, show(o[k]))',
  'stored where true': '(o[k] &&= 4, show(o[k]))',
  asked: 'k in o',
  'read where there is an object': 'show(o?.[k])',
  'called where there is one': 'o[k]?.(3)',
  'called where there are both': 'o?.[k]?.(3)',
  'taken apart': '(({ [k]: v }) => show(v))(o)',
  "a pattern's target": '([o[k]] = [9], show(o[k]))',
  "a loop's target": '(() => { for (o[k] of [1, 2]); return show(o[k]) })()',
  'given by Object.assign': '(Object.assign(o, { [k]: 7 }), show(o[k]))',
  removed: '(delete o[k], show(o[k]))',
  'by a key that converts': 'show(o[{ toString: () => (c++, k) }]) + c',
  'read in a method': 'show(o.get(k))',
  'called in a method': 'o.call(k, 3)',
  'stored in a method': '(o.set(k, 7), show(o[k]))',
}
// The object: what stands beside the class `A`, and the expression.
const OBJECTS = {
  'an instance': ['', 'new A()'],
  'an instance of a class deriving it': ['class B extends A { q() { return 9 } }\n', 'new B()'],
  'one of its class and one deriving it with another': ["class B extends A { get m() { return 'B' } }\n", '[new A(), new B(), new A()][i]'],
  'one of two classes': ['class D { constructor() { this.a = 4; this.n = 0 }\nm(x) { return x * 100 }\nget(k) { return this[k] }\ncall(k, x) { return this[k](x) }\nset(k, x) { this[k] = x } }\n', '[new A(), new D(), new D()][i]'],
  "one of an instance and a literal's": ['', '[new A(), new A(), { a: 3, n: 0, m: 8, get: (k) => 1, call: (k) => 2, set: (k) => 3 }][i]'],
  'one out of a map': ['', "new Map([['x', new A()]]).get('x')"],
  'one that may be none': ['', 'i === 1 ? null : new A()'],
}
const PLACES = {
  'the module': (d, e) => `${d}\nexport const f = (i) => {\n${e}\n}`,
  'a function': (d, e) => `export const f = (i) => {\n${d}\n${e}\n}`,
  'a function called at once': (d, e) => `export const f = (() => {\n${d}\nreturn (i) => {\n${e}\n} })()`,
}
const HELP = "const K = ['m', 'a', 'zz'], show = (v) => typeof v === 'function' ? 'fn' : String(v)"
const PASSED = 'get(k) { return this[k] }\ncall(k, x) { return this[k](x) }\nset(k, x) { this[k] = x }'
// What is listed afterwards, of an instance of a class of the module (README, "Prototypes", for a class's own keys): one
// declared in a function holds its members itself, and what is stored over one is not told from it there.
const after = (listed) => `return [r, o?.a, o?.n${listed ? ", o ? Object.keys(o).join('') : ''" : ''}].join(' ')`
const text = (at, [ahead, o], member, use, fixed) => at(`${HELP}\nclass A {\n${fixed ? 'static a = 1;\nstatic n = 0;' : 'constructor() { this.a = 1; this.n = 0 }'}\n${[member, PASSED].join('\n').split('\n').map((l) => l && fixed + l).join('\n')} }\n${ahead}`,
  `${fixed ? 'A.a = 1; A.n = 0\n' : ''}let r, c = 0\nconst o = ${o}, k = K[i]\ntry { r = ${use} } catch (e) { r = e.name }\n${after(at === PLACES['the module'] && !fixed)}`)
const args = [[0], [1], [2]]
const ofInstances = grid(MEMBERS).flatMap(([m, member]) => grid(USES).flatMap(([u, use]) => grid(OBJECTS).flatMap(([b, object]) => grid(PLACES).map(([p, at]) => ({ name: `${m} ${u}, of ${b}, in ${p}`, sides: [m, u, b, p], src: text(at, object, member, use, ''), args })))))
const ofClasses = grid(MEMBERS).flatMap(([m, member]) => grid(USES).flatMap(([u, use]) => grid({ 'the class': ['', 'A'], 'one of two': ["class D { static a = 4; static n = 0; static m(x) { return x * 100 }\nstatic get(k) { return this[k] }\nstatic call(k, x) { return this[k](x) }\nstatic set(k, x) { this[k] = x } }\n", '[A, D, D][i]'] })
  .flatMap(([b, object]) => grid(PLACES).slice(0, 2).map(([p, at]) =>
    ({ name: `static ${m} ${u}, of ${b}, in ${p}`, sides: [m, u, b, p], src: text(at, object, member, use, 'static '), args })))))

const own = ['A', 'B', 'D', 'K', 'show'], opts = { _open: false }
test(sampled('a member of an instance under a key of the run'), () =>
  population('of an instance', everyPair(ofInstances), { configs: [2, 0], own, opts, chunk: 24 }))
test(sampled('a static member under a key of the run'), () =>
  population('of a class', everyPair(ofClasses), { configs: [2, 0], own, opts, chunk: 24 }))
test(sampled('a member of a class of another module under a key of the run'), () => {
  for (const [m, member] of grid(MEMBERS)) for (const u of ['read', 'called', 'stored', 'multiplied', 'asked']) {
    const A = `class A {\nconstructor() { this.a = 1; this.n = 0 }\n${member}\n${PASSED} }`
    const rest = `${HELP}\nexport const f = (i) => {\nlet r, c = 0\nconst o = new A(), k = K[i]\ntry { r = ${USES[u]} } catch (e) { r = e.name }\n${after(true)}\n}`
    const want = oracle(`${A}\n${rest}`)
    for (const optimize of [2, 0]) {
      const got = jz(`import { A } from './a.js'\n${rest}`, { optimize, modules: { './a.js': `export ${A}` } }).exports
      for (const [i] of args) is(got.f(i), want.f(i), `${m} ${u} under ${['m', 'a', 'zz'][i]} at ${optimize}`)
    }
  }
})

// What else a key only the run knows meets: `caught` tells what a store throws.
const caught = "const caught = (run) => { try { run(); return 'stored ' } catch (e) { return e.name + ' ' } }\n"
const BESIDE = {
  "a static getter alone stored": `${caught}class A { static get v() { return 1 } static w = 2 }
const K = ['v', 'w']
export const f = (i) => { A.w = 2; return caught(() => { A[K[i]] = 5 }) + caught(() => { A[K[i]]++ }) + A.v + A.w }`,
  "a derived class's getter over its base's pair stored": `${caught}class A { constructor() { this.n = 0 } get v() { return this.n } set v(x) { this.n = x } }
class B extends A { get v() { return 'b' } }
const K = ['v', 'n']
export const f = (i) => [new A(), new B()].map((o) => caught(() => { o[K[i]] = 5 }) + o.v + o.n).join()`,
  'a method a Number is stored over': `${caught}class A { constructor() { this.a = 1 } m() { return 1 } }
class B extends A { m() { return 2 } get g() { return this.a } }
const K = ['m', 'a', 'g'], at = (o, i) => o[K[i]], to = (o, i) => { o[K[i]] = 8 }, call = (o, i) => o[K[i]]()
export const f = (i) => [new A(), new B()].map((o) => [String(typeof at(o, i)), caught(() => to(o, i)), at(o, i), caught(() => call(o, i)), K[i] in o, o.a].join()).join() + caught(() => to(new B(), 2))`,
  'a setter a deriving class puts beside a getter': `${caught}const K = ['v', 'w'], at = (o, i) => o[K[i]], to = (o, i) => { o[K[i]] = 8 }
const made = (i) => { class A { constructor() { this.a = 1 } get v() { return 3 } } const lib = { A }; class B extends lib.A { set v(x) { this.w = x + 1 } } class C extends lib.A { get v() { return 4 } set v(x) { this.w = x + 2 } } return [new A(), new B(), new C()] }
export const f = (i) => made().map((o) => caught(() => to(o, i)) + String(at(o, i)) + at(o, 1)).join()`,
  "a prototype's data stored over": `class A { constructor(n) { this.n = n } }
A.prototype.kind = 'a'
const K = ['kind', 'n']
export const f = (i) => { const o = new A(1), q = new A(2); o[K[i]] = 'own'; return [o.kind, o.n, q.kind, q.n, q[K[i]]].join() }`,
  'Object.assign of several sources': `class A { constructor(s) { this.n = 0; this.log = ''; Object.assign(this, { w: 1 }, s, null, { w: 3, v: 4 }) } get v() { return this.n + 1 } set v(x) { this.n += x; this.log += 'v' + this.w } }
const S = [{ v: 3, w: 4 }, { w: 5, zz: 6 }]
export const f = (i) => { const o = new A(S[i]); return [o.v, o.n, o.w, o.log, o.zz, Object.keys(o).join()].join(' ') }`,
  'Object.assign over a getter alone': `${caught}class A { get v() { return 1 } }
const S = [{ w: 2, v: 3 }, { w: 2 }]
export const f = (i) => { const o = new A(); return caught(() => Object.assign(o, S[i])) + o.v + o.w }`,
  'a class over a Map': `class M extends Map { get w() { return this.size * 2 } put(k) { this.set(k, 1); return this } }
const K = ['w', 'put', 'size', 'zz']
export const f = (i) => { const m = new M(); m[K[1]]('a').put('b'); return [typeof m[K[i]], K[i] in m, 'w' in m, m.w].join() }`,
  'a class over a typed array': `class V extends Uint8Array { get first() { return this[0] } set first(v) { this[0] = v } twice() { return this[0] * 2 } }
const K = ['first', 'length', 0, 'tag']
export const f = (i) => { const v = new V(3); v[K[0]] = 7; v.tag = 'x'; return [v[K[i]], K[i] in v, v['tw' + 'ice'](), v.length].join() }`,
  'members removed, of a class in a function': `export const f = (i) => { class A { constructor() { this.a = 1; this.n = 0 } get m() { this.n++; return this.a * 2 } p() { return 5 } }
const K = ['m', 'p', 'a'], o = new A(), q = new A()
return [delete o.m, delete o.p, delete o[K[i]], o.m, o.p(), o.a, o.n, q.m, q.p(), 'm' in o, K[i] in o, Object.hasOwn(o, 'm'), Object.hasOwn(o, K[i]), Object.keys(o).join('')].join(' ') }`,
  'members removed, of a class over a Map': `class M extends Map { get w() { return this.size * 2 } put(k) { this.set(k, 1); return this } }
const K = ['w', 'put', 'tag']
export const f = (i) => { const m = new M(); m.tag = 7; const r = [delete m.w, delete m.put, delete m[K[i]]]; m.put('a'); return [r, m.w, typeof m.put, m.tag, Object.hasOwn(m, K[i])].join() }`,
  "an error's name and message removed": `const K = ['name', 'message']
export const f = (i) => { const e = new TypeError('a'); return [delete e[K[i]], e.name, e.message, Object.hasOwn(e, K[i])].join() }`,
  'statics through the class deriving': `class A { static make() { return this.tag } static tag = 'a' }
class B extends A { static tag = 'b' }
const K = ['make', 'tag']
export const f = (i) => [A, B].map((C) => C[K[0]]() + (typeof C[K[i]])).join()`,
  'a receiver that is missing': `${caught}class A { m() { return 1 } set v(x) {} }
let n = 0
const k = { toString: () => (n++, 'm') }, L = [new A(), null, undefined]
export const f = (i) => { n = 0; const o = L[i]; return caught(() => o[k]) + caught(() => o[k]()) + caught(() => { o[k] = 1 }) + n }`,
  "a method by the node's kind": `class V { num(n) { return n.v } add(n) { return this.go(n.a) + this.go(n.b) } mul(n) { return this.go(n.a) * this.go(n.b) } go(n) { return this[n.t](n) } }
const T = { t: 'add', a: { t: 'num', v: 2 }, b: { t: 'mul', a: { t: 'num', v: 3 }, b: { t: 'num', v: 4 } } }
export const f = (i) => new V().go(i ? T : T.b)`,
  "members under a builtin's names": `class S { constructor() { this.xs = [] } push(x) { this.xs.push(x * 2); return 'p' + x } get size() { return this.xs.length } get length() { return 100 } }
const K = ['size', 'length'], L = [new S(), [1, 2], new Map([['a', 1]])], P = ['push']
export const f = (i) => L[0][P[0]](4) + L.map((o) => o[K[i]]).join()`,
}
test('beside a member of a class under a key of the run', () =>
  population('beside', Object.entries(BESIDE).map(([name, src]) => ({ name, src, args: [[0], [1]] })), { configs: [2, 0], own: ['A', 'B', 'M', 'V', 'S', 'K', 'L', 'P', 'T', 'o', 'k', 'n', 'm', 'v', 'caught'], opts, chunk: 1 }))
