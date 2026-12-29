// `class` lowering (jzify): constructor + instance fields + methods + `new` + `this`,
// plus `extends`, `super(…)`, `static` members, and private `#fields`. A class at
// module scope whose base is none or a class of its module is a schema with identity
// and functions of the receiver: an instance holds its fields alone, `o.m()` on a
// receiver the summary knows is a direct call, an unknown receiver dispatches on its
// schema id. Every other class (nested, a dynamic base) is pure desugaring — an
// instance is a plain object, methods are per-instance arrows capturing it. Rejected:
// full `super.x` property semantics, a getter or setter with a computed name.
import test from 'tst'
import { is, ok, throws } from 'tst/assert.js'
import { onWasi, onKernel, OPT_LEVEL, levels, ownedLevels } from './_matrix.js'
import { oracle, jz, compile as compileWat, funcWat, run, wat } from './util.js'
import { instantiate } from '../interop.js'
import encodeWat from 'watr/compile'

const compile = (src) => jz(src, { jzify: true }).exports
// every export, called without arguments, answers as the same program run by node
const agrees = (src) => { const want = oracle(src), got = jz(src).exports; for (const name of Object.keys(want)) is(got[name](), want[name](), name) }

// A computed member name is evaluated once, where the class is defined, in
// member order: the heritage first, then every key (instance and static,
// methods and fields), then the static initializers; the instance fields'
// initializers at each construction.
test('class: computed member names evaluate in source order', () => {
  agrees(`export let members = () => {
      const log = [], k = s => (log.push(s), s)
      class C { [k('m1')]() { return 1 } static [k('s1')]() { return 2 } [k('f1')] = k('fv1'); static [k('sf')] = k('sfv'); [k('m2')]() { return 3 } }
      log.push('|'); const c = new C()
      return log.join() + c.m1() + C.s1() + c.f1 + C.sf + c.m2()
    }
    export let heritage = () => { const log = [], k = s => (log.push(s), s); class B {} class C extends (log.push('ext'), B) { [k('m')]() { return 1 } } return log.join() + new C().m() }
    export let fields = () => { const log = [], k = s => (log.push(s), s); class C { constructor() { log.push('ctor') } [k('a')] = k('va'); [k('b')]() { return 2 } [k('c')] = k('vc') } log.push('|'); const c = new C(); return log.join() + c.a + c.c + c.b() }
    export let keys = () => { const k = 'kk'; class C { a = 1; [k] = 2; b = 3; constructor() { this.c = 4 } } return Object.keys(new C()).join() + JSON.stringify(new C()) }
    export let overridden = () => { const k = () => 'a'; class C { [k()]() { return 'A' } [k()]() { return 'B' } } return new C().a() }
    export let throwing = () => { const log = []; try { class C { [(log.push('k1'), 'a')]() {} [(() => { throw 'boom' })()]() {} [log.push('k3')]() {} } } catch (e) { log.push(e) } return log.join() }
    export let generator = () => { const k = 'it'; class C { *[k]() { yield 1; yield 2 } } return [...new C().it()].join() }
    export let number = () => { class C { [1 + 1]() { return 'two' } } return new C()[2]() }
    export let derived = () => { const k = 'hi'; class A { base() { return 'b' } } class B extends A { [k]() { return 'h' + this.base() } [k + '2'] = 5 } const b = new B(); return b.hi() + b.hi2 + Object.keys(b).join() }`)
  agrees(`const KEY = ['dyn', 'amic'].join('')
    class M { [KEY]() { return 'ok' } static [KEY + 'S'] = 1 }
    export let module = () => new M().dynamic() + M.dynamicS`)
})

// Field initializers run in declaration order, those reading `this` among
// them, after the methods exist; members run in the class's scope, never
// reading a binding of the constructor's (a parameter, a declaration).
test('class: field order and member scope', () => {
  agrees(`export let order = () => { const log = [], L = s => (log.push(s), s); class C { a = L('a'); b = (L('b'), this.a); c = L('c') } new C(); return log.join() }
    export let param = () => { const x = 'outer'; class C { a = x; constructor(x) { this.b = x } m() { return x } } const c = new C('param'); return [c.a, c.b, c.m()].join() }
    export let local = () => { const y = 'outer'; class C { a = y; constructor() { const y = 'local'; this.b = y } m() { return y } } const c = new C(); return [c.a, c.b, c.m()].join() }
    export let derivedParam = () => { const x = 'outer'; class A {} class B extends A { a = x; constructor(x) { super(); this.b = x } } const b = new B('param'); return b.a + ',' + b.b }
    export let fieldCallsMethod = () => { class A {} class B extends A { x = this.m(); m() { return 9 } } return new B().x }`)
  agrees(`const x = 'outer', y = 'outer'
    class C { a = x; constructor(x) { this.b = x } }
    class D { a = y; constructor() { const y = 'local'; this.b = y } }
    export let module = () => { const c = new C('param'), d = new D(); return [c.a, c.b, d.a, d.b].join() }`)
})

// A key no identifier spells is written into its function's name by its characters' codes: a space or a bracket
// would end the name in WAT text, and two keys of one class are two names.
test('class: a member under a key no identifier spells has a name WAT text can hold', () => {
  const src = `class A { constructor() { this.k = 1 } 'a b'(x) { return x + this.k } 'a_b'(x) { return x * 3 } '(;'(x) { return x - this.k } }
    const o = { 'a b': (x) => x + 10, 'a"b'(x) { return x * 7 }, '\\n': (x) => x - 7, ',': null }
    const keys = ['a b', 'a"b', '\\n']
    export const f = (n) => { const a = new A(), out = [a['a b'](n), a['a_b'](n), a['(;'](n), o['a b'](n)]; for (const key of keys) out.push(o[key](n)); return out.join() }`
  for (const optimize of levels(0, 2, 'speed')) {
    is(run(src, { optimize }).f(5), oracle(src).f(5), `at ${optimize}`)
    ok(encodeWat(wat(src, { optimize })).length > 0, `the text of level ${optimize} parses`)
  }
})

// An object literal's computed key is a property key before its value is
// evaluated (a toString it calls included); a method under any key reads its
// receiver as `this`.
test('object literal: computed keys and methods under them', () => {
  agrees(`export let toKey = () => { const log = [], key = { toString() { log.push('ts'); return 'k' } }; const o = { [key]: (log.push('v'), 1) }; return log.join() + Object.keys(o).join() }
    export let method = () => { const log = [], k = s => (log.push(s), s); const o = { a: k('va'), [k('m')]() { return this.a }, [k('b')]: k('vb') }; return log.join() + '|' + o.m() + '|' + Object.keys(o).join() }
    export let literal = () => { const o = { v: 3, 'a-b'() { return this.v * 2 } }; return o['a-b']() }`)
})

test('derived closure class methods stay hidden through property growth and copying', () => {
  const prefix = `function make(x){class B{x;constructor(v){this.x=v}m(){return this.x}}
    class D extends B{n(){return this.m()+1}get total(){return this.x+2}}return new D(x)}
    export function f(n){let d=make(3);for(let i=0;i<n;i++)d['k'+i]=i;`
  for (const optimize of ownedLevels(0, 2, 'speed')) {
    const keys = jz(prefix + `return Object.keys(d).join(',')}`, { optimize }).exports.f
    for (const n of [0, 1, 32, 0]) is(keys(n), ['x', ...Array.from({ length: n }, (_, i) => 'k' + i)].join(','), `keys ${n}, ${optimize}`)
    for (const expr of ['Object.keys({...d}).join()', 'Object.keys(Object.assign({},d)).join()', 'Object.keys(structuredClone(d)).join()', 'Object.values(d).join()', 'JSON.stringify(d)']) {
      const expected = expr.startsWith('Object.values') ? '3' : expr.startsWith('JSON') ? '{"x":3}' : 'x'
      is(jz(prefix + `return ${expr}}`, { optimize }).exports.f(0), expected, expr)
    }
    is(jz(prefix + `let s='';for(let k in d)s+=k;return s}`, { optimize }).exports.f(0), 'x', 'for-in')
    is(jz(prefix + `return d.n()+d.total+('n' in d)}`, { optimize }).exports.f(32), 10, 'calls, getter and presence survive growth')
    is(jz(prefix + `const before=Object.keys(d).join();d.n=()=>7;return before+':'+Object.keys(d).join()+':'+d.n()}`, { optimize }).exports.f(0), 'x:x,n:7', 'an own assignment invalidates the enumeration cache')
    is(jz(prefix + `return d}`, { optimize }).exports.f(0), {x:3}, 'boundary data uses the same enumeration view')
  }
})
const rejects = (src, re) => {
  let msg = null
  try { jz(src, { jzify: true }) } catch (e) { msg = e.message }
  ok(msg != null, `expected jzify to reject: ${src}`)
  ok(re.test(msg), `error ${JSON.stringify(msg)} should match ${re}`)
}

test('class: fields + constructor + method', () => {
  if (onWasi()) return  // wasi: run-reserved / void command entry
  const { run } = compile(`
    class Point {
      x = 0
      y = 0
      constructor(a, b) { this.x = a; this.y = b }
      sumsq() { return this.x*this.x + this.y*this.y }
    }
    export let run = () => { let p = new Point(3, 4); return p.sumsq() }
  `)
  is(run(), 25)
})

test('class without a constructor', () => {
  if (onWasi()) return  // wasi: run-reserved / void command entry
  const { run } = compile(`
    class Counter { n = 10; inc() { this.n = this.n + 1; return this.n } }
    export let run = () => { let c = new Counter(); return c.inc() + c.inc() }
  `)
  is(run(), 23)   // 11 + 12
})

test('class method calling another method via this', () => {
  if (onWasi()) return  // wasi: run-reserved / void command entry
  const { run } = compile(`
    class Calc {
      v = 0
      add(x) { this.v = this.v + x; return this }
      double() { this.v = this.v * 2; return this.v }
      go() { this.add(5); return this.double() }
    }
    export let run = () => new Calc().go()
  `)
  is(run(), 10)
})

test('uninitialized field reads as undefined', () => {
  if (onWasi()) return  // wasi: run-reserved / void command entry
  const { run } = compile(`
    class Box { val; set(x) { this.val = x } read() { return this.val } }
    export let run = () => { let b = new Box(); let before = b.read() === undefined ? 1 : 0; b.set(42); return before * 100 + b.read() }
  `)
  is(run(), 142)
})

test('field initializer referencing an earlier field via this', () => {
  if (onWasi()) return  // wasi: run-reserved / void command entry
  const { run } = compile(`
    class A { x = 7; y = this.x * 3; getY() { return this.y } }
    export let run = () => new A().getY()
  `)
  is(run(), 21)
})

test('class expression', () => {
  if (onWasi()) return  // wasi: run-reserved / void command entry
  const { run } = compile(`
    let Make = class { constructor(n){ this.n = n } twice(){ return this.n * 2 } }
    export let run = () => new Make(8).twice()
  `)
  is(run(), 16)
})

test('export class — factory exported, methods exercised inside jz', () => {
  if (onWasi()) return  // wasi: run-reserved / void command entry
  const { run } = compile(`
    export class Adder { constructor(b){ this.b = b } plus(x){ return x + this.b } }
    export let run = () => { let a = new Adder(10); return a.plus(5) }
  `)
  is(run(), 15)
})

test('two instances are independent', () => {
  if (onWasi()) return  // wasi: run-reserved / void command entry
  const { run } = compile(`
    class Cell { v = 0; set(x){ this.v = x } get(){ return this.v } }
    export let run = () => { let a = new Cell(); let b = new Cell(); a.set(3); b.set(9); return a.get() * 10 + b.get() }
  `)
  is(run(), 39)
})

test('polymorphic method dispatch over a mixed array', () => {
  if (onWasi()) return  // wasi: run-reserved / void command entry
  const { run } = compile(`
    class Sq { constructor(s){ this.s = s } area(){ return this.s * this.s } }
    class Rect { constructor(w,h){ this.w = w; this.h = h } area(){ return this.w * this.h } }
    export let run = () => { let shapes = [new Sq(3), new Rect(2,5)]; return shapes[0].area() + shapes[1].area() }
  `)
  is(run(), 19)
})

test('private #field', () => {
  if (onWasi()) return  // wasi: run-reserved / void command entry
  const { run } = compile(`
    class Secret { #v = 99; reveal() { return this.#v } bump() { this.#v = this.#v + 1; return this.#v } }
    export let run = () => { let s = new Secret(); return s.reveal() * 1000 + s.bump() }
  `)
  is(run(), 99100)
})

test('new without parentheses', () => {
  if (onWasi()) return  // wasi: run-reserved / void command entry
  const { run } = compile(`
    class Zero { v = 0; val(){ return this.v } }
    export let run = () => (new Zero).val()
  `)
  is(run(), 0)
})

test('this inside a method-nested arrow refers to the instance', () => {
  if (onWasi()) return  // wasi: run-reserved / void command entry
  const { run } = compile(`
    class Summer { base = 100; sumWith(xs) { return xs.reduce((acc, x) => acc + x + this.base, 0) } }
    export let run = () => new Summer().sumWith([1, 2, 3])
  `)
  is(run(), 306)   // (1+100) + (2+100) + (3+100)
})

// A method whose name collides with a Map/Set method (`get`/`set`/`has`/`add`/
// `delete`), called directly on a `new`/call expression: the receiver is an
// untyped call result, so the collection emitter must not be picked for a
// zero-arg call (it would `emit()` a missing key and crash codegen).
test('collection-named method on a direct `new` chain', () => {
  if (onWasi()) return  // wasi: run-reserved / void command entry
  const { run } = compile(`
    class C { constructor(v){ this.v = v } get(){ return this.v + 1 } has(){ return this.v } }
    export let run = () => new C(10).get() * 100 + new C(7).has()
  `)
  is(run(), 1107)   // (10+1)*100 + 7
})

test('class static field and method', () => {
  if (onWasi()) return  // wasi: run-reserved / void command entry
  const { run } = compile(`
    class Counter {
      static start = 10
      static make() { return new Counter(Counter.start) }
      constructor(n) { this.n = n }
      value() { return this.n }
    }
    export let run = () => Counter.make().value()
  `)
  is(run(), 10)
})

test('class constant computed instance field lowers to fixed key', () => {
  if (onWasi()) return  // wasi: run-reserved / void command entry
  const { run } = compile(`
    class Box {
      ["value"] = 41
      inc() { this.value = this.value + 1; return this.value }
    }
    export let run = () => new Box().inc()
  `)
  is(run(), 42)
})

test('class constant computed instance method lowers to fixed key', () => {
  if (onWasi()) return  // wasi: run-reserved / void command entry
  const { run } = compile(`
    class Box {
      ["value"]() { return 42 }
    }
    export let run = () => new Box().value()
  `)
  is(run(), 42)
})

