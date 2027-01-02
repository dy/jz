// What nothing runs has no body (compile/plan/unreached.js): a function or a closure the summary
// never reached (summary/index.js `reached`) is left a trap, and what it alone called or held goes
// with it. test/run-ways-population.js asks the other side: a function the program does run keeps
// its body, whatever way it is run.
import test from 'tst'
import { is, ok } from 'tst/assert.js'
import { funcWat, jz, compile, oracle, wat } from './util.js'
import { levels, onKernel } from './_matrix.js'

const LEVELS = levels(0, 1, 2, 3, 'speed', 'size')

test('unreached: a function nothing runs leaves nothing of its text', () => {
  const rows = {
    'a closure in a record, never called': `const api = { used: (x) => x + 1, other: (s) => s.split('-').map((t) => t + 'only-here').join('/') }
      export const f = (x) => api.used(x)`,
    'a method of a class never made, in the dispatch of its name': `class A { constructor() { this.v = 1 } say(x) { return this.v + x } }
      class B { constructor() { this.v = 'only-here' } say(x) { return this.v + x + ['only-here'].join('-') } }
      const made = (k) => k > 1e9 ? null : new A()
      export const f = (x) => { const a = [made(x), made(x + 1)]; let s = 0; for (const o of a) if (!(o instanceof B)) s += o.say(x); return s }`,
    'a closure\'s default': `const g = { a: (x) => x * 2, b: (x, y = ['only-here'].concat(x)) => y.length }
      export const f = (x) => g.a(x)`,
    'a closure inside one never called': `const t = { on: (x) => x, off: (x) => { const inner = (y) => y + 'only-here'; return [x].map(inner) } }
      export const f = (x) => t.on(x)`,
    'a method of a class, its name read of a Map by a computed key': `class P { constructor(x) { this.x = x } set(v) { this.x = v + 'only-here'; return this } }
      const held = [], key = (x) => ['get', 'set'][x > 1 ? 1 : 0]
      export const f = (x) => { held.push(new P(x), 'a', [1]); const m = new Map([['a', 3]]); m[key(x)].call(m, 'b', 9); return m.get('b') + JSON.stringify(held[0]) }`,
  }
  for (const [name, src] of Object.entries(rows)) for (const optimize of LEVELS) {
    is(jz(src, { optimize }).exports.f(3), oracle(src).f(3), `${name}, O${optimize}`)
    if (!onKernel()) ok(!compile(src, { optimize, wat: true }).includes('only-here'), `${name}, O${optimize}: none of its text`)
  }
})

// A module's own statements are no function's, and what a class holds for one that derives it as a value (jzify/classes.js) is
// read by such a class alone, to be called.
test('unreached: what the statements of a module make, and what a class holds for one deriving it as a value', () => {
  const made = "const t = [(x) => x, (s) => s.split('-').map((c) => c + 1).join('/')]\nexport const n = t.length", use = 'export const f = (x) => n + x'
  const failed = `const Chosen = globalThis.DOMException
    class Failed extends (Chosen || Error) { constructor(m) { super(m); this.at = 1 } }
    export const f = (x) => { try { if (x > 2) throw new Failed('a' + x) } catch (e) { return e.message + e.at } return g(x) }\n`
  const alone = failed + 'const g = (x) => x', held = `${failed}
    class B { constructor(x) { this.x = [x, 1].length } get() { return this.x } }
    class D extends B { constructor(x) { super(x); this.k = 1 } get() { return super.get() + this.k } }
    const all = [B, D], g = (x) => new all[x & 1](x).get()`
  const stores = (src, optimize) => (funcWat(compile(src, { optimize, wat: true }), '__start').match(/call \$__dyn_set\b/g) ?? []).length
  for (const optimize of levels(0, 2)) {
    for (const [name, src, modules] of [["the program's", `${made}\n${use}`, {}], ["another module's", `import { n } from './g.js'\n${use}`, { './g.js': made }]]) {
      is(jz(src, { optimize, modules }).exports.f(3), 5, `${name}, O${optimize}`)
      if (!onKernel()) ok(!compile(src, { optimize, modules, wat: true }).includes('$__alloc'), `${name}, O${optimize}: nothing that allocates`)
    }
    const { f } = jz(held, { optimize }).exports
    for (const x of [1, 2, 3]) is(f(x), oracle(held).f(x), `held, O${optimize}: ${x}`)
    if (!onKernel()) is(stores(held, optimize), stores(alone, optimize), `O${optimize}: neither class holds its makers`)
  }
})

test('unreached: a function\'s length counts the parameters of a body that is gone', () => {
  const src = `const t = { a: (x) => x, b: (x, y, z = [1].concat(2)) => x + y + z.length, c: (...r) => r.length }
    export const f = () => [t.a.length, t.b.length, t.c.length, t.a(4)].join()`
  for (const optimize of LEVELS) is(jz(src, { optimize }).exports.f(), oracle(src).f(), `O${optimize}`)
})