test('class constant computed static field lowers to fixed key', () => {
  if (onWasi()) return  // wasi: run-reserved / void command entry
  const { run } = compile(`
    class Counter {
      static ["start"] = 10
      static next() { return Counter.start + 1 }
    }
    export let run = () => Counter.next()
  `)
  is(run(), 11)
})

test('class constant computed static method lowers to fixed key', () => {
  if (onWasi()) return  // wasi: run-reserved / void command entry
  const { run } = compile(`
    class Counter {
      static ["next"]() { return 12 }
    }
    export let run = () => Counter.next()
  `)
  is(run(), 12)
})

test('class static method uses this as class binding', () => {
  if (onWasi()) return  // wasi: run-reserved / void command entry
  const { run } = compile(`
    class Counter {
      static start = 10
      static next() { return this.start + 1 }
    }
    export let run = () => Counter.next()
  `)
  is(run(), 11)
})

// A class whose `constructor` is read is a value (the binder hands it out), so
// its statics keep their table; a call `C.m(…)` is still the call of the
// static's function, seen as one by the inliner and the parameter census
// (plan/scope.js flattenFuncNamespaces): three's `Quaternion.slerpFlat` in a
// loop, spliced there with its offsets as integers.
test('class static method of a class handed out as a value is a direct call before emission', () => {
  const src = `
    class Q {
      constructor(x = 0, w = 1) { this.x = x; this.w = w }
      clone() { return new this.constructor(this.x, this.w) }
      static mix(dst, d, a, o, t) { dst[d] = a[o] * (1 - t) + a[o + 1] * t }
    }
    export let go = () => {
      const n = 64, a = new Float64Array(n * 2), dst = new Float64Array(n)
      for (let i = 0; i < a.length; i++) a[i] = i * 0.5
      for (let i = 0; i < n; i++) Q.mix(dst, i, a, i * 2, 0.25)
      let s = 0
      for (let i = 0; i < n; i++) s += dst[i]
      const held = new Q(4).clone().constructor.mix
      held(dst, 0, a, 6, 0.5)
      return s + new Q(3).clone().x + dst[0]
    }`
  for (const optimize of levels(1, 2, 'speed')) is(jz(src, { optimize }).exports.go(), oracle(src).go(), `O${optimize}`)
  if (onKernel()) return
  ok(!/call \$Q\$mix\b/.test(compileWat(src, { wat: true, optimize: 'speed' })), 'the static is spliced at its site')
})

// A static, or any function's property, stored again beyond its definition
// (inside a function, before its class, through an alias or a parameter,
// under a computed key, by a pattern or a loop head, by Object.assign) holds
// what was stored last where it is called: the summary's census of a
// function's own properties is the one witness the namespace flattening, the
// program index and the emitter read before calling the lifted function.
test('class statics and function properties stored anywhere are called as stored', () => {
  // a fresh module each time: the programs store into their classes
  const agreesAt = (src) => {
    for (const optimize of levels(0, 2, 'speed')) {
      const want = oracle(src), got = jz(src, { optimize }).exports
      for (const name of Object.keys(want)) if (!/^class\b/.test(String(want[name]))) is(got[name](), want[name](), `${name} O${optimize}`)
    }
  }
  agreesAt(`class C { static m() { return 1 } }
    const g = () => { C.m = () => 2 }
    export let inFunction = () => { const a = C.m(); g(); return a * 10 + C.m() }`)
  agreesAt(`class C { static m() { return 1 } }
    const g = () => { C.m = () => 2 }
    g()
    export let calledAtTop = () => C.m()`)
  agreesAt(`class C { static m() { return 1 } }
    export let inBody = () => { const a = C.m(); C.m = () => 2; return a * 10 + C.m() }`)
  agreesAt(`class C { static m() { return 1 } }
    export let inClosure = () => { const s = () => { C.m = (x) => x * 3 }; const a = C.m(); s(); return a + C.m(5) }`)
  agreesAt(`const s = () => { C.m = () => 2 }
    class C { static m() { return 1 } }
    export let before = () => { const a = C.m(); s(); return a * 10 + C.m() }`)
  agreesAt(`class C { static m() { return 1 } }
    export let alias = () => { const a = C.m(); const K = C; K.m = () => 2; return a * 10 + C.m() }`)
  agreesAt(`class C { static m() { return 1 } }
    const w = (o) => { o.m = () => 2 }
    export let param = () => { const a = C.m(); w(C); return a * 10 + C.m() }`)
  agreesAt(`class C { static m() { return 1 } }
    export let computed = () => { const a = C.m(); C['m'] = () => 2; const b = C.m(), k = 'm', K = C; K[k] = () => 3; return a * 100 + b * 10 + C.m() }`)
  agreesAt(`class C { static m() { return 1 } }
    const set = (o, k, v) => { o[k] = v }, ks = ['x', 'm']
    export let dynamicKey = () => { const a = C.m(); set(C, 'm', () => 2); const b = C.m(); for (const k of ks) C[k] = () => 3; return a * 100 + b * 10 + C.m() }`)
  agreesAt(`function g() {} g.p = () => 1
    const del = (o, k) => { delete o[k] }
    export let deleted = () => { const a = g.p(); del(g, 'p'); try { return a + g.p() } catch (e) { return [a, e instanceof TypeError, typeof g.p] } }`)
  agreesAt(`class C { static m() { return 1 } }
    export let pattern = () => { const a = C.m(); ({ q: C.m } = { q: () => 2 }); const b = C.m(); [C.m] = [() => 3]; return a * 100 + b * 10 + C.m() }`)
  agreesAt(`class C { static m() { return 1 } }
    export let loopHead = () => { const a = C.m(); for (C.m of [() => 2]); return a * 10 + C.m() }`)
  agreesAt(`class C { static m() { return 1 } }
    export let assigned = () => { const a = C.m(); Object.assign(C, { m: () => 2 }); return a * 10 + C.m() }`)
  agreesAt(`class C { static m() { return 1 } }
    const s = () => { C.m = 5 }
    export let number = () => { s(); return C.m }`)
  agreesAt(`class C { static m() { return 1 } }
    const s = () => { C.m = () => 2 }
    export let held = () => { s(); const h = C.m; return h() }`)
  agreesAt(`class C { static k = 3; static m() { return this.k } static n() { return this.m() } }
    const s = () => { C.m = () => 7 }
    export let viaThis = () => { const a = C.n(); s(); return a * 10 + C.n() }`)
  agreesAt(`class C { static m() { return 1 } g() { return this.constructor.m() } }
    const s = () => { C.m = () => 2 }
    export let viaConstructor = () => { const c = new C(), a = c.g(); s(); return a * 10 + c.g() }`)
  agreesAt(`export class C { static m() { return 1 } }
    const s = () => { C.m = () => 2 }
    export let exported = () => { const a = C.m(); s(); return a * 10 + C.m() }`)
  agreesAt(`class C { static m = () => 1 }
    const s = () => { C.m = () => 2 }
    export let field = () => { const a = C.m(); s(); return a * 10 + C.m() }`)
  agreesAt(`function g() {} g.p = () => 1
    const s = () => { g.p = () => 2 }
    export let fnProp = () => { const a = g.p(); s(); return a * 10 + g.p() }`)
  agreesAt(`function g() {}
    const s = () => { g.p = () => 2 }
    g.p = () => 1
    export let fnPropBefore = () => { const a = g.p(); s(); return a * 10 + g.p() }`)
  agreesAt(`function b() { return 2 } function g() {} g.p = () => 1
    export let fnPropNamed = () => { const a = g.p(); g.p = b; return a * 10 + g.p() }`)
  agreesAt(`function g() {} g.p = () => 1
    const s = () => { g.p ||= () => 2; g.p &&= () => 3 }
    export let fnPropLogical = () => { s(); return g.p() }`)
  agreesAt(`function g() {} g.p = (x) => x
    export let fnPropLoop = () => { let t = 0; for (let i = 0; i < 3; i++) { t += g.p(i); g.p = (x) => x * 10 } return t }`)
  agreesAt(`function g() {} g.p = (x) => x * 2
    const s = () => { g.p = null }
    export let optional = () => { const a = g.p?.(21); s(); return [a, g.p?.(21)] }`)
})

test('named class expression static method sees inner name', () => {
  if (onWasi()) return  // wasi: run-reserved / void command entry
  const { run } = compile(`
    let Counter = class _Counter {
      static start = 10
      static next() { return _Counter.start + 2 }
    }
    export let run = () => Counter.next()
  `)
  is(run(), 12)
})

test('class extends: constructor super and inherited method', () => {
  if (onWasi()) return  // wasi: run-reserved / void command entry
  const { run } = compile(`
    class Base {
      constructor(x) { this.x = x }
      value() { return this.x }
    }
    class Derived extends Base {
      constructor(x) { super(x); this.y = 5 }
      sum() { return this.value() + this.y }
    }
    export let run = () => new Derived(7).sum()
  `)
  is(run(), 12)
})

test('class extends: default constructor forwards args', () => {
  if (onWasi()) return  // wasi: run-reserved / void command entry
  const { run } = compile(`
    class Base {
      constructor(x) { this.x = x }
      value() { return this.x }
    }
    class Derived extends Base {
      twice() { return this.value() * 2 }
    }
    export let run = () => new Derived(9).twice()
  `)
  is(run(), 18)
})

test('class extends: inherited helper used by derived method', () => {
  if (onWasi()) return  // wasi: run-reserved / void command entry
  const { run } = compile(`
    class Adapter {
      extract(item) { return item.qty + 1 }
    }
    class ProductAdapter extends Adapter {
      total(item) { return this.extract(item) * 10 }
    }
    export let run = () => new ProductAdapter().total({qty: 4})
  `)
  is(run(), 50)
})

test('class extends: expression heritage member is evaluated once', () => {
  if (onWasi()) return  // wasi: run-reserved / void command entry
  const { run } = compile(`
    class Base {
      constructor(x) { this.x = x }
      value() { return this.x + 1 }
    }
    let ns = { Base }
    class Derived extends ns.Base {
      value() { return super.value() * 2 }
    }
    export let run = () => new Derived(5).value()
  `)
  is(run(), 12)
})

test('class extends: call-expression heritage is evaluated once', () => {
  if (onWasi()) return  // wasi: run-reserved / void command entry
  const { run } = compile(`
    class Base {
      constructor(x) { this.x = x }
      value() { return this.x + 1 }
    }
    let picks = 0
    let pick = () => { picks++; return Base }
    class Derived extends pick() {
      value() { return super.value() + picks }
    }
    export let run = () => new Derived(5).value() * 10 + picks
  `)
  is(run(), 71)
})

test('class extends: super.method call dispatches to base implementation', () => {
  if (onWasi()) return  // wasi: run-reserved / void command entry
  const { run } = compile(`
    class Base {
      constructor(x) { this.x = x }
      value() { return this.x + 1 }
    }
    class Derived extends Base {
      value() { return super.value() * 2 }
    }
    export let run = () => new Derived(5).value()
  `)
  is(run(), 12)
})

test('class extends: super.method call from constructor', () => {
  if (onWasi()) return  // wasi: run-reserved / void command entry
  const { run } = compile(`
    class Base {
      constructor(x) { this.x = x }
      value() { return this.x + 1 }
    }
    class Derived extends Base {
      constructor(x) { super(x); this.y = super.value() * 3 }
      value() { return this.y }
    }
    export let run = () => new Derived(4).value()
  `)
  is(run(), 15)
})

test('class extends: super["method"] call dispatches to base implementation', () => {
  if (onWasi()) return  // wasi: run-reserved / void command entry
  const { run } = compile(`
    class Base {
      constructor(x) { this.x = x }
      value() { return this.x + 1 }
    }
    class Derived extends Base {
      value() { return super["value"]() * 4 }
    }
    export let run = () => new Derived(2).value()
  `)
  is(run(), 12)
})

test('class: `super` read as a value, and under a key the run knows', () => {
  if (onWasi()) return
  for (const src of [
    `class B { x() { return 1 } } class A extends B { x() { return 2 } y() { return super.x } } export let run = () => { const a = new A(); return a.y().call(a) * 10 + a.x() }`,
    `class B { x() { return 1 } } class A extends B { x() { return 2 } y(k) { return super[k]() } } export let run = () => new A().y('x')`,
    `class B { get v() { return this.n + 1 } } class A extends B { constructor() { super(); this.n = 4 } get v() { return super.v * 2 } } export let run = () => new A().v`,
  ]) is(jz(src).exports.run(), oracle(src).run(), src)
})
// Accessors lower to the `x__get`/`x__set` slots; a read or write of the
// name dispatches through them on OBJECT/unknown receivers (a known schema
// statically, an unknown receiver by a runtime probe with the plain access as
// the fallback), and every other receiver kind keeps its own lowering.
test('class accessors: getter and setter on a known instance', () => {
  if (onWasi()) return
  const { run } = compile(`
    class Param {
      #v = 1
      #writes = 0
      get value() { return this.#v * 10 }
      set value(v) { this.#writes++; this.#v = v }
      get writes() { return this.#writes }
    }
    export let run = () => {
      const p = new Param()
      p.value = 4
      p.value += 1
      return p.value * 100 + p.writes
    }
  `)
  is(run(), 41002)   // set 4, read 40 + 1 → set 41, read 410; two writes
})

test('class accessors: unknown receiver probes, a plain object reads its field', () => {
  if (onWasi()) return
  const { run } = compile(`
    class Ctx {
      #len = 7
      get length() { return this.#len }
      set length(n) { this.#len = n * 2 }
    }
    const lengthOf = (o) => o.length
    const setLength = (o, n) => { o.length = n; return o }
    export let run = () => {
      const c = new Ctx()
      const arr = [1, 2, 3]
      const plain = { length: 5 }
      setLength(c, 3)
      return lengthOf(c) * 100 + lengthOf(plain) * 10 + lengthOf(arr) + arr.length * 1000 + 'abcd'.length * 10000
    }
  `)
  is(run(), 43653)
})

test('object-literal accessors and a static accessor pair', () => {
  if (onWasi()) return
  const { run } = compile(`
    const o = { base: 2, get twice() { return this.base * 2 }, set twice(v) { this.base = v / 2 } }
    class K {
      tag = 1
      static get unit() { return 3 }
    }
    export let run = () => { o.twice = 10; return o.twice * 100 + K.unit }
  `)
  is(run(), 1003)
})

test('accessor: a derived class inherits the base getter', () => {
  if (onWasi()) return
  const { run } = compile(`
    class B { #n = 2; get n() { return this.#n + 1 } }
    class D extends B { m() { return this.n * 5 } }
    export let run = () => new D().m()
  `)
  is(run(), 15)
})
test('class accessors: a getter or setter under a computed name', () => {
  if (onWasi()) return
  for (const src of [
    `let key = "x"; class A { get [key]() { return 1 } get [key + 'y']() { return 2 } } export let run = () => new A().x + new A().xy * 10`,
    `let key = "x"; export let run = () => { let s = 0; const o = { set [key](v) { s = v } }; o.x = 5; o[key] += 2; return String(s) }`,
  ]) is(jz(src).exports.run(), oracle(src).run(), src)
})

// Computed class member names from module-scope const bindings: jzify's entry
// prepass collects `const K = 'str'`, class lowering folds `[K]` (const
// guarantees no reassignment).
test('class: computed member names fold from module consts', () => {
  const j = (code) => jz(code).exports.f()
  is(j(`const K = "m"; class A { [K]() { return 5 } } export let f = () => new A().m()`), 5)
  is(j(`const F = "x"; class A { [F] = 7 } export let f = () => new A().x`), 7)
  is(j(`const K = "g"; class A { [K]() { return 1 } m() { return this["g"]() + 1 } } export let f = () => new A().m()`), 2)
})

// Pseudo-classical fold: `function P(){this.x=…}` + `P.prototype.m = function`
// siblings fold into the class lowering — the biggest `this` blocker in
// pre-class npm code. Function-valued methods only (an arrow RHS keeps lexical
// `this` — folding would rebind it, so it stays out and errors as before);
// ctor reassignment / whole-`prototype={…}` replacement fail closed.
test('class: pseudo-classical constructor + prototype methods fold', () => {
  const j = (code) => jz(code).exports.f()
  is(j(`function Point(x, y) { this.x = x; this.y = y }
Point.prototype.dist = function () { return Math.sqrt(this.x * this.x + this.y * this.y) }
export let f = () => new Point(3, 4).dist()`), 5)
  is(j(`function V(x) { this.x = x }
V.prototype.get = function () { return this.x }
V.prototype.scaled = function (k) { return new V(this.x * k) }
export let f = () => new V(5).scaled(3).get()`), 15)
  is(j(`function add(a, b) { return a + b } export let f = () => add(2, 3)`), 5)  // plain fns untouched
  is(j(`Q.prototype.get = function () { return this.x }
function Q(x) { this.x = x }
export let f = () => new Q(6).get()`), 6)  // methods BEFORE the ctor (decls hoist) still fold
  is(j(`function P() { this.x = 1 }
P.prototype.m = () => 5
export let f = () => new P().m() + new P().x`), 6, 'an arrow on a prototype')
})

// Object.assign(P.prototype, { m: function () {…}, … }) — the batch idiom joins
// the pseudo-classical fold; any non-function prop value fails the whole
// statement closed (arrow = lexical this, data prop = prototype state).
test('class: Object.assign(prototype) batch folds', () => {
  const j = (code) => jz(code).exports.f()
  is(j(`function V(x) { this.x = x }
Object.assign(V.prototype, { get: function () { return this.x }, dbl: function () { return this.x * 2 } })
export let f = () => new V(7).dbl() + new V(1).get()`), 15)
  is(j(`function P() { this.x = 1 }
Object.assign(P.prototype, { m: function () { return this.x }, k: 5 })
export let f = () => new P().m() + new P().k`), 6, 'a method and a value')
})

// Static class members: fields + methods (this → the class) were already
// lowered as post-decl closure props; static BLOCKS now run in class-init
// order with the same this-binding.
test('class: static fields, methods, and blocks', () => {
  const j = (code) => jz(code).exports.f()
  is(j(`class A { static x = 41; static m(k) { return A.x + k } } export let f = () => A.m(1)`), 42)
  is(j(`class C { static base = 10; static mk(v) { return this.base + v } } export let f = () => C.mk(5)`), 15)
  is(j(`class E { static a = 1; static { E.b = E.a + 10 } static c = 100 } export let f = () => E.b + E.c`), 111)
})

// A receiver of no class calls the member it holds with every argument the
// call writes out: the dispatcher of a class member took only as many as the
// class's method declares, so a host object's `digest('SHA-1', data)` beside a
// class's `digest(t)` reached the host with one argument.
test('class dispatch passes a non-class receiver every argument the call writes out', () => {
  const src = `class E { m(t) { return [t] } }
    export const mk = () => new E()
    export const call = (o) => o.m(1, 2, 3)
    export const own = () => mk().m(5, 6)`
  for (const optimize of levels(0, 2, 'size')) {
    const e = jz(src, { optimize }).exports
    if (!onWasi()) is(e.call({ m: (...a) => a }), [1, 2, 3], `O${optimize} a host object's method takes them all`)
    is(e.own(), [5], `O${optimize} the class's method takes what it declares`)
  }
})

test('class struct: an instance holds its fields alone; a method is a function of the receiver', () => {
  const src = `export class P { constructor(x, y) { this.x = x; this.y = y } len() { return this.x * this.x + this.y * this.y } }
    export const f = (n) => { let s = 0; for (let i = 0; i < n; i++) { const p = new P(i, 2); s += p.len() } return s }`
  const { f, P } = jz(src).exports
  is(f(4), 30)
  is(jz(src + `\nexport const keys = () => Object.keys(new P(1, 2)).join()`).exports.keys(), 'x,y', 'no method slots')
  if (!onWasi()) is(JSON.stringify(new P(3, 4)), '{"x":3,"y":4}', 'the host sees the fields alone')
  // level 2: below it the member's dispatcher, dead here, is not shaken
  if (OPT_LEVEL === 2) {
    const inside = src.replace('export class', 'class')
    ok(!/__dyn_get|__hash|__str_concat|__closure/.test(compileWat(src, { wat: true })), 'a direct call: no dynamic read, no closure, no string path')
    ok(compileWat(inside).length < 1200, `the struct's size class (${compileWat(inside).length} B)`)
    // exported, the class takes the host's view of its member: one export of the method
    ok(compileWat(src).length < 1300, `the exported struct's size class (${compileWat(src).length} B)`)
  }
})

test('class struct: two classes of one shape dispatch on the schema id through an unknown receiver', () => {
  const { f, plain } = compile(`
    class Cat { constructor(n) { this.name = n } speak() { return this.name + ' meows' } }
    class Dog { constructor(n) { this.name = n } speak() { return this.name + ' barks' } }
    const pick = (i) => i ? new Dog('rex') : new Cat('tom')
    export const f = (i) => pick(i).speak()
    export const plain = () => ({ name: 'x', speak: () => 'plain' }).speak()`)
  is(f(0), 'tom meows'); is(f(1), 'rex barks')
  is(plain(), 'plain', 'a plain object with a closure property keeps its own dispatch')
})

test('class struct: a method read as a value is bound to its receiver; an own property shadows the method', () => {
  const j = (code) => jz(code).exports.f()
  is(j(`class P { constructor(x) { this.x = x } dbl() { return this.x * 2 } }
    export const f = () => { const p = new P(4); const f = p.dbl; return f() + [1].map(p.dbl)[0] }`), 16)
  is(j(`class P { constructor(x) { this.x = x } dbl() { return this.x * 2 } }
    export const f = () => { const p = new P(4); p.dbl = () => 1; return p.dbl() + new P(5).dbl() }`), 11)
})

// A member name some instance owns (`poke` stores it): a receiver of known
// layouts none of which holds the name keeps any such own property in its
// properties word, so one whose word is zero calls the class's method without
// the property lookup, and the instance that owns one still calls its own.
test('class struct: an instance with no own properties skips the shadowing lookup', () => {
  const src = `class Param { constructor(v) { this.v = v } tick() { return this.v } }
    class Node { constructor(v) { this.p = new Param(v) } run() { return this.p.tick() } }
    const poke = (x) => { x.tick = () => -1 }
    export const f = (k) => {
      const a = new Node(2), b = new Node(3)
      let s = 0
      for (let i = 0; i < 4; i++) { if (i === k) poke(b.p); s += a.run() * 10 + b.run() }
      return s
    }`
  for (const optimize of levels(0, 2, 3, 'size')) {
    const { f } = jz(src, { optimize }).exports
    for (const k of [-1, 0, 2, 5]) is(f(k), [92, 76, 84, 92][[-1, 0, 2, 5].indexOf(k)], `O${optimize}: poked at ${k}`)
  }
  if (onWasi() || onKernel()) return  // a host-only profiling option
  const inst = instantiate(new WebAssembly.Module(compileWat(src, { optimize: 2, helperCounters: true })), {})
  is(inst.exports.f(-1), 92)
  is((inst.instance?.exports ?? inst.exports).__hc_dyn_get_expr.value, 0n, 'no instance owns the name: no lookup')
})

// A receiver of several classes, one overriding the member, calls through the
// member's dispatcher, which asks each class's instance for an own property of
// the name by the class's layout: a field the class assigns under it (a node's
// `dispose` storing `this.tick`) read in place, and a name outside the layout
// nowhere on an instance whose properties word is zero.
test('class struct: a dispatcher reads a shadowing own property by the class layout', () => {
  const src = `class Node { constructor(v) { this.v = v } tick() { return this.v } dispose() { this.tick = () => -1 } }
    class Gain extends Node { tick() { return this.v * 2 } }
    class Osc extends Node { }
    class Param { constructor(v) { this.w = v } tick() { return this.w + 100 } }
    const poke = (x) => { x.tick = () => 55 }
    export const f = (k) => {
      const all = [new Node(1), new Gain(2), new Osc(3), new Param(4), { tick: () => 7 }]
      let s = 0
      for (let r = 0; r < 3; r++) {
        if (r === 1 && k >= 0) { if (k < 3) all[k].dispose(); else poke(all[k]) }
        for (const o of all) s = (s * 3 + o.tick()) | 0
      }
      return s
    }`
  const want = oracle(src).f
  for (const optimize of levels(0, 2, 3, 'size')) {
    const { f } = jz(src, { optimize }).exports
    for (const k of [-1, 0, 1, 2, 3, 4]) is(f(k), want(k), `O${optimize}: own property at ${k}`)
  }
  if (onWasi() || onKernel()) return  // a host-only profiling option
  const inst = instantiate(new WebAssembly.Module(compileWat(src.replace("{ tick: () => 7 }", "new Osc(7)"), { optimize: 2, helperCounters: true })), {})
  const ex = inst.instance?.exports ?? inst.exports
  is(inst.exports.f(-1), oracle(src.replace("{ tick: () => 7 }", "new Osc(7)")).f(-1))
  is(ex.__hc_dyn_get_expr?.value ?? 0n, 0n, 'class instances answer by their layouts: no lookup')
})

test('class struct: nullable method values retain binding and reject missing receivers', () => {
  const src = `class P { constructor(x) { this.x = x } dbl() { return this.x * 2 } }
    export function f(i) {
      const rows = [new P(4)], p = rows[i];
      try { const method = p.dbl; return method(); } catch (e) { return e.name; }
    }`
  for (const optimize of ownedLevels(0, 2, 3, 'size')) {
    const { f } = jz(src, { optimize }).exports
    for (const i of [0, 0, 1, -1, 0]) is(f(i), i === 0 ? 8 : 'TypeError', `O${optimize}: row ${i}`)
  }
})

// A method wider than the closure's inline lanes (three.js's 16-argument
// Matrix4.set) still has a bound value: it takes its arguments as a rest.
test('class struct: a method wider than the closure lanes keeps a bound value', () => {
  const src = `class M { constructor() { this.e = [] }
      set(a, b, c, d, e, f, g, h, i, j) { const t = this.e; t[0] = a; t[7] = h; t[8] = i; t[9] = j; return this } }
    class V { constructor() { this.x = 0 } set(x) { this.x = x; return this } }
    export const f = (k) => { const o = k ? new M() : new V(), s = o.set
      return k ? s(1, 2, 3, 4, 5, 6, 7, 8).e[7] + (s(1).e[9] === undefined ? 100 : 0) : s(5).x }
    export const g = () => new M().set(1, 2, 3, 4, 5, 6, 7, 8, 9, 10).e[9]`
  for (const optimize of ownedLevels(0, 2, 3, 'size')) {
    const { f, g } = jz(src, { optimize }).exports
    for (const k of [1, 1, 0, 1]) is(f(k), k ? 108 : 5, `O${optimize}: value ${k}`)
    is(g(), 10, `O${optimize}: direct call`)
  }
})

test('class struct: accessors on a known receiver, an unknown receiver, a plain object', () => {
  const { f, unknown } = compile(`
    class T { #c = 0; constructor(v) { this.v = v } get twice() { return this.v * 2 } set twice(x) { this.v = x / 2 } }
    export const f = () => { const t = new T(3); t.twice = 10; return t.twice * 100 + t.v }
    const any = (o) => o.twice
    export const unknown = (i) => any(i ? new T(4) : { twice: 7 })`)
  is(f(), 1005); is(unknown(1), 8); is(unknown(0), 7)
  // The instance's literal inlines into the caller; an accessor accessed as a value, in a
  // branch, or compound-assigned is the class's function still (analyze-scans.js: a member's
  // name is no slot), where the setter's store folded away once (`t.v` read 3 for 5).
  const { asValue, compound, branch, maybe } = compile(`
    class T { constructor(v) { this.v = v } get twice() { return this.v * 2 } set twice(x) { this.v = x / 2 } }
    export const asValue = () => { const t = new T(3); const r = (t.twice = 10); return r * 100 + t.v }
    export const compound = () => { const t = new T(3); t.twice += 4; return t.twice * 100 + t.v }
    export const branch = (c) => { const t = new T(3); if (c) t.twice = 10; return t.twice * 100 + t.v }
    export const maybe = (c) => { const t = c ? new T(3) : null; return t ? t.twice : -1 }`)
  is(asValue(), 1005, 'the assignment\'s value is the value assigned'); is(compound(), 1005); is(branch(1), 1005); is(branch(0), 603); is(maybe(1), 6); is(maybe(0), -1)
})

test('class struct: a derived class shares the base fields and functions; super; instanceof', () => {
  const { f } = compile(`
    class B { constructor(x) { this.x = x } value() { return this.x + 1 } describe() { return 'b' + this.value() } }
    class D extends B { constructor(x, y) { super(x); this.y = y } value() { return super.value() * 2 + this.y } }
    class E extends D {}
    export const f = () => { const d = new D(5, 1), e = new E(1, 1)
      return d.describe() + ',' + e.describe() + ',' + (d instanceof B) + (d instanceof D) + (new B(1) instanceof D) + (e instanceof B) + (({}) instanceof B) }`)
  is(f(), 'b13,b5,truetruefalsetruefalse')
})

test('class struct: an imported class keeps its identity across modules', () => {
  const modules = { './p.js': `export class P { constructor(x) { this.x = x } dbl() { return this.x * 2 } get sq() { return this.x * this.x } }
    export const mk = (x) => new P(x)` }
  const { f } = jz(`import { P, mk } from './p.js'
    export const f = () => { const p = new P(3); const q = mk(4); return p.dbl() + q.sq }`, { modules }).exports
  is(f(), 22)
})

test('class static async methods, private ones too', async () => {
  if (onWasi()) return  // wasi: run-reserved / void command entry
  const { m, q, s } = compile(`
    class A {
      static k = 3
      static async m() { return this.k * 2 }
      static async #p() { return 4 }
      static async q() { return await A.#p() + 1 }
      async #r() { return 5 }
      s() { return this.#r() }
    }
    export let m = () => A.m()
    export let q = () => A.q()
    export let s = () => new A().s()
  `)
  is(await m(), 6)
  is(await q(), 5)
  is(await s(), 5)
})