// The value of a closure is the program's to hold, compare and take as a key, run or not (ECMA-262 15.3.4: each evaluation
// makes a function); a method read as a value has no `prototype` (15.4.4), so `instanceof` it throws (7.3.22).
test('unreached: a closure nothing runs is another value each time it is made, and a method\'s bound form is the method', () => {
  const src = `const mk = (x) => () => x
    class E { constructor() { this.l = [] } on(g) { this.l.push(g); return () => { this.l = this.l.filter((h) => h !== g) } } }
    class K { m() { return 1 } *g() { yield 1 } static s() { return 2 } async a() { return 3 } }
    const asked = (v, g) => { try { return v instanceof g } catch (e) { return e.name } }
    export const kept = () => { const a = mk(1), b = mk(2), l = [a, b]; return [a === b, l.filter((g) => g !== a).length, l.indexOf(b), l.includes(mk(1))].join() }
    export const keys = () => { const a = mk({ a: 1 }), b = mk({ a: 2 }), m = new Map([[a, 1], [b, 2]]), s = new Set(); for (let i = 0; i < 5; i++) s.add(() => i); return [m.get(a), m.get(b), m.size, s.size].join() }
    export const removed = () => { const e = new E(), off = e.on(mk(1)); e.on(mk(2)); off(); return e.l.length }
    export const tagged = () => { const t = (x) => { const g = () => x; g.tag = x; return g }, a = t(1), b = t(2); return a.tag + '/' + b.tag }
    export const method = () => { const k = new K(), it = k.g(); return [asked({}, k.m), asked(it, k.g), asked({}, k.g), asked({}, K.s), asked({}, k.a), asked(1, k.m)].join() }
    export const arrows = () => [asked({}, mk(1)), asked({}, (a) => a), asked({}, a => a), asked({}, function () { return 1 }), asked({}, async a => a), asked({}, { m() { return 1 } }.m)].join()`
  const want = oracle(src)
  for (const optimize of LEVELS) {
    const got = jz(src, { optimize }).exports
    for (const name of Object.keys(want)) is(got[name](), want[name](), `${name}, O${optimize}`)
  }
})

// A generator has a prototype whether it runs or not (ECMA-262 15.5.3, 27.3.4.3), a method none (10.2.5).
test('unreached: a generator nothing calls still answers `instanceof`', () => {
  const src = `class K { *g() { yield 1 } *h() { yield 2 } async *a() { yield 3 } m() { return 1 } }
    const asked = (v, g) => { try { return v instanceof g } catch (e) { return e.name } }
    export const run = () => { const k = new K(), it = k.g(); return [asked(it, k.g), asked(it, k.h), asked({}, k.h), asked({}, k.a), asked({}, k.m), asked(1, k.h)].join() }`
  for (const optimize of LEVELS) is(jz(src, { optimize }).exports.run(), oracle(src).run(), `O${optimize}`)
})

// Two closures that return one name were one body to the summary, and the later one's answer was the first's.
test('unreached: a closure whose body is a bare name is known apart from another of that name', () => {
  const src = `const kept = []
    export const f = (i) => { if (i % 2 === 0) { const g = () => i; kept.push(g) } const h = () => i; let s = h.tag === undefined ? 1 : 0; for (const k of kept) s = s * 10 + k(); return s }`
  const want = oracle(src).f
  for (const optimize of LEVELS) { const { f } = jz(src, { optimize }).exports, w = oracle(src).f; for (let i = 0; i < 4; i++) is(f(i), w(i), `O${optimize}, ${i}`) }
})

// A class's static is a binding of its own past prepare (plan/scope.js flattenFuncNamespaces), so `() => C.a` is left the name
// for a body: armed, the compile refused it.
test('unreached: a closure that reads a static alone is known apart from another that reads the same one', () => {
  const src = `class C { static a = 5 } const h = [function (y) { return C.a }, (y) => C.a, () => 7]
    export const f = (x) => { C.a = x + 2; const un = () => C.a; return h[x % 3](7) + (h[0] === h[1] ? 100 : 0) + (typeof un === 'function' ? 1000 : 0) }`
  const want = oracle(src).f
  for (const optimize of LEVELS) { const { f } = jz(src, { optimize }).exports; for (let i = 0; i < 4; i++) is(f(i), want(i), `O${optimize}, ${i}`) }
})