test('class derived constructor with a bare super()', () => {
  if (onWasi()) return  // wasi: run-reserved / void command entry
  const { run } = compile(`
    class N { constructor() { this.w = 0 } }
    class W extends N { constructor() { super(); this.w = 1 } }
    class V extends N { }
    export let run = () => new W().w * 10 + new V().w
  `)
  is(run(), 10)
})

test('class optional method call on a known receiver', () => {
  if (onWasi()) return  // wasi: run-reserved / void command entry
  const { run } = compile(`
    class N { constructor() { this.w = 0 } }
    class W extends N { constructor() { super(); this.w = 1 } _wake() { this.w = 2 } }
    class P { constructor(node) { this.node = node } c() { this.node._wake?.(); return this.node.w } }
    export let run = () => new P(new N()).c() * 10 + new P(new W()).c()
  `)
  is(run(), 2, 'absent: undefined, present: the bound method runs')
})

// A class function returning BOOL yields the raw 0/1 to readers whose own type
// proves the call BOOL (a receiver of one named class); every other reader of
// the same value (a dispatcher's caller, an optional chain joining the
// undefined arm, a stored element) expects the true/false atom. Reference:
// ECMA-262 13.3.9.1 OptionalChain (a nullish base short-circuits to undefined),
// 13.5.3 typeof (a Boolean value reads "boolean").
test('class method boolean result keeps its atom through a dispatcher and an optional chain', () => {
  const { known, unknown, optional } = compile(`
    class C { ok() { return true } }
    class D { ok() { return false } }
    let o = null
    export let known = () => { const before = o?.ok() === true; o = new C(); const v = o?.ok(); return [before, v === true, typeof v, [o?.ok()][0]] }
    let pick = k => k === 0 ? new C() : k === 1 ? new D() : k === 2 ? { ok() { return 1 } } : null
    export let unknown = k => { const x = pick(k); return [typeof x.ok(), x.ok() === true] }
    export let optional = k => { const x = pick(k); return [typeof x?.ok(), x?.ok() === true] }
  `)
  is(known(), [false, true, 'boolean', true])
  is(unknown(0), ['boolean', true])
  is(unknown(1), ['boolean', false])
  is(unknown(2), ['number', false], 'an object literal method is not a class arm')
  is(optional(0), ['boolean', true])
  is(optional(1), ['boolean', false])
  is(optional(3), ['undefined', false], 'a nullish receiver short-circuits to undefined')
})

// `static get v() {}` / `static set v(x) {}` on one line parsed as a static
// field named `get` followed by a method (the multi-line form too, silently),
// and the one-line form failed with "Unclosed {". The parser now reads the
// accessor after `static` (subscript feature/class.js), and the class lowering
// takes the accessor onto the constructor. Reference: ECMA-262 15.7.1
// ClassElement: `static MethodDefinition`, with MethodDefinition covering
// `get`/`set` accessors.
test('class static accessors, one line or many', () => {
  const { one, many, both, viaThis } = compile(`
    class A { static get v() { return 7 } }
    class B {
      static get v() { return 8 }
    }
    class C { static w = 0; static set v(x) { C.w = x * 2 } static get v() { return C.w } static getter() { return 1 } }
    class D { static n = 4; static get twice() { return this.n * 2 } }
    export let one = () => A.v
    export let many = () => B.v
    export let both = () => { C.v = 3; return C.v + C.getter() }
    export let viaThis = () => D.twice
  `)
  is(one(), 7); is(many(), 8); is(both(), 7); is(viaThis(), 8)
})

// Every store to a static accessor calls its setter with the value it
// assigns, which the store yields: a compound or logical one reads through
// the getter first, an increment yields the old number postfix and the new
// prefix, and one with no setter throws a TypeError, as in strict code.
test('class static accessors under every store', () => {
  const src = `class C { static w = 1; static get v() { return C.w } static set v(x) { C.w = x * 10; return 99 } }
    class G { static get v() { return 7 } }
    class S { static w = 0; static set v(x) { S.w = x } }
    export let value = () => { C.w = 1; const r = (C.v = 5); let y; y = C.v = 2; return [r, y, C.w] }
    export let compound = () => { C.w = 1; const r = (C.v += 2); C.v *= 3; C.v -= 1; C.v **= 1; C.v %= 7; C.v <<= 1; C.v |= 1; return [r, C.w] }
    export let logical = () => { C.w = 0; C.v ||= 4; const a = C.w; C.v &&= 5; const b = C.w; C.w = null; C.v ??= 6; return [a, b, C.w] }
    export let steps = () => { C.w = 1; const a = C.v++, b = ++C.v, c = C.v--, d = --C.v; return [a, b, c, d, C.w] }
    export let getterOnly = () => { const log = []; try { G.v = (log.push('rhs'), 1) } catch (e) { log.push(e instanceof TypeError) } try { G.v += 1 } catch (e) { log.push(e instanceof TypeError) } return [log, G.v] }
    export let setterOnly = () => { S.v = 3; const r = S.v; S.v ??= 4; return [r, S.w] }
    export let inFunction = () => { const bump = () => { C.v += 1 }; C.w = 1; bump(); bump(); return C.w }`
  for (const optimize of levels(0, 2, 'speed')) {
    const want = oracle(src), got = jz(src, { optimize }).exports
    for (const name of Object.keys(want)) is(got[name](), want[name](), `${name} O${optimize}`)
  }
})

// Where the code stands does not say whose accessor it reads: above the class, in the class's
// own constructor, through a value that holds the class, under a literal key or past an optional
// link. (Whole: static-accessors-population.js.)
test('class static accessors: read and stored through from wherever the code stands', () => {
  const src = `const above = () => S.v, aboveStore = (x) => { S.v = x; return S.k }, inherited = () => D.v
    class S { static k = 3; static get v() { return S.k + 2 } static set v(x) { S.k = x } constructor() { this.x = S.v; S.v = 7; this.y = S.k } was() { return S.v } }
    class D extends S {}
    class T { static k = 1; static get v() { return T.k } static set v(x) { T.k = x * 2 } }
    const held = { c: S }, of = (i) => i ? S : T, put = (o, x) => { o['v'] = x; return o.v }
    export const f0 = () => { S.k = 3; return [above(), aboveStore(5), inherited(), D?.v, S?.['v'], S['v']] }
    export const f1 = () => { S.k = 3; const s = new S(); return [s.x, s.y, s.was()] }
    export const f2 = () => { S.k = 3; S['v'] = 4; const a = S.k; held.c.v = 6; held.c.v++; const b = held.c?.v; return [a, b, S.k] }
    export const f3 = (i) => { S.k = 3; T.k = 1; const o = of(i), r = o.v++; return [r, o.v, o.k, put(o, 4)] }`
  for (const optimize of levels(0, 2, 'speed', true)) {
    const want = oracle(src), got = jz(src, { optimize }).exports
    for (const name of Object.keys(want)) for (const i of [0, 1]) is(got[name](i), want[name](i), `${name}(${i}) O${optimize}`)
    const two = jz(`import { S } from './s.js'\nconst g = () => D.v\nclass D extends S {}\nexport const f = () => { D.v = 9; return g() + S.v }`, { optimize, modules: { './s.js': 'export class S { static k = 3; static get v() { return S.k + 2 } static set v(x) { S.k = x } }' } })
    is(two.exports.f(), 22, `through an imported base, O${optimize}`)
  }
})

// What a value that holds a class or a function answers under a name is the accessor its table names, a
// base's where the class defines none of the name, or else the property: a field of the derived class hides
// its base's accessor, and a handler stored under a computed key is no accessor of any other name.
test('class static accessors: of a class held by a value, beside a field of the name and a table of handlers', () => {
  const src = `class B { static k = 1; static get v() { return 5n } static set v(x) { B.k = x } static get plus() { return (x) => x + B.k } }
    class D extends B { static v = 7 }
    const of = (i) => i > 5 ? B : D
    export const read = (i) => { const o = of(i); return String(o.v) + typeof o.v + String({ q: o.v }.q) + String(o.v === 5n) }
    export const store = (i) => { B.k = 1; D.v = 7; const o = of(i); o.v = 3; return String(o.v) + ' ' + String(B.k) }
    export const called = (i) => { B.k = i; const o = of(i); return o.plus(4) + [1, 2].map((e) => o.plus(e))[1] }
    const table = (x) => x, put = (k, v) => { table[k] = v }
    put('a', (x) => 'handler'); put('b', (x) => 'other')
    table.size = 5
    export const beside = (i) => { table.size += i; return table.size * 2 + typeof table.a + table.a(1) }`
  for (const optimize of levels(0, 1, 2, 'speed', true)) {
    const want = oracle(src), got = jz(src, { optimize }).exports
    for (const name of Object.keys(want)) for (const i of [1, 9]) is(got[name](i), want[name](i), `${name}(${i}) O${optimize}`)
  }
})

// A derived class reads a static it does not declare through its base, as JS
// reads it through the class's prototype: a method, a field as the base holds
// it now, a getter and a setter, through the class's name or a value holding
// it.
test('class statics inherit through the base', () => {
  const src = `class A {
      static k = 3; static count = 0; static tag = 'a'
      static create(x) { return new this(x) }
      static describe() { return this.tag + ':' + this.k }
      static get g() { return 'g' + this.tag }
      static set s(v) { this.sv = v * 2 }
      static get ro() { return 1 }
      static bump() { A.count++; return A.count }
      static plain(x) { return x + 1 }
      static *steps() { yield this.k; yield this.k + 1 }
      static #p() { return 4 }
      static usesP() { return this.#p() }
      constructor(x) { this.x = x }
    }
    class B extends A {
      static tag = 'b'
      static describe() { return 'B(' + super.describe() + ')' }
      static get g() { return super.g + '!' }
      static plain(x) { return super.plain(x) * 10 }
      static k2 = super.k * 10
      static { this.blk = super.tag + this.tag }
    }
    class C extends B { static k = 9 }
    class D extends A { static get k() { return 42 } }
    class E extends A { static ro = 7 }
    const describe = (K) => K.describe(), make = (K, x) => K.create(x)
    export let methods = () => [B.create(5) instanceof B, B.create(5).x, C.create(6) instanceof C, B.describe(), C.describe(), D.describe(), C.plain(1), D.plain(1)]
    export let accessors = () => [B.g, C.g, D.k, A.g, [...C.steps()]]
    export let setters = () => { B.s = 4; C.s = 5; return [B.sv, C.sv, A.sv] }
    export let live = () => { A.bump(); A.bump(); const a = B.count; A.count = 10; return [a, B.count, C.count] }
    export let own = () => { B.k = 100; B.count += 5; return [A.k, B.k, C.k, A.count, B.count] }
    export let values = () => [describe(B), describe(C), make(C, 1) instanceof C, make(A, 2).x, [A, B, C].map(K => K.tag).join()]
    export let superFields = () => [B.k2, B.blk]
    export let replaced = () => { const log = []; try { B.ro = 5 } catch (e) { log.push(e instanceof TypeError) } E.ro = 8; log.push(E.ro, B.ro); return log }
    export let ownership = () => [B.hasOwnProperty('k'), Object.hasOwn(B, 'plain'), Object.hasOwn(D, 'plain'), D.hasOwnProperty('tag'), 'k' in C, 'plain' in D]
    export let privates = () => { const out = [A.usesP()]; try { out.push(C.usesP()) } catch (e) { out.push(e instanceof TypeError) } return out }`
  for (const optimize of levels(0, 2, 'speed')) {
    const want = oracle(src), got = jz(src, { optimize }).exports
    for (const name of Object.keys(want)) is(got[name](), want[name](), `${name} O${optimize}`)
  }
})

// Classes of closures (declared in a function, a class expression, a base an
// expression names) inherit their statics the same way, as does a class
// whose statics the program stores after its declaration; a base an
// expression names is `this` for the statics read through it.
test('class statics inherit in classes of closures', () => {
  const src = `class A { static k = 3; static name2 = 'A'; static plain(x) { return x + 1 } static who() { return this.name2 } static make() { return new this() } }
    class B extends A { static name2 = 'B' }
    export let nested = () => {
      class P { static k = 1; static who() { return this.k } static up() { return P.k } }
      class Q extends P { static k = 2; static both() { return super.who() * 10 + this.k } }
      return [Q.who(), Q.up(), Q.k, Q.both()]
    }
    export let fromModule = () => { class N extends A { static name2 = 'N' } return [N.who(), N.plain(5), N.make() instanceof A] }
    export let expression = () => { const X = class extends A { static name2 = 'X' }; return [X.who(), X.plain(2), X.k] }
    const pick = (f) => f ? A : B
    export let dynamic = () => { class Z extends pick(false) {} return [Z.plain(1), Z.k, Z.who()] }
    class R {}
    R.registry = new Map(); R.count = 1
    class S extends R {}
    export let storedAfter = () => { S.registry.set('a', 1); R.count++; return [R.registry.size, S.count, S.registry === R.registry] }`
  for (const optimize of levels(0, 2, 'speed')) {
    const want = oracle(src), got = jz(src, { optimize }).exports
    for (const name of Object.keys(want)) is(got[name](), want[name](), `${name} O${optimize}`)
  }
})

// Across modules, through an import under another name, and for the host: an
// exported derived class carries the statics it inherits.
test('class statics inherit across modules and to the host', () => {
  const modules = {
    './base.js': `const helper = (x) => x * 2
      export class A { static k = 1; static make() { return new this() } static twice() { return helper(this.k) } static plain(x) { return helper(x) } static get g() { return this.k + 100 } }`,
    './mid.js': `import { A as Base } from './base.js'\nexport class M extends Base { static k = 5 }`,
  }
  const src = `import { A } from './base.js'
    import { M } from './mid.js'
    class B extends M { static k = 7; static twice() { return super.twice() + 1 } }
    export let f = () => [A.twice(), M.twice(), B.twice(), M.plain(3), B.make() instanceof B, M.make() instanceof A, B.g, M.g]`
  // node: [2, 10, 15, 6, true, true, 107, 105]
  for (const optimize of levels(0, 2, 'speed')) is(jz(src, { optimize, modules }).exports.f(), [2, 10, 15, 6, true, true, 107, 105], `O${optimize}`)
  // a derived class the program never reaches keeps no link (its module still makes it)
  const unused = {
    './node.js': `class Node { constructor(c) { this.c = c; Node.check(c) } static check(c) { return c } }\nexport default Node`,
    './shaper.js': `import Node from './node.js'\nclass Shaper extends Node { #curve = null; get curve() { return this.#curve } set curve(v) { this.#curve = v } }\nexport default Shaper`,
    './gain.js': `import Node from './node.js'\nclass Gain extends Node { constructor(c) { super(c); this.g = 2 } }\nexport default Gain`,
    './ctx.js': `import Shaper from './shaper.js'\nimport Gain from './gain.js'\nexport class Ctx { shaper() { return new Shaper(this) } gain() { return new Gain(this) } }`,
  }
  for (const optimize of levels(0, 2, 'size')) is(jz(`import { Ctx } from './ctx.js'\nexport let f = () => new Ctx().gain().g`, { optimize, modules: unused }).exports.f(), 2, `unused derived O${optimize}`)
  if (onWasi()) return
  const host = `export class A { static k = 1; static m() { return this.k } static plain() { return 5 } static get g() { return this.k * 100 } }
    export class B extends A { static k = 2 }
    class C extends A { static k = 3 }
    export class D extends C {}`
  for (const optimize of levels(0, 2)) {
    const { A, B, D } = jz(host, { optimize }).exports
    is([A.m(), B.m(), B.plain(), B.k, B.g, D.m(), D.k, D.plain(), D.g], [1, 2, 5, 2, 200, 3, 3, 5, 300], `host O${optimize}`)
  }
})

// A derived class holds a static of its base that reads `this` as its own,
// made where the class is defined: a program storing another value into the
// base's is rejected, where JS would read the new one through the base.
test('a static a derived class reads through its base, stored again', () => {
  for (const src of [
    `class A { static k = 1; static m() { return this.k } }
    class B extends A { static k = 2 }
    const patch = () => { A.m = () => 10 }
    export let f = () => { const a = B.m(); patch(); return [a, B.m()] }`,
    `class A { static m() { return 1 } }
    class B extends A {}
    export let f = () => { const a = B.m(); A.m = () => 2; return [a, B.m()] }`,
  ]) for (const optimize of levels(0, 2)) is(jz(src, { optimize }).exports.f(), oracle(src).f(), `O${optimize}`)
})

// A store to a getter with no setter of its name throws a TypeError, as in
// strict code: on an instance (of the getter's class or a derived one, under
// every assignment, in the constructor too), on an object literal and through
// a receiver of unknown kind.
test('a store to a getter-only accessor throws', () => {
  const src = `class P { constructor() { this.w = 1 } get v() { return this.w * 2 } }
    class Q extends P {}
    class H { constructor() { this.v = 3 } get v() { return 2 } }
    class C { constructor(x) { this.x = x } }
    C.prototype.kind = 'c'
    const lit = { w: 3, get v() { return this.w }, set s(x) { this.w = x } }
    const tryStore = (f) => { try { f(); return 'stored' } catch (e) { return e instanceof TypeError ? 'TypeError' : 'other' } }
    const store = (o) => { o.v = 9 }
    export let instance = () => { const p = new P(), q = new Q(); return [tryStore(() => { p.v = 5 }), p.v, p.w, tryStore(() => { q.v = 5 }), q.v, tryStore(() => new H())] }
    export let steps = () => { const p = new P(); return [tryStore(() => { p.v += 1 }), tryStore(() => { p.v++ }), tryStore(() => { p.v ||= 1 }), tryStore(() => { p.v ??= 1 }), p.v] }
    export let literal = () => { const r = tryStore(() => { lit.v = 5 }); lit.s = 4; return [r, lit.v] }
    export let unknown = () => [tryStore(() => store(new P())), tryStore(() => store(lit)), tryStore(() => store({ v: 1 }))]
    export let prototypeData = () => { const a = new C(1), b = new C(2); return [tryStore(() => { a.kind = 'own' }), a.kind, b.kind] }
    class V1 { get valueOf() { return () => 7 } valueOf() { return 9 } }
    class V2 { valueOf() { return 9 } get valueOf() { return () => 7 } }
    const other = {}
    export let lastMember = () => { other.valueOf = () => 1; return [Number(new V1()), Number(new V2()), tryStore(() => { new V2().valueOf = 1 })] }`
  for (const optimize of levels(0, 2, 'speed')) {
    const want = oracle(src), got = jz(src, { optimize }).exports
    for (const name of Object.keys(want)) is(got[name](), want[name](), `${name} O${optimize}`)
  }
})

// A getter named `type` on some class is no reason to dispatch `e.type` on a
// receiver the summary types as a literal's layout: the read stays a slot read.
test('a class accessor name does not make reads on other layouts dynamic', () => {
  const src = `class Node { constructor() { this.kind = 1 } get type() { return 'node' } }
export let other = () => new Node().type.length
const mk = (v) => ({ type: 'a', value: v })
export let main = (n) => { const evs = [mk(1), mk(2), mk(3)]; let s = 0; for (let i = 0; i < evs.length; i++) { const e = evs[i]; if (e.type === 'a') s += e.value } return s }`
  const w = compileWat(src, { wat: true, optimize: 'speed' })
  const main = funcWat(w, 'main')
  ok(!/__dyn_get|dispatch|type__get/.test(main), 'literal-shaped reads stay slot reads')
  is(jz(src).exports.main(3), 6)
  is(jz(src).exports.other(), 4)
})

test("classes: `in` finds a class member on an instance, as through a prototype", () => {
  const src = `class A { constructor(){ this.x = 1 } get sampleRate(){ return 44100 } m(){ return 1 } } class B { constructor(){ this.y = 2 } }
    const objs = [new A(), new B(), { sampleRate: 1 }]
    export let f = (i) => { const o = objs[i]; return ('sampleRate' in o ? 1 : 0) + ('m' in o ? 2 : 0) + ('x' in o ? 4 : 0) + ('zz' in o ? 8 : 0) }`
  const { f } = jz(src).exports
  is([f(0), f(1), f(2)], [7, 0, 1])
})

test('classes: a class extending a class of another module keeps the schema lowering', () => {
  const modules = { './a.js': `export class A { constructor(sr){ this.sr = sr; this.buf = new Float32Array(4); for (let i = 0; i < 4; i++) this.buf[i] = i } get sampleRate(){ return this.sr } process(n){ let s = 0; for (let i = 0; i < n; i++) s += this.buf[i & 3] * this.sampleRate; return s } }` }
  const src = `import { A } from './a.js'
    class B extends A { constructor(){ super(10); this.gain = 0.5 } process(n){ return super.process(n) * this.gain } }
    export let f = (n) => new B().process(n) + new A(1).process(n)`
  const warnings = []
  // The whole-module pin needs DCE: opt0 retains unused generic dispatch helpers.
  // Runtime correctness below still follows the active matrix level.
  const wat = compileWat(src, { modules, warnings: w => warnings.push(w), wat: true, optimize: 2 })
  is(warnings.filter(e => e.code === 'class-generic').length, 0, 'both classes are schemas')
  ok(!/\$__dyn_get/.test(wat), 'the inherited method reads its fields as slots')
  is(jz(src, { modules }).exports.f(4), 6 * 10 * 0.5 + 6 * 1)
})

// A module iterates what another one mints: the program's iterator producers
// gate the protocol lowering for every module (jzify.witness), so a consumer
// without producers of its own drives a provider's iterator instead of
// indexing the instance.
test('classes: a for-of over an iterable class of another module drives its iterator', () => {
  const modules = { './list.js': `export class List { constructor() { this._ev = [] }
  [Symbol.iterator]() { return this._ev[Symbol.iterator]() } add(e) { this._ev.push(e) } }` }
  const src = `import { List } from './list.js'
    export let f = () => { const l = new List(); l.add(1); l.add(2); let s = 0; for (const e of l) s += e; return s * 10 + [...l].length }`
  is(jz(src, { modules }).exports.f(), 32)
})

// Accessors reach their holders through the receiver the summary names or
// the dispatcher's `instanceof` arms: a derived class's accessor is a
// function of its own schema, an object literal's a slot of its schema, a
// static pair a property of the class value.
test('classes: accessors of derived classes, literals and static pairs on receivers of every kind', () => {
  const derived = `class Ctx { #n; constructor(n) { this.#n = n } }
    class Off extends Ctx { get length() { return 7 } }
    export let union = (w) => { const o = w ? new Off(1) : new Ctx(2); return o.length }
    export let mixed = () => { const items = [new Off(1), 'ab', [1, 2, 3]]; let s = ''; for (const x of items) s += x.length + ','; return s }`
  const d = jz(derived, { optimize: 'speed' })
  is(d.exports.union(1), 7); is(d.exports.union(0), undefined); is(d.exports.mixed(), '7,2,3,')
  ok(!/call_indirect/.test(compileWat(derived, { wat: true, optimize: 'speed' })), 'no literal carries the slot: the unknown receiver reads plainly, without a probe')
  const literal = `export let get = () => { const items = [{ get x() { return 5 } }, { x: 2 }, { y: 1, get x() { return 9 } }]; let s = 0; for (const it of items) s = s * 10 + it.x; return s }
    export let set = () => { const items = [{ v: 0, set x(a) { this.v = a * 2 } }, { v: 0, x: 0 }]; let s = 0; for (const it of items) { it.x = 3; s = s * 10 + it.v } return s }`
  const l = jz(literal, { optimize: 'speed' })
  is(l.exports.get(), 529); is(l.exports.set(), 60)
  const stat = jz(`class K { static get tag() { return 42 } }\nexport let f = () => K.tag`, { optimize: 'speed' })
  is(stat.exports.f(), 42)
  const setter = jz(`class B { v = 0 }\nclass D extends B { set x(a) { this.v = a + 1 } }\nexport let f = (w) => { const o = w ? new D() : new B(); o.x = 5; return o.v }`, { optimize: 'speed' })
  is(setter.exports.f(1), 6); is(setter.exports.f(0), 0)
})

// `new` of a function that is no constructor throws a TypeError once the callee
// and the arguments are evaluated (ECMA-262 13.3.5.1.1), where it ran the
// function as a call; constructors construct, shadowed or reassigned names
// stay calls.
test('new: a callee that is no constructor throws a TypeError, a constructor constructs', () => {
  const cases = {
    arrow: `let A = () => 1; new A(log.push('arg'))`,
    arrowTop: `new Top()`,
    literal: `new (() => 1)()`,
    method: `const o = { m() { return 1 } }; new o.m(log.push('a'))`,
    methodAlias: `const o = { m() { return 1 } }; const M = o.m; new M()`,
    classMethod: `class C { m() { return 1 } }; const c = new C(); new c.m()`,
    classStatic: `class C { static s() { return 1 } static *g() {} }; new C.s()`,
    asyncFn: `async function af() { return 1 }; new af()`,
    asyncArrow: `const af = async () => 1; new af()`,
    generator: `function* g() { yield 1 }; new g()`,
    bound: `const A = () => 1; const B = A.bind(null); new B()`,
    spread: `const A = () => 1; const xs = [1, 2]; new A(...xs, log.push('after'))`,
    builtins: `for (const make of [() => new Math.max(), () => new Symbol(), () => new BigInt(1), () => new JSON.parse('1'), () => new Math]) try { make() } catch (e) { log.push(e instanceof TypeError) }`,
    classOk: `class C { constructor() { this.x = 1 } }; log.push(new C().x)`,
    functionOk: `function F() { return { a: 2 } }; log.push(new F().a)`,
    staticClassOk: `class C { static make = class { constructor() { this.y = 3 } } }; log.push(new C.make().y)`,
    shadowOk: `class A { constructor() { this.v = 6 } }; let B = A; { let A = () => 1; log.push(new B().v) }`,
    // (the census of assignments is the module's: any `R = …` keeps every `R` a call)
    reassignedOk: `let R = () => 1; R = class { constructor() { this.q = 7 } }; log.push(new R().q)`,
    writtenOk: `const o = { w() { return 1 } }; o.w = class { constructor() { this.r = 8 } }; log.push(new o.w().r)`,
    returnedOk: `class C { constructor() { return { m: function () { return { s: 9 } } } } m() { return 0 } }; const c = new C(); log.push(new c.m().s)`,
    shadowedMathOk: `const Math = { max: class { constructor() { this.k = 12 } } }; log.push(new Math.max().k)`,
  }
  const src = `const Top = (x) => x\n` + Object.entries(cases).map(([name, body]) =>
    `export let ${name} = () => { let log = []; try { ${body}; return 'ok:' + log.join() } catch (e) { return (e instanceof TypeError ? 'TypeError' : 'other') + ':' + log.join() } }`).join('\n')
  for (const optimize of levels(0, 2, 'size')) {
    const host = oracle(src), mod = jz(src, { optimize }).exports
    for (const name of Object.keys(cases)) is(mod[name](), host[name](), `${name} at ${optimize}`)
  }
})

// A member's name is any IdentifierName (ECMA-262 15.7 ClassElementName, 13.2.5
// PropertyName), a reserved word too. subscript read each such word by its own rule (a
// statement's, an operator's, a literal's): `delete(k) {}`, `class = 5`, `{ return() {} }`
// were refused. The parser entry reads the word at a member's head as its name
// (src/parse.js memberName). Each word, in each place, answers as Node.
const MEMBER_WORDS = ['break', 'case', 'catch', 'class', 'const', 'continue', 'debugger', 'default', 'delete', 'do', 'else', 'enum', 'export', 'extends', 'false', 'finally', 'for', 'function', 'if', 'import', 'in', 'instanceof', 'new', 'null', 'return', 'super', 'switch', 'this', 'throw', 'true', 'try', 'typeof', 'var', 'void', 'while', 'with',
  'let', 'static', 'yield', 'await', 'async', 'get', 'set', 'of', 'as', 'from', 'implements', 'interface', 'package', 'private', 'protected', 'public', 'arguments', 'eval', 'undefined', 'NaN', 'Infinity', 'using']