// `o.constructor` is the class of its object (ECMA-262 15.7.14 step 14.d); the read is written back as the member's call where it is called.
test('unreached: a class read off its instance makes another, whatever way it is held', () => {
  const src = `class C { constructor(n = 4) { this.n = n } twin(k) { return new this.constructor(k) } } class D extends C { }
    class W { constructor(a, b, c, d, e, g, h, i, j, k) { this.n = a + b + c + d + e + g + h + i + j + (k ?? 0) } }
    const read = (x) => x.constructor, one = (k) => k > 1 ? new C(3) : new D(3)
    export const called = (k) => new (one(k)).constructor(k).n
    export const bare = () => { const a = new D(3), b = new a.constructor(); return b.n + (b instanceof D ? 10 : 0) }
    export const listed = (k) => { const l = [one(k), one(1)]; return l.map((o) => new o.constructor(k).n + (new o.constructor() instanceof D ? 10 : 0)).join() }
    export const passed = (k) => { const a = one(k), K = read(a); return new K(7).n + new (read(a))(8).n + (read(a) === C ? 100 : 0) }
    export const spread = (k) => { const a = one(k), q = [k, 2]; return new a.constructor(...q).n }
    export const inside = (k) => one(k).twin(k + 1).twin().n
    export const wide = () => { const w = new W(1, 2, 3, 4, 5, 6, 7, 8, 9, 10), v = new w.constructor(1, 1, 1, 1, 1, 1, 1, 1, 1); return w.n * 100 + v.n }`
  const want = oracle(src)
  for (const optimize of LEVELS) {
    const got = jz(src, { optimize }).exports
    for (const name of Object.keys(want)) for (const k of [1, 5]) is(got[name](k), want[name](k), `${name}(${k}), O${optimize}`)
  }
})

test('unreached: a test of a class nothing makes is false, and one of a class made anywhere is asked', () => {
  const src = `class A { constructor() { this.v = 1 } } class B extends A { constructor() { super(); this.w = 2 } } class C { constructor() { this.v = 3 } }
    class M extends Map { } class E extends Error { } class N { }
    const pick = (i) => [new A(), new B(), { v: 5 }, 4, null, new Map(), new Error('x'), 'text', new E('y')][i]
    export const f = (i) => { const o = pick(i); return [o instanceof A, o instanceof B, o instanceof C, o instanceof M, o instanceof E, o instanceof N, o instanceof Object].join() }`
  const want = oracle(src).f
  for (const optimize of LEVELS) {
    const { f } = jz(src, { optimize }).exports
    for (let i = 0; i < 9; i++) is(f(i), want(i), `O${optimize}, ${i}`)
  }
})

test('unreached: a function kept under a key only the run knows stands: a conversion may read the key', () => {
  // No call the summary follows names it, and the converters call it (compile/emit/to-primitive.js):
  // its body was a trap where a class of the program converts itself.
  const HELD = {
    'an own store': (key, fn) => `const o = {}; o[K(${key})] = ${fn}`,
    'an entry': (key, fn) => `const o = Object.fromEntries([[K(${key}), ${fn}]])`,
    'an entry of a written key': (key, fn) => `const o = Object.fromEntries([[${key}, ${fn}]])`,
  }
  const USE = { text: ["'toString'", "() => 'S' + k", 'String(o)'], 'a sum of texts': ["'toString'", "() => 'S' + k", "o + '!'"], number: ["'valueOf'", '() => 40 + k', 'o * 2'], sum: ["'valueOf'", '() => 40 + k', 'o + 1'] }
  for (const [held, h] of Object.entries(HELD)) for (const [use, [key, fn, read]] of Object.entries(USE)) {
    const src = `class C { constructor(x) { this.x = x } toString() { return 'C' + this.x } valueOf() { return this.x } }
      const names = [0, 1], K = (n) => names[0] ? 'other' : n
      export const made = () => String(new C(1)) + (new C(2) + 1)
      export const f = (k) => { ${h(key, fn)}; return ${read} }`
    const want = oracle(src)
    for (const optimize of LEVELS) { const got = jz(src, { optimize }).exports; is([got.f(3), got.made()], [want.f(3), want.made()], `${held}, ${use}, O${optimize}`) }
  }
})

test('unreached: the key of a for-in is one of its receiver\'s names, and a table filled under it holds functions under those', () => {
  // `SIZE[k]` was a store under any name, a conversion's too: its closure stood, called with any value, and opened every
  // handler it calls to the same (watr's table of sizes).
  const src = (name, read) => `const H = { one: (n) => [n * 3], ${name}: (n) => [n, 1] }, SIZE = {}
    for (const k in H) SIZE[k] = (n) => H[k](n).length + 77.25
    export const f = (i) => H[i > 1 ? 'one' : '${name}'](i)[0]${read}`
  if (!onKernel()) for (const optimize of [1, 2, 3]) ok(!/77\.25/.test(wat(src('two', ''), { optimize })), `the size of a handler nothing asks has no body, O${optimize}`)
  // under a name the language calls it stands, and runs
  for (const [name, read] of [['two', " + '' + typeof SIZE.two"], ['toString', " + ('' + SIZE)"], ['valueOf', ' + SIZE * 2'], ['toJSON', ' + JSON.stringify([SIZE])']]) {
    const text = src(name, read), want = oracle(text).f
    for (const optimize of LEVELS) { const { f } = jz(text, { optimize }).exports; for (const i of [1, 2]) is(f(i), want(i), `${name}, O${optimize}, ${i}`) }
  }
})