const MEMBER_PLACES = {
  'the first member': (w, i) => `class C${i} {\n  ${w}(e) { return e + 1 }\n}\nexport let t${i} = (x) => new C${i}().${w}(x)`,
  'after a method, on the next line': (w, i) => `class C${i} {\n  constructor() { this.k = 1 }\n  ${w}(e) { return this.k + e }\n}\nexport let t${i} = (x) => new C${i}().${w}(x)`,
  'after a field with a value, on the next line': (w, i) => `class C${i} {\n  k = 2\n  ${w}(e) { return this.k + e }\n}\nexport let t${i} = (x) => new C${i}().${w}(x)`,
  'after a field whose value ends in a brace': (w, i) => `class C${i} {\n  k = { v: 2 }\n  ${w}(e) { return this.k.v + e }\n}\nexport let t${i} = (x) => new C${i}().${w}(x)`,
  'after a bare field, on the next line': (w, i) => `class C${i} {\n  k\n  ${w}(e) { this.k = 3; return this.k + e }\n}\nexport let t${i} = (x) => new C${i}().${w}(x)`,
  'after a field and a semicolon': (w, i) => `class C${i} { k = 2; ${w}(e) { return this.k + e } }\nexport let t${i} = (x) => new C${i}().${w}(x)`,
  'after comments': (w, i) => `class C${i} {\n  k = 2\n  // names the member\n  /** doc */\n  ${w}(e) { return this.k + e }\n}\nexport let t${i} = (x) => new C${i}().${w}(x)`,
  'static': (w, i) => `class C${i} { static ${w}(e) { return e + 2 } }\nexport let t${i} = (x) => C${i}.${w}(x)`,
  'a generator': (w, i) => `class C${i} { *${w}(e) { yield e + 3 } }\nexport let t${i} = (x) => new C${i}().${w}(x).next().value`,
  'called on this': (w, i) => `class C${i} { ${w}(e) { return e + 5 }\n  run(e) { return this.${w}(e) } }\nexport let t${i} = (x) => new C${i}().run(x)`,
  'a getter and a setter': (w, i) => `class C${i} { v = 1; get ${w}() { if (this.v) return this.v; else return 0 } set ${w}(e) { this.v = e } }\nexport let t${i} = (x) => { const c = new C${i}(); c.${w} = x; return c.${w} }`,
  'a comment before its parameters': (w, i) => `class C${i} { ${w} /* c */ (e) { return e + 6 } }\nexport let t${i} = (x) => new C${i}().${w}(x)`,
  'a field': (w, i) => `class C${i} {\n  a = 1\n  ${w} = 5\n  b = 2 }\nexport let t${i} = (x) => { const c = new C${i}(); return c.${w} + c.b + x }`,
  'a field of a function': (w, i) => `class C${i} { ${w} = (e) => e + 7 }\nexport let t${i} = (x) => new C${i}().${w}(x)`,
  'a bare field': (w, i) => `class C${i} { ${w}; b = 2 }\nexport let t${i} = (x) => { const c = new C${i}(); return c.${w} === undefined ? c.b + x : 0 }`,
  'the last bare field': (w, i) => `class C${i} { b = 2; ${w} }\nexport let t${i} = (x) => { const c = new C${i}(); return c.${w} === undefined ? c.b + x : 0 }`,
  'a bare field on a line': (w, i) => `class C${i} {\n  ${w} // a word\n  b = 2 }\nexport let t${i} = (x) => new C${i}().b + x`,
  'a static field': (w, i) => `class C${i} { static ${w} = 5 }\nexport let t${i} = (x) => C${i}.${w} + x`,
  'a literal\'s method': (w, i) => `const o${i} = { ${w}(e) { return e + 8 } }\nexport let t${i} = (x) => o${i}.${w}(x)`,
  'a literal\'s method after a value': (w, i) => `const o${i} = { a: 1, ${w}(e) { return e + this.a } }\nexport let t${i} = (x) => o${i}.${w}(x)`,
  'a method of a literal returned': (w, i) => `const mk${i} = () => { return { ${w}(e) { return e + 9 } } }\nexport let t${i} = (x) => mk${i}().${w}(x)`,
  'a method of a literal in a conditional': (w, i) => `const mk${i} = (n) => n ? { ${w}(e) { return e + 1 } } : { ${w}(e) { return e + 2 } }\nexport let t${i} = (x) => mk${i}(x).${w}(x) + mk${i}(0).${w}(x)`,
  'a literal\'s generator': (w, i) => `const o${i} = { *${w}(e) { yield e + 3 } }\nexport let t${i} = (x) => o${i}.${w}(x).next().value`,
  'a literal\'s getter': (w, i) => `const o${i} = { get ${w}() { return 4 } }\nexport let t${i} = (x) => o${i}.${w} + x`,
  'a literal\'s key': (w, i) => `const o${i} = { ${w}: (7), b: 1 }\nexport let t${i} = (x) => o${i}.${w} / o${i}.b / x`,
  'in a class a function makes': (w, i) => `const mk${i} = () => { class K { constructor() { this.k = 1 }\n    ${w}(e) { return this.k + e }\n    static ${w}(e) { return e + 5 } }\n  return K }\nconst C${i} = mk${i}()\nexport let t${i} = (x) => new C${i}().${w}(x) + C${i}.${w}(x)`,
}
test('classes: a member named by a reserved word, in each place one stands', () => {
  for (const [place, mk] of Object.entries(MEMBER_PLACES)) {
    // Node is the judge of the form: `in` on the line after a field's value goes on with the value
    const valid = MEMBER_WORDS.filter(w => { try { oracle(mk(w, 0)); return true } catch { return false } })
    ok(valid.length >= MEMBER_WORDS.length - 2, `${place}: Node takes ${valid.length} of ${MEMBER_WORDS.length} words`)
    const src = valid.map(mk).join('\n'), want = oracle(src)
    for (const optimize of levels(false, true, 'size', 'speed')) {
      const got = jz(src, { optimize }).exports
      valid.forEach((w, i) => is(got['t' + i](3), want['t' + i](3), `${w}, ${place} @${optimize}`))
    }
  }
})

// What stands in a member's value keeps its own reading: an operator's word there is no name.
test('classes: a word in a field\'s value is the operator, the keyword or the function it was', () => {
  const src = [
    `class A { k = [1]\n  m = typeof(this.k)\n  n = void(0)\n  len() { return this.m.length + (this.n === undefined ? 1 : 0) } }\nexport let t0 = (x) => new A().len() + x`,
    `class B { k = 3\n  p = this.k * typeof(this.k).length\n  get v() { return this.p } }\nexport let t1 = (x) => new B().v + x`,
    `class D { #m = function() { return 4 };\n  f = async function() { return 1 }\n  run() { return this.#m() } }\nexport let t2 = (x) => new D().run() + x`,
  ].join('\n'), want = oracle(src)
  for (const optimize of levels(false, true, 'size', 'speed')) {
    const got = jz(src, { optimize }).exports
    for (let i = 0; i < 3; i++) is(got['t' + i](3), want['t' + i](3), `t${i} @${optimize}`)
  }
})

// An array's `with` short of its value stores undefined (ECMA-262 23.1.3.39: the value is
// the second argument, absent undefined); the emitter read the absent argument's type.
// A method a class names `with` answers as its own, on a receiver known or not.
test('classes: with, an array\'s short of an argument and a class\'s own', () => {
  const src = [
    `export let t0 = (x) => { const a = [1, 2, 3].with(1); return String(a[1]) + a.length + x }`,
    `export let t1 = (x) => { const a = [1, 2, 3].with(); return String(a[0]) + a[1] + x }`,
    `export let t2 = (x) => [1, 2, 3].with(1, x)[1]`,
    `const mk = (n) => { const a = []; for (let i = 0; i < n; i++) a.push(i); return a }\nexport let t3 = (x) => { const a = mk(4).with(2); return String(a[2]) + a[3] + x }`,
    `const mkV = () => { class V { constructor() { this.n = 0 } static with(e) { const v = new V(); v.n = e; return v } }\n return V }\nconst V = mkV()\nexport let t4 = (x) => V.with(x).n`,
    `class W { constructor() { this.n = 1 } with(e) { return this.n + e } }\nexport let t5 = (x) => new W().with(x)`,
    `const pick = (k) => k > 0 ? new W() : [5, 6]\nexport let t6 = (x) => { const r = pick(x).with(1); return typeof r === 'number' ? r : r.length }`,
    `export let t7 = (x) => { const r = pick(-x).with(1, 9); return typeof r === 'number' ? r : r[1] }`,
  ].join('\n'), want = oracle(src)
  for (const optimize of levels(false, true, 'size', 'speed')) {
    const got = jz(src, { optimize }).exports
    for (let i = 0; i < 8; i++) is(got['t' + i](3), want['t' + i](3), `t${i} @${optimize}`)
  }
})

// A binding of a class expression that nothing assigns again declares the class:
// `const C = class {}`, `var C = class {}` (the form bundlers and compilers to JS
// write), and a const that holds a class's name denotes that class. Each was a
// class of closures, and a class deriving one built its instance from the base's
// factory and added every member at run time: 22 to 35 times Node's time on a
// kernel of two classes, where the declarations took 2 to 3 (jzify/transform.js
// classBinding, jzify/hoist-vars.js, jzify/classes.js resolveClass). An expression
// with a name of its own takes its binding's (src/prepare/rename.js).
const BOUND_CLASSES = {
  'const, derived by const': `const B = class { constructor(a) { this.a = a } get() { return this.a } }\nconst D = class extends B { get() { return super.get() + 2 } }\nexport let t0 = (x) => new D(x).get()`,
  'var, derived by var': `var B = class { constructor(a) { this.a = a } get() { return this.a } }\nvar D = class extends B { get() { return super.get() + 2 } }\nexport let t0 = (x) => new D(x).get()`,
  'let, derived by a declaration': `let B = class { constructor(a) { this.a = a } get() { return this.a } }\nclass D extends B { get() { return super.get() + 3 } }\nexport let t0 = (x) => new D(x).get()`,
  'named as its binding': `const C = class C { static make(a) { const c = new C(); c.a = a; return c } get() { return this.a } }\nexport let t0 = (x) => C.make(x).get()`,
  'a const alias of the base': `class B { get() { return 4 } }\nconst A = B\nconst D = class extends A { get() { return super.get() + 1 } }\nexport let t0 = (x) => new D().get() + x`,
  'an alias of an alias': `class B { get() { return 4 } }\nconst A1 = B\nconst A2 = A1\nclass D extends A2 { get() { return super.get() + 1 } }\nexport let t0 = (x) => new D().get() + x`,
  'instanceof through the bindings': `const C = class {}\nconst D = class extends C {}\nexport let t0 = (x) => (new D() instanceof C ? 10 : 0) + (new C() instanceof D ? 1 : 0) + x`,
  'a name of its own': `const C = class Inner { static make(a) { const c = new Inner(); c.a = a; return c } get() { return this.a } }\nexport let t0 = (x) => C.make(x).get()`,
  'a name of its own, derived': `var B = class _B { static of(a) { const b = new _B(); b.a = a; return b } get() { return this.a } }\nvar D = class _D extends B { get() { return super.get() + (this instanceof _D ? 1 : 0) } }\nexport let t0 = (x) => { const d = new D(); d.a = x; return d.get() + B.of(x).get() }`,
  'statics of a bound class': `const C = class { static n = 5; static inc() { return ++C.n } }\nexport let t0 = (x) => C.inc() + C.n + x`,
}
// What keeps the binding a variable: each answers as Node, as a class of closures.
const UNBOUND_CLASSES = {
  'assigned another class': `let C = class { get() { return 1 } }\nC = class { get() { return 2 } }\nexport let t0 = (x) => new C().get() + x`,
  'assigned in a function': `let C = class { get() { return 1 } }\nconst swap = () => { C = class { get() { return 5 } } }\nexport let t0 = (x) => { const a = new C().get(); swap(); return a * 10 + new C().get() + x }`,
  'assigned another, then derived': `let C = class { get() { return 1 } }\nclass Z { get() { return 9 } }\nC = Z\nclass D extends C { get() { return super.get() + 1 } }\nexport let t0 = (x) => new D().get() + x`,
  'assigned another, then its static read': `let C = class { static n = 1 }\nclass Z { static n = 9 }\nC = Z\nexport let t0 = (x) => C.n + x`,
  'a name of its own, and its binding\'s spelled in it': `const C = class Inner { static make(a) { const c = new Inner(); c.a = a; return c } get() { return this.a + { C: 1 }.C } }\nexport let t0 = (x) => C.make(x).get()`,
  'an alias another scope shadows': `class B { get() { return 4 } }\nclass Z { get() { return 9 } }\nconst A = B\nexport let t0 = (x) => { const A = Z; class D extends A { get() { return super.get() + 1 } }\n return new D().get() + x }`,
  'a let alias assigned later': `class B { get() { return 4 } }\nclass Z { get() { return 9 } }\nlet A = B\nA = Z\nclass D extends A { get() { return super.get() + 1 } }\nexport let t0 = (x) => new D().get() + x`,
  'two vars of one name': `var C = class { get() { return 1 } }\nvar C = class { get() { return 2 } }\nexport let t0 = (x) => new C().get() + x`,
  'in a function': `export let t0 = (x) => { const C = class { constructor(a) { this.a = a } get() { return this.a + 1 } }; return new C(x).get() }`,
  'a var in a block, used after it': `export let t0 = (x) => { if (x > 0) { var C = class { get() { return 7 } } }\n return new C().get() + x }`,
  'as an argument': `const mk = (K) => new K()\nexport let t0 = (x) => mk(class { get() { return 8 } }).get() + x`,
}
test('classes: a binding of a class expression declares the class', () => {
  for (const [name, src] of Object.entries({ ...BOUND_CLASSES, ...UNBOUND_CLASSES })) {
    const want = oracle(src).t0(3)
    for (const optimize of levels(false, true, 'size', 'speed')) is(jz(src, { optimize }).exports.t0(3), want, `${name} @${optimize}`)
  }
  for (const [name, src] of Object.entries(BOUND_CLASSES)) {
    const warnings = []
    compileWat(src, { warnings: w => warnings.push(w), optimize: 2 })
    is(warnings.filter(e => e.code === 'class-generic').length, 0, `${name}: every class a schema`)
  }
})

// A var is undefined until its statement runs. One of an arrow or a class stays a
// declaration where it stands, which binds it from there, only where no read can take
// the undefined: `typeof f` ahead of `var f = () => 1` answered 'function'.
test('vars: a var of an arrow or a class read before its statement is undefined', () => {
  const src = [
    `export let t0 = (x) => { const b = typeof f; var f = () => 1; return b.length + x }`,
    `export let t1 = (x) => { const b = typeof C; var C = class {}; return b.length + x }`,
    `export let t2 = (x) => { const b = k(); var C = class {}; function k() { return typeof C }\n return b.length + x }`,
    `export let t3 = (x) => { const b = k(); var f = () => 1; function k() { return typeof f }\n return b.length + x }`,
    `export let t4 = (x) => { const b = [g].length; var g = () => 2; return b + g() + x }`,
    `export let t5 = (x) => { const h = () => new K().v; var K = class { v = 6 }; return h() + x }`,
    `export let t6 = (x) => { const b = f2 === undefined ? 1 : 0; var f2 = () => 3; return b + f2() + x }`,
  ].join('\n'), want = oracle(src)
  for (const optimize of levels(false, true, 'size', 'speed')) {
    const got = jz(src, { optimize }).exports
    for (let i = 0; i < 7; i++) is(got['t' + i](3), want['t' + i](3), `t${i} @${optimize}`)
  }
})

// A function that reads or writes its `this` and is only ever constructed is a class's
// constructor (the form before `class`: `function Body(x) { this.x = x }`, `new Body(1)`):
// folded to the class with its prototype's methods at the module level, it is folded now
// with none, and in a function's statements as in the module's (jzify/classes.js
// foldConstructors, jzify/es5.js). Each was refused: "`this` not supported: use explicit parameter",
// which three programs of the held-out lane ended in.
test('classes: a constructor function that is only constructed is a class', () => {
  const BODY = `function Body(x, v) { this.x = x; this.v = v }`
  const PROTO = `Body.prototype.step = function (dt) { this.x += this.v * dt; return this }`
  const src = [
    [`${BODY}\n${PROTO}\nexport let t0 = (n) => new Body(1, n).step(0.5).x`],
    [`function Point(x, v) { this.x = x; this.v = v }\nconst step = (b, dt) => { b.x += b.v * dt; return b }\nexport let t1 = (n) => step(new Point(1, n), 0.5).x`],
    [`export let t2 = (n) => { ${BODY}\n${PROTO}\nreturn new Body(1, n).step(0.5).x }`],
    [`export let t3 = (n) => { ${BODY}\nconst step = (b, dt) => { b.x += b.v * dt; return b }\nreturn step(new Body(1, n), 0.5).x }`],
    [`function program(n) { ${BODY}\n${PROTO}\nreturn new Body(1, n).step(0.5).x }\nexport let t4 = (n) => program(n)`],
    [`export let t5 = (n) => { ${BODY}\nconst bodies = [new Body(1, n), new Body(2, n)]\nlet s = 0; for (let i = 0; i < bodies.length; i++) s += bodies[i].x * bodies[i].v\nreturn s }`],
    [`function Tag(k) { this.k = k }\nexport let t6 = (n) => { const a = new Tag(n); return (a instanceof Tag ? 10 : 0) + a.k }`],
    // constructed ahead of its declaration, as a function declaration may be: in a function's statements and in the module's
    [`export let t7 = (n) => { const b = new Body(1, n); ${BODY}\nreturn b.x + b.v * 10 }`],
    [`const made = new Late(4)\nfunction Late(k) { this.k = k }\nexport let t8 = (n) => made.k + n`],
    // (test262 S13.2.2_A15_T2: its constructor returns an object that holds the instance)
    [`export let t9 = (n) => { var obj; var o = new F(); function F() { this.prop = n; obj = {}; obj.prop = 7; obj.slot = this; return obj }\nreturn (o === obj ? 100 : 0) + o.prop * 10 + o.slot.prop }`],
  ]
  for (const [one] of src) {
    const name = /export let (t\d)/.exec(one)[1], want = oracle(one)[name](3)
    for (const optimize of levels(false, true, 'size', 'speed')) is(jz(one, { optimize }).exports[name](3), want, `${name} @${optimize}`)
  }
  // one called as a function, or handed on as a value, makes its instances all the same
  for (const one of [
    `function Base(x) { this.x = x }\nfunction Derived(x) { Base.call(this, x); this.y = 1 }\nexport let t = (n) => new Derived(n).x`,
    `function P(x) { this.x = x }\nconst mk = (C, v) => new C(v)\nexport let t = (n) => mk(P, n).x + new P(1).x`,
  ]) for (const optimize of levels(false, 'speed')) is(jz(one, { optimize }).exports.t(3), oracle(one).t(3), `${one.split('\n')[0]} @${optimize}`)
})

// A constructor's `return` ends it with the instance, unless the value it names is an
// Object, which is then what `new` gives (ECMA-262 10.2.2 [[Construct]], steps 9 to 11;
// the answers are Node's). A class of closures ran the body in its factory, whose
// `return true` gave `true` for the instance and whose bare `return` gave undefined; a
// schema class gave the instance where the constructor named an object. One that may
// name an Object is a class of closures, its factory testing the value.
test('classes: a constructor that returns gives the instance, or the object it names', () => {
  const C = (body) => `class C { constructor(a) { this.foo = a; ${body} } get() { return this.foo } }`
  const F = (body) => `function C(a) { this.foo = a; ${body} }`
  const TAIL = `const o = new C(n), p = new C(0); return o.foo * 100 + p.foo + (o.bar === undefined ? 1000 : 2000)`
  const bodies = {
    'true, then a store never run': `return true; this.bar = 1`,
    'nothing, under a test': `if (a > 1) return; this.foo = -1`,
    'a number, under a test': `if (a > 1) return 7; this.foo = -1`,
    'a string': `return 'q'`,
    'null': `return null`,
    'the instance': `return this`,
    'a truth test of a call': `return !pick(a)`,
    'an object literal': `return { foo: 40 + a }`,
    'an object literal, under a test': `if (a > 1) return { foo: 40 + a }`,
    'an array': `return [a, a]`,
    'a function': `return () => a`,
    'a value only the run knows: an object or a number': `return pick(a)`,
    'in a loop': `for (let i = 0; i < 3; i++) if (i === a) return { foo: i * 9 }`,
    // (returns of an object literal's accessors and methods and of a function declared in the constructor: none the constructor's)
    'in functions and accessors of its own only': `this.s = { get v() { return 9 }, set v(x) { return }, read() { return [a] } }; function inner() { return { foo: 2 } }\n this.foo = a + this.s.v * 10 + this.s.read().length + inner().foo`,
  }
  const PICK = `const pick = (a) => a > 1 ? { foo: 70 + a } : a\n`
  const all = [], reason = []
  for (const [name, body] of Object.entries(bodies)) {
    const forms = {
      'a class': PICK + C(body) + `\nexport let t = (n) => { ${TAIL} }`,
      'a class in a function': PICK + `export let t = (n) => { ${C(body)}\n${TAIL} }`,
      'a constructor function': PICK + F(body) + `\nexport let t = (n) => { ${TAIL} }`,
      'a constructor function in a function': PICK + `export let t = (n) => { ${F(body)}\n${TAIL} }`,
      'a class deriving it': PICK + C(body) + `\nclass D extends C { constructor(a) { super(a); this.own = 1 } }\nexport let t = (n) => { const o = new D(n), p = new D(0); return o.foo * 100 + p.foo + (o.own === 1 ? 5000 : 0) }`,
    }
    for (const [form, src] of Object.entries(forms)) all.push([`${name}, ${form}`, src])
  }
  for (const [name, src] of all) {
    const host = oracle(src).t, want = [host(3), host(1)]
    for (const optimize of levels(false, true, 'size', 'speed')) {
      const got = jz(src, { optimize }).exports.t
      is([got(3), got(1)], want, `${name} @${optimize}`)
    }
  }
  // a constructor whose returns name no object keeps its schema; one that may name one is told why it does not
  const why = (src) => { const w = []; compileWat(src, { warnings: e => w.push(e), optimize: 2 }); return w.filter(e => e.code === 'class-generic').map(e => e.message).join(' ') }
  if (!onKernel()) {
    for (const name of ['true, then a store never run', 'nothing, under a test', 'a number, under a test', 'a string', 'null', 'the instance', 'a truth test of a call', 'in functions and accessors of its own only'])
      is(why(PICK + C(bodies[name]) + `\nexport let t = (n) => new C(n).get()`), '', `a return of no object, ${name}: a schema`)
    ok(/its constructor returns a value that may be an object/.test(why(PICK + C(bodies['a value only the run knows: an object or a number']) + `\nexport let t = (n) => new C(n).foo`)), 'a return that may name an object: closures, and the advisory says so')
  }
})

// A constructor's parameter takes its default when the argument is undefined
// (ECMA-262 10.2.11 FunctionDeclarationInstantiation, 8.6.3 IteratorBindingInitialization of
// a SingleNameBinding), whichever expression names the constructor `new` runs (13.3.5.1.1
// EvaluateNew): the class's name, a binding holding it, `this` in a static, an element of a
// collection. A class constructed by name with every argument and through a value with none
// is one constructor called both ways.
test('class: a constructor reached through a value beside a `new` by name runs its defaults', () => {
  const BASE = `class Node { constructor(g = 1) { this.g = g } }\nclass Clip extends Node { }\nconst h = (x) => new Clip(4).g + x\n`
  const cases = {
    'a parameter holding the class': BASE + `const mk = (C) => new C()\nexport let t = () => [mk(Clip).g, h(1)].join()`,
    'a binding holding the class': BASE + `const C = [Clip][0]\nexport let t = () => [new C().g, h(1)].join()`,
    '`this` in an inherited static': `class Node { static make(...a) { return new this(...a) } constructor(g = 1) { this.g = g } }\nclass Clip extends Node { }\nconst h = (x) => new Clip(4).g + x\nexport let t = () => [Clip.make().g, Clip.make(7).g, h(1)].join()`,
    'a value of a Map': BASE + `const reg = new Map([['clip', Clip]])\nexport let t = () => { const C = reg.get('clip'); return [new C().g, h(1)].join() }`,
    'a callback over an array of classes': BASE + `export let t = () => [[Clip, Clip].map(C => new C().g).join(), h(1)].join()`,
    'an explicit super call': `class Node { constructor(g = 1) { this.g = g } }\nclass Clip extends Node { constructor(g) { super(g) } }\nconst h = (x) => new Clip(4).g + x\nconst mk = (C) => new C()\nexport let t = () => [mk(Clip).g, h(1)].join()`,
    'a default reading an earlier parameter': `class Clip { constructor(g = 1, k = g * 2) { this.g = g; this.k = k } }\nconst h = (x) => new Clip(4, 5).k + x\nconst mk = (C, ...a) => new C(...a)\nexport let t = () => [mk(Clip).g, mk(Clip).k, mk(Clip, 3).k, h(1)].join()`,
    'a field read by a derived field': `class Node { w = 2; constructor(g = 1) { this.g = g * this.w } }\nclass Clip extends Node { z = this.g + 1 }\nconst h = (x) => new Clip(4).z + x\nconst C = [Clip][0]\nexport let t = () => [new C().z, h(1)].join()`,
    'the value first, the name after': `class Node { constructor(g = 1) { this.g = g } }\nclass Clip extends Node { }\nconst mk = (C) => new C()\nexport let t = () => [mk(Clip).g, new Clip(4).g, mk(Clip).g].join()`,
  }
  for (const [name, src] of Object.entries(cases)) {
    const want = oracle(src).t()
    for (const optimize of levels(0, 1, 2, 3, 'speed', 'size')) is(jz(src, { optimize }).exports.t(), want, `${name} O${optimize}`)
  }
})

// An accessor a class declares is a property of its prototype, and a read or a store reaches
// the nearest one on the receiver's chain (ECMA-262 10.1.8.1 OrdinaryGetWithOwnProperty,
// 10.1.9.2 OrdinarySetWithOwnDescriptor): a class declared in a function, extending a class
// of the module, answers through its own getter and setter before the base's. A half it
// declares alone is the whole property: the other half is undefined (15.4.5
// MethodDefinitionEvaluation defines the accessor with that half alone).
test('class: an accessor of a class in a function overrides its module-scope base\'s', () => {
  const BASE = `class Proc { constructor(sr = 48000) { this.sr = sr; this._w = 1 } get name() { return 'proc' } get v() { return 'pv' } set v(x) { this._w = x } get w() { return this._w } kind() { return 'p' } get len() { return 3 } }
    class Top extends Proc { get name() { return 'top' } }
    class Plain { constructor() { this.q = 2 } }
    class Wo { set v(x) { this.k = x } }
    const rd = (o) => o.v, wr = (o, x) => { o.v = x; return o.w }
    const withName = (B, n) => class extends B { get name() { return n } }\n`
  const src = BASE + `export let getter = () => { class T extends Proc { get name() { return 'trem' } kind() { return 't' } } const t = new T(); return [t.name, t.kind(), t.w, new Proc().name] }
    export let anotherKind = () => { class T extends Proc { get v() { return 7 } } const t = new T(); return [t.v + 1, typeof t.v, new Proc().v + 1] }
    export let unnamedReceiver = () => { class T extends Proc { get name() { return 'trem' } get v() { return 7 } } const xs = [new T(), new Proc(), new Top(), { name: 'lit', v: 1 }]; let s = ''; for (const x of xs) s += x.name + ':' + x.v + ';'; return s }
    export let setterAlone = () => { class T extends Proc { set v(x) { this._w = x * 10 } } const t = new T(), p = new Proc(); t.v = 2; p.v = 2; return [t.w, p.w, typeof t.v, typeof p.v] }
    export let getterAlone = () => { class T extends Wo { get v() { return 'b' } } const t = new T(); let r = 'ok'; try { t.v = 3 } catch (e) { r = e instanceof TypeError } return [t.v, t.k, r] }
    export let throughParameter = () => { class T extends Proc { get v() { return this._w * 2 } set v(x) { this._w = x + 1 } } const t = new T(), p = new Proc(); return [wr(t, 4), rd(t), wr(p, 4), rd(p)] }
    export let noBaseAccessor = () => { class T extends Plain { get name() { return 'tp' } get twice() { return this.q * 2 } } const t = new T(); return [t.name, t.twice, new Plain().name] }
    export let chain = () => { class A extends Proc { get name() { return 'a' } } class B extends Proc { } class C extends A { get name() { return 'c' + super.kind() } } return [new A().name, new B().name, new C().name, new Top().name] }
    export let compound = () => { class T extends Proc { get v() { return this._w } set v(x) { this._w = x } } const t = new T(); t.v += 2; t.v *= 3; t.v++; return [t.v, t.w] }
    export let reads = () => { class T extends Proc { get name() { return 'trem' } get len() { return 9 } } const t = new T(), { name, len } = t; const u = [t, null][1]; return [name, len, 'name' in t, t?.name, u?.name, t.name.length, t.name.toUpperCase()] }
    export let mixin = () => { const X = withName(Proc, 'x'), Y = withName(Top, 'y'); return [new X().name, new Y().name, new X(1).sr, new Proc().name] }
    export let methodByGetter = () => { class T extends Proc { get kind() { return () => 'k' } } const t = new T(), xs = [new T(), new Proc()]; return [t.kind(), typeof t.kind, new Proc().kind(), xs.map(x => x.kind()).join()] }
    export let getterByMethod = () => { class T extends Proc { name() { return 'm' } } const t = new T(); return [t.name(), typeof t.name, new Proc().name] }`
  for (const optimize of levels(0, 1, 2, 3, 'speed', 'size')) {
    const want = oracle(src), got = jz(src, { optimize }).exports
    for (const name of Object.keys(want)) is(got[name](), want[name](), `${name} O${optimize}`)
  }
})

// The accessor stands on the instance beside its fields (jzify/classes.js recordAccessor): the summary read the name as
// missing, so a test of what the getter answers was decided (`t ? 1 : 2` gave 2 for a getter of 5) and a field took the
// kind the setter was handed, not the one it stores (`typeof` of an array gave number).
test('class: what an accessor of a class in a function answers and stores has the kind it has', () => {
  const src = `class List extends Array { get k() { return 5 } set s(v) { this.z = [v, 'a'] } }
    export let getter = () => { class B { constructor(v) { this.x = v } } class D extends B { get total() { return this.x + 2 } } const d = new D(3), t = d.total; return [t === undefined ? 'missing' : t + 1, typeof t, t == null, t ? 1 : 2] }
    export let setter = () => { class B { constructor(v) { this.x = v } } class D extends B { set total(v) { this.x = [v, 'a'] } } const d = new D(3); d.total = 5; const t = d.x; return [typeof t, t.length, t === 3, d.total === undefined] }
    export let method = () => { class B { constructor(v) { this.x = v } } class D extends B { get total() { return (a) => a + this.x } } const d = new D(3); return [d.total(2), d.total('a'), typeof d.total] }
    export let both = () => { class B { constructor(v) { this.y = v } read() { return this.total } } class D extends B { get total() { return this.y + 2 } set total(v) { this.y = v } }
      const d = new D(3); let s = 0; for (let i = 0; i < 4; i++) { s += d.total; d.total = i * 2 } return [s, d.y, d.read(), Object.keys(d).join('|'), JSON.stringify(d)] }
    export let grown = () => { class B { constructor(v) { this.x = v } } class D extends B { n() { return this.x + 1 } get total() { return this.x + 2 } } const d = new D(3); for (let i = 0; i < 2; i++) d['k' + i] = i; return [d.n() + d.total, d.k1] }
    export let overArray = () => { const w = new List(); w.s = 3; return [typeof w.k, w.k ? 1 : 2, w.k == null, w.k + 1, typeof w.z, w.z.length] }
    export let converted = () => { class C { constructor() { this.k = () => 7 } get valueOf() { return this.k } } class S { constructor() { this.p = [1, 2] } toString() { return this.p.map((x) => x * 2).join('-') } } return [Number(new C()), '' + new S()] }`
  for (const optimize of levels(0, 1, 2, 3, 'speed', 'size')) {
    const want = oracle(src), got = jz(src, { optimize }).exports
    for (const name of Object.keys(want)) is(got[name](), want[name](), `${name} O${optimize}`)
  }
})

// A getter or a setter that throws completes its read or its store abruptly, and the `try`
// around it catches what it threw (ECMA-262 14.15.3 TryStatement evaluation, 7.3.2 Get,
// 7.3.4 Set): the accessor of a class in a function is a closure its instance holds, which
// the read and the store call with no call written in the source.
test('class: a throw from an accessor of a class in a function is caught around its read or store', () => {
  const src = `class Wo { set v(x) { this.k = x } get z() { return 1 } }
    class P { constructor() { this.q = 1 } }
    const rd = (o) => { try { return o.z } catch (e) { return 'caught ' + e.message } }
    const wr = (o) => { try { o.s = 1; return 'stored' } catch (e) { return 'caught ' + e.message } }
    export let storeToGetterOnly = () => { class T extends Wo { get v() { return 'b' } } const t = new T(); let r = 'ok'; try { t.v = 3 } catch (e) { r = e instanceof TypeError } return [t.v, t.k, r] }
    export let setterOverNone = () => { class T extends P { set s(x) { throw new RangeError('as') } } const t = new T(); let r = 'ok'; try { t.s = 3 } catch (e) { r = e.message } return r }
    export let setterOverSetter = () => { class T extends Wo { set v(x) { throw new RangeError('av') } } const t = new T(); let r = 'ok'; try { t.v = 3 } catch (e) { r = e.message } return r }
    export let getterOverGetter = () => { class T extends Wo { get z() { throw new RangeError('az') } } const t = new T(); let r = 'ok'; try { r = t.z } catch (e) { r = e.message } return [r, new Wo().z] }
    export let getterOverNone = () => { class T extends P { get z() { throw new RangeError('az') } } const t = new T(); let r = 'ok'; try { r = t.z } catch (e) { r = e.message } return r }
    export let throughParameter = () => { class T extends P { get z() { throw new RangeError('gz') } set s(x) { throw new RangeError('ss') } } return [rd(new T()), wr(new T()), rd(new Wo()), wr(new P())] }
    export let finallyRuns = () => { class T extends P { get z() { throw new RangeError('fz') } } const t = new T(), log = []; try { try { log.push(t.z) } finally { log.push('finally') } } catch (e) { log.push(e.message) } return log }`
  for (const optimize of levels(0, 1, 2, 3, 'speed', 'size')) {
    const want = oracle(src), got = jz(src, { optimize }).exports
    for (const name of Object.keys(want)) is(got[name](), want[name](), `${name} O${optimize}`)
  }
})

// A derived class's link to its base (jzify/classes.js STATIC_BASE) joins two property tables: a
// name the class does not hold is its base's (ECMA-262 10.1.8.1 OrdinaryGet through the class's
// [[Prototype]]), and the base is never called through it. The store took the base's address,
// which cost a hierarchy nothing holds as a value its narrowing, its inlining and its tables;
// the base's table is read through a value exactly where a class linked to it is
// (analyze/func-namespaces.js linkedBase, escapeOverLinks). Each kernel reads a base's static
// through a derived class with an argument no call by name passes; the calls by name pass small
// integers, so a parameter narrowed to them shows. N15 to N19 store through the derived class
// by a compound assignment: the store is the class's own (10.1.9.2 OrdinarySetWithOwnDescriptor,
// a data property found up the chain is created on the receiver) and the base's value stays.
// N20's class stores its own member in a function called later: the call ahead of it reads the
// base's off the tables, so the base's member keeps its address (program-index.js linkedResolve).
// The oracle is the one-module text.
const LINKED_BASES = [
  ['N0 { static check(o) { return o * 2 + 1 } constructor(n) { this.n = n } }', 'class G0 extends N0 { constructor(n) { super(N0.check(n)) } }\nexport const f = (x) => new G0(x).n + G0.check(x) + N0.check(1) + N0.check(2)', [0.25]],
  ['N1 { static check(o) { return o * 2 + 1 } }', 'class G1 extends N1 {}\nclass O1 { static check(o) { return o - 1 } }\nexport const f = (pick, x) => { const C = pick ? G1 : O1; return C.check(x) + N1.check(1) + N1.check(2) }', [true, 0.25]],
  ['N2 { static check(o) { return o * 2 + 1 } }', 'class G2 extends N2 {}\nconst use = (K, x) => K.check(x)\nexport const f = (x) => use(G2, x) + N2.check(1) + N2.check(2)', [0.25]],
  ['N3 { static check(o) { return o * 2 + 1 } static other(o) { return o + 100 } }', 'class G3 extends N3 {}\nexport const f = (k, x) => G3[k](x) + N3.check(1) + N3.check(2) + N3.other(3)', ['check', 0.25]],
  ['N4 { static check(o) { return o * 2 + 1 } }', 'class G4 extends N4 {}\nexport const f = (k, x) => (k in G4 ? 10 : 20) + (\'check\' in G4 ? 1 : 2) + N4.check(1) + N4.check(2) + G4.check(x)', ['check', 0.25]],
  ['N5 { static check(o) { return o * 2 + 1 } }', 'class G5 extends N5 { static own(o) { return o } }\nexport const f = (k, x) => (G5.hasOwnProperty(k) ? 1 : 2) + (G5.hasOwnProperty(\'check\') ? 10 : 20) + (N5.hasOwnProperty(\'check\') ? 100 : 200) + N5.check(1) + N5.check(2) + G5.check(x)', ['own', 0.25]],
  ['N6 { static check(o) { return o * 2 + 1 } }', 'class G6 extends N6 {}\nclass H6 extends N6 {}\nexport const f = (x) => { let s = 0; for (const C of [G6, H6]) s += C.check(x); return s + N6.check(1) + N6.check(2) }', [0.25]],
  ['N7 { static check(o) { return o * 2 + 1 } }', 'class M7 extends N7 { static mid(o) { return o + 1 } }\nclass G7 extends M7 {}\nexport const f = (x) => { const C = x > 0 ? G7 : M7; return C.check(x) + G7.mid(2) + G7.check(x) + N7.check(1) + N7.check(2) }', [0.25]],
  ['N9 { static make() { return new this() } constructor() { this.v = 7 } static check(o) { return o * 2 + 1 } }', 'class G9 extends N9 { constructor() { super(); this.v = 9 } }\nexport const f = (x) => { const C = x > 0 ? G9 : N9; return G9.make().v + C.make().v + N9.make().v + G9.check(x) + N9.check(1) + N9.check(2) }', [0.25]],
  ['N11 { static check(o) { return o * 2 + 1 } }', 'class G11 extends N11 { static check(o) { return o * 3 } }\nexport const f = (x) => { const C = x > 0 ? G11 : N11; return G11.check(x) + C.check(x) + N11.check(1) + N11.check(2) }', [0.25]],
  ['N13 { static check(o) { return o * 2 + 1 } }', 'class G13 extends N13 {}\nexport const f = (x) => { const g = G13.check; return g(x) + (G13.check === N13.check ? 1 : 2) + N13.check(1) + N13.check(2) }', [0.25]],
  ['N14 { static k = 5; static check(o) { return o * 2 + 1 } }', 'class G14 extends N14 {}\nexport const f = (x) => { const a = G14.k; G14.k = x; return a + G14.k + N14.k + G14.check(x) + N14.check(1) }', [0.25]],
  ['N15 { static k = 1; static check(o) { return o * 2 + 1 } }', 'class G15 extends N15 {}\nexport const f = (x) => { G15.k += x; N15.k += 10; return [N15.k, G15.k, G15.check(x), N15.check(1)].join() }', [0.25]],
  ['N16 { static k = 0; static check(o) { return o * 2 + 1 } }', 'class G16 extends N16 {}\nexport const f = (x) => { G16.k ||= x; return [N16.k, G16.k, G16.check(x), N16.check(1)].join() }', [0.25]],
  ['N17 { static k = null; static check(o) { return o * 2 + 1 } }', 'class G17 extends N17 {}\nexport const f = (x) => { G17.k ??= x; return [N17.k, G17.k, G17.check(x), N17.check(1)].join() }', [0.25]],
  ['N18 { static k = 2; static check(o) { return o * 2 + 1 } }', 'class M18 extends N18 {}\nclass G18 extends M18 {}\nexport const f = (x) => { G18.k += x; M18.k -= 1; return [N18.k, M18.k, G18.k, G18.check(x)].join() }', [0.25]],
  ['N19 { static k = 2; static check(o) { return o * 2 + 1 } }', 'class G19 extends N19 { static bump(x) { this.k += x; return this.k } }\nexport const f = (x) => [G19.bump(x), N19.k, G19.k, N19.check(x)].join()', [0.25]],
  ['N20 { static check(o) { return o * 2 + 1 } }', 'class G20 extends N20 {}\nconst swap = () => { G20.check = (o) => -o }\nexport const f = (x) => { const before = G20.check(x); swap(); return [before, G20.check(x), N20.check(x), N20.check(2)].join() }', [0.25]],
]
test('classes: a base\'s static read through a derived class is called with the call\'s own arguments, in one module and two', () => {
  const show = (v) => JSON.stringify(v)
  for (const [base, rest, args] of LINKED_BASES) {
    const name = base.slice(0, base.indexOf(' ')), one = `class ${base}\n${rest}`
    const want = show(oracle(one).f(...args))
    for (const optimize of levels(0, 1, 2, 3, 'speed', 'size')) {
      is(show(jz(one, { optimize }).exports.f(...args)), want, `${name} one module O${optimize}`)
      is(show(jz(`import { ${name} } from './base.js'\n${rest}`, { optimize, modules: { './base.js': `export class ${base}` } }).exports.f(...args)), want, `${name} two modules O${optimize}`)
    }
  }
})

// A hierarchy nothing holds as a value (T/adv/mod/r2s, r2): every static a direct call, the link
// dropped with the tables nothing reads, in one module as in two. Main before the change: 99
// functions at level 2 and 94 at size, both spellings.
test('classes: a hierarchy nothing holds as a value keeps no table, in one module and two', () => {
  const node = `class Node {
  static check(o) { return o == null ? {} : o }
  constructor(ctx, n) { this.ctx = ctx; this.n = n }
  tick() { return this.n }
}`
  const gain = `class Gain extends Node {
  constructor(ctx, o) { o = Node.check(o); super(ctx, 1); this.g = o.g ?? 1; this.buf = new Float32Array(8) }
  tick() { let s = super.tick(); for (let i = 0; i < 8; i++) { this.buf[i] = i * this.g; s += this.buf[i] }; return s }
}`
  const main = `export let f = () => new Gain({ sr: 44100 }, { g: 0.5 }).tick()\nexport let g = () => new Gain({ sr: 48000 }).tick()`
  const spellings = [
    ['one module', `${node}\n${gain}\n${main}`, {}],
    ['two modules', `import Gain from './gain.js'\n${main}`, { './node.js': `export default ${node}`, './gain.js': `import Node from './node.js'\n${gain}\nexport default Gain` }],
  ]
  const funcs = (wat) => wat.split('\n  (func ').length - 1
  for (const [name, src, modules] of spellings) for (const optimize of [{ level: 2 }, 'size']) {
    const { f, g } = jz(src, { optimize, modules }).exports
    is([f(), g()], [15, 29], `${name} ${JSON.stringify(optimize)}`)
    const n = funcs(String(compileWat(src, { optimize, modules, wat: true })))
    ok(n <= 20, `${name} ${JSON.stringify(optimize)}: ${n} functions`)
  }
})

// `Array` makes the array of its arguments, or of the length the one number names (ECMA-262 23.1.1.1),
// from a class that leaves its constructor out too: `new B()` was an array of holes.
test('class: extending Array without a constructor makes the array of what it is given', () => {
  agrees(`class B extends Array { sum() { let s = 0; for (const x of this) s += x; return s } add(x) { this.push(x); return this } }
    export let empty = () => { const b = new B(); b.push(3); b.push(4); return b.length + '|' + b[0] + b[1] + '|' + b.sum() }
    export let given = () => new B(5, 6, 7).sum() + '|' + new B(3).length + '|' + new B('3').length + '|' + new B('3')[0]
    export let chained = () => { const b = new B().add(3).add(4); return b.length + b[1] }
    class C extends Array { constructor() { super(); this.k = 2 } two() { return this.length * this.k } }
    export let own = () => { const c = new C(); c.push(3); return c.two() }`)
})

// An immediately invoked arrow stands in its function's frame: one that names `super`, `arguments` or `new.target` is
// no function of the module's (prepare/lift-iife.js).
test('classes: super, arguments and new.target inside an arrow called where it stands', () => {
  const src = `class A { constructor() { this.v = 1; this.t = (() => new.target === B)() } inc() { return ++this.v } }
class B extends A { constructor() { (_ => super())(); (() => { this.w = super.inc() })() } m() { return (_ => super.inc())() } n() { return (() => arguments.length)() } }
export let f = () => { const b = new B(); return [b.v, b.w, b.m(), b.v, b.t, b.n(1, 2, 3)].join() }`
  for (const optimize of levels(0, 2, 3)) is(jz(src, { optimize }).exports.f(), oracle(src).f(), `level ${optimize}`)
})
test('classes: an accessor under an index is called by a store of that index', () => {
  const src = `class A { set 0(v) { this.z = v } get 0() { return 'g' + this.z } }
const held = new Map([[1, new A()]])
export let f = () => { const a = new A(), b = held.get(1); a[0] = 4; b[0] = 5; b['0'] = 6; return [a.z, a[0], b.z, b[0]].join() }`
  for (const optimize of levels(0, 2, 3)) is(jz(src, { optimize }).exports.f(), oracle(src).f(), `level ${optimize}`)
})
