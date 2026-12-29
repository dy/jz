// Closures: capture, currying, callbacks, methods, ABI/arity, unboxing
import test from 'tst'
import { is, ok } from 'tst/assert.js'
import { belowOpt, onWasi, onKernel, levels, ownedLevels } from './_matrix.js'
import { ctx } from '../src/ctx.js'
import { funcWat, hasFunc, oracle, run, wat, jz, jzWat, compile, compileInProcess } from './util.js'
import { MAX_CLOSURE_ARITY } from '../src/ir.js'
import { T, walkAst } from '../src/ast.js'
import { K, tagOf } from '../src/summary/kind.js'

// Raw instantiation — proves the test path needs no host imports.

// jz() wires host imports needed by dynamic-property and full-runtime paths.
const runHost = (code, opts) => jz(code, opts).exports

test('closure ABI: shared checked-store RHS calls keep their argument slots', () => {
  const src=`export function f(mode){const a=[1,2,3,4],alias=a;let count=0;
    function value(i){count++;if(mode===1)alias.length=1;if(mode===2&&i===0)alias.push(5);return i+7}
    for(let i=0;i<a.length;i++)a[i]=value(i);
    return[a,count]}`
  for(const optimize of levels(0,1,2,3,'size')) {
    const got=jz(src,{optimize}).exports,want=oracle(src)
    for(const mode of [0,0,1,2,0,1]) is(got.f(mode),want.f(mode),`changing length O${optimize}, ${mode}`)
  }
})

test('closure ABI: discarded extra arguments retain evaluation order and errors', () => {
  const rows = [
    `export function f(mode){let count=0;const fn=x=>{count++;return x};
      const value=fn(2,count+=10);return[value,count]}`,
    `export function f(mode){let trace='';const fn=x=>{trace+='b';return x};
      function extra(){trace+='e';if(mode)throw 7;return 9}
      try{const value=fn(trace+='a',extra());return[value,trace]}
      catch(e){return[e,trace]}}`,
    `export function f(mode){let trace='';const fn=()=>7;
      function extra(){trace+='e';if(mode)throw 7;return 9}
      try{const value=fn(extra());return[value,trace]}catch(e){return[e,trace]}}`,
    `export function f(mode){let count=0;const fn=x=>{count++;return x};
      const first=fn(),second=fn(mode,count+=10);
      return[first,second,fn(fn(3,count+=100),count+=1000),count]}`,
  ]
  for(let i=0;i<rows.length;i++) for(const level of levels(0,1,2,3,'size')) {
    const src=rows[i],want=oracle(src),got=jz(src,{optimize:{level,sourceInline:false}}).exports
    for(const mode of [0,0,1,0,1]) is(got.f(mode),want.f(mode),`extra argument ${i} O${level}, ${mode}`)
  }
})

test('closure: fractional writes invalidate captured integer facts', () => {
  const src = `
    function make() {
      let value = 0
      return step => {
        value += step
        return [value, Math.floor(value), Math.ceil(value), Math.trunc(value), Math.round(value)]
      }
    }
    function oscillator() {
      let phase = 0
      return step => { phase += step; phase -= Math.floor(phase); return phase }
    }
    function pair() {
      let value = 0
      return [x => { value = x }, () => Math.floor(value)]
    }
    const next = make(), phase = oscillator(), access = pair()
    export function main(step) {
      access[0](step)
      return [next(step), phase(step), access[1]()]
    }
  `
  const ref = oracle(src), got = run(src)
  for (const step of [0.1, 0.1, 1.1, -0.8, -2.5, 0, 3.75])
    is(got.main(step), ref.main(step), `captured fractional step ${step}`)
})

test('fixed rest: mutations keep independent array storage', () => {
  const src = `function change(...xs) {
    const before = xs[0]
    xs[0] = 7
    xs.length = 2
    let index = xs.length - 1
    delete xs[index]
    return typeof before + ':' + xs[0] + ':' + xs.length + ':' + typeof xs[1]
  }
  export function f() { return change() + '|' + change(3, 4) }`
  for (const optimize of levels(0, 2, 3))
    is(runHost(src, { optimize }).f(), 'undefined:7:2:undefined|number:7:2:undefined')
})

// A store past `arguments.length` defines a property beside the elements: the
// length stays, and iteration (which reads the length every step) stops there.
test('arguments: a store past the length keeps it, and iteration follows the length', () => {
  const source = `function visit() { let out = '', i = 0
      for (var value of arguments) { out += value + ','; i++; arguments[i] *= 2 }
      return out + i }
    function grow() { arguments[5] = 1; return [arguments.length, arguments[5], arguments[4]] }
    function shrink() { arguments.length = 1; let n = 0; for (const v of arguments) n += v; return [n, arguments[1]] }
    function untouched() { let n = 0; for (const v of arguments) n += v; return n + arguments.length }
    export function f() { return [visit(1, 2, 3), grow(1, 2, 3), shrink(4, 5), untouched(1, 2), visit()] }`
  for (const optimize of levels(0, 2, 3))
    is(runHost(source, { optimize }).f(), ['1,4,6,3', [3, 1, undefined], [4, 5], 5, '0'])
})

test('rest calls: tuple returns materialize after ordinary and spread arguments', () => {
  const source = `function defaults(x, _ = 0) { const before = x; arguments[0] = 1; return [before, x, arguments[0]] }
    function rest(x, ...xs) { xs[0] = 7; return [x, xs[0], xs.length] }
    function fixed(x, y) { return [x, y, x + y] }
    export function f() {
      const a = [3, 4, 5]
      return [defaults(), rest(2, 3), rest(...a), fixed(...a)]
    }`
  for (const optimize of levels(0, 2, 3))
    is(runHost(source, { optimize }).f(), [[undefined, undefined, 1], [2, 7, 1], [3, 7, 2], [3, 4, 7]])
})

test('function properties: rest calls share tuple result packing', () => {
  const src = `function box() {}
    box.values = (...a) => { a[0] = 7; return [a[0], a.length] }
    export function f() { const xs = [2, 3]; return [box.values(), box.values(1, 2, 3), box.values(...xs)] }`
  for (const optimize of levels(0, 2, 3))
    is(runHost(src, { optimize }).f(), [[7, 1], [7, 3], [7, 2]])
})

test('named function expressions: self bindings are immutable and lexically scoped', () => {
  for (const generator of [false, true]) {
    const src = `export function f() {
      let name = 'outside', fromParams, setParams, fromBody, setBody, effects = 0
      const fn = function${generator ? '*' : ''} name(_ = (
        fromParams = () => name, setParams = () => name = (effects++, 7)
      )) {
        fromBody = () => name
        setBody = () => name = (effects++, 9)
      }
      ${generator ? 'fn().next()' : 'fn()'}
      const a = setParams(), b = setBody()
      return [fromParams() === fn, fromBody() === fn, name, a, b, effects]
    }`
    is(runHost(src).f(), [true, true, 'outside', 7, 9, 2])
  }
  is(runHost(`export function f() {
    const a = function self(self) { self = 7; return self }
    const b = function self() { let self = 'local'; self += '!'; return self }
    return [a(3), b()]
  }`).f(), [7, 'local!'], 'parameters and body declarations shadow the self binding')
  is(runHost(`export function f() {
    let effects = 0
    const fn = function self() { 'use strict'; self ||= (effects++, 7); self ??= (effects++, 9); return self }
    return [fn() === fn, effects]
  }`).f(), [true, 0], 'short-circuit writes neither assign nor throw')
  is(runHost(`export function f() {
    let effects = 0
    const fn = function self() { 'use strict'; const set = () => self = (effects++, 7); set() }
    let rejected = false
    try { fn() } catch (e) { rejected = e instanceof TypeError }
    return [effects, rejected]
  }`).f(), [1, true], 'strict writes evaluate the RHS and throw through nested closures')
})

test('closed closure calls retain proven parameter representations', () => {
  const source = `const make = k => (a, p) => a[0] * p.gain + k
    let fn = make(1)
    const a = new Float32Array([2]), p = {gain: 3}
    export function f() { return fn(a, p) }`
  is(runHost(source).f(), 7)
  if (!onKernel()) {
    const { inspect } = compile(source, { host: 'native', inspect: true })
    is(inspect.runtime.f.noAllocation, true, 'typed and shaped arguments remove allocating dynamic fallbacks')
    is(inspect.runtime.f.noHostCalls, true)
  }
  is(runHost(`const make = k => (a, p, s) => a[0] * p.gain + s.length + k
    let fn = make(1); export function f() { return fn([2], {gain:3}, 'ab') }`).f(), 9, 'array and string arguments')
  is(runHost(`const make = () => (p) => { p = {gain:'x'}; return p.gain }
    let fn = make(); export function f() { return fn({gain:3}) }`).f(), 'x', 'body reassignment widens the parameter')
  const mixed = runHost(`const make = () => (p) => p == null ? 5 : p.gain
    let fn = make(); export function f() { return fn({gain:3}) + fn(null) + fn() }`)
  is(mixed.f(), 13, 'null and missing arguments remain boxed')
})

test('function length uses source parameters, including runtime keys and deduplicated bodies', () => {
  const src = `function named(a,b,c){return 1}
    export function f(k,n){let capture=9;const fs=[()=>1,a=>1,(a,b)=>1,(a,b=2,c)=>1,(a,...r)=>1,(...r)=>1,named,(a,b)=>capture];return fs[n][k]}`
  for (const optimize of ownedLevels(0, 2, 'speed')) {
    const f = jz(src, { optimize }).exports.f
    for (const [i, n] of [0,1,2,1,1,0,3,2].entries()) is(f('length', i), n, `arity ${i}, ${optimize}`)
    is(f('missing', 2), undefined, 'missing property')
    is(f('length', 0), 0, 'repeat after another function')
    is(jz('export function f(){let g=(a,b)=>a+b;return g.length}', { optimize }).exports.f(), 2, 'literal property')
  }
  const memory = new WebAssembly.Memory({ initial: 16, maximum: 256 })
  const first = jz(src, { memory }).exports.f, second = jz(src, { memory }).exports.f
  is([first('length', 4), second('length', 6), first('length', 7)], [1,3,2], 'arity bytes relocate with each module in shared memory')
})

// The arity bytes are a lazy data table under a base global: a strip of dead
// interned data at the tail, which re-lays the tables after it, moves them with
// it.
test('function length of a static read through the constructor survives the data tail strip', () => {
  const src = `class C { static m(a, b) { return a } static z() { return 0 } g() { return this.constructor.m.length } h() { const K = this.constructor; return K.z.length } }
    class D { static m(a, b, c) { return a } k() { const h = this.constructor.m; return h.length } }
    function g() {} g.p = (a, b, c, d) => a
    const all = [C, D, g]
    export let f = () => [new C().g(), new C().h(), new D().k(), all[2].p.length, C.m.length, D.m.length]`
  const want = oracle(src).f()
  for (const optimize of ownedLevels(0, 2, 'speed')) is(jz(src, { optimize }).exports.f(), want, `O${optimize}`)
  const memory = new WebAssembly.Memory({ initial: 32, maximum: 128, shared: true })
  is(jz(src, { sharedMemory: true, memory }).exports.f(), want, 'shared memory')
})

const throws = (code, match, msg, opts) => {
  let error
  try { compile(code, opts) } catch (e) { error = e }
  ok(error && error.message.includes(match), `${msg}: expected "${match}", got "${error?.message}"`)
}

test('function reflection rejects resolved Promise helpers and namespace aliases', () => {
  for (const decl of ['let', 'const', 'var']) {
    throws(`${decl} p = new Promise(() => {}); export let f = () => p.then.length`,
      'not supported on a function value', `${decl} Promise method`)
    throws(`${decl} p = Promise.withResolvers(); export let f = () => p.resolve.name`,
      'not supported on a function value', `${decl} resolver`)
  }
  for (const expr of ['Math.max.length', 'Math.min.name', 'M.max.length']) {
    throws(`const M = Math; export let f = () => ${expr}`,
      'not supported on a function value', expr)
  }
  // A function of the target named bare, or held in a name: the same reflection, not the
  // undefined an unserved member of its namespace reads as (`Number.length` is 1 in JS).
  for (const expr of ['Number.length', 'Number.name', 'parseInt.length', 'isNaN.name', 'Symbol.length', 'P.length']) {
    throws(`const P = parseInt; export let f = () => ${expr}`,
      'not supported on a function value', expr)
  }
  is(run('export let f = () => { const Math = { max: { length: 3 } }; return Math.max.length }').f(), 3)
  is(run('export let f = () => { const Number = { length: 4 }; return Number.length }').f(), 4, 'a local named like a constructor')
  is(run('export let f = () => { const Number = 7, Boolean = 2; return Number + Boolean }').f(), 9, 'locals named like the conversions are the locals')
  is(run('let Number = { length: 5 }; export let f = () => Number.length').f(), 5, 'a global named like a constructor')
  is(run('export let f = () => Math.PI.length').f(), undefined)
  is(run('export let f = () => Number.foo').f(), undefined, 'an unserved member of a constructor namespace')
})

// A function value the summary knows (a function's property, a
// literal's method) carries no name either: `.name` rejects there as it does
// on a function named bare, where it read undefined.
test('function reflection rejects .name of a function value the summary knows', () => {
  const rows = {
    property: 'function g() {} g.p = function h(a) { return a }; export let f = () => g.p.name',
    literal: 'const o = { m(a) { return a } }; export let f = () => o.m.name',
  }
  // one a class makes keeps its name, in the open model of prototypes
  const named = {
    static: 'class C { static m(a, b) { return a } }; export let f = () => C.m.name',
    method: 'class C { m(a) { return a } }; export let f = () => new C().m.name',
    constructorStatic: 'class C { static m(a) { return a } g() { return this.constructor.m.name } }; export let f = () => new C().g()',
    held: 'class C { static m(a) { return a } }; export let f = () => { const h = C.m; return h.name }',
  }
  for (const [label, src] of Object.entries(named)) is(run(src).f(), 'm', label)
  for (const optimize of levels(0, 2, 'speed'))
    for (const [label, src] of Object.entries(rows)) throws(src, 'not supported on a function value', `${label} O${optimize}`, { optimize })
  // a name the program stores on its objects is theirs to read
  is(run('class C { constructor() { this.name = "c" } }; export let f = () => new C().name').f(), 'c')
  is(run('const o = { name: "o", m() { return this.name } }; export let f = () => o.m()').f(), 'o')
})

// (the nested arrow is held as a value: one only ever called is a module function, src/prepare/lift-called.js)
test('dynamic method arms share a block callback body and its nested closures', () => {
  const src = `const apply = a => {
    let n = 0
    a.forEach(x => { const add = () => x + 1, held = add; n += held() })
    return n
  }
  export let f = flag => apply(flag ? new Float64Array([1, 2, 3]) : [4, 5])`
  const ex = run(src)
  is(ex.f(0), 11, 'array arm')
  is(ex.f(1), 9, 'typed arm')
  is(ex.f(0), 11, 'captures reset on another call')
  is([...wat(src).matchAll(/\(func \$[^\s]*closure\d+\s/g)].length, 2,
    'one callback body and one nested body, shared across dispatch arms')
})

// Basic closure (capture outer variable)

test('closure: capture param', () => {
  is(run(`
    export let makeAdder = (n) => (x) => x + n
    export let test = () => {
      let add5 = makeAdder(5)
      return add5(10)
    }
  `).test(), 15)
})

test('closure: capture multiple values', () => {
  is(run(`
    export let test = () => {
      let a = 10
      let b = 20
      let fn = (x) => x + a + b
      return fn(3)
    }
  `).test(), 33)
})

// Currying

test('closure: currying', () => {
  const { test } = run(`
    export let add = (a) => (b) => a + b
    export let test = () => {
      let add3 = add(3)
      return add3(7) + add3(10)
    }
  `)
  is(test(), 23)  // 10 + 13
})

test('closure: curried mul', () => {
  is(run(`
    export let mul = (a) => (b) => a * b
    export let test = () => {
      let double = mul(2)
      let triple = mul(3)
      return double(5) + triple(5)
    }
  `).test(), 25)  // 10 + 15
})

// Callbacks

test('closure: pass function as callback', () => {
  is(run(`
    let apply = (fn, x) => fn(x)
    export let test = () => {
      let double = (x) => x * 2
      return apply(double, 21)
    }
  `).test(), 42)
})

test('closure: callback with capture', () => {
  is(run(`
    let apply = (fn, x) => fn(x)
    export let test = () => {
      let n = 100
      let addN = (x) => x + n
      return apply(addN, 5)
    }
  `).test(), 105)
})

// No captures (function reference)

test('closure: no-capture function reference', () => {
  is(run(`
    export let test = () => {
      let neg = (x) => -x
      return neg(42)
    }
  `).test(), -42)
})

// Closure preserves value at creation time

test('closure: mutable capture (by reference)', () => {
  is(run(`
    export let test = () => {
      let n = 10
      let fn = (x) => x + n
      n = 999
      return fn(5)
    }
  `).test(), 1004)  // n=999 visible to closure (JS semantics)
})

test('closure: hoisted function captures later binding by reference', () => {
  is(run(`
    export let test = () => {
      function inner() { return x * 10 + y }
      let x = 2
      let y = 1
      x ||= 0
      y ||= 0
      return inner()
    }
  `, { jzify: true }).test(), 21)
})

test('closure: mutation from inside closure', () => {
  is(run(`
    export let test = () => {
      let count = 0
      let inc = () => { count += 1; return count }
      inc()
      inc()
      return inc()
    }
  `).test(), 3)
})

test('closure: immutable capture stays fast', () => {
  is(run(`
    export let test = () => {
      let x = 42
      let fn = () => x
      return fn()
    }
  `).test(), 42)
})

test('closure: two closures share mutable cell', () => {
  is(run(`
    export let test = () => {
      let n = 0
      let inc = () => { n += 1; return n }
      let get = () => n
      inc()
      inc()
      return get()
    }
  `).test(), 2)
})

test('closure: inner mutation visible to outer', () => {
  is(run(`
    export let test = () => {
      let n = 0
      let inc = () => { n += 1; return n }
      inc()
      inc()
      return n
    }
  `).test(), 2)
})

test('closure: ++ on captured var', () => {
  is(run(`
    export let test = () => {
      let n = 0
      let inc = () => ++n
      inc()
      inc()
      return inc()
    }
  `).test(), 3)
})

test('closure: captured parameter', () => {
  is(run(`
    export let add = (base) => {
      let fn = (x) => base + x
      base = 100
      return fn(5)
    }
  `).add(0), 105)
})

test('closure: integer const capture folds into closure body', () => {
  if (onWasi()) return  // wasi: closure ABI adds $__env param / WAT check host-specific
  const src = `
    export let f = (x) => {
      const MASK = 255
      let g = y => y & MASK, held = g
      return held(x)
    }
  `
  is(runHost(src).f(511), 255)
  // `let g = …` inlines like a const now; the closure form is what this reads: held as a
  // value, where one only ever called is a module function (src/prepare/lift-called.js).
  const body = wat(src, { optimize: { sourceInline: false } }).match(/\(func \$[^\s)]*closure[\s\S]*?^  \)/m)?.[0]
  ok(body, 'closure body present')
  ok(!/\$__env|f64\.load|local\.get \$MASK/.test(body), 'const capture should not allocate/load an env slot')
  ok(/\(i32\.const 255\)/.test(body), 'const capture should become an immediate')
})

// Multiple closures from same factory

test('closure: multiple instances', () => {
  const { test } = run(`
    export let make = (n) => (x) => x * n
    export let test = () => {
      let x2 = make(2)
      let x3 = make(3)
      let x10 = make(10)
      return x2(5) + x3(5) + x10(5)
    }
  `)
  is(test(), 75)  // 10 + 15 + 50
})

// Expression-valued closures

test('closure: returned closure with default', () => {
  is(run(`
    let mk = () => (x = 1) => x
    export let test = () => mk()()
  `).test(), 1)
})

test('closure: returned closure with args', () => {
  is(run(`
    let mk = () => (a, b) => a + b
    export let test = () => mk()(3, 4)
  `).test(), 7)
})

test('closure: returned closure with rest', () => {
  is(run(`
    let mk = () => (...args) => args.length
    export let test = () => mk()(1, 2, 3)
  `).test(), 3)
})

// Top-level higher-order functions

test('HOF: top-level function as argument', async () => {
  is(jz('let k = () => 7; let use = (g) => g(); export let f = () => use(k)').exports.f(), 7)
})

test('HOF: top-level function with args', async () => {
  is(jz('let add = (a, b) => a + b; let apply = (g, x, y) => g(x, y); export let f = () => apply(add, 3, 4)').exports.f(), 7)
})

// `o.m(args)` where `m` is a closure-valued property goes through schema-known
// slot read + closure.call for fixed-shape objects.

test('method: inline arrow called as o.m(args)', () => {
  is(runHost(`
    let o = { mul: (x) => x * 2 }
    export let f = () => o.mul(5)
  `).f(), 10)
})

test('method: multiple methods on same object', () => {
  is(runHost(`
    let o = { mul: (x) => x * 2, add: (x) => x + 3 }
    export let f = () => o.mul(5) + o.add(10)
  `).f(), 23)
})

test('method: polymorphic ?: receiver — distinct schemas, shared method name', () => {
  // (w==0 ? a : b).f(5) — different OBJECT shapes (a, b have different `f`
  // closures); receiver type is unioned, dispatch resolves at runtime via the
  // schema-property closure path with per-arm aux→sid lookup.
  const { f } = runHost(`
    let a = { f: (x) => x + 1 }
    let b = { f: (x) => x * 10 }
    export let f = (w) => (w == 0 ? a : b).f(5)
  `)
  is(f(0), 6)
  is(f(1), 50)
})

test('method: dynamic key dispatch via o[k](args)', () => {
  const { f } = runHost(`
    let o = { mul: (x) => x * 2, add: (x) => x + 100 }
    export let f = (k) => o[k](5)
  `)
  is(f('mul'), 10)
  is(f('add'), 105)
})

test('method: chained call through factory return', () => {
  is(runHost(`
    let mk = () => ({ inc: (x) => x + 1 })
    export let f = () => mk().inc(5)
  `).f(), 6)
})

test('method: nested object dispatch', () => {
  is(runHost(`
    let o = { sub: { times3: (x) => x * 3 } }
    export let f = () => o.sub.times3(5)
  `).f(), 15)
})

test('method: closure captures outer state', () => {
  is(runHost(`
    let n = 7
    let o = { get: () => n, mul: (x) => x * n }
    export let f = () => o.get() + o.mul(3)
  `).f(), 28)  // 7 + 21
})

test('method: dispatch under host:wasi', () => {
  // WASI host disallows JS-side runtime imports — closure dispatch must work
  // with pure-WASM closure machinery (no host help).
  const ex = runHost(`
    let o = { mul: (x) => x * 2, add: (x) => x + 3 }
    export let calc = () => o.mul(5) + o.add(10)
  `, { jzify: true, host: 'wasi' })
  is(ex.calc(), 23)
})

// Closure ABI: the MAX_CLOSURE_ARITY boundary, calls past it, argc-aware rest

test('bigint places: generic closure slots carry Number, Bool, and boxed BigInt distinctly', () => {
  const src = `
    const left = value => typeof value
    const right = value => typeof value
    const table = [left, right]
    const isLeft = value => typeof value === 'bigint'
    const isRight = value => typeof value === 'bigint'
    const checks = [isLeft, isRight]
    export let kind = (index, value) => table[index](value)
    export let literalKind = index => table[index](5n)
    export let boolKind = index => table[index](true)
    export let literalCheck = index => checks[index](5n)
    export let numberCheck = index => checks[index](2)
  `
  for (const optimize of levels(false, 2, 3)) {
    const e = runHost(src, { optimize })
    is(e.kind(0, 2), 'number', `O${optimize || 0}: Number slot`)
    is(e.kind(0, Number.MIN_VALUE), 'number', `O${optimize || 0}: subnormal Number stays Number`)
    is(e.literalKind(1), 'bigint', `O${optimize || 0}: raw literal is boxed at call_indirect`)
    is(e.boolKind(0), 'boolean', `O${optimize || 0}: BOOL atom path is preserved`)
    is(e.literalCheck(1), true, `O${optimize || 0}: tag-only closure consumer accepts BigInt`)
    is(e.numberCheck(0), false, `O${optimize || 0}: tag-only closure consumer rejects Number`)
  }
})

test('closure: captured ambiguous BOOL∪NUMBER merge preserves identity (kernel-oracle.js "captured BOOL∪NUMBER merge" AGREE row)', () => {
  // `let v = x > 0 && 1` (kind.js hasAmbiguousBoolMerge): the && collapses to
  // NUMBER (v's own valTypeOf) but its runtime value is drawn from {coerced
  // false, real number 1} — never a genuine 0. `v` is a tagged binding now
  // (kind.js boolTagged: the closure's read observes it): its own storage
  // holds the atom, and the capture copies it.
  const src = `
    export let f = (x) => { let v = x > 0 && 1; const g = () => v; let arr = [g]; return arr[0]() }
    export let t = (x) => { let v = x > 0 && 1; const g = () => typeof v; let arr = [g]; return arr[0]() }
  `
  for (const optimize of levels(false, 2, 3)) {
    const e = runHost(src, { optimize })
    is(e.f(-1), false, `O${optimize || 0}: false arm keeps boolean identity, not raw 0`)
    is(e.f(1), 1, `O${optimize || 0}: truthy arm stays the genuine number`)
    is(e.t(-1), 'boolean', `O${optimize || 0}: typeof captured false-arm is 'boolean'`)
    is(e.t(1), 'number', `O${optimize || 0}: typeof captured truthy-arm is 'number'`)
  }
})

test('arity: a closure past the inline slots widens the closure signature', () => {
  // A factory's closures over its state, one of nine parameters called directly
  // and one of nine handed on as a value, a rest closure past eight fixed: the
  // one closure signature is as wide as the widest needs (plan/scope.js resolveClosureWidth).
  const src = `const make = (n) => {
      const q = new Float64Array(9)
      function points(a, b, e1, o1, e2, o2, e3, o3, e4) {
        q[0] = a; q[1] = Math.abs(e1 + o1); q[2] = Math.abs(e2 + o2); q[3] = Math.abs(e3 + o3); q[4] = Math.abs(e4)
        q[5] = Math.abs(e3 - o3); q[6] = Math.abs(e2 - o2); q[7] = Math.abs(e1 - o1); q[8] = b
      }
      const wide = (a, b, c, d, e, f, g, h, i, j) => a - b + c - d + e - f + g - h + i - j + n
      const tail = (a, b, c, d, e, f, g, h, ...r) => a + h + r.length * 100 + (r[0] ?? 0)
      return { run(x) { points(x, x + 1, 1, 2, 3, 4, 5, 6, 7); let s = 0; for (let k = 0; k < 9; k++) s += q[k]; return s }, wide, tail }
    }
    const fns = [make(3).wide, (a) => a]
    export const run = (x) => make(1).run(x)
    export const call = (k, x) => fns[k & 1](x, 1, 2, 3, 4, 5, 6, 7, 8, 9)
    export const rest = (x) => make(0).tail(x, 1, 2, 3, 4, 5, 6, 7, 8, 9) + make(0).tail(x, 1, 2, 3, 4, 5, 6, 7)`
  const want = oracle(src)
  for (const optimize of [false, true, 'size', 'speed']) {
    const e = runHost(src, { optimize })
    for (const x of [0, 2.5, -7]) {
      is(e.run(x), want.run(x), `${optimize}: run(${x})`)
      is(e.call(0, x), want.call(0, x), `${optimize}: a ten-parameter closure held as a value`)
      is(e.call(1, x), want.call(1, x), `${optimize}: a one-parameter closure called with ten`)
      is(e.rest(x), want.rest(x), `${optimize}: eight fixed and a rest`)
    }
  }
  // (a longer call elsewhere, of a builtin, a plain function or a closure, gives the signature no slot)
  for (const [form, more] of Object.entries({
    builtin: 'export const more = (x) => Math.max(x, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11)',
    plain: `function far(a, b, c, d, e, f, g, h, i, j, k, l) { let s = 0; for (let q = 0; q < a; q++) s += far(q, b, c, d, e, f, g, h, i, j, k, l); return s + b * 2 + l }
      export const more = (x) => far(x, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11)`,
    closure: 'export const more = (x) => fns[x & 1](x, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11)',
  })) {
    const code = `const fns = [(a, b, c, d, e, f, g, h, i) => a - i, (...r) => r.length * 10 + (r[11] ?? 0)]
      export const call = (k, x) => fns[k & 1](x, 1, 2, 3, 4, 5, 6, 7, 8)
      ${more}`, js = oracle(code)
    for (const optimize of levels(0, 1, 2, 3, 'size')) {
      const e = runHost(code, { optimize })
      for (const x of [0, 1, 4]) is([e.call(0, x), e.call(1, x), e.more(x)], [js.call(0, x), js.call(1, x), js.more(x)], `${form} O${optimize}: ${x}`)
    }
    if (!onKernel()) { wat(code, 0); is(ctx.closure.width, 9, `${form}: nine slots`) }
  }
  // (the nested form, its calls kept as closure calls)
  is(runHost(`export let f = () => {
      let g = (a,b,c,d,e,f,g,h,i) => a + i
      return g(1,2,3,4,5,6,7,8,9)
    }`, { optimize: { sourceInline: false } }).f(), 10, 'nested closure with 9 fixed params')
})

// A call may hand over more values than a closure's signature has slots: a rest parameter, `arguments`
// and a bound function's target count them all, one of fixed parameters drops them past their effects.
test('arity: a closure is called with any number of arguments', () => {
  const ten = '1, 2, 3, 4, 5, 6, 7, 8, 9, 10', told = ten.split(', ').map(v => `at(${v})`).join(', ')
  const src = `let log = ''
    const at = (v) => { log += v; return v }
    const rest = (...r) => r.length + ':' + r.join(), few = (a, b) => a + b + ''
    const all = function () { return arguments.length + ':' + arguments[9] }
    const bound = rest.bind(null, 100, 200)
    const tail = (a, b, c, ...r) => a + '|' + c + '|' + r.length + '|' + r[6]
    const table = [rest, few, all, bound, tail]
    class A { constructor(n) { this.n = n } sum(...r) { let s = this.n; for (const v of r) s += v; return s + '' } }
    class B extends A { sum(a, b, c, d, e, f, g, h, i, j) { return 'b' + (a + j + this.n) } }
    export let call = (k) => { log = ''; const g = table[k]; return g(${told}) + '/' + log }
    export let spread = (k) => { const g = table[k], xs = [${ten}]; return g(...xs, 11, ...xs) }
    export let method = (k) => { const o = k ? new A(1) : new B(2); return o.sum(${ten}) }
    export let own = (k) => { const xs = [0]; if (k) xs.push = (...r) => -r.length; const n = xs.push(${ten}); return n + '/' + xs.join() }
    export let made = (k) => { const g = (...r) => r.length + k + r[8]; const hold = [g, few]; return hold[k & 1](${ten}) + '' }`
  const want = oracle(src)
  for (const optimize of levels(0, 2, true, 3, 'size')) {
    const e = runHost(src, { optimize })
    for (let k = 0; k < 5; k++) for (const f of ['call', 'spread']) is(e[f](k), want[f](k), `O${optimize}: ${f}(${k})`)
    for (let k = 0; k < 2; k++) for (const f of ['method', 'own', 'made']) is(e[f](k), want[f](k), `O${optimize}: ${f}(${k})`)
  }
})

test('arity: a top-level function of 9 params used as a value', () => {
  // `big` stored into an array — a genuine non-devirtualizable escape, so the
  // closure ABI is unavoidable: its trampoline takes all nine slots.
  const src = `let big = (a,b,c,d,e,f,g,h,i) => a + (i === undefined ? 100 : i)
    export let f = () => { let arr = [big]; return arr[0](1,2,3,4,5,6,7,8) + arr[0](1,2,3,4,5,6,7,8,9) }`
  is(runHost(src).f(), oracle(src).f())
})

test('arity ok: closure with 8 fixed params (boundary)', () => {
  const { f } = runHost(`export let f = () => {
    let g = (a,b,c,d,e,f,g,h) => a + b + c + d + e + f + g + h
    return g(1,2,3,4,5,6,7,8)
  }`)
  is(f(), 36)
})

test('arity ok: closure with 7 fixed + rest (boundary)', () => {
  const { f } = runHost(`export let f = () => {
    let g = (a,b,c,d,e,f,g,...r) => a + b + c + d + e + f + g + r.length
    return g(1,2,3,4,5,6,7,8)
  }`)
  is(f(), 29)  // 28 + rest.length=1
})

test('arity ok: top-level func with 8 params used as value', () => {
  const { f } = runHost(`
    let big = (a,b,c,d,e,f,g,h) => a + b + c + d + e + f + g + h
    let apply = (fn) => fn(1,2,3,4,5,6,7,8)
    export let f = () => apply(big)
  `)
  is(f(), 36)
})

// argc-aware rest packing

test('rest closure: argc=0', () => {
  const { f } = runHost(`export let f = () => {
    let g = (...r) => r.length
    return g()
  }`)
  is(f(), 0)
})

test('rest closure: argc=1', () => {
  const { f } = runHost(`export let f = () => {
    let g = (...r) => r.length
    return g(42)
  }`)
  is(f(), 1)
})

test('rest closure: argc=MAX_CLOSURE_ARITY', () => {
  const { f } = runHost(`export let f = () => {
    let g = (...r) => r.length
    return g(1,2,3,4,5,6,7,8)
  }`)
  is(f(), 8)
})

test('rest closure: sum of all args', () => {
  const { f } = runHost(`export let f = () => {
    let sum = (...nums) => {
      let s = 0
      for (let i = 0; i < nums.length; i++) s += nums[i]
      return s
    }
    return sum(1,2,3,4,5,6,7,8)
  }`)
  is(f(), 36)
})

test('rest closure: fixed + rest, rest.length reflects overflow only', () => {
  const { f } = runHost(`export let f = () => {
    let g = (a, b, ...r) => a + b + r.length
    return g(10, 20, 100, 200, 300)
  }`)
  is(f(), 33)  // 10+20+3
})

test('rest closure: fixed + rest, indexing into rest', () => {
  const { f } = runHost(`export let f = () => {
    let g = (a, ...r) => a + r[0] + r[1] + r[2]
    return g(100, 1, 2, 3)
  }`)
  is(f(), 106)
})

// Defaults via UNDEF inline-slot padding

test('defaults closure: omit arg → default fires', () => {
  const { f } = runHost(`export let f = () => {
    let g = (x = 42) => x
    return g()
  }`)
  is(f(), 42)
})

test('defaults closure: provide arg → overrides default', () => {
  const { f } = runHost(`export let f = () => {
    let g = (x = 42) => x
    return g(7)
  }`)
  is(f(), 7)
})

test('defaults closure: partial args, some defaults fire', () => {
  const { f } = runHost(`export let f = () => {
    let g = (a, b = 10, c = 100) => a + b + c
    return g(1)
  }`)
  is(f(), 111)
})

test('defaults closure: all args provided', () => {
  const { f } = runHost(`export let f = () => {
    let g = (a, b = 10, c = 100) => a + b + c
    return g(1, 2, 3)
  }`)
  is(f(), 6)
})

test('defaults closure: default captured from outer', () => {
  const { f } = runHost(`export let f = () => {
    let d = 99
    let g = (x = d) => x
    return g()
  }`)
  is(f(), 99)
})

test('defaults closure: writes in defaults capture the enclosing binding by cell', () => {
  const src = `export function run(provided) {
    var x = 'outside', params, body
    const invoke = (_ = params = function() { return x }) => {
      var x = 'inside'
      body = function() { return x }
    }
    if (provided) invoke(1)
    else invoke()
    return [typeof params, params ? params() : 'skipped', body()]
  }`
  for (const optimize of levels(0, 2, 3)) {
    const inst = jz(src, { jzify: true, optimize })
    for (const arg of [0, 0, 1, 0])
      is(inst.memory.read(inst.exports.run(arg)), arg
        ? ['undefined', 'skipped', 'inside'] : ['function', 'outside', 'inside'])
  }
})

// Mixed fixed + rest + defaults

test('closure mixed: fixed + default + rest', () => {
  const { f } = runHost(`export let f = () => {
    let g = (a, b = 10, ...r) => a + b + r.length
    return g(1)
  }`)
  is(f(), 11)
})

test('closure mixed: fixed + default + rest with args', () => {
  const { f } = runHost(`export let f = () => {
    let g = (a, b = 10, ...r) => a + b + r.length
    return g(1, 20, 100, 200)
  }`)
  is(f(), 23)  // 1+20+2
})

// Spread path: prebuiltArray decode into inline slots

test('spread into closure: small array', () => {
  const { f } = runHost(`export let f = () => {
    let g = (a, b, c) => a + b + c
    let arr = [1, 2, 3]
    return g(...arr)
  }`)
  is(f(), 6)
})

test('spread into closure: rest consumes spread', () => {
  const { f } = runHost(`export let f = () => {
    let g = (...r) => r.length
    let arr = [1, 2, 3, 4, 5]
    return g(...arr)
  }`)
  is(f(), 5)
})

test('spread into closure: mixed literal + spread', () => {
  const { f } = runHost(`export let f = () => {
    let sum = (...n) => {
      let s = 0
      for (let i = 0; i < n.length; i++) s += n[i]
      return s
    }
    let arr = [2, 3]
    return sum(1, ...arr, 4)
  }`)
  is(f(), 10)
})

// A rest parameter that never escapes reads the argument slots; the program's
// results must equal JS's at every level, whichever lowering the rest takes.

const agreesWithJS = (src, args = [0, 1, 7]) => {
  for (const optimize of levels(0, 1, 2)) {
    const js = oracle(src).f
    const { f } = jz(src, { optimize }).exports
    for (const i of args) is(f(i), js(i), `f(${i}) at O${optimize}`)
  }
}

// How many values stand before an argument after a spread is known only as the call runs
// (ECMA-262 13.3.8.1), so from its first spread on a call's arguments are one array's elements
// (src/ast.js placedArgs). One was taken for the parameter at its own place in the written list:
// `f(...[x, 700], 3)` of `(a, b) => (b | 0) + a` answered 4 for 701. Each function has one call
// here: what the compiler knows of a parameter is what its calls agree on.
test('spread call: an argument after a spread is the parameter its place in the whole list names', () => {
  const word = '(a, b) => (b | 0) + a', text = "a + ',' + b + ',' + c"
  const forms = [
    [`const F = ${word}`, 'F(...two, 3)'], [`const F = ${word}`, 'F(...none, x, 3)'], [`const F = ${word}`, 'F(...none, ...two, 3)'],
    [`const F = (a, b, c) => (c | 0) * 100 + (b | 0) + a`, 'F(x, ...two, 3)'], [`const F = (a, b = 5, c = 6) => ${text}`, 'F(...one, 3)'],
    [`const F = (a, ...r) => a + ':' + r.length + r.join()`, 'F(...two, 3, ...none, x)'], [`const F = ((k) => ${word} + k)(1000)`, 'F(...two, 3)'],
    [`class F { constructor(a, b, c) { this.v = ${text} } }`, 'new F(...one, 3).v'], [`class F { m(a, b) { return (b | 0) + a } }`, 'new F().m(...two, 3)'],
    [`class F { static m(a, b) { return (b | 0) + a } }`, 'F.m(...two, 3)'], [`const F = { k: 1, m(a, b) { return (b | 0) + a } }`, 'F.m(...two, 3)'],
    [`const F = ${word}`, 'F.call(null, ...two, 3)'], [`const F = ${word}`, 'F.bind(null, x)(...none, 3)'], [`const F = ${word}`, 'F?.(...two, 3)'],
    [`const F = [${word}, (a, b) => a - b]`, 'F[x & 1](...two, 3)'], [`function* F(a, b) { yield (b | 0) + a }`, 'F(...two, 3).next().value'],
    ['', 'Math.max(...two, x)'], ['', 'String.fromCharCode(...two, 67)'],
    // (a hole of a literal is undefined: a parameter's default takes over)
    [`const F = (a = 5, b = 6, c = 7) => ${text}`, 'F(...[, x], 3)'], [`const F = (...r) => r.length + ':' + r.map(String).join('/')`, 'F(...[,, x], ...[,], 3)'],
    ['', "[...[, x,, 3], 4].map(String).join('/')"],
  ]
  const src = `const none = [], one = [7], two = [10, 70]\n` + forms.map(([decl, call], i) => `${decl}\nexport let f = (x) => ${call}`.replace(/\b[Ff]\b/g, `$&${i}`)).join('\n')
  const js = oracle(src)
  for (const optimize of levels(0, 2, 'size', 'speed')) {
    const m = jz(src, { optimize }).exports
    forms.forEach(([, call], i) => { for (const x of [1, 2.5, 700]) is(m[`f${i}`](x), js[`f${i}`](x), `${call} of ${x} at ${optimize}`) })
  }
})

test('rest view: length and slot reads of 0, 1 and many arguments', () => {
  agreesWithJS(`const len = (...xs) => xs.length
const pick = (...xs) => xs[0] + xs[1] * 10 + (xs[2] === undefined ? 1000 : xs[2] * 100)
export let f = (i) => len() * 100 + len(i) * 10 + len(i, 2, 3) + pick(i, 2) + pick(1, 2, 3)`)
})

test('rest view: a dynamic index past the end or negative is undefined', () => {
  agreesWithJS(`const at = (k, ...xs) => xs[k]
export let f = (i) => (at(0, 5, 6) + at(1, 5, 6)) * 10 + (at(2, 5, 6) === undefined ? 1 : 0) + (at(-1, 5, 6) === undefined ? 2 : 0)`)
})

test('rest view: fixed parameters before the rest', () => {
  agreesWithJS(`const sum = (a, b, ...xs) => { let s = a * 1000 + b * 100; for (let i = 0; i < xs.length; i++) s += xs[i]; return s }
export let f = (i) => sum(1, 2) + sum(1, 2, i) + sum(1, 2, 3, 4, 5)`)
})

test('rest view: for…of iterates the slots', () => {
  agreesWithJS(`const total = (...xs) => { let s = 0; for (const x of xs) s += x; return s }
export let f = (i) => total() * 100 + total(i) * 10 + total(1, 2, 3, 4)`)
})

test('rest view: a method reached through an unknown receiver', () => {
  agreesWithJS(`const mk = () => { const b = { n: 0 }
  b.push = (...xs) => { for (let i = 0; i < xs.length; i++) b.n += xs[i]; return xs.length }
  b.add = (k, ...xs) => { let s = k; for (const x of xs) s += x; b.n += s; return s }
  return b }
const out = mk()
const write = (o, i) => o.push(i) + o.push(1, 2, 3) + o.add(i) * 10 + o.add(1, 2, 3) * 100
export let f = (i) => write(out, i) * 1000 + out.n`)
})

test('rest view: a spread of an array, a typed array or a string into the callee', () => {
  agreesWithJS(`const total = (...xs) => { let s = 0; for (let i = 0; i < xs.length; i++) s += xs[i]; return s * 100 + xs.length }
const codes = (...cs) => { let s = ''; for (let i = 0; i < cs.length; i++) s += cs[i]; return s }
export let f = (i) => { const a = [i, 2, 3]; const t = new Uint8Array([i, 2, 3]); return total(...a) + total(1, ...a) + total(...t) + codes(...'ab').length }`)
})

test('rest view: a spread past the inline slots reads the spill', () => {
  agreesWithJS(`const total = (...xs) => { let s = 0; for (let i = 0; i < xs.length; i++) s += xs[i] * (i + 1); return s * 100 + xs.length + (xs[9] === undefined ? 0 : 1000000) + xs[8] }
const tail = (...xs) => xs[8] * 100 + (xs[9] === undefined ? 1 : 0) + xs[0]
export let f = (i) => { const a = [i, 2, 3, 4, 5, 6, 7, 8, 9]; return total(...a) + total(...a, 10) + tail(...a) }`)
})

test('rest view: the spill survives a spread call the body makes', () => {
  agreesWithJS(`const other = (...ys) => ys.length
const outer = (...xs) => { const a = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]; const n = other(...a); return n * 100 + xs[8] }
export let f = (i) => { const b = [i, 2, 3, 4, 5, 6, 7, 8, 9]; return outer(...b) }`)
})

test('rest view: a rest that escapes stays an array', () => {
  agreesWithJS(`const keep = (...xs) => xs
const alias = (...xs) => { const y = xs; return y.length }
const inner = (a, b, c) => a * 100 + b * 10 + (c === undefined ? 1 : c)
const fwd = (...xs) => inner(...xs)
const grow = (...xs) => { xs.push(9); return xs.length * 10 + xs[xs.length - 1] }
const cap = (...xs) => { const g = () => xs.length; return g() }
export let f = (i) => keep(i, 2).length * 10 + keep(1, 2, 3)[2] + alias(1, 2) * 100 + (Array.isArray(keep(1)) ? 1000 : 0)
  + fwd(i, 2) + fwd(1, 2, 3) + grow(i) + grow(1, 2) + cap(i, 2) + cap()`)
})

test('rest view: an expression body and a direct call', () => {
  agreesWithJS(`const first = (...xs) => xs.length ? xs[0] : -1
export let f = (i) => { const g = (...xs) => xs.length * 10 + (xs.length ? xs[xs.length - 1] : 0); return first() + first(i, 2) * 10 + g() + g(i) + g(1, 2, i) }`)
})

test('rest view: no array is packed at entry', () => {
  // A method closure over its object (watr's ByteBuf), called through an unknown receiver.
  const w = wat(`const mk = () => { const b = { n: 0 }; b.push = (...xs) => { for (let i = 0; i < xs.length; i++) b.n += xs[i]; return xs.length }; return b }
const out = mk()
export let f = (o, i) => o.push(i) + o.push(1, 2, 3) + out.n`)
  const body = funcWat(w, `${T}closure0`)
  ok(!/\$__alloc_hdr/.test(body), 'the view allocates nothing')
  ok(/local\.get \$__a0/.test(body), 'the view reads the argument slots')
})

// HOF + spread combinations

test('HOF: callback with defaults', () => {
  const { f } = runHost(`
    let apply = (fn) => fn()
    export let f = () => {
      let g = (x = 7) => x * 2
      return apply(g)
    }
  `)
  is(f(), 14)
})

test('HOF: callback with rest receives correct count', () => {
  const { f } = runHost(`
    let apply3 = (fn) => fn(1, 2, 3)
    export let f = () => {
      let g = (...r) => r.length
      return apply3(g)
    }
  `)
  is(f(), 3)
})

test('HOF: top-level i32-param func used as value', () => {
  const { f } = runHost(`
    let twice = (n) => n * 2
    let apply = (fn, x) => fn(x)
    export let f = () => apply(twice, 21)
  `)
  is(f(), 42)
})

test('MAX_CLOSURE_ARITY exported value', () => {
  is(MAX_CLOSURE_ARITY, 8)
})

// CLOSURE local unboxing (unboxablePtrs VAL.CLOSURE branch)

test('closure-unbox: direct call with capture works', () => {
  const { f } = runHost(`export let f = (n) => {
    let g = (x) => x + n
    return g(1) + g(2)
  }`)
  is(f(10), 23)
})

test('closure-unbox: passed to inner taking fn (call_indirect rebox path)', () => {
  // `h(g)` reboxes `g` to f64 for the inner closure's f64 param. Inner does
  // call_indirect on it — funcIdx must be preserved through the rebox.
  const { f } = runHost(`export let f = (n) => {
    let g = (x) => x * 2 + n
    let h = (fn) => fn(7)
    return h(g)
  }`)
  is(f(10), 24)
})

test('closure-unbox: escape via array store + indirect call', () => {
  const { f } = runHost(`export let f = (n) => {
    let g = (x) => x + n
    let arr = [g]
    return arr[0](5)
  }`)
  is(f(10), 15)
})

test('closure-unbox: escape via apply (passed across function boundary)', () => {
  const { f } = runHost(`
    export let apply = (fn, x) => fn(x)
    export let f = (n) => {
      let g = (x) => x + n
      return apply(g, 5)
    }
  `)
  is(f(10), 15)
})

test('closure-unbox: multiple unboxed closures with distinct funcIdx', () => {
  const { f } = runHost(`export let f = (n) => {
    let a = (x) => x + n
    let b = (x) => x * n
    let h = (fn, x) => fn(x)
    return h(a, 3) + h(b, 3)
  }`)
  is(f(10), 13 + 30)
})

test('closure-unbox: reassignment disqualifies', () => {
  // unboxablePtrs disqualifies any name with > 0 bare `=` assignments.
  const { f } = runHost(`export let f = (n) => {
    let g = (x) => x + n
    g = (x) => x - n
    return g(5)
  }`)
  is(f(10), -5)
})

test('closure-unbox: nullish comparison disqualifies', () => {
  // `g == null` would lose the nullish NaN representation if `g` were i32.
  const { f } = runHost(`export let f = (n) => {
    let g = (x) => x + n
    if (g == null) return 0
    return g(7)
  }`)
  is(f(10), 17)
})

test('closure-unbox: captured by inner closure still works', () => {
  // Inner `h` captures `g`. Capture serialization in closure.make uses
  // asF64(emit('g')) which must rebox correctly when outer rep is i32.
  const { f } = runHost(`export let f = (n) => {
    let g = (x) => x + n
    let h = (y) => g(y) * 2
    return h(3)
  }`)
  is(f(10), 26)
})

test('closure-unbox: codegen — local declared as i32', () => {
  // Inspect jz's pre-watr structure: `(local $g i32)` is the closure-unbox
  // decision recorded by jz; watr's coalesceLocals/inlineOnce would dissolve
  // the standalone `$g` slot into the surrounding frame.
  // (the closure counts its calls in a local of `f`: one that reads only what never changes is a
  // module function, src/prepare/lift-called.js, and holds no slot)
  const src = `
    export let f = (n) => {
      let c = n
      let g = (x) => { c += 1; return x + c }
      return g(1) + g(2)
    }
  `
  // Value numbering off: it computes the boxed closure once for both calls, which leaves
  // `$g` one use and lets propagation dissolve the slot this pin reads.
  const w = compile(src, { wat: true, optimize: { watr: false, coalesceLocals: false, sourceInline: false, valueNumber: false } })
  const body = funcWat(w, 'f')
  ok(body, '$f present')
  // The unboxed closure is an i32 local the calls box on the way in: `$g`, or its
  // environment temp once the vectorizer's normalizer has lowered the closure's value
  // block to statements and propagation has dissolved the copy `$g = env` that leaves.
  const ptr = body.match(/i64\.extend_i32_u \(local\.get (\$[^\s)]+)\)/)?.[1]
  ok(ptr && body.includes(`(local ${ptr} i32)`), '$g declared as i32 (closure unboxed)')
  ok(!/\(local \$g f64\)/.test(body), '$g not f64')
  const { f } = jz(src, { optimize: { watr: false } }).exports
  const js = oracle(src).f
  for (const n of [0, 0, 10, -1]) is(f(n), js(n), `multi-use captured closure: n=${n}`)
})

test('closure-unbox: o.fn(g) — object-property closure dispatch', () => {
  const { f } = runHost(`export let f = () => {
    let g = (n) => n + 100
    let o = { fn: g }
    return o.fn(5)
  }`)
  is(f(), 105)
})

test('closure-unbox: o.fn(g) — module-level binding', () => {
  // Module-level `let g = (n) => …` is extracted via defFunc into
  // ctx.funcs.list (top-level function).
  const { f } = runHost(`
    let g = (n) => n + 100
    let o = { fn: g }
    export let f = () => o.fn(5)
  `)
  is(f(), 105)
})

test('trampoline arity: closure ABI widens to a table-resident function arity', () => {
  // `pick3` (arity 3) is lifted to a top-level function and used only as a first-class value;
  // the sole indirect call passes 1 arg, so maxCall=1, and a lifted def's param list is never
  // re-observed by the arity scan (it walks bodies, not param lists) so maxDef misses it too.
  const { put, run } = runHost(`
    let pick3 = (a, b, c) => a
    let store = []
    export let put = () => { store[0] = pick3 }
    export let run = (i) => store[i](42)
  `)
  put()
  is(run(0), 42)
})

test('builtin as first-class value: Array.isArray callback (self-compile kernel shape)', () => {
  // watr's optimizer passes the bare builtin to .filter (`kids.filter(Array.isArray)`),
  // so the self-compile kernel must compile it — prepare/entry.js mints an ordinary
  // lifted wrapper for it.
  const { run } = runHost(`
    export let run = (z) => {
      let xs = [[1,2], 3, [4], 's', 7]
      let kids = xs.filter(Array.isArray)
      return kids.length * 10 + (Array.isArray(kids) ? 1 : 0)
    }
  `)
  is(run(0), 21)
})

test('closure-unbox: trivial closure-call program stays compact (post-watr fusedRewrite)', () => {
  if (belowOpt(2)) return  // size pin: the pass under test runs at optimize >= 2
  if (onWasi()) return  // wasi: size pin / wasi module larger due to extra imports
  if (onKernel()) return  // kernel: bytes path is unoptimized (no post-watr fusedRewrite); size pin assumes level-2
  // Pin the post-watr fusedRewrite pass — without it watr's inliner
  // re-introduces a rebox/unbox roundtrip across the closure-body inline
  // boundary. Threshold tracks the ≤252b figure with small headroom.
  const src = `
    let g = (x) => x + 1
    export let f = () => g(41)
  `
  const bytes = compile(src).length
  ok(bytes <= 260, `closure-call probe ${bytes}b — rebox/unbox roundtrip likely re-introduced (>260b)`)
})

test('closure-unbox: no reinterpret/wrap_i64 roundtrip in inlined closure call', () => {
  // After watr inlines the closure body, the call-site `asF64(local.get
  // $g)` (rebox to f64) immediately meets the body's `i32.wrap_i64
  // (i64.reinterpret_f64 …)` (unbox back to envPtr).
  const w = wat(`
    let g = (x) => x + 1
    export let f = () => g(41)
  `)
  const body = funcWat(w, 'f')
  ok(body, '$f present')
  ok(!/i32\.wrap_i64\s*\(\s*i64\.reinterpret_f64/.test(body),
    '$f contains wrap_i64(reinterpret_f64 …) — rebox roundtrip survived')
})

// Compound callees must not be coerced to emitter-table keys. This sparse-array
// IIFE exercises the ordinary closure path; only string callees name emitters.

test('IIFE arrow returning sparse array literal materializes holes as undefined', () => {
  const { f } = runHost(`export let f = () => (p => [, ''])([1])`)
  const r = f()
  is(r.length, 2)
  is(r[0], undefined)
  is(r[1], '')
})

// Arrow whose `{}` body contains a single expression statement: per JS grammar,
// `=> {` is always a block (use `=> ({...})` for an object return), so the body
// must return `undefined`, NOT allocate an empty object.
test('arrow block body with single expression-statement returns undefined', () => {
  // Bare form covered by test262 (statement-body-requires-braces-must-return-explicitly-missing.js)
  const { f } = runHost(`
    var plusOne = v => { v + 1; }
    export let f = () => plusOne(1)
  `, { jzify: true })
  is(f(), undefined)
})

test('arrow block body inside another arrow returns undefined', () => {
  // Nested form: parser elides the `;` wrapper deeper inside; verifies the
  // jzify `=>` normalization fires across nesting depth.
  const { f } = runHost(`export let f = () => {
    var plusOne = v => { v + 1; }
    let r = plusOne(1)
    return r === undefined ? 1 : 2
  }`, { jzify: true })
  is(f(), 1)
})

// A user function used as a property bag — `parse.space = …; parse.step = …` —
// otherwise compiles each `f.prop` to a closure-keyed hash side-table access.

// The esbuild/jessie dialect-override pattern: a property is reassigned, so the
// receiver becomes a `multiProp` dynamic object. SROA must preserve last-write
// semantics and the count side-effect.
const nsReassign = `
  let count = 0
  let parse = (s) => parse.space() + parse.step()
  parse.space = () => (count = count + 1, count)
  parse.step = () => count + 1
  parse.space = () => (count = count + 2, count)
  export let run = (n) => {
    let t = 0
    for (let i = 0; i < n; i = i + 1) t = t + parse.space() + parse.step()
    return t
  }`

test('func-namespace SROA: reassigned slot keeps last-write + side-effects', () => {
  // count: 0→2→4→6; t = (2+3)+(4+5)+(6+7) = 27.
  is(run(nsReassign).run(3), 27)
  is(run(nsReassign).run(0), 0)
  is(run(nsReassign).run(1), 5)
})

test('func-namespace SROA: dynamic property machinery is eliminated', () => {
  if (belowOpt(1)) return  // asserts SROA dissolved dyn-prop machinery — runs at optimize >= 1
  const w = wat(nsReassign)
  ok(!/__dyn_set/.test(w), 'no __dyn_set — reassigned slot dissolved to a global')
  ok(!/__dyn_get/.test(w), 'no __dyn_get — every f.prop access is a global/direct call')
})

test('func-namespace SROA: single-write only-called slot direct-calls, no table', () => {
  // `lex.next` is written once and only ever called → emit direct-calls
  // $lex$next and the dead __dyn_set write is dropped.
  const src = `
    let lex = (s) => lex.next()
    lex.next = () => 7
    export let f = () => lex.next() + lex.next()`
  is(run(src).f(), 14)
  const w = wat(src)
  ok(!/__dyn_set/.test(w), 'no __dyn_set for a single-write only-called slot')
})

// A computed-key write on a function value, `g[k] = v`, addresses the same
// property bag `g.tag = v` writes (the closure-keyed side table): a closure has
// no elements, so no key is an index. Each receiver form against JS at O0, O1
// and O2: a local closure, one with a capture, a module-level arrow and function
// declaration, the read, `in`, `delete`, a numeric key (ToPropertyKey) and a
// call after the write.
test('a computed-key write on a closure is a property write, on every receiver form', () => {
  const SRC = `const g = (x) => x + 1
  function h(x) { return x * 2 }
  export const local = (k, v) => { const c = (x) => x + 1; c[k] = v; return c[k] }
  export const localCall = (k, v) => { const c = (x) => x + 1; c[k] = v; return c(1) + c[k] }
  export const captured = (k, v) => { let n = 0; const c = (x) => x + n; c[k] = v; n = 2; return c(1) * 10 + c[k] }
  export const arrow = (k, v) => { g[k] = v; return g[k] }
  export const arrowCall = (k, v) => { g[k] = v; return g(1) + g[k] }
  export const decl = (k, v) => { h[k] = v; return h[k] + h(2) }
  export const member = (k) => { const c = (x) => x; c[k] = 1; return k in c }
  export const deleted = (k) => { const c = (x) => x; c[k] = 1; delete c[k]; return k in c }
  export const numeric = (v) => { const c = (x) => x; c[7] = v; return c['7'] + c[7] }
  export const overwritten = (k) => { const c = (x) => x; c[k] = 1; c[k] = 2; return c[k] }`
  const host = oracle(SRC)
  const calls = [
    ['local', ['z', 3]], ['localCall', ['z', 3]], ['captured', ['z', 3]],
    ['arrow', ['z', 3]], ['arrow', ['w', 4]], ['arrowCall', ['z', 3]], ['decl', ['z', 3]],
    ['member', ['z']], ['deleted', ['z']], ['numeric', [5]], ['overwritten', ['z']],
  ]
  for (const optimize of levels(0, 1, 2)) {
    const ex = runHost(SRC, { optimize })
    for (const [fn, args] of calls) is(ex[fn](...args), host[fn](...args), `O${optimize}: ${fn}(${args.map(a => JSON.stringify(a)).join(', ')})`)
  }
})

test('func-namespace SROA: cross-module single-write only-called slot direct-calls, no table', () => {
  // subscript's asi.js writes `parse.enter`/`parse.exit` onto parse.js's
  // EXPORTED `parse` — the lift's name must carry parse.js's module prefix
  // (the base function's OWNING module), not asi.js's (the module that
  // TEXTUALLY contains the write). The dead-write matcher used to reconstruct
  // the expected name from the local module's own mangling, so a
  // cross-module lift never matched and both the write and every
  // `parse.enter()`/`parse.exit()` call stayed on the dyn-prop path forever —
  // exactly the hot tokenizer probes this pin catches. Two-module shape: m1
  // exports `lex` and calls its own `.next` slot; m2 (a DIFFERENT module)
  // supplies the single write.
  const code = `import { lex } from './m1.js'
import './m2.js'
export let f = () => lex('x')`
  const modules = {
    './m1.js': `export let lex = (s) => lex.next() + lex.next()`,
    './m2.js': `import { lex } from './m1.js'
lex.next = () => 7`,
  }
  is(run(code, { modules }).f(), 14)
  const w = compile(code, { modules, wat: true })
  ok(!/__dyn_set/.test(w), 'no __dyn_set for a cross-module single-write only-called slot')
  ok(!/__dyn_get/.test(w), 'the call devirtualizes too — no __dyn_get left to read a dropped write')
})

test('func-namespace SROA: escaping namespace keeps the dynamic path correct', () => {
  // `api` escapes via a bare-value alias — the property table could be reached
  // through the alias, so flattening is disqualified; correctness must hold.
  const src = `
    let api = (s) => 0
    api.hit = () => 1
    api.hit = () => 2
    export let f = () => {
      let alias = api
      return alias.hit()
    }`
  is(runHost(src).f(), 2)
})

// A module global written only by unconditional init statements, resolving
// (through aliases/chained assignment/`??=`/`||=`) to one statically-known
// function, collapses every call through it to a direct `call` — no
// call_indirect, no trampoline.

test('devirtGlobalCalls: ??= chain resolves the pre-wrap value (subscript asi.js baseSpace shape)', () => {
  // `const baseSpace = parse._baseSpace ??= parse.space` — asi.js captures
  // the PRISTINE arrow through a `??=` BEFORE wrapping the slot. `saved` must
  // resolve past the compound-assign to the pristine `(x) => x + 1`, not the
  // wrapper that reads it (order matters: the capture runs before the
  // rewrap), and the loop's call through the wrapper must devirtualize too.
  const src = `
    function base() { return 0 }
    base.method = (x) => x + 1
    const saved = base._saved ??= base.method
    base.method = (x) => saved(x) * 2
    export let go = () => {
      let acc = 0
      for (let i = 0; i < 5; i = i + 1) acc = acc + base.method(i)
      return acc
    }`
  is(runHost(src).go(), 30)  // saved=x=>x+1; method=x=>saved(x)*2; Σ(i+1)*2, i=0..4 = 2+4+6+8+10
  ok(!/call_indirect/.test(wat(src)), 'no call_indirect left — both saved() and method() devirtualize')
})

test('devirtGlobalCalls: chained assignment (const x = obj.prop = arrow) resolves the alias', () => {
  // subscript asi.js: `const asi = parse.asi = (a,p,expr,…) => {…}` — the
  // inner `.`-prop write pre-lifts to a named function (flattenFuncNamespaces
  // + prepare's f.prop=arrow lift), but the OUTER declarator's own value is
  // the nested `=` node itself; devirtGlobalCalls must follow that one hop to
  // resolve the bare alias too, not just the property it mirrors.
  const src = `
    function base() { return 0 }
    const alias = base.method = (x) => x * 3
    export let go = () => {
      let acc = 0
      for (let i = 0; i < 5; i = i + 1) acc = acc + alias(i)
      return acc
    }`
  is(runHost(src).go(), 30)  // Σ(i*3), i=0..4 = 0+3+6+9+12
  ok(!/call_indirect/.test(wat(src)), 'no call_indirect — chained assignment resolved through')
})

test('devirtGlobalCalls: raw arrow literal lifted through a bare ??=; value-use of the same global stays a real closure', () => {
  // `g` is never pre-lifted by prepare's defFunc (a bare `g ??= arrow`
  // reassignment is neither a declaration initializer nor a `.`-prop write),
  // so the arrow literal itself must be lifted into a top-level function
  // before its value can resolve. `value` passes the SAME global `g` as a
  // bare VALUE into a generic higher-order call — proving the lift only
  // ADDED a direct-call target for run()'s call site and did not remove or
  // alter the original closure-producing write, which `value` still needs.
  const src = `
    let g
    g ??= (x) => x + 1
    export let go = () => {
      let acc = 0
      for (let i = 0; i < 5; i = i + 1) acc = acc + g(i)
      return acc
    }
    export let keep = (h) => h(9)
    export let value = () => keep(g)`
  const { go, value } = runHost(src)
  is(go(), 15)     // Σ(i+1), i=0..4 = 1+2+3+4+5
  is(value(), 10)  // g(9) through the generic closure param — g is still a real callable value
  // the host's closure trampoline (module/function.js __call_closure) calls
  // through the table by design; the count is of the program's own calls
  const w = wat(src).replace(/\(func \$__call_closure[\s\S]*?\n  \)/, '')
  // Exactly one call_indirect survives — keep()'s generic `h(9)` dispatch (h's
  // identity is a runtime parameter, genuinely unknowable). None come from
  // run()'s g(i), and the count is asserted over the whole module.
  is((w.match(/call_indirect/g) || []).length, 1, 'only keep() generic dispatch remains indirect')
})

// call_indirect devirtualization
// `let f = c ? a : b; f(x)`: a local holding one of two functions and only
// called holds the chosen one's number instead, and each call is the choice
// of direct calls (plan/chosen-calls.js): no table entry, no nullish guard on
// a function value, and each callee inlinable.
test('devirt: two-candidate closure local calls each candidate directly, runtime-correct', () => {
  const src = `
    let dbl = (x) => x * 2
    let sqr = (x) => x * x
    export let main = (n, m) => {
      let f = m > 0 ? dbl : sqr
      let s = 0
      for (let i = 0; i < n; i++) s += f(i)
      return s
    }`
  const w = compile(src, { wat: true, optimize: 3 })
  ok(!/call_indirect/.test(w), 'no indirect call: the chosen function is called directly')
  const { main } = run(src, { optimize: 3 })
  is(main(100, 1), 9900)   // 2*Σ0..99
  is(main(100, -1), 328350) // Σi²
  is(main(0, 1), 0)
})

test('devirt: size preset calls the chosen function directly too, in fewer bytes than a table', () => {
  const src = `
    let dbl = (x) => x * 2
    let sqr = (x) => x * x
    export let main = (m, x) => {
      let f = m > 0 ? dbl : sqr
      return f(x)
    }`
  const w = compile(src, { wat: true, optimize: 'size' })
  ok(!/\(call \$\S*tramp/.test(w) && !/call_indirect/.test(w), 'no trampoline, no indirect call')
  ok(compile(src, { optimize: 'size' }).length < compile(src, { optimize: { level: 'size', callChosenFunctions: false } }).length, 'smaller than the table and its trampolines')
  const { main } = run(src, { optimize: 'size' })
  is(main(1, 21), 42)
  is(main(-1, 5), 25)
})

test('devirt: param-held closure is never devirtualized (unknown candidates)', () => {
  const src = `
    let add1 = (x) => x + 1
    let pass = (g, x) => g(x)
    export let main = (x) => pass(add1, x) + pass((y) => y * 3, x)`
  // pass() may inline entirely; correctness across candidate shapes is the pin.
  const { main } = run(src, { optimize: 3 })
  is(main(4), 17) // (4+1) + (4*3)
})

// nullable mark across captures
// A capture whose parent binding can hold null (`let x = null` later assigned a
// number) must keep its nullable mark inside the closure body — the body's own
// write facts (val NUMBER) would otherwise fold `x == null` to constant false
// and skip the guard.

test('capture nullable: null-compare guard survives recursive closure writes', () => {
  const r = run(`
    export let go = () => {
      let stride = null, ok = true
      function walk(n, d) {
        if (d > 0) walk(n, d - 1)
        if (d === 0) {
          if (stride == null) stride = 3
          else if (stride !== 3) ok = false
        }
      }
      walk(0, 1)
      return (stride === 3 ? 10 : 0) + (ok ? 1 : 0)
    }
  `)
  is(r.go(), 11)
})

test('capture nullable: strict ===null guard inside plain closure', () => {
  const r = run(`
    export let go = () => {
      let x = null
      function set(v) { if (x === null) x = v }
      set(7)
      set(9)
      return x
    }
  `)
  is(r.go(), 7)
})

// IIFE lambda-lifting (liftIIFEs)
// `(params => body)(args)` is hoisted to a top-level function with its free variables
// appended as params and replaced by a DIRECT call — so it never rides the f64-only
// closure ABI (SIMD flows through) and pays no closure alloc/indirect call.
test('IIFE lift: capture-by-value, params, nesting — direct call, no closure table', () => {
  is(runHost('export let f = (a) => (() => a * 2.0 + 1.0)()').f(5), 11, 'captures enclosing a by value')
  is(runHost('export let f = (a) => ((x) => x + a)(10.0)').f(7), 17, 'own param + capture')
  is(runHost('export let f = (a) => (() => (() => a * 3.0)() + 1.0)()').f(2), 7, 'nested IIFE')
  is(runHost('let g = 100.0\nexport let f = () => (() => g + 5.0)()').f(), 105, 'module global stays a global ref, not a capture')
  // A liftable IIFE leaves no closure scaffolding: the lift → direct call → inlineOnce
  // collapses it, so no call_indirect / table-backed closure survives.
  if (!onKernel() && !belowOpt(2))
    ok(!/call_indirect/.test(wat('export let f = (a) => (() => a * 2.0)()')), 'lifted IIFE emits no call_indirect')
})

test('IIFE lift: a mutated capture bails to the closure path, stays correct', () => {
  // x is reassigned inside the IIFE; lifting (by-value param) would lose the write-back,
  // so the lift bails and the closure cell carries it — the visible value is still right.
  is(runHost('export let f = (a) => { let x = a; let y = (() => { x = x + 10.0; return x * 2.0 })(); return x + y }').f(5), 45, 'mutated-capture IIFE: x=15, y=30 → 45')
})

// A free-variable scan reads a name only where it reads a binding
// (analyze-scans.js findFreeVars): a property name, a literal's or a pattern's
// key, an accessor's name, a label, a string or regex literal and a nested
// function's own parameters read none. The IIFE lift took `{ tag: n }`'s key
// for a capture of a later block's `tag`, and passed that binding where it was
// not yet in scope ("'tag' is not in scope"); module/collection.js's
// `allocPtr({ …, tag: 'gbm' })` in an IIFE beside a later `for (const [base,
// tag, insert] of …)` once broke the self-compile the same way.
test('IIFE lift: a name that reads no binding is no capture', () => {
  const src = `const get = (o) => o.tag
    const alloc = ({ tag }) => tag
    export let key = (n) => { const v = (() => ({ tag: n }))().tag; { const tag = 1; n += tag } return v + n }
    export let arg = (n) => { const v = (() => get({ tag: n }))(); { const tag = 1; n += tag } return v + n }
    export let pattern = (n) => { const v = (() => alloc({ tag: n }))(); for (const tag of [1]) n += tag; return v + n }
    export let text = (n) => { const v = (() => 'tag' + n)(); { const tag = 1; n += tag } return v + n }
    export let regex = (n) => { const v = (() => /tag/.test('a' + n) ? 1 : 2)(); { const tag = 1; n += tag } return v + n }
    export let getter = (n) => { const v = (() => ({ get tag() { return n } }))().tag; { const tag = 1; n += tag } return v + n }
    export let param = (n) => { const v = (() => { function h(tag) { return tag + 1 } return h(n) })(); { const tag = 1; n += tag } return v + n }
    export let label = (n) => { const v = (() => { let s = 0; tag: for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) { if (j > i) continue tag; s += n } return s })(); { const tag = 1; n += tag } return v + n }`
  const host = oracle(src)
  for (const optimize of levels(0, 2, 3)) {
    const m = jz(src, { optimize }).exports
    for (const name of Object.keys(host)) is(m[name](3), host[name](3), `${name}(3) at ${optimize}`)
  }
})

// The lifted function is a module function: of the module's bindings it reads the
// top-level ones alone. A loop's or a block's binding at module level was read as a
// global of its name (`for (let i = 0; i < 3; i++) s += (() => i)()` summed 9 under a
// loop before it, the i that loop left, and 0 from level 2); a `var` and a class of a
// function were no bindings of it ("'x' is not in scope", "B is not defined"), a body
// naming `this` had no receiver ("`this` not supported"); and a capture another closure
// writes while the IIFE runs was read as it stood at the call
// (`(() => { inc(); return n })()` answered 0).
test('IIFE lift: a block binding of the module, a var, a class, this, a capture written while it runs', () => {
  const cases = {
    module: `const b = []
      for (let i = 0; i < 3; i++) b.push((() => i)())
      let s = 0
      for (let i = 0; i < 3; i++) s += (() => i * 2)()
      const t = []
      { let k = 7; t.push((() => k)()); k = 8; t.push((() => k)()) }
      { let k = 1; t.push((() => k)()) }
      for (const k of [4, 5]) t.push((() => [k])()[0])
      export let loop = () => b.join() + '|' + s
      export let block = () => t.join()`,
    written: `export let called = () => { let n = 0; const inc = () => { n++ }; return (() => { inc(); return n })() }
      export let order = () => { let n = 1; const inc = () => ++n; return (() => n * 10 + inc() + n * 100)() }
      export let getter = () => { let n = 0; const o = { get v() { n++; return 1 } }; return (() => o.v + n)() }
      export let passed = () => { let n = 0; const inc = () => { n++ }; return ((f) => { f(); return n })(inc) }
      export let each = () => { let n = 0; const xs = [1, 2, 3]; return (() => { xs.forEach(x => { n += x }); return n })() }`,
    declared: `function vf() { var x = 5; return (() => x + 1)() }
      export let varOf = () => vf()
      export let classOf = () => { class B { k() { return 7 } } return (() => new B().k())() }`,
    receiver: `class A { constructor() { this.x = 3 } m() { return (() => this.x * 2)() } }
      export let method = () => new A().m()`,
  }
  for (const [name, src] of Object.entries(cases)) {
    const host = oracle(src)
    for (const optimize of levels(0, 2, 3, 'size', 'speed')) {
      const m = jz(src, { optimize }).exports
      for (const k of Object.keys(host)) is(m[k](), host[k](), `${name}: ${k} at ${optimize}`)
    }
  }
  // (a capture nothing writes still lifts: no closure call)
  if (!onKernel() && !belowOpt(2)) ok(!/call_indirect/.test(wat('export let f = (a) => { let n = a; const g = () => n + 1; return (() => n * 2.0)() + g() }')), 'a capture only read lifts')
})

// Every form of a function has a frame of its own. A generator, a getter and a setter had none, so
// a function called in place in one read the module's binding of its parameter's name
// (`function* F(b) { yield (() => b + 1)() }` under a module `b` of 100 answered 101 for 8), or was
// refused where there is none ("'b' is not in scope").
test('IIFE lift: a generator, a getter and a setter bind their own names', () => {
  const forms = {
    generator: `function* F(b) { yield (() => b + 1)() }\nexport let f = (x) => F(x).next().value`,
    held: `const F = function* (b) { yield (() => b + 1)() }\nexport let f = (x) => F(x).next().value`,
    local: `function* F(x) { const b = x * 2; yield (() => b + 1)() }\nexport let f = (x) => F(x).next().value`,
    loop: `function* F(b) { yield 1; yield (() => { let s = 0; for (let i = 0; i < b; i++) s += i; return s })() }\nexport let f = (x) => { const g = F(x); g.next(); return g.next().value }`,
    method: `class K { *m(b) { yield (() => b + 1)() } }\nexport let f = (x) => new K().m(x).next().value`,
    getter: `export let f = (x) => { const o = { y: x, get v() { const b = this.y; return (() => b + 1)() } }; return o.v }`,
    setter: `export let f = (x) => { const o = { y: 0, set v(b) { this.y = (() => b + 1)() } }; o.v = x; return o.y }`,
    accessors: `class K { constructor() { this.y = 0 } get v() { const b = this.y; return (() => b * 2)() } set v(b) { this.y = (() => b + 1)() } }\nexport let f = (x) => { const k = new K(); k.v = x; return k.v }`,
  }
  for (const [name, form] of Object.entries(forms)) for (const src of [form, 'const b = 100\n' + form]) for (const optimize of levels(0, 2, 'speed'))
    is(jz(src, { optimize }).exports.f(7), oracle(src).f(7), `${name}${src === form ? '' : " under a module's b"} at ${optimize}`)
})

// A module binding made by a factory run once (gl-matrix's `export const rotationTo =
// (() => { const tmp = create(); …; return (out, a, b) => { … } })()`) held a closure:
// every call rode the closure ABI with boxed arguments, and the arrow's parameters, and
// the library's beneath it, kept no kind.
test('once-run factory: a module binding takes the returned arrow, its declarations the module', () => {
  const src = `const make = () => [1, 2, 3]
    export const f = (() => { const a = make(); let n = 0; return (o, x) => { n++; o[0] = a[0] + x; return o[0] + n } })()
    export const g = (x) => { const o = [0]; return f(o, x) + f(o, x) }`
  // the factory's state counts the calls: each level against a module of its own
  for (const optimize of levels(0, 2, 'speed')) {
    const m = jz(src, { optimize }).exports, js = oracle(src)
    for (const x of [1, 2.5, 7]) is(m.g(x), js.g(x), `g(${x}) at ${optimize}`)
  }
  if (!onKernel() && !belowOpt(2)) ok(!/call_indirect/.test(wat(src)), 'the binding is a function: no closure call')
  // (a factory returning the arrow among other statements, with a parameter, or with an argument stays a closure, and right)
  for (const keep of [
    `export const f = (() => { let n = 0; if (n) return () => 1; return (x) => x + (++n) })()`,
    `export const f = ((k) => { return (x) => x + k })(3)`,
    `export const f = (() => { const x = 2; return (x) => x * 2 })()`,
  ]) {
    const src2 = keep + '\nexport const g = (v) => f(v) + f(v)'
    for (const optimize of levels(0, 2, 'speed')) is(jz(src2, { optimize }).exports.g(5), oracle(src2).g(5), `${optimize}: ${keep.slice(17, 50)}`)
  }
})

test('once-run factory: a program\'s module takes the lift the entry takes', () => {
  const quat = `export const create = () => [0, 0, 0, 1]
    export const rotationTo = (() => { const tmp = create(); let calls = 0; return (out, a, b) => { calls++; tmp[0] = a[0] * b[1] - a[1] * b[0]; out[0] = tmp[0]; out[1] = calls; return out } })()`
  const src = `import { create, rotationTo } from './quat.js'
    export const g = (x) => { const o = create(), a = [x, 2, 3, 1], b = [4, x, 6, 1]; rotationTo(o, a, b); rotationTo(o, b, a); return o[0] * 100 + o[1] }`
  for (const optimize of levels(0, 2, 'speed')) {
    const m = jz(src, { optimize, modules: { './quat.js': quat } }).exports, js = oracle(quat + '\n' + src.replace(/import[^\n]*\n/, ''))
    for (const x of [1, 2.5]) is(m.g(x), js.g(x), `g(${x}) at ${optimize}`)
  }
  if (!onKernel() && !belowOpt(2)) ok(!/call_indirect/.test(wat(src, { modules: { './quat.js': quat } })), 'the module binding is a function: no closure call')
})

// In V8, `{}` inherits Object.prototype, so `'valueOf' in CONSTANTS` was true and
// `CONSTANTS['valueOf']` returned the inherited method — `let valueOf = 5` resolved to a boxed
// function (emitted 0) and `valueOf = …` errored "Assignment to non-variable". jz.js-ONLY: the
// self-compile kernel's jz objects are prototype-less, so the kernel compiled these correctly
// all along (the bug only bit the compiler running in V8).
test('identifiers named like Object methods resolve as plain variables (proto-less dicts)', () => {
  for (const n of ['valueOf', 'toString', 'hasOwnProperty', 'constructor', 'isPrototypeOf', 'propertyIsEnumerable']) {
    is(run(`export let main = () => { let ${n} = 5; return ${n} }`).main(), 5, `let ${n}`)
    is(run(`export let main = () => { let ${n} = 5; ${n} = ${n} + 2; return ${n} }`).main(), 7, `reassign ${n}`)
    is(run(`let f = (${n}) => ${n} + 1; export let main = () => f(41)`).main(), 42, `param ${n}`)
    is(run(`export let main = () => { let ${n} = 0; for (let i=0;i<5;i++) ${n} = ${n} + i; return ${n} }`).main(), 10, `loop ${n}`)
  }
  is(run('let valueOf = 7; export let main = () => valueOf').main(), 7, 'module-level valueOf')
  is(run('export let valueOf = () => 9; export let main = () => valueOf()').main(), 9, 'export named valueOf')
  is(run('export let main = () => { let toString = 3; { let x = toString + 1; return x } }').main(), 4, 'nested-scope toString')
  is(run('export let main = () => { let o = {valueOf: 5, x: 2}; return o.valueOf + o.x }').main(), 7, 'object property valueOf unaffected')
})

// A write to a captured variable FROM INSIDE the closure body did not join the
// shared cell's type.
test('closure: f64 write from closure body widens an int-initialized captured cell', () => {
  const { f } = run(`export let f = () => {
    let env = 0
    let set = () => { env = 1.5 }
    set()
    return env
  }`)
  is(f(), 1.5)
})

test('closure: one-pole accumulator in returned closure (envelope follower)', () => {
  const { f } = run(`
    let follower = (c) => {
      let env = 0
      return (x) => env = c * env + (1 - c) * x
    }
    export let f = () => {
      let g = follower(0.9)
      let last = 0
      for (let i = 0; i < 100; i++) last = g(0.5)
      return last
    }`)
  ok(Math.abs(f() - 0.49998671930055616) < 1e-12, `expected ≈0.5, got ${f()}`)
})

test('const fn-table dispatch: devirt arms inline value-exact (all 8 ops, negatives)', () => {
  // The devirt br_table inlines tiny pure arm bodies (optimize/index.js
  // devirtConstFnArrayCalls + inlinePureCallExpr). The arms' NaN-guard locals are
  // named x/k — SAME as the caller's variables — which once made the inliner's
  // local rename rewrite the substituted caller args too (self-assign tees,
  // every arm read zeros). Mixed signs + all 8 shapes pin the whole class.
  const opsSrc = `const ops = [
    (x, k) => (x + k) | 0,
    (x, k) => x ^ k,
    (x, k) => Math.imul(x, k | 1),
    (x, k) => (k - x) | 0,
    (x, k) => x ^ (x >>> 7) ^ k,
    (x, k) => ((x << 5) - x + k) | 0,
    (x, k) => ((x << 13) | (x >>> 19)) ^ k,
    (x, k) => (x & k) ^ (x >>> 11),
  ]`
  const body = `export let f = (n) => {
    let x = 0x2545f491 | 0
    for (let i = 0; i < n; i++) x = ops[i & 7](x, (i * 40503) | 0)
    return x
  }`
  const { f } = run(`${opsSrc}\n${body}`)
  const jsOps = new Function(`${opsSrc}; return ops`)()
  const ref = (n) => { let x = 0x2545f491 | 0; for (let i = 0; i < n; i++) x = jsOps[i & 7](x, (i * 40503) | 0); return x }
  for (const n of [1, 8, 64, 1000]) is(f(n), ref(n), `n=${n}`)
})

test('fixed fn-table dispatch: keyed on the index, a missing element throws', () => {
  // A table only ever called by index holds its literal's arrows for good, so
  // the call switches on the index its element read holds (optimize/devirt.js),
  // and an index the table lacks reads undefined, whose call throws TypeError.
  const src = `const ops = [(x, k) => (x + k) | 0, (x, k) => x ^ k, (x, k) => Math.imul(x, k | 1), (x, k) => (k - x) | 0]
const fold = (code, ks, n) => { let x = 7; for (let i = 0; i < n; i++) x = ops[code[i]](x, ks[i]); return x }
export let f = (bad) => {
  const code = new Int32Array(16), ks = new Int32Array(16)
  for (let i = 0; i < 16; i++) { code[i] = i & 3; ks[i] = i * 3 + 1 }
  code[9] = bad
  return fold(code, ks, 16)
}`
  const { f } = run(src)
  const ref = new Function(src.replace('export let f', 'let f') + '; return f')()
  is(f(1), ref(1))
  is(f(3), ref(3))
  for (const bad of [4, 9, -1, 2147483647]) {
    let threw = null
    try { f(bad) } catch (e) { threw = e }
    ok(threw instanceof TypeError, `ops[${bad}](…) throws TypeError`)
  }
  if (belowOpt(2)) return
  // The dispatch reads no closure box and makes no indirect call: the only
  // call_indirect left is the host's closure entry.
  // (a module the host hands no closure has no entry)
  const w = wat(src), entry = hasFunc(w, '__call_closure') ? funcWat(w, '__call_closure') : ''
  is(w.split('call_indirect').length - 1, (entry.match(/call_indirect/g) || []).length,
    'no indirect call outside the host closure entry')
})

test('static const array reads: base/len fold is strip-safe and mutation-gated', () => {
  // A static array's base/len fold (optimize/devirt.js, deleted once it changed no
  // unit) baked them only under the never-resized / never-aliased program facts, and
  // derived the base from the global (assemble's
  // static-prefix-strip rebases pointers AFTER the fold — a baked absolute went
  // stale once, trapping OOB on nested tables).
  const big = run(`const S = "${'x'.repeat(200)}"
const T = [1.5, 2.5, 3.5, 4.5]
export let f = (n) => { let s = 0; for (let i = 0; i < n; i++) s += T[i & 3]; return s + S.length * 0 }`)
  is(big.f(8), 24, 'strip + fold')
  // 2) resize disqualifies: push beyond the static len must be visible
  const grow = run(`const T = [1, 2]
export let f = () => { T.push(7); return T[2] + T.length }`)
  is(grow.f(), 10, 'push growth visible (no baked len)')
  // 3) alias disqualifies: writes through the alias must be visible
  const alias = run(`const T = [1, 2]
let A = T
export let f = () => { A[0] = 9; return T[0] }`)
  is(alias.f(), 9, 'alias write visible (no baked base)')
})

test('const fn-table: element-as-value alias and arity variance stay exact', () => {
  // `ops[1]` read as a VALUE flows to a call site the devirt'd dispatch never sees —
  // the alias route must agree with the table route.
  const src = `const ops = [(x, k) => (x + k) | 0, (x, k) => x ^ k]
let pick = ops[1]
export let f = (n) => {
  let h = 0
  for (let i = 0; i < n; i++) h = ops[i & 1](h, i)
  return h * 10 + pick(3, 1)
}`
  const { f } = run(src)
  // loop: 0 → 0^1=1 → (1+2)|0=3 → 3^3=0; pick(3,1) = 3^1 = 2
  is(f(4), 2)
  ok(!wat(src).includes('__str_concat'), 'numbers at every call, the alias\' own with them: no string path')
  // FAIL-OPEN pin: an alias of closure0 (the `(x+k)|0` element) hands it a text
  // no call of the table does, so it keeps its generic, kind-dispatching '+':
  // the string-concat runtime stays reachable.
  const texts = src.replace('pick = ops[1]', 'pick = ops[0]').replace('pick(3, 1)', `pick('3', '1')`)
  is(run(texts).f(4), 31)
  ok(wat(texts).includes('__str_concat'), 'escaping table: closure body keeps the generic dispatch (no false proof)')

  // arity variance across sites of one table: an omitted trailing arg is undefined
  const { g } = run(`const t = [(x, k) => (x + k) | 0]
export let g = () => t[0](5) + t[0](1, 2)`)
  // t[0](5): k omitted → undefined → (5 + undefined)|0 = 0; t[0](1,2) = 3
  is(g(), 3)
})

test('closure-table call-site param lattice: indexed-only dispatch proves NUMBER params', () => {
  // The dispatch bench's exact shape (bench/dispatch/dispatch.js): a const
  // array of capture-free arrows invoked ONLY through one data-indexed call
  // site.
  const src = `const ops = [(x, k) => (x + k) | 0, (x, k) => x ^ k]
export let f = (n) => {
  let h = 0
  for (let i = 0; i < n; i++) h = ops[i & 1](h, i)
  return h
}`
  const { f } = run(src)
  is(f(4), 0)   // 0 → (0+0)|0=0 → 0^1=1 → (1+2)|0=3 → 3^3=0

  // Structural half only below this line: O0's emit takes the generic path
  // (values above hold at EVERY tier); the proof-shaped codegen exists at
  // optimize >= 2. (Audit #5: the tier guard sits here, after the value
  // asserts, so O0 still exercises the runtime semantics.)
  if (belowOpt(2)) return
  // PIN: the proof reaches codegen — closure0's `x + k` compiles straight to
  // a bare f64.add on the two param locals (no __to_num/kind-dispatch wrapper
  // call in between), and the generic string-concat runtime this class was
  // pulling in for its own sake never gets included at all. (Matched over the
  // whole module, not one named function: closure body names are minted with
  // the compiler's reserved-prefix sentinel (ast.js T = U+E000), not a plain
  // "closure0" identifier, so funcWat's lookup by `$name` doesn't apply here —
  // only closure0's own arm has this exact `(f64.add $__a0 $__a1)` shape.)
  const w = wat(src)
  ok(/\(f64\.add\s*\(local\.get \$__a0\)\s*\(local\.get \$__a1\)\)/.test(w),
    'closure0 param NUMBER proof: (x+k) compiles to a bare f64.add on the raw params')
  ok(!w.includes('__str_concat'), 'closure-table dispatch: no unproven `+` pulls in the string runtime')
})

test('closure-table call-site param lattice, IMPERATIVE-CONSTRUCTION class: proves NUMBER when confined to function bodies', () => {
  // The named follow-on to the const-literal test above (dyn-closure-tables.js
  // scanImperativeClosureTableLatticeCandidates): jessie's subscript `lookup`
  // shape is a `let NAME = []` populated via scattered `NAME[key] = arrow`
  // writes rather than one array literal. Here every write (inside `writer`)
  // and every read (inside `f`, indexed-call only) is confined to ordinary
  // named functions — no module-scope touch — so the param lattice's
  // "early-mergeable" window applies and the proof reaches codegen exactly
  // like the const-literal table above.
  const src = `let tbl = []
function writer() {
  tbl[0] = (x, k) => (x + k) | 0
  tbl[1] = (x, k) => x ^ k
}
export let f = (n) => {
  writer()
  let h = 0
  for (let i = 0; i < n; i++) h = tbl[i & 1](h, i)
  return h
}`
  const { f } = run(src)
  is(f(4), 0)   // same recurrence as the const-literal pin above

  // Structural half only (tier guard after the value asserts — audit #5):
  if (belowOpt(2)) return
  const w = wat(src)
  ok(/\(f64\.add\s*\(local\.get \$__a0\)\s*\(local\.get \$__a1\)\)/.test(w),
    'imperative table, confined to functions: (x+k) compiles to a bare f64.add on the raw params')
  ok(!w.includes('__str_concat'), 'imperative table dispatch: no unproven `+` pulls in the string runtime')
})

test('closure-table call-site param lattice, IMPERATIVE-CONSTRUCTION class: FAIL-OPEN pins', () => {
  // Shapes the imperative param lattice alone would not decide: every answer as in JavaScript, and
  // numbers where each call of the table is in sight:
  const moduleTouch = `let tbl = []
function writer() { tbl[0] = (x, k) => (x + k) | 0; tbl[1] = (x, k) => x ^ k }
writer(), writer()
let seed = tbl[0](1, 2)
export let f = (n) => { let h = seed; for (let i = 0; i < n; i++) h = tbl[i & 1](h, i); return h }`
  is(run(moduleTouch).f(4), 7)
  ok(!wat(moduleTouch).includes('__str_concat'), 'a table the module\'s own statements call as well: every call is seen, its first through numbers')

  const loopBuilt = `let tbl = []
function writer() { for (let c = 0; c < 2; c++) { let cc = c; tbl[cc] = (x, k) => (x + k + cc) | 0 } }
export let f = (n) => { writer(); let h = 0; for (let i = 0; i < n; i++) h = tbl[i & 1](h, i); return h }`
  is(run(loopBuilt).f(4), 8)
  is(run(loopBuilt).f(5), 12)
  ok(!wat(loopBuilt).includes('__str_concat'), 'loop-built table: one closure, numeric at every call, no string path')

  // Alias (subscript's own guarded idiom, `(fn = table[idx]) && fn(args)`):
  //    dyn-closure-tables.js's header comment documents this idiom as SAFE for
  //    IDENTITY devirt — it is NOT safe for a param-KIND proof (the alias
  //    reaches the body through an untracked path), so it disqualifies here,
  //    same reasoning as the const-literal table's own alias pin above.
  const alias = `let tbl = []
function writer() { tbl[0] = (x, k) => (x + k) | 0; tbl[1] = (x, k) => x ^ k }
let pick = null
export let f = (n) => { writer(); pick = tbl[0]; let h = 0; for (let i = 0; i < n; i++) h = tbl[i & 1](h, i); return h + pick('1', '1') }`
  is(run(alias).f(4), 11)
  ok(wat(alias).includes('__str_concat'), 'alias (guarded-idiom shape): fail-open, no false proof')
})

// A call whose callee is an expression, an element of a local array or a call's result, answers
// what the closures it can reach return (src/kind/val-type-of.js VT['()']): a sum of numbers
// adds them. An element past the end is undefined, whose call throws.
test('closures: a call of an array element or of a call\'s result adds the numbers its closures return', () => {
  const src = `const mk = (k) => (x) => x + k
const counter = (v) => () => { v = v + 1; return v }
export let f = (n, w) => {
  const a = [], c = []
  for (let i = 0; i < 4; i++) { a.push(mk(i)); c.push(counter(i * 10)) }
  let s = 0
  try { for (let r = 0; r < n; r++) s += a[r & w](r) + c[r & 3]() + mk(r)(2) }
  catch (e) { return e instanceof TypeError ? [s] : e }
  return s
}`
  const strings = src.replace('a.push(mk(i))', "a.push(i === 2 ? (x) => 'q' + x : mk(i))")
  for (const optimize of levels(0, 1, 2, 3, 'size')) for (const s of [src, strings]) {
    const got = run(s, { optimize }).f, want = oracle(s).f
    for (const [n, w] of [[0, 3], [1, 3], [5, 3], [64, 3], [9, 7]]) is(got(n, w), want(n, w), `O${optimize}: f(${n}, ${w})${s === strings ? ', one closure returns a string' : ''}`)
  }
  for (const level of ownedLevels('speed', 'size')) {
    ok(!/__add_slow|__str_concat/.test(wat(src, { optimize: { level } })), `${level}: numbers added as numbers`)
    ok(/__str_concat/.test(wat(strings, { optimize: { level } })), `${level}: a closure that returns a string keeps the concatenation`)
  }
})

// f.call/apply/bind on a proven function binding lowers statically (prepare
// foldFnCallApplyBind, 2026-07-10): thisArg is dead for jz functions (no
// `this`), kept only for side effects.
test('closures: call/apply/bind static lowering', () => {
  is(run(`let g = (a, b) => a + b; export let f = () => g.call(null, 1, 2)`).f(), 3)
  is(run(`let g = (a, b) => a + b; export let f = () => g.apply(null, [3, 4])`).f(), 7)
  is(run(`let g = (a, b) => a + b; let h = g.bind(null, 10); export let f = () => h(5)`).f(), 15)
  is(run(`let g = (...xs) => xs.length; let h = g.bind(null, 1, 2); export let f = () => h(3)`).f(), 3)
  is(run(`let g = (...xs) => xs.length; let xs = [1, 2, 3]; export let f = () => g.apply(null, xs)`).f(), 3)
  // thisArg side effects are preserved via comma-sequencing
  is(run(`let n = 0; let bump = () => ++n; let g = (a) => a; export let f = () => g.call(bump(), 7) + n * 100`).f(), 107)
  // a user object's own .call property is NOT hijacked
  is(run(`let o = { call: (x) => x * 2 }; export let f = () => o.call(21)`).f(), 42)
})

// A builtin's static function called through `call` or `apply` reads no receiver: the call is the
// function's own, the list spread (prepare/handlers.js foldFnCallApply). `String.fromCharCode.apply(null,
// codes)`, the idiom older than the spread, was refused ("'String' as a value"), and `Math.max.apply`
// failed inside the compiler.
test('closures: call and apply of a builtin\'s static function are its own call', () => {
  const srcs = [
    `export let f = (n) => Math.max.apply(null, [1, n, 3])`,
    `export let f = (n) => Math.max.apply(Math, [1, n, 3]) + Math.min.call(null, 4, n)`,
    `export let f = (n) => String.fromCharCode.apply(null, [72, 105, 48 + n])`,
    `export let f = (n) => String.fromCharCode.apply(String, [72, 105, 48 + n]) + String.fromCharCode.call(null, 33, 48 + n)`,
    `export let f = (n) => { const codes = []; for (let i = 0; i < n; i++) codes.push(65 + i); return String.fromCharCode.apply(null, codes) }`,
    `export let f = (n) => { const b = new Uint8Array(4); b[0] = 72; b[1] = 105; b[2] = 48 + n; return String.fromCharCode.apply(null, b.subarray(0, 3)) }`,
    `export let f = (n) => Object.keys.call(null, { a: 1, b: n }).join() + JSON.stringify.apply(null, [[n, 2]]) + Number.isInteger.call(null, n) + Array.isArray.apply(null, [[n]])`,
    // the receiver's own effects run first
    `let k = 0; const bump = () => ++k; export let f = (n) => Math.max.call(bump(), n, 2) * 10 + k`,
    // a name the program declares is its own, whatever it spells
    `export let f = (n) => { const Math = { max: { apply: (t, xs) => xs.length + n } }; return Math.max.apply(null, [1, 2, 3]) }`,
  ]
  for (const src of srcs) for (const n of [1, 5]) is(run(src).f(n), oracle(src).f(n), `${src.slice(0, 70)}: f(${n})`)
})

// A binding of a function literal holds a function in the literal's own body
// as it does after it (prepare/handlers.js prepDecl): `g.bind(…)` there folds
// to a closure over g.
test('closures: bind of a function inside its own body', () => {
  const src = `const top = (d) => d > 0 ? top.bind(null, 0)() : 7
    export let arrow = (n) => { const g = (d) => d > 0 ? g.bind(null, 0)() : 7; return g(n) }
    export let decl = (n) => { function g(d) { return d > 0 ? g.bind(null, 0)() : 7 } return g(n) }
    export let held = (n) => { const g = (d) => { if (d > 0) { const h = g.bind(null, 0); return h() } return 7 }; return g(n) }
    export let pre = (n) => { const g = (a, b) => a > 0 ? g.bind(null, 0, b + 1)() : b; return g(n, 4) }
    export let atTop = (n) => top(n)`
  const host = oracle(src)
  for (const optimize of levels(0, 2, 3)) {
    const m = jz(src, { optimize }).exports
    for (const name of Object.keys(host)) for (const n of [0, 1]) is(m[name](n), host[name](n), `${name}(${n}) at ${optimize}`)
  }
})

// Function.prototype.bind of any function value (module/function.js `__bound`):
// the bound function calls the target with the receiver and the arguments bound,
// then its own, its length the target's less the bound count.
test('closures: bind of any function value', () => {
  const src = `const top = (a, b, c) => a * 100 + b * 10 + c
    function decl(a, b) { return a - b }
    export let param = (n) => { const h = (cb) => cb.bind(null, 1); const g = (a, b) => a * 10 + b; return h(g)(n) }
    export let method = (n) => { const o = { k: n, m() { return this.k } }; const b = o.m.bind(o); return b() }
    export let other = (n) => { const o = { k: n, m(a) { return this.k + a } }; return [o.m.bind({ k: 100 })(1), o.m.bind(o, 2)()].join() }
    export let element = (n) => { const fs = [(a) => a + 1, (a) => a * 2]; return fs[n % 2].bind(null, n)() }
    export let twice = (n) => { const h = (cb, x) => cb.bind(null, x); return h(h(top, 1), 2)(n) }
    export let lengths = (n) => { const h = (cb, ...x) => cb.bind(null, ...x); const g = (a, b) => a
      return [h(top).length, h(top, 1).length, h(top, 1, 2, 3, 4).length, h(h(top, 1), 1).length, g.bind(null, n).length, top.bind(null).length, decl.bind(null, n).length, decl.bind(null, n)(1)].join() }
    export let rest = (n) => { const g = (...r) => r.join(); const h = (cb) => cb.bind(null, 1, 2); return h(g)(3, n) }
    export let many = (n) => { const g = (a, ...r) => a + ':' + r.join(); const h = (cb) => cb.bind(null, 1, 2, 3, 4, 5, 6); return h(g)(7, 8, 9, n) }
    export let spreadCall = (n) => { const g = (...r) => r.length; const h = (cb) => cb.bind(null, 1, 2); const xs = [1, 2, 3, 4, 5, 6, 7, 8, n]; return h(g)(...xs) }
    export let spreadArgs = (n) => { const g = (a, b, c) => a + b + c; const h = (cb, xs) => cb.bind(...xs); return h(g, [null, 1, 2])(n) }
    export let defaults = (n) => { const g = (a, b = 7) => a + b; const h = (cb) => cb.bind(null, n); return h(g)() }
    export let kind = (n) => { const h = (cb) => cb.bind(null); return typeof h((a) => a) }
    export let own = (n) => { const o = { bind(x) { return () => x * 3 } }; const g = (a) => a + 1; const h = (r) => r.bind(null, n); return h(o)() + h(g)() }
    export let loop = (n) => { const g = (a, b) => a + b; const h = (cb) => cb.bind(null, 1); const b = h(g); let s = 0; for (let i = 0; i < 100000; i++) s += b(i); return s }
    export let made = (n) => { const g = (a, b) => a + b; const h = (cb, x) => cb.bind(null, x); let s = 0; for (let i = 0; i < 1000; i++) s += h(g, i)(n); return s }
    export let out = (n) => { const g = (a, b) => a * 10 + b; const h = (cb) => cb.bind(null, n); return h(g) }
    export let host = (g) => { const h = (cb) => cb.bind(null, 1); return h(g)(2) }
    export let members = (n) => { const k = (x) => x; const a = [k]; const j = (x) => x * 2
      return [typeof a[0].bind, typeof a[0].call, typeof k.apply, k.bind === j.bind, k.call === k.apply, k.call.length, k.apply.length, k.bind.length, a[0].bind ? 1 : 0].join() }
    export let detached = (n) => { const g = (a, b) => a * 10 + b; const c = g.call, p = g.apply, b = g.bind
      return [c.call(g, null, 1, n), p.call(g, null, [2, n]), b.call(g, null, 3)(n), b.call(g, null, 1).length].join() }
    export let plain = (n) => { const g = (a) => a; const c = g.call; try { return c(1) } catch (e) { return e.name } }
    export let ownMember = (n) => { const g = (a) => a; g.call = n; return g.call }
    export let mixedMember = (n) => { const xs = [(a) => a, { call: 5 }]; return [typeof xs[n % 2].call, xs[1].call].join() }
    export let missing = (n) => { const xs = [(a) => a]; try { return typeof xs[n].bind } catch (e) { return e.name } }`
  const host = oracle(src)
  const hostFn = (a, b) => a * 10 + b
  for (const optimize of levels(0, 2, 3)) {
    const m = jz(src, { optimize }).exports
    for (const name of Object.keys(host)) {
      // (a WASI host passes no function it can call)
      if (name === 'host' && onWasi()) continue
      const arg = name === 'host' ? hostFn : 3
      const want = host[name](arg), got = m[name](arg)
      if (name === 'out') is(got(5), want(5), `${name} at ${optimize}`)
      else is(got, want, `${name} at ${optimize}`)
    }
  }
})

// ES §14.7.4.7 per-iteration bindings (2026-07-10): a for-head `let` captured
// by a body closure gets a FRESH binding per iteration (copy-in/copy-out
// lowering in prepare; the body-let rides emitLoopFreshBoxed). Uncaptured
// heads keep the single-cell fast path — pay-per-capture.
test('closures: for-head let captures per-iteration binding', () => {
  is(run(`export let f = () => { let fs = []; for (let i = 0; i < 3; i++) fs.push(() => i); return fs[0]() * 100 + fs[1]() * 10 + fs[2]() }`).f(), 12)
  // in-body mutation is visible to that iteration's closure, and the step
  // runs on the NEXT binding (JS ground truth: 135)
  is(run(`export let f = () => { let fs = []; for (let i = 0; i < 6; i += 1) { fs.push(() => i); i += 1 } return fs[0]() * 100 + fs[1]() * 10 + fs[2]() }`).f(), 135)
  is(run(`export let f = () => { let fs = []; for (let i = 0; i < 2; i++) for (let j = 0; j < 2; j++) fs.push(() => i * 10 + j); return fs[0]() + fs[3]() }`).f(), 11)
})

test('closures: for-head initialization writes the original captured bindings', () => {
  for (const setup of ['let bump=()=>{}', 'let bump=()=>{k=4294967296}']) {
    const src = `const a=new Float64Array([2,3,5,7]);export function f(mode){
      const out=[];let last=99;
      for(let j=0,k=0,init=(mode===1?k=4294967296:0);j<3;j++,last=(k+=1)){
        ${setup};if(mode===2)k=4294967296;if(mode===3)bump();out.push(k,a[k])
      }return[out,last]}`
    const expected = oracle(src).f
    for (const optimize of levels(0, 1, 2, 3, 'size')) {
      const actual = jz(src, { optimize }).exports.f
      for (const mode of [0,0,1,2,3,0]) is(actual(mode), expected(mode), `O${optimize}, ${setup}, ${mode}`)
    }
  }
})

test('closures: for-head initializer closures retain their own environment', () => {
  const sources = [
    `export function f(n){const fs=[],log=[];let get;
      for(let i=(log.push(1),0),j=(log.push(2),i+10),init=(get=()=>i,0);i<n;i++,j++){
        fs.push(()=>[i,j]);if(i===0)i+=1
      }return[log,get(),fs.map(f=>f())]}`,
    `export function f(n){const fs=[];
      for(let i,j=(i=0);i<n;i++)fs.push(()=>i);
      return fs.map(f=>f())}`,
    `export function f(n){const fs=[];let get;
      for(let i=0,j=(get=((i)=>()=>i)(17),i+1);i<n;i++)fs.push(()=>[i,j]);
      return[get(),fs.map(f=>f())]}`,
    `export function f(n){let get;
      for(let i=0,j=(get=()=>i,0);i<n;i++){}
      return get()}`,
    `export function f(n){let get;const fs=[];
      for(let i=0,j=0,k=(get=()=>j,0);i<n;i++,j++)fs.push(()=>i);
      return[get(),fs.map(f=>f())]}`,
    `let get;const fs=[];
      for(let i=0,j=0,k=(get=()=>j,0);i<3;i++,j++)fs.push(()=>i);
      export function f(n){return[n,get(),fs.map(f=>f())]}`,
    `export function f(n){const fs=[];
      outer:for(let i=0,j=(i=2);i<n;i++){
        fs.push(()=>i);if(i<3)continue outer;break outer
      }return fs.map(f=>f())}`,
    `const fs=[];for(let i=0,j=(i=2);i<4;i++)fs.push(()=>i);
      export function f(n){return[n,fs.map(f=>f())]}`
  ]
  for (const src of sources) for (const optimize of levels(0, 1, 2, 3, 'size')) {
    const expected = oracle(src).f, actual = jz(src, { optimize }).exports.f
    for (const n of [0,4,4,1,3,0]) is(actual(n), expected(n), `O${optimize}, n=${n}`)
  }
})

test('closures: for-head initializer copies retain Number values', () => {
  const src = `export function f(start){const fs=[];let get;
    for(let i=start,j=(get=()=>i,0);i<2;i++)fs.push(()=>i);
    return[get(),fs.map(f=>f())]}`
  for (const optimize of levels(0, 1, 2, 3, 'size')) {
    const expected = oracle(src).f, actual = jz(src, { optimize }).exports.f
    for (const start of [0,-0,.5,4294967296,NaN,Infinity,1,0])
      is(actual(start), expected(start), `O${optimize}, start=${start}`)
  }
})

test('closures: throwing for-head initializers preserve order and reuse', () => {
  const src = `export function f(fail){const log=[],fs=[];
    const start=()=>{log.push(2);if(fail)throw new Error('head');return 2};
    try{
      for(let i=(log.push(1),0),j=(i=start()),k=(log.push(3),j+1);i<4;i++)fs.push(()=>[i,k]);
      return[log,fs.map(f=>f()),'ok']
    }catch(e){return[log,fs.map(f=>f()),e.message]}
  }`
  for (const optimize of levels(0, 1, 2, 3, 'size')) {
    const expected = oracle(src).f, actual = jz(src, { optimize }).exports.f
    for (const fail of [0,0,1,0,1,0]) is(actual(fail), expected(fail), `O${optimize}, fail=${fail}`)
  }
})

test('closures: captured loop continues finish their own iteration', () => {
  const sources = [
    `export function f(n){const fs=[];
      for(let i=0;i<n;i++){fs.push(()=>i);i++;if(i<3)continue}
      return fs.map(f=>f())}`,
    `export function f(n){const fs=[];
      outer:for(let i=0;i<n;i++){for(let j=0;j<2;j++){fs.push(()=>[i,j]);i++;continue outer}}
      return fs.map(f=>f())}`,
    `export function f(n){const fs=[];
      a:b:for(let i=0;i<n;i++){fs.push(()=>i);i++;if(i<3)continue a;break b}
      return fs.map(f=>f())}`,
    `export function f(n){const fs=[];
      for(let i=0;i<n;i++){for(let j=0;j<3;j++){fs.push(()=>[i,j]);j++;continue}}
      return fs.map(f=>f())}`,
    `export function f(n){const fs=[];
      for(let i=0;i<n;i++){inside:{fs.push(()=>i);i++;if(i<3)continue;break}}
      return fs.map(f=>f())}`,
    `export function f(n){const fs=[];
      for(let i=0;i<n;i++){switch(i){case 0:fs.push(()=>i);i++;continue;default:fs.push(()=>i);break}}
      return fs.map(f=>f())}`,
    `export function f(n){const fs=[];
      for(let i=0;;){fs.push(()=>i);if(++i>=n)break;continue}
      return fs.map(f=>f())}`
  ]
  for (const src of sources) for (const optimize of levels(0, 1, 2, 3, 'size')) {
    const expected = oracle(src).f, actual = jz(src, { optimize }).exports.f
    for (const n of [0,4,4,1,3,0]) is(actual(n), expected(n), `O${optimize}, n=${n}`)
  }
})

test('closures: captured loop exits run finalizers before copying cells', () => {
  const src = `export function f(mode,n){const fs=[],log=[];let status='ok';
    try{outer:for(let i=0;i<n;i++){
      fs.push(()=>i);
      try{
        if(mode===1)continue;
        if(mode===2)break;
        if(mode===3)throw new Error('body');
        if(mode===4)return[fs.map(f=>f()),log,'return'];
        if(mode===5)for(let j=0;j<1;j++)continue outer;
      }finally{i++;log.push(i)}
    }}catch(e){status=e.message}
    return[fs.map(f=>f()),log,status]
  }`
  for (const optimize of levels(0, 1, 2, 3, 'size')) {
    const expected = oracle(src).f, actual = jz(src, { optimize }).exports.f
    for (const [mode,n] of [[0,0],[0,4],[1,4],[1,4],[2,4],[3,4],[4,4],[5,4],[0,1],[3,0],[0,4]])
      is(actual(mode,n), expected(mode,n), `O${optimize}, ${mode}/${n}`)
  }
})

test('closures: captured loop update test and body share the current cells', () => {
  const sources = [
    `export function f(n){let initial;const tests=[],steps=[],bodies=[];
      for(let i=(initial=()=>i++,0);(tests.push(()=>i),i<n);(steps.push(()=>i),i++)){
        bodies.push(()=>i);if(i===0)i++;if(i===2)continue
      }
      return[initial(),tests.map(f=>f()),steps.map(f=>f()),bodies.map(f=>f()),initial(),tests.map(f=>f())]}`,
    `export function f(n){const tests=[],steps=[],bodies=[];
      for(let i=0;(i++,tests.push(()=>i),i<n);(steps.push(()=>i),i++))bodies.push(()=>i);
      return[tests.map(f=>f()),steps.map(f=>f()),bodies.map(f=>f())]}`,
    `export function f(n){const fs=[];
      for(let i=0;i<n;(fs.length?fs[0]():0),i++)fs.push(()=>++i);
      return fs.map(f=>f())}`,
    `const tests=[],steps=[],bodies=[];let initial;
      for(let i=(initial=()=>i++,0);(tests.push(()=>i),i<3);(steps.push(()=>i),i++))bodies.push(()=>i);
      export function f(n){return[n,initial(),tests.map(f=>f()),steps.map(f=>f()),bodies.map(f=>f())]}`
  ]
  for (const src of sources) for (const optimize of levels(0, 1, 2, 3, 'size')) {
    const expected = oracle(src).f, actual = jz(src, { optimize }).exports.f
    for (const n of [0,4,4,1,3,0]) is(actual(n), expected(n), `O${optimize}, n=${n}`)
  }
})

test('closures: captured loop bodies preserve recursive and shadowed bindings', () => {
  const sources = [
    `export function f(n){const fs=[];for(let i=0;i<n;i++){
      const rec=d=>d?i+rec(d-1):0;fs.push(()=>rec(2))
    }return fs.map(f=>f())}`,
    `export function f(n){const fs=[];for(let i=0;i<n;i++){
      const even=d=>d?odd(d-1):i,odd=d=>d?even(d-1):-i;
      fs.push(()=>[even(2),odd(2)])
    }return fs.map(f=>f())}`,
    `export function f(n){const fs=[];for(let i=0;i<n;i++){
      let i=10;const rec=d=>d?i+rec(d-1):0;fs.push(()=>rec(2));i++
    }return fs.map(f=>f())}`,
  ]
  for (const src of sources) for (const optimize of levels(0, 1, 2, 3, 'size')) {
    const expected = oracle(src).f, actual = jz(src, { optimize }).exports.f
    for (const n of [0,1,3,3,2,0,3]) is(actual(n), expected(n), `O${optimize}, n=${n}`)
  }
})

test('closures: captured loop header throws retain the last environment', () => {
  const src = `export function f(mode){const tests=[],steps=[],bodies=[];let status='ok';
    const fail=()=>{throw new Error('header')};
    try{for(let i=0;(tests.push(()=>i),mode===1?fail():i<3);(steps.push(()=>i),i++,mode===2?fail():0))bodies.push(()=>i)}
    catch(e){status=e.message}
    return[tests.map(f=>f()),steps.map(f=>f()),bodies.map(f=>f()),status]
  }`
  for (const optimize of levels(0, 1, 2, 3, 'size')) {
    const expected = oracle(src).f, actual = jz(src, { optimize }).exports.f
    for (const mode of [0,0,1,2,0]) is(actual(mode), expected(mode), `O${optimize}, mode=${mode}`)
  }
})

// A parameter default belongs to its arrow: a loop binding only a default reads
// is captured (a fresh binding per iteration), and a top-level function only a
// default reassigns stays a mutable binding, neither lifted nor devirtualized
// onto its first value.
test('closures: a parameter default captures a loop binding and reassigns a function binding', () => {
  for (const src of [
    `export let run = (n) => { const fs = []; for (let i = 0; i < n; i++) fs.push((x = i) => x); return fs.map(f => f()).join(',') }`,
    `const ns = {}\nfor (let k = 1; k < 3; k++) ns.f = (x = k) => x * 2\nexport let run = (n) => ns.f() + ns.f(n)`,
    `let f = () => 1\nconst g = (x = (f = () => 2)) => 0\nexport let run = (n) => { const a = f(); g(); return a * 10 + f() + n }`,
  ]) for (const optimize of levels(0, 2, 3)) {
    const native = oracle(src).run, wasm = jz(src, { optimize }).exports.run
    for (const n of [0, 1, 4]) is(wasm(n), native(n), `O${optimize} run(${n}): ${src.replace(/\s+/g, ' ').slice(0, 60)}`)
  }
})

// Every assertion below is JS ground truth (value-oracle style) — run the same
// source under Node to reproduce the expected column.
test('closures: module-scope for-of/for-let captures per-iteration binding', () => {
  // The audit's exact repro: module-scope for-of push. Was 22 (both closures
  // read the LAST binding via the shared global); JS truth is 12.
  is(run(`let fs = []; for (let x of [1, 2]) fs.push(() => x); export let f = () => fs[0]() * 10 + fs[1]()`).f(), 12)
  // for-let (classic for-head) sibling, module scope.
  is(run(`let fs = []; for (let i = 0; i < 3; i++) fs.push(() => i); export let f = () => fs[0]() * 100 + fs[1]() * 10 + fs[2]()`).f(), 12)
  // in-body mutation visible to that iteration's closure (boxed-cell class,
  // not just the value-snapshot class) — JS truth 135, same as the
  // function-scope sibling above.
  is(run(`let fs = []; for (let i = 0; i < 6; i += 1) { fs.push(() => i); i += 1 } export let f = () => fs[0]() * 100 + fs[1]() * 10 + fs[2]()`).f(), 135)
  // Nested module-scope loops — each level's binding is independently fresh.
  is(run(`let fs = []; for (let i = 0; i < 2; i++) for (let j = 0; j < 2; j++) fs.push(() => i * 10 + j); export let f = () => fs[0]() + fs[3]()`).f(), 11)
  is(run(`let fs = []; for (let x of [1, 2]) for (let y of [10, 20]) fs.push(() => x * 100 + y); export let f = () => fs[0]() + fs[3]()`).f(), 330)
  // for-in head: string keys, still one fresh binding per key.
  is(run(`let fs = []; let o = { a: 1, b: 2 }; for (let k in o) fs.push(() => k); export let f = () => fs[0]() + fs[1]()`).f(), 'ab')
  // Pay-per-capture: an UNCAPTURED module-scope loop var stays the cheaper
  // single-instance global (no per-iteration cell/local machinery paid for).
  is(run(`let sum = 0; for (let x of [1, 2, 3]) sum += x; export let f = () => sum`).f(), 6)
  // The ledgered P0-2 banked class (closure-in-loop rebinding a dispatch-table
  // slot), module-scope variant: `orig` is captured by the replacement arrow
  // and must resolve to the pre-overwrite value at CALL time, not a stale/
  // shared read. JS truth: lookup.f(2,3) = (2+3) + 1000 = 1005.
  is(run(`
    let lookup = {}
    lookup.f = (a, b) => a + b
    for (const c of [1]) {
      const orig = lookup.f
      lookup.f = (a, b) => orig(a, b) + 1000
    }
    export let f = () => lookup.f(2, 3)
  `).f(), 1005)
})

// A closure a module-scope loop binds to a declaration of its own body (`const
// g = () => i`) reads the loop's per-iteration binding: it stays a closure
// value, where lifting it into a module function (defFunc) named a binding no
// function scope holds ("'i' is not in scope").
test('closures: a module-scope loop body binds a closure that captures its counter', () => {
  for (const optimize of levels(0, 1, 2)) {
    is(run(`let fs = []; for (let i = 0; i < 3; i++) { const g = () => i; fs.push(g) } export let f = () => fs[0]() * 100 + fs[1]() * 10 + fs[2]()`, { optimize }).f(), 12, `const at ${optimize}`)
    is(run(`let fs = []; for (let i = 0; i < 3; i++) { const g = () => 'v' + i; g.tag = 't' + i; fs.push(g) } export let f = () => fs.map(g => g() + g.tag).join()`, { optimize }).f(), 'v0t0,v1t1,v2t2', `with a property at ${optimize}`)
    is(run(`let fs = []; for (const x of [4, 5]) { let g = (d) => x * 10 + d; fs.push(g) } export let f = () => fs[0](1) + fs[1](2)`, { optimize }).f(), 93, `for-of let at ${optimize}`)
    // a closure that reads no loop binding still lifts into a module function
    is(run(`let n = 0; for (let i = 0; i < 3; i++) { const add = (d) => n += d; add(i) } export let f = () => n`, { optimize }).f(), 3, `uncapturing at ${optimize}`)
  }
})

// Reassigned function bindings: a depth-0 `let g = (…) => …` lifts into a FIXED
// named function (defFunc) — sound only while the binding is immutable. JS
// allows reassigning a let/var function binding (even from inside a function);
// lifting one froze callers onto the FIRST value — the module-level reassign
// made later calls silently run the stale arrow (differential vs native: 20
// expected, 15 got), and an in-function reassign errored "'h' is not in scope"
// (the write targeted a binding that no longer existed). Scope-tracked: writes
// to same-named LOCALS don't demote.
test('closures: reassigned module function bindings stay live', () => {
  const r = run(`
    let g = (x) => x + 5
    g = (x) => x + 10
    export let f = () => g(10)
    let h = (x) => x * 2
    export let hval = () => h(10)
    export let swap = () => { h = (x) => x * 3; return h(10) }
    let k = (x) => x - 1
    export let shadowed = () => { let k = (x) => x - 2; return k(10) }
    export let kval = () => k(10)
  `, { memory: 64 })
  is(r.f(), 20, 'module-level reassign: calls run the LAST value, not the lifted first')
  is(r.hval(), 20, 'pre-swap reads the initial arrow')
  is(r.swap(), 30, 'in-function reassign writes the binding and calls the new value')
  is(r.hval(), 30, 'the reassign persists across calls')
  is(r.shadowed(), 8, 'same-named local shadows — does not demote')
  is(r.kval(), 9, 'the un-reassigned module binding stays lifted and correct')
})

// Regression: inside a NESTED closure specifically (top-level functions were
// unaffected), a `let` local whose declaration initializer has no statically
// provable type — here a closure param, itself unresolved at analysis time — and
// which is CONDITIONALLY reassigned to a string literal got typed as STRING
// outright. `+`/`+=` then trusted the STRING classification and skipped
// ToString: on the not-reassigned (number) path, the number's box bits were
// handed straight to the string concat helper — empty output instead of the
// digits.
test('closures: let + conditional-reassign union local concats correctly (both arms)', () => {
  const r = run(`
    export function outer(n) {
      return inner(n)
      function inner(n) {
        let s = n
        if (n < 0) s = 'neg'
        return '' + s
      }
    }
  `)
  is(r.outer(5), '5')
  is(r.outer(150), '150')
  is(r.outer(0), '0')
  is(r.outer(-5), 'neg')
})

test('closures: union local + typeof/isFinite/Object.is guard prints WAT-style tokens (watr print.js shape)', () => {
  // The exact composition that surfaced all three kernel-semantics bugs at once:
  // typeof x === 'number' on a genuine NaN (bug: typeof fast-path), the
  // conditionally-reassigned union local (bug: this test), and the
  // Number.isFinite/Object.is boolean chain (verified elsewhere to be a pure
  // downstream symptom of the typeof bug, not an independent fault) — all
  // inside a nested closure, matching watr's printNode.
  const r = run(`
    export function outer(v) {
      return fmt(v)
      function fmt(raw) {
        let sub = raw
        if (typeof sub === 'number' && (!Number.isFinite(sub) || Object.is(sub, -0)))
          sub = sub !== sub ? 'nan' : sub === Infinity ? 'inf' : sub === -Infinity ? '-inf' : '-0'
        return '' + sub
      }
    }
  `)
  is(r.outer(150), '150')
  is(r.outer(0), '0')
  is(r.outer(-5), '-5')
  is(r.outer(NaN), 'nan')
  is(r.outer(Infinity), 'inf')
  is(r.outer(-Infinity), '-inf')
  is(r.outer(-0), '-0')
})

test('closures: forward capture binds the block-hoisted shadowed decl', () => {
  // JS block hoisting: a closure textually BEFORE `let x` in the same block
  // captures THAT x, not an outer same-named one.
  is(run(`export let main = () => { let x = 100; { let f = () => x; let x = 5; return f() } }`).main(), 5)
  // sibling-block rename (same-arrow sibling blocks share one WASM local space)
  is(run(`export let main = () => { { let x = 1 } { let f = () => x; let x = 7; return f() } }`).main(), 7)
  // write-capture: the closure's write must hit the block's binding, outer stays
  is(run(`export let main = () => { let x = 100; let r = 0; { let g = () => { x = 9 }; let x = 5; g(); r = x }; return r * 1000 + x }`).main(), 9100)
  // no-collision forward capture keeps working
  is(run(`export let main = () => { let f = () => y; let y = 3; return f() }`).main(), 3)
})

test('boolean identity survives every closure-ABI result position', () => {
  // The ftN f64 result is a boxed-value slot: bool results must cross as the
  // true/false ATOM, not 0/1 — through the fn-as-value trampoline (lifted
  // function held in a field), through =>-closure bodies (expression and
  // block), and out to the host (arrays of bools decode as booleans).
  const t = (src) => jz(src).exports.f()
  is(t(`let g = () => true
let o = { m: undefined }
o.m = g
export let f = () => o.m() === true`), true)
  is(t(`let o = { m: undefined }
o.m = (x) => x > 1
export let f = () => o.m(5) === true && typeof o.m(5) === 'boolean'`), true)
  is(t(`let o = { m: undefined }
o.m = (x) => { return x > 1 }
export let f = () => o.m(1) === false`), true)
  is(t(`let flag = true
let o = { m: undefined }
o.m = () => flag
export let f = () => o.m() === true`), true)
  // numeric results keep the plain lane (no boxing tax, no value change)
  is(t(`let o = { m: undefined }
o.m = (x) => x * 2
export let f = () => o.m(21)`), 42)
  // host boundary: bools inside a returned array decode as booleans
  const { exports, memory } = jz(`let o = { m: undefined }
o.m = (x) => x > 1
export let f = () => [o.m(5), o.m(0)]`)
  const arr = memory.read(exports.f())
  ok(arr[0] === true && arr[1] === false, `decoded [${arr}]`)
})

test('closures: mutually-recursive const arrows inside a CLOSURE-compiled function (preboxed cell order)', () => {
  // The mutual pair must live inside a nested closure (not a top-level function): the
  // closure-compile path used to populate ctx.func.preboxed AFTER emitting the body,
  // so each boxed decl re-allocated its cell — the earlier arrow's env kept the entry
  // cell (null) and calls through it silently no-opped.
  const { f } = runHost(`export let f = () => {
    const outer = () => {
      const tag = new Set(['x'])
      const list = (xs, c) => { for (const x of xs) { if (c == null) return null; c = stmt(x, c) } return c }
      const stmt = (x, c) => tag.has('x') && !Array.isArray(x) ? c + x : list(x, c)
      return list([1, [2, 3], 4], 10)
    }
    return outer()
  }`)
  is(f(), 20)
})

test('closures: i32-narrowed param coerces with ES ToInt32 WRAP, not saturation', () => {
  // The param is shift-consumed so inference narrows it to i32; the call passes
  // a value above 2^31. The boundary coercion (asI32) must wrap mod 2^32 like
  // ES ToUint32/ToInt32 — the old bare i32.trunc_sat saturated to INT32_MAX,
  // which corrupted extractF64Bits' static slots for every negative f64
  // (hi-word ≥ 2^31) and read generator `return -1` completions back as null.
  const { f } = runHost(`export let f = () => {
    const hx = (u) => (u >>> 0).toString(16)
    const B = new ArrayBuffer(8); const F = new Float64Array(B); const U = new Uint32Array(B)
    F[0] = -1
    return hx(U[1]) + hx(U[0])
  }`)
  is(f(), 'bff000000')
})

// A static closure environment must not stand when the enclosing function can
// re-enter between two closure calls — the recursive activation overwrites the
// shared static capture slot (outer(2) read 6 instead of 12 at O2/O3).
test('static closure env: re-entrant enclosing function with two call sites reads its own captures', async () => {
  const src = `export function outer(n) { const x = n; const f = () => x * x + x; const a = f(); if (n > 0) outer(n - 1); return a + f() }`
  for (const lvl of levels(0, 2, 3)) {
    const { instance } = await WebAssembly.instantiate(compile(src, { optimize: lvl }))
    is(instance.exports.outer(2), 12, `optimize ${lvl}`)
  }
})

// closure-plan: deep-captured const loses its declaration (banked 2026-08-19) — a
// function-scoped const captured by a closure nested 2+ arrow levels deep, where
// the IMMEDIATE enclosing arrow ('mid') never references the const itself (only a
// closure nested INSIDE mid does). mid's own ClosureEnvPlan
// (src/compile/closure-plan.js) correctly folds the const away (mode 'constant', no
// env slot — mid's body has it as a direct top-level declaration).
//
// First observed only via self-compile (src/wat/assemble.js's
// dedupClosureBodies, commit a6220d95's SENTINEL/isSentinel/mix shape,
// worked around by hoisting to module scope in a9449127) and mis-attributed
// as self-compile-specific — it is not: the shape below reproduces natively,
// no self-compile involved, at every optimize level.
test('closure-plan: constant capture through a non-capturing intermediate arrow', () => {
  const src = `export function outer(x) {
    const S = -2
    const mid = (node) => {
      const inner = () => S
      return inner() + node
    }
    return mid(x)
  }`
  for (const lvl of levels(0, 1, 2, 3))
    is(run(src, { optimize: lvl }).outer(10), 8, `optimize ${lvl}`)
})

test('closure-plan: dedupClosureBodies SENTINEL/isSentinel shape (a6220d95 self-compile trigger)', () => {
  const src = `
    export let classify = (nodes) => {
      const SENTINEL = -2
      const isSentinel = (v) => v === undefined || v === null ||
        (typeof v === 'number' && !Number.isFinite(v))
      const hashOf = (fn) => {
        const walk = (node) => {
          if (isSentinel(node)) return SENTINEL
          if (Array.isArray(node)) {
            let h = 0
            for (const c of node) h = h + walk(c) + 1
            return h
          }
          if (typeof node === 'number') return node * 2
          return 1
        }
        return walk(fn)
      }
      let total = 0
      for (const n of nodes) total += hashOf(n)
      return total
    }
  `
  const { classify } = runHost(src)
  is(classify([1, 2, 3]), 12)
  is(classify([undefined, null, NaN]), -6)
  is(classify([[1, [2, 3]], 4]), 24)
})

test('a builtin used as a value is a lifted arrow of its arity', () => {
  const { exports } = jz(`
    export let a = (xs) => xs.every(Number.isFinite)
    export let b = (xs) => xs.map(Math.round)
    export let c = (xs) => xs.filter(Number.isInteger).length`)
  is(exports.a([1, 2]), true)
  is(exports.a([1, Infinity]), false)
  is(exports.b([1.4, 2.6]).join(), '1,3')
  is(exports.c([1, 1.5, 2]), 2)
})

test('a property arrow dissolves its literal array local like a lifted function', () => {
  // SRoA minted `out#0..2` slot locals for the closure but never installed the
  // flat-object facts on its frame, so `out[0]` resolved nothing.
  const { exports } = jz(`const hcl = { name: 'hcl' }
    hcl.rgb = (h) => { let out = [0, 0, 0]; out[0] = h; return out[0] + out[1] }
    const lit = { rgb: (h) => { const out = [0, 0, 0]; return out[0] + h } }
    export let f = (h) => hcl.rgb(h) * 10 + lit.rgb(h)`)
  is(exports.f(2), 22)
})

test('scalar builtin callbacks retain predicate types and binary parameter counts', () => {
  const src = `export let predicates = () => [true, '1', NaN, Infinity, 2, 2.5].map(Number.isFinite).join()
    export let integers = () => [true, '1', NaN, 2, 2.5].map(Number.isInteger).join()
    export let powers = () => [2, 3, 4].map(Math.pow).join()
    export let absolute = () => [-2, 0, 3].map(Math.abs).join()`
  const js = oracle(src)
  const ex = jz(src).exports
  for (const key of Object.keys(js)) is(ex[key](), js[key](), key)
})

test('call and apply on a closure value invoke it with the remaining arguments', () => {
  // A closure takes no receiver: `fn.call(this, e)` on a stored arrow (an event
  // emitter's dispatch) is the closure's own call after the dropped `this`.
  const src = `
    class E { constructor() { this.list = [] } on(fn) { this.list.push(fn) } emit(e) { let n = 0; for (let fn of this.list) n += fn.call(this, e); return n } }
    class F { constructor() { this.set = new Set() } on(fn) { this.set.add(fn) } sum(a, b) { let n = 0; for (let fn of this.set) n += fn.apply(null, [a, b]); return n } }
    export let go = () => { const e = new E(); e.on((x) => x + 1); e.on((x) => x * 10); const f = new F(); f.on((x, y) => x + y); f.on((x, y) => x * y); return e.emit(2) * 100 + f.sum(2, 3) }`
  for (const optimize of levels(0, 2, 3)) is(runHost(src, { optimize }).go(), 2311, `O${optimize}`)
})

// A spread among the arguments of `call` or `apply`: the receiver and the arguments are read off the one
// array it makes (compile/emit/method-dispatch.js). `o.m.call(o, ...xs)` threw "is not a function".
test('closures: call and apply with a spread, on a value and by name', () => {
  const src = `const o = { k: 5, m(a, b, c) { return this.k * 1000 + a * 100 + (b ?? 0) * 10 + (c ?? 0) }, count: (...xs) => xs.length }
    const own = { call: (...a) => a.length * 100 + a[1], apply: (a, b) => a + b.length }
    const named = (p, q) => p * 10 + q
    let made = 0
    const at = (k) => (made = made * 10 + k, { k })
    export const receiver = (x) => { const xs = [x, 2, 3]; return [o.m.call(o, ...xs), o.m.call({ k: 7 }, 1, ...xs), o.m.call(at(1), ...xs, at(2).k), made] }
    export const inTheList = (x) => [o.m.call(...[{ k: 8 }, x, 2, 3]), o.m.apply(...[{ k: 9 }, [x, 5, 6]]), named.call(...[null, x, 5]), named.apply(...[null, [x, 6]])]
    export const written = (x) => { const xs = [x, 2]; return [(function (a, b) { return a - b }).call(null, ...xs), named.call(null, ...xs), named.apply(null, xs)] }
    export const lengths = (x) => [o.count.call(null, ...[x, x]), o.count.call(null, ...[], x), o.count.call(...[]), o.count.call(...[1]), o.count.apply(...[1])]
    const max = Math.max, only = (p, q) => p - q
    export const names = (x) => [max.call(null, x, 2), max.apply(null, [x, 3]), only.call(...[null, x, 5])]
    export const ownOnes = (x) => { const pick = x > 2 ? own : o.m; return x > 2 ? [pick.call(1, ...[x, 2]), pick.apply(...[x, [1, 2]])] : [pick.call(o, ...[x, 2])] }`
  for (const optimize of levels(0, 2, 3)) {
    const got = run(src, { optimize }), js = oracle(src)
    for (const name of Object.keys(js)) for (const x of [1, 4]) is([...got[name](x)].join(), js[name](x).join(), `O${optimize} ${name}(${x})`)
  }
})

test('closures: a rest-parameter arrow stored as a function property packs its arguments when called', () => {
  const src = 'let C = () => 1; C.s = (...a) => a.length + 4; export let f = () => C.s() * 100 + C.s(1, 2)'
  is(jz(src).exports.f(), 406)
})


test('closures: conditional cell placement preserves shared, nested and recursive captures', () => {
  const src = `let kept = () => -1
    export function shared(flag, x) {
      let n = x; const get = () => n
      if (flag) n += 10
      kept = () => ++n
      return get()
    }
    export function nested(a, b, x) {
      if (a) { if (b) { let n = x; kept = () => ++n; return kept() } }
      else { let n = x * 2; kept = () => ++n; return kept() }
      return -1
    }
    export function recursive(flag, x) {
      if (flag) {
        const even = n => n === 0 ? 1 : odd(n - 1)
        const odd = n => n === 0 ? 0 : even(n - 1)
        kept = () => even(x)
        return odd(x)
      }
      return -1
    }
    export function throwing(flag, x) {
      try {
        if (flag) { let n = x; kept = () => ++n; throw x }
        return -1
      } catch (e) { return e + 1 }
    }
    export function loop(n) {
      const fns = []
      for (let i = 0; i < n; i++) { let x = i; fns.push(() => ++x) }
      let total = 0
      for (const fn of fns) total += fn() * 10 + fn()
      return total
    }
    export function read() { return kept() }`
  for (const optimize of levels(0, 1, 2, 3)) {
    const ex = run(src, { optimize })
    for (const flag of [false, true, true, false]) {
      is(ex.shared(flag, 3), flag ? 13 : 3)
      is(ex.read(), flag ? 14 : 4, 'a cell shared across the branch dominates both paths')
    }
    for (const [a, b, x, value] of [[1, 1, 3, 4], [1, 1, 3, 4], [0, 0, 4, 9], [1, 0, 0, -1]]) {
      is(ex.nested(a, b, x), value)
      is(ex.read(), value === -1 ? 11 : value + 1, 'nested and else-only cells survive a skipped branch')
    }
    is(ex.throwing(true, 7), 8, 'a taken branch throws into its handler')
    is(ex.read(), 8, 'the closure retains its cell across the exception')
    is(ex.throwing(false, 0), -1, 'a skipped branch does not throw')
    is(ex.read(), 9, 'the skipped branch preserves the retained cell')
    for (const n of [0, 1, 1, 4, 0]) {
      is(ex.recursive(true, n), n % 2)
      is(ex.read(), 1 - n % 2, 'mutual recursion captures both initialized cells')
      is(ex.recursive(false, n), -1)
      is(ex.read(), 1 - n % 2, 'skipping recursive declarations retains prior closures')
      is(ex.loop(n), 11 * n * (n + 1) / 2 + n, 'loop captures retain independent iteration cells')
    }
  }
})

// A concise arrow body that is one name returns the function it names: the
// walk of the program's facts takes it as a value (walk-facts.js), and a
// bundled module renames it to its own prefix (prepare/handlers.js).
test('closures: a concise body naming a function returns it as a value', () => {
  const src = `const V = (x) => x + 1\nconst W = (x) => x + 2\nconst get = () => V\nconst pick = (k) => k ? V : W\nexport let f = () => get()(3) * 10 + pick(0)(3)`
  for (const optimize of levels(0, 1, 2, 3)) is(jz(src, { optimize }).exports.f(), 45, `O${optimize}`)
  const modules = { './v.js': `const V = (x) => x + 1\nexport const get = () => V\nexport { V }` }
  const main = `import { get, V } from './v.js'\nexport let f = () => get()(3) * 10 + (get() === V ? 1 : 0)`
  for (const optimize of levels(0, 2)) is(jz(main, { optimize, modules }).exports.f(), 41, `imported, O${optimize}`)
})

// A call through a global bound once to a function is that function's own
// call: devirtGlobalCalls rewrites the site, so the call census, the inliner
// and the parameter proofs read it as a direct call (stdlib's out-buffer
// variants: `frexp.assign = assign`, called as `frexp.assign(x, out, 1, 0)`).
// A global nothing reads once its calls are rewritten, or an alias of one,
// drops its init and leaves the map: the function's address is no longer taken
// by it.
test('devirtGlobalCalls: the site calls the function; a global nothing reads drops its init', () => {
  const nz = `function nz(v, out, s, o) { out[o] = v; out[o + s] = 0; return out }
    function m(v) { return nz(v, [0, 0], 1, 0) }
    m.assign = nz
    const W = [0, 0]`
  const shapes = {
    called: [nz + `\nexport let go = (x) => { m.assign(x, W, 1, 0); return W[0] * 2 + W[1] }`, 6, []],
    alias: [nz + `\nconst nrm = m.assign\nexport let go = (x) => { nrm(x, W, 1, 0); return W[0] * 2 + W[1] }`, 6, []],
    // read at a position only the run knows, the list holds the function (a constant one is its element's local)
    held: [nz + `\nconst keep = [m.assign]\nexport let go = (x) => { m.assign(x, W, 1, 0); return W[0] * 2 + W[1] + (keep[x & 0] ? 1 : 0) }`, 7, [`m${T}assign`]],
    exported: [nz + `\nconst out = m.assign\nexport { out }\nexport let go = (x) => { m.assign(x, W, 1, 0); return W[0] * 2 + W[1] }`, 6, [`m${T}assign`, 'out']],   // `out` reads it, the host reads `out`
  }
  for (const [name, [src, want, kept]] of Object.entries(shapes)) {
    for (const optimize of levels(0, 2, 3)) is(runHost(src, { optimize }).go(3), want, `${name} at ${optimize}`)
    // the host's closure trampoline (__call_closure, a function the host holds) calls through the table by design
    const text = wat(src, { optimize: 0 }).replace(/\(func \$__call_closure[\s\S]*?\n  \)/, '')
    ok(/\(call \$nz/.test(text) && !/call_indirect/.test(text), `${name}: the site calls nz directly`)
    if (!onKernel()) is(JSON.stringify([...(ctx.funcs.globalDevirt?.keys() ?? [])]), JSON.stringify(kept), `${name}: the globals still holding nz`)
  }
})

// The function such a global held is then no value, and a namespace that escaped
// through the global alone is closed: it flattens, its dead write gone. Kept, the
// write took the function's address and its member's, which the call graph, reading
// the program without the global, knew of neither: under a closure table the member's
// trampoline called a function nothing emitted ("'f$two' is not a known function"),
// without one the dynamic-property runtime came for a store nothing reads.
test('devirtGlobalCalls: a namespace that escaped through a dropped global alone flattens', () => {
  const F = `function f() { return 4 }\nf.two = () => 2\nlet A = f\n`
  const shapes = {
    'a closure elsewhere': F + `const h = (g) => g()\nexport let t = (x) => { const k = x; return A() + h(() => k) }`,
    'the member called': F + `export let t = (x) => A() + x + f.two()`,
    'no other use': F + `export let t = (x) => A() + x`,
    // a class's statics are its function's members; the const is one a function above it constructs
    'a class': `class C { constructor() { this.n = 4 } get() { return this.n } static two() { return 2 } }\nconst A = C\nfunction mk() { return new A().get() }\nexport let t = (x) => mk() + x`,
  }
  for (const [name, src] of Object.entries(shapes)) {
    const want = oracle(src).t(3)
    for (const optimize of levels(0, 2, 3)) is(jz(src, { optimize }).exports.t(3), want, `${name} at ${optimize}`)
    ok(!/\$__dyn_set/.test(wat(src, { optimize: 0 })), `${name}: no member of the function is stored`)
  }
})

// A global bound once to a builtin holds the builtin's value wrapper
// (prepare/entry.js).
test('devirtGlobalCalls: a call through a global that holds a builtin is the builtin\'s call', () => {
  const modules = {
    '/main.js': `var fround = (typeof Math.fround === 'function') ? Math.fround : null\nexport default fround`,
    '/polyfill.js': `var VIEW = new Float32Array(1)\nfunction toFloat32(x) { VIEW[0] = x; return VIEW[0] }\nexport default toFloat32`,
    '/index.js': `import builtin from '/main.js'\nimport polyfill from '/polyfill.js'\nvar toFloat32\nif (typeof builtin === 'function') { toFloat32 = builtin } else { toFloat32 = polyfill }\nexport default toFloat32`,
  }
  // more sites than any inliner's budget takes
  const sites = Array.from({ length: 48 }, (_, k) => `s = f32(s * ${1 + k / 64} - x)`).join('; ')
  const shapes = {
    'two sites': [`import f32 from '/index.js'\nexport let f = (x) => f32(x) * f32(x + 1.1)`, x => Math.fround(x) * Math.fround(x + 1.1), true],
    'many sites': [`import f32 from '/index.js'\nexport let f = (x) => { let s = x * 0.5; ${sites}; return s }`, x => { let s = x * 0.5; for (let k = 0; k < 48; k++) s = Math.fround(s * (1 + k / 64) - x); return s }, true],
    'a site in a loop': [`import f32 from '/index.js'\nexport let f = (x) => { let s = 0; for (let i = 0; i < 9; i++) s += f32(x * i); return s }`, x => { let s = 0; for (let i = 0; i < 9; i++) s += Math.fround(x * i); return s }, true],
    'held as a value too': [`import f32 from '/index.js'\nconst apply = (g, v) => g(v)\nexport let f = (x) => f32(x) + apply(f32, x + 1.1)`, x => Math.fround(x) + Math.fround(x + 1.1), false],
  }
  for (const [name, [src, host, dropped]] of Object.entries(shapes)) {
    for (const optimize of levels(0, 2, 3)) {
      const f = jz(src, { modules, jzify: true, optimize }).exports.f
      for (const x of [1.3, -2.75, 1e20, 0]) is(f(x), host(x), `${name} at ${optimize}: f(${x})`)
    }
    const text = compile(src, { modules, jzify: true, optimize: 0, wat: true })
    ok(/f32\.demote_f64/.test(funcWat(text, 'f')), `${name}: the site converts inline`)
    // a value handed on is the wrapper, and a call of that value is the wrapper's
    if (!dropped) continue
    is(JSON.stringify([...(ctx.funcs.globalDevirt?.keys() ?? [])]), '[]', `${name}: no global holds the wrapper`)
    ok(!/bw\d+_math_fround/.test(text), `${name}: the wrapper is not compiled`)
    if (!belowOpt(2)) ok(!/"__jz_alloc"|\(start /.test(compile(src, { modules, jzify: true, optimize: 2, wat: true })), `${name}: no allocator and no start function`)
  }
})

// The same blind spot in a binding's own integer certainty: an integer-initialized binding a closure reassigns
// read back raw, so `v * 2` skipped ToNumber on the string or Boolean the closure stored ('x' came back as
// itself, true as the atom).
test('closure: a value a closure writes into an integer binding converts at a numeric read', () => {
  const src = `export let f = (k) => { let v = 0; let set = () => { v = k > 1 ? 'x' : k > 0 ? true : 3 }; set(); return v * 2 }`
  const want = oracle(src).f
  for (const optimize of levels(0, 2, 3)) {
    const { f } = run(src, { optimize })
    for (const k of [0, 1, 2]) is(f(k), want(k), `f(${k}) at ${optimize}`)
  }
})

// A call through a choice of names is a choice of calls: `(c ? f : g)(x)` runs
// as `c ? f(x) : g(x)`, in the same order, so neither function is held as a
// value (no table, no trampoline) and each call is direct (encode-wav picks
// its sample writer this way: `(float ? f32 : bitDepth === 24 ? i24 : i16)(…)`).
test('closure: a call through a choice of functions calls the chosen one directly', () => {
  const srcs = [
    `function a(x, y) { return x + y } function b(x, y) { return x * y }\nexport let f = (c, x) => (c ? a : b)(x, 3)`,
    `function a(x) { return x + 1 } function b(x) { return x * 2 } function d(x) { return -x }\nexport let f = (c, x) => (c > 1 ? a : c > 0 ? b : d)(x)`,
    `let log = []\nfunction a(x) { log.push('a' + x); return 1 } function b(x) { log.push('b' + x); return 2 }\nlet pick = (c) => { log.push('pick'); return c }\nexport let f = (c, x) => { log.length = 0; (pick(c) ? a : b)(x); return log.join() }`,
  ]
  for (const src of srcs) {
    const want = oracle(src).f
    for (const optimize of levels(0, 2, 3)) { const { f } = run(src, { optimize }); for (const c of [0, 1, 2]) is(f(c, 4), want(c, 4), `f(${c}) at ${optimize}`) }
    ok(!/call_indirect/.test(compile(src, { wat: true })), 'no indirect call')
  }
})

// A callback a factory returns (`makeProcess(t)` → `(a, b) => …`) is a caller
// of its own: a small function it calls in its loops is spliced into its body
// as into a named function's, so the per-element call goes.
test('closure: a small function a returned callback calls in its loop is spliced into it', () => {
  const src = `function wrap(p) { return p - Math.floor(p / (2 * Math.PI) + 0.5) * (2 * Math.PI) }
    function make(t) {
      return function proc(a, b) {
        let s = 0
        for (let i = 0; i < a.length; i++) { b[i] = wrap(a[i] * t); let d = wrap(b[i] - a[i]); s += d }
        return s
      }
    }
    const p = make(3)
    const a = new Float64Array(64), b = new Float64Array(64)
    export let f = (k) => { for (let i = 0; i < 64; i++) a[i] = i * k; return p(a, b) + b[5] + wrap(k) }
    export const g = (k) => { const q = make(k); return (x) => { let s = 0; for (let i = 0; i < 4; i++) { let w = wrap(x * i); s += w } return s + q(a, b) } }
    export let h = (k, x) => g(k)(x)`
  const js = oracle(src)
  for (const optimize of levels(0, 2, 3)) {
    const { f, h } = jz(src, { optimize }).exports
    for (const k of [0, 0.7, 3, -2.5]) { is(f(k), js.f(k), `f(${k}) at ${optimize}`); is(h(k, k + 1), js.h(k, k + 1), `h(${k}) at ${optimize}`) }
  }
  if (belowOpt(2)) return
  const text = wat(src, { optimize: 2 })
  const closures = text.split('\n  (func ').filter(b => /^\$\W?closure/.test(b))
  ok(closures.length && closures.every(b => !/call \$\W?wrap\b/.test(b)), 'no closure calls wrap')
})

// A kernel (a loop of its own) the callback calls stays a function of its own:
// the engine warms it there, where spliced into a host's process() callback it
// ran its loop inside everything else a block does, at half the speed.
test('closure: a kernel a returned callback calls keeps its own function', () => {
  const src = `function gain (d, p) { for (let i = 0; i < d.length; i++) d[i] = d[i] * p.g + p.o; return d }
    const make = () => { const p = { g: 0.5, o: 0 }; return (d, g) => { p.g = g; p.o = 0.25; gain(d, p); return d[0] } }
    const cb = make(), other = make()
    export let f = (n, g) => { const d = new Float64Array(n).fill(2); return cb(d, g) + other(d, 1) + d[n - 1] }`
  const js = oracle(src)
  for (const optimize of levels(0, 2, 3)) for (const [n, g] of [[1, 0.5], [7, -2]]) is(jz(src, { optimize }).exports.f(n, g), js.f(n, g), `f(${n}, ${g}) at ${optimize}`)
  if (belowOpt(2)) return
  // watr splices a one-caller function itself: the plan's own choice is read without it
  const text = wat(src, { optimize: { level: 2, watr: false } })
  ok(/\(func \$gain\b/.test(text) && text.split('\n  (func ').filter(b => /^\$\W?closure/.test(b)).every(b => !/\(loop/.test(b)), 'the loop stays in gain')
})

// Called in the callback's own loop (a kernel per channel, a heap push per bin),
// the kernel splices there: the call is the per-iteration cost the splice removes.
test('closure: a kernel a returned callback calls in its loop splices there', () => {
  const src = `function gain (d, p) { for (let i = 0; i < d.length; i++) d[i] = d[i] * p.g + p.o; return d }
    const make = () => { const p = { g: 0.5, o: 0 }; return (chs, g) => { p.g = g; p.o = 0.25; for (let c = 0; c < chs.length; c++) gain(chs[c], p); return chs[0][0] + chs[chs.length - 1][0] } }
    const cb = make()
    export let f = (n, g) => { const a = new Float64Array(n).fill(2), b = new Float64Array(n).fill(-1); return cb([a, b], g) + a[n - 1] + b[0] }`
  const js = oracle(src)
  for (const optimize of levels(0, 2, 3)) for (const [n, g] of [[1, 0.5], [7, -2]]) is(jz(src, { optimize }).exports.f(n, g), js.f(n, g), `f(${n}, ${g}) at ${optimize}`)
  if (belowOpt(2)) return
  const text = wat(src, { optimize: { level: 2, watr: false } })
  ok(!/call \$gain\b/.test(text), 'no call of gain is left')
})

// A helper whose expression body reads its one parameter before anything but
// literals (`lin2db(env(x))`, env a closure call with effects) splices with the
// argument standing where the parameter is read: it runs where the call ran it.
// The order is the plan's, read without watr (whose macro pass had its own order
// bug, fixed in watr's own tests).
test('closure: a helper reading its parameter first splices with a call for its argument', () => {
  const src = `let k = 1
    const lin2db = (lin) => 20 * Math.log10(Math.max(Math.abs(lin), 1e-10))
    const late = (a) => k * 10 + a
    const bump = () => { k = 5; return 1 }
    const env = (a) => { let e = 0; return (x) => { e += a * (Math.abs(x) - e); return e } }
    const make = () => { const en = env(0.5); return (x, y) => { for (let i = 0; i < x.length; i++) y[i] = lin2db(en(x[i])); return y[x.length - 1] } }
    const p = make()
    export let f = (n) => { const x = new Float64Array(n).fill(0.25), y = new Float64Array(n); return p(x, y) }
    export let g = () => { k = 1; return late(bump()) + lin2db(0.1) }`
  for (const optimize of levels(0, 2, 3)) {
    // p's envelope keeps its state across calls: a fresh host module per level
    const js = oracle(src), m = jz(src, { optimize }).exports
    for (const n of [1, 5]) is(m.f(n), js.f(n), `f(${n}) at ${optimize}`)
    is(jz(src, { optimize: { level: optimize, watr: false } }).exports.g(), js.g(), `g at ${optimize}: bump runs before k is read`)
  }
  if (belowOpt(2)) return
  // watr splices a one-caller function itself: the plan's own choice is read without it
  const text = wat(src, { optimize: { level: 2, watr: false } })
  ok(text.split('\n  (func ').filter(b => /^\$\W?closure/.test(b)).every(b => !/call \$\W?lin2db\b/.test(b)), 'no closure calls lin2db')
})

test('closures: try and finally predeclare recursive block bindings', () => {
  const sources = [
    `export function f(n){try{const scan=x=>x?scan(x-1)+1:0;return scan(n)}finally{n++}}`,
    `export function f(n){let out=0;try{out=1}finally{const scan=x=>x?scan(x-1)+1:0;out+=scan(n)}return out}`,
    `export function f(n){try{throw n}catch(value){const even=x=>x?odd(x-1):true;const odd=x=>x?even(x-1):false;return[even(value),odd(value)]}}`,
    `export function f(n){try{const scan=(x,again=()=>scan(x-1))=>x?again()+1:0;return scan(n)}finally{n++}}`,
  ]
  for(const optimize of levels(0,1,2,3,'size'))for(const src of sources){
    const got=jz(src,{optimize,sourceInline:false}).exports,want=oracle(src)
    for(const n of [0,0,1,4,7,0])is(got.f(n),want.f(n),`recursive protected block O${optimize}, ${n}`)
  }
})

test('closures: protected block captures mutate the declared binding before dependent reads', () => {
  const src=`export function f(flag){const a=[];if(flag)a.push({x:3});let reads=0;
    try{let b=a;function cut(){b=[]}for(let i=0;i<b.length;i++){cut();reads++;return b[i].x};return 'none:'+reads}
    catch(e){return e.name+':'+reads}}`
  for(const optimize of levels(0,1,2,3,'size')){
    const got=jz(src,{optimize,sourceInline:false}).exports,want=oracle(src)
    for(const flag of [0,0,1,1,0,1,0])is(got.f(flag),want.f(flag),`captured protected receiver O${optimize}, ${flag}`)
  }
})

test('closures: protected block shadows stay separate through errors and finalizers', () => {
  const src=`export function f(mode){let value=1,out=[];
    try{const read=()=>value;let value=2;out.push(read());
      try{const read=()=>value;let value=3;out.push(read());if(mode)throw read()}
      finally{const read=()=>value;let value=4;out.push(read())}
    }catch(error){const read=()=>value+error;let value=5;out.push(read())}
    finally{const read=()=>value;let value=6;out.push(read())}
    out.push(value);return out}`
  for(const optimize of levels(0,1,2,3,'size')){
    const got=jz(src,{optimize,sourceInline:false}).exports,want=oracle(src)
    for(const mode of [0,0,1,1,0])is(got.f(mode),want.f(mode),`protected lexical identity O${optimize}, ${mode}`)
  }
})

// A name a closure assigns may change at any call once the closure exists. A
// hoisted function declaration exists from the body's head, before the `let` it
// writes is declared, so the declaration's absent value is not what later reads
// see (test262 async-function/evaluation-body: `assert(called)` after `foo()`);
// a test of the name proves nothing past a call either.
test('closures: an empty literal a closure assigns and fills reads back its keys', () => {
  const srcs = {
    keys: `export function f(k){let o;const h=()=>{o={};o.p=k;o.q=k+1;return o.p+o.q};return h()+o.q}`,
    json: `export function f(k){let o;const h=()=>{o={};o.name='n'+k};h();return JSON.stringify(o)+o.name}`,
    twoClosures: `export function f(k){let o;const h=()=>{o={};o.p=k};const r=()=>o.p*2;h();return r()}`,
  }
  for (const [name, src] of Object.entries(srcs)) {
    const want = oracle(src)
    for (const optimize of levels(0, 1, 2, 3, 'size')) {
      const got = jz(src, { optimize }).exports
      for (const k of [1, 0, 5]) is(got.f(k), want.f(k), `${name} O${optimize}, k=${k}`)
    }
  }
})

test('closures: a binding a closure assigns keeps no straight-line value or proof across calls', () => {
  const srcs = {
    hoisted: `export function f(k){var check=(c)=>{if(!c)return 0;return 1};let called;function foo(){called=k}foo();return check(called)}`,
    hoistedAsync: `export function f(k){var check=(c)=>c?1:0;let called;async function foo(){called=k;await 0}foo();return check(called)}`,
    reassigned: `export function f(k){let x;const set=()=>{x=k};x=0;set();return x}`,
    proofAcrossCall: `export function f(k){let x=k;const clear=()=>{x=null};if(x!=null){clear();return x==null?7:x}return 3}`,
    paramAcrossCall: `export function f(k){const bump=()=>{k=k+1};const before=k;bump();return k-before}`,
  }
  for (const [name, src] of Object.entries(srcs)) {
    const want = oracle(src)
    for (const optimize of levels(0, 1, 2, 3, 'size')) {
      const got = jz(src, { optimize }).exports
      for (const k of [1, 0, 5, -3]) is(got.f(k), want.f(k), `${name} O${optimize}, k=${k}`)
    }
  }
})

// A closure's own binding reads the closure it runs as: no cell, no capture, and a
// self-call is a call of its body. Whatever the closure does with the name.
test('closures: a closure names itself', () => {
  const srcs = {
    fib: `export let f = (n) => { const fib = (i) => i < 2 ? i : fib(i - 1) + fib(i - 2); return fib(n + 7) }`,
    string: `export let f = (n) => { const g = (x) => x === 0 ? 'z' : g(0) + x; return g(n) }`,
    kinds: `export let f = (n) => { const g = (x) => typeof x === 'string' ? x.length : g('abc') + x; return g(n) }`,
    selfKinds: `export let f = (n) => { const g = (x, d) => d > 0 ? g('ab', d - 1) : x + 1; return g(5, 1) + n }`,
    argc: `export let f = (n) => { const g = (x, y) => y === undefined ? g(x, 1) + 1 : x + y; return g(n, 2) + g(n) }`,
    value: `export let f = (n) => { const g = () => g; return g()()() === g ? n : -1 }`,
    held: `export let f = (n) => { const g = (d) => d > 0 ? [g, d] : g; const a = g(1)[0]; return a === g ? n + 1 : -1 }`,
    instances: `export let f = (n) => { const out = []; for (let i = 0; i < n; i++) { const g = (d) => d > 0 ? g(d - 1) + i : i * 2; out.push(g) } let t = 0; for (const h of out) t += h(2); return t }`,
    nested: `export let f = (n) => { const g = (d) => { const k = () => d > 0 ? g(d - 1) : 7; return k() + 1 }; return g(n) }`,
    rebound: `export let f = (n) => { let g = (d) => d > 0 ? g(d - 1) : 1; const h = g; g = (d) => 100; return h(n) }`,
    mutual: `export let f = (n) => { const a = (d) => d > 0 ? b(d - 1) : 1; const b = (d) => d > 0 ? a(d - 1) + 1 : 2; return a(n) }`,
    property: `export let f = (n) => { const o = { g: null }; const g = (d) => d > 0 ? o.g(d - 1) : 5; o.g = g; return o.g(n) }`,
    fn: `export let f = (n) => { const g = function (d) { return d > 0 ? g(d - 1) * 2 : 3 }; return g(n) }`,
    rest: `export let f = (n) => { const g = (d, ...r) => d > 0 ? g(d - 1, ...r, d) : r.length; return g(n, 1) }`,
    fallback: `export let f = (n) => { const g = (d = 2) => d > 0 ? g(d - 1) + 1 : 0; return g() + g(n) }`,
    length: `export let f = (n) => { const g = (d) => d > 0 ? g.length + g(d - 1) : g.length; return g(n) }`,
    returned: `export let f = (n) => { const g = (d) => d > 0 ? g(d - 1) + 1 : n; return g }`,
    generator: `export let f = (n) => { const g = function* (d) { if (d > 0) { yield d; yield* g(d - 1) } }; let t = 0; for (const x of g(n)) t += x; return t }`,
    receiver: `export let f = (n) => { const o = { m() { const g = (d) => d > 0 ? this.k + g(d - 1) : 0; return g(n) }, k: 2 }; return o.m() }`,
    method: `export let f = (n) => { class A { m(d) { const g = (x) => x > 0 ? g(x - 1) + d : 0; return g(3) } } return new A().m(n) }`,
    caught: `export let f = (n) => { const g = (d) => { try { if (d > 2) throw d; return g(d + 1) } catch (e) { return e + 1 } }; return g(n) }`,
    callback: `export let f = (n) => { const g = (d) => d > 0 ? [d].map(x => g(x - 1) + 1)[0] : 0; return g(n) }`,
    declared: `export let f = (n) => { function g(d) { return d > 0 ? g(d - 1) + 1 : h() } function h() { return 9 } return g(n) }`,
    redeclared: `export let f = (n) => { var g = (d) => 1; var g = (d) => d > 0 ? g(d - 1) + 2 : 0; return g(n) }`,
    identity: `export let f = (n) => { const r = []; for (let i = 0; i < 3; i++) { const g = () => g === r[i] ? 1 : 0; r.push(g) } return r[0]() + r[1]() * 10 + r[2]() * 100 }`,
    called: `export let f = (n) => { const g = (d) => d > 0 ? g.call(null, d - 1) + 1 : 0; return g(n) }`,
  }
  for (const [name, src] of Object.entries(srcs)) {
    const want = oracle(src).f
    for (const optimize of levels(0, 1, 2, 3, 'size')) {
      const got = jz(src, { optimize }).exports.f, out = (fn) => { const r = fn(3); return typeof r === 'function' ? r(2) : r }
      is(out(got), out(want), `${name} at ${optimize}`)
    }
  }
  if (onKernel()) return
  const w = compile(srcs.fib, { optimize: 'size', alloc: false, wat: true })
  ok(!/call_indirect/.test(w) && !/\(table/.test(w), 'a self-call needs no table')
})

// A call from another closure's body emits after this closure is planned: what
// the direct calls saw of a parameter says nothing of it.
test('closures: a call from a sibling reaches the parameter', () => {
  const srcs = [
    `export let f = (n) => { const g = (x) => x + 1; const h = () => g('a'); const a = g(n); const b = h(); return [a, b].join() }`,
    `export let f = (n) => { const g = (x) => x + 1; const h = (y) => g(y); const a = g(n); const b = h('s'); return [a, b].join() }`,
    `export let f = (n) => { const g = (x, y) => y === undefined ? 1 : y + x; const h = (y) => g(y); return g(n, 2) + h(3) }`,
    `export let f = (n) => { const g = (x) => x[0]; const h = () => g([9]); return g(new Float64Array([n])) + h() }`,
    `export let f = (n) => { const g = (x) => x + 1; const h = () => { const k = () => g('deep'); return k() }; return g(n) + h() }`,
  ]
  for (const src of srcs) { const want = oracle(src).f; for (const optimize of levels(0, 2, 3, 'size')) is(jz(src, { optimize }).exports.f(3), want(3), `${src.slice(23, 80)} at ${optimize}`) }
})

// A closure its binding hands on (an argument, a builtin's callback, a store, a
// return, a copy, `bind`, `call`, `apply`), or calls in a form the call-site
// rows do not record (a spread, an optional call), runs for callers the rows
// never see: its direct calls say nothing of its parameters.
test('closures: a closure its binding hands on takes its parameters from every caller', () => {
  const srcs = {
    argument: `export let f = (n) => { const g = (a, b) => a + b; const h = (cb) => cb('x', n); return g(1, 2) + h(g) }`,
    callback: `export let f = (n) => { const g = (a) => a + 1; return g(n) + ['x', 'y'].map(g).join() }`,
    call: `export let f = (n) => { const g = (a, b) => a + b; const h = (cb) => cb.call(null, 'x', n); return g(1, 2) + h(g) }`,
    apply: `export let f = (n) => { const g = (a, b) => a + b; const h = (cb) => cb.apply(null, ['x', n]); return g(1, 2) + h(g) }`,
    object: `export let f = (n) => { const g = (a, b) => a + b; const o = { g }; return g(1, 2) + o.g('x', n) }`,
    array: `export let f = (n) => { const g = (a, b) => a + b; const a = [g]; return g(1, 2) + a[0]('x', n) }`,
    bound: `export let f = (n) => { const g = (a, b) => a + b; const k = g.bind(null, 'x'); return g(1, 2) + k(n) }`,
    captures: `export let f = (n) => { const m = n * 2; const g = (a, b) => a + b + m; const h = (cb) => cb('x', n); return g(1, 2) + h(g) }`,
    returned: `export let f = (n) => { const g = (a, b) => a + b + n; return g(1, 2) > 3 ? g : 'none' }`,
    copy: `export let f = (n) => { const g = (a, b) => a + b; const k = g; const h = (cb) => cb('x', n); return g(1, 2) + h(k) }`,
    choice: `export let f = (n) => { const g = (a, b) => a + b; const h = (cb) => cb('x', n); return g(1, 2) + h(n > 0 ? g : (a, b) => 0) }`,
    spread: `export let f = (n) => { const g = (a, b) => a + b; const xs = ['x', n]; return g(1, 2) + g(...xs) }`,
    optional: `export let f = (n) => { const g = (a, b) => a + b; return g(1, 2) + g?.('x', n) }`,
    typed: `export let f = (n) => { const g = (a) => a[0]; const h = (cb) => cb([7, 8]); return g(new Float64Array([n])) + h(g) }`,
    table: `const ops = [(a, b) => a + b, (a, b) => a - b]
      export let f = (n) => { const xs = ['x', n]; return ops[0](1, 2) + ops[n & 1 ? 0 : 1](...xs) }`,
  }
  const out = (fn) => { const r = fn(3); return typeof r === 'function' ? r('x', 2) : r }
  for (const [name, src] of Object.entries(srcs)) {
    const want = out(oracle(src).f)
    for (const optimize of levels(0, 1, 2, 3, 'size')) is(out(jz(src, { optimize }).exports.f), want, `${name} at ${optimize}`)
  }
  const direct = `export let f = (n) => { const g = (a, b) => a + b; return g(1, 2) + g(n, 4) }`
  for (const optimize of levels(0, 2, 'size')) {
    is(jz(direct, { optimize }).exports.f(3), 10, `only called at ${optimize}`)
    if (!onKernel()) ok(!wat(direct, { optimize }).includes('__str_concat'), `only called: numeric parameters at ${optimize}`)
  }
})

// The host's call of a closure links for a closure of the module that escapes,
// not for an id the summary marked on a closure that was inlined away.
test('closures: no host call of a closure that stays inside', () => {
  if (onKernel()) return
  const src = `export let f = (n) => { const a = [3, 1, 2]; a.sort((p, q) => p - q); const g = (d) => d > 0 ? g(d - 1) + n : 0; return g(a[0]) }`
  const w = compile(src, { optimize: 'size', alloc: false, wat: true })
  ok(!/__jz_call_closure/.test(w) && !/call_indirect/.test(w), 'no trampoline')
  for (const optimize of levels(0, 2, 'size')) is(jz(src, { optimize }).exports.f(4), oracle(src).f(4), `at ${optimize}`)
})

// A call inside a closure passes the closure's own values (a decoder's method
// reads a field, `n = hu & 0x1f`, and calls a module helper with it): the
// lattices that choose the helper's parameter words read them from that
// closure's body, so the helper takes the field as an i32, as it would from
// a function's body.
test('closures: a helper called from a closure takes its integer arguments as words', () => {
  const src = `function g(out, n, sh) {
      let s = 0
      for (let i = 0; i < n; i++) { s = (s + (out[i] >> sh)) | 0; if (s > 1000) s -= out[n - i] }
      for (let i = n - 1; i >= 0; i--) { s = (s ^ (out[i] << sh)) | 0; if (s < -1000) s += out[i >> 1] }
      return s
    }
    export function make(len) {
      const buf = new Int32Array(len)
      for (let i = 0; i < len; i++) buf[i] = Math.imul(i, 40503) >> 3
      const step = (bb) => { const hu = bb[0], n = hu & 0x1f, sh = (hu >> 5) & 0xf; return g(buf, n, sh) + g(buf, 31, 0) }
      return { step }
    }
    export const run = (x) => make(64).step([x])`
  const want = oracle(src).run
  let at2
  for (const optimize of levels(0, 2, 3, 'size')) {
    const m = jzWat(src, { optimize })
    if (optimize === 2) at2 = m
    for (const x of [0, 1, 31, 100, 511, 4095, -1, 2.5, NaN])
      is(m.fresh().exports.run(x), want(x), `run(${x}) at ${optimize}`)
  }
  if (belowOpt(2)) return
  ok(/\(param \$n[^\s)]* i32\)/.test(funcWat(at2 ? at2.wat : wat(src, { optimize: 2 }), 'g')), 'the field arrives as a word')
})

// A function declared in a function is a closure whose parameter node is null
// (jzify's `function bit() {}`): it names its scope by its body, since null named
// every such closure and its frame read the summary at module scope, where a call
// of a binding it captures (`while (bit())`) was any value.
test('closures: a closure with no parameter reads its maker\'s bindings in the summary', () => {
  const src = `function make(bits) {
  let i = 0
  function bit() { return bits[i++] & 1 }
  function ones() { let c = 0; while (bit()) c++; return c }
  return ones
}
export let f = (n) => {
  const b = new Uint8Array(n)
  for (let k = 0; k < n; k++) b[k] = k % 5 !== 4 ? 1 : 0
  const ones = make(b)
  let s = 0
  for (let k = 0; k < n; k += 5) s += ones() * (k + 1)
  return s
}`
  const want = oracle(src).f
  for (const optimize of levels(0, 2, 3, 'size')) is(jz(src, { optimize }).exports.f(42), want(42), `at ${optimize}`)
  if (onKernel()) return
  // (the closures kept apart: the call of one from the other's frame is the query)
  compileInProcess(src, { optimize: { level: 2, sourceInline: false } })
  const calls = []
  for (const cb of ctx.closure.bodies) if (cb.params.length === 0)
    walkAst(cb.body, { enter: n => { if (n[0] === '()' && cb.captures.includes(n[1])) calls.push([cb, n]) } })
  ok(calls.length > 0, 'a closure with no parameter calls one it captures')
  for (const [cb, n] of calls) is(tagOf(ctx.summary.at({ scope: cb.scope }).kindOfExpr(n)), K.NUMBER, `${cb.name.replaceAll(T, '')}: ${n[1].replaceAll(T, '')}() is a Number in its frame`)
})

// A call through a record's field the summary types as one closure (a reader
// a factory returns: `r.read(3)`) is a direct call of that body; a field that
// may hold either of two closures keeps the table's dispatch.
test('closures: a method a factory returns is called directly', () => {
  // (the records held in an array and passed on: no splice dissolves them)
  const reader = (pick) => `const makeReader = (buf, n) => {
  let pos = 0
  const next = () => buf[pos++] | 0
  const skip = (k) => { pos += k; return pos }
  return { next, skip: ${pick} }
}
const take = (r, k) => { const v = r.next(); r.skip(k & 1); return v }
export let f = (n) => {
  const b = new Uint8Array(n)
  for (let k = 0; k < n; k++) b[k] = k * 7 & 255
  const rs = [makeReader(b, n), makeReader(b.subarray(1), n)]
  let s = 0
  for (let k = 0; k + 2 < n; k += 3) s += take(rs[k & 1], k)
  return s
}`
  const one = reader('skip'), two = reader('n > 10 ? skip : (k) => k')
  for (const src of [one, two]) {
    const want = oracle(src).f
    for (const optimize of levels(0, 2, 3, 'size')) for (const n of [5, 40]) is(jz(src, { optimize }).exports.f(n), want(n), `f(${n}) at ${optimize}`)
  }
  if (onKernel()) return
  ok(!/call_indirect/.test(compile(one, { optimize: 2, wat: true })), 'one closure per field: direct calls')
  ok(/call_indirect/.test(compile(one, { optimize: 0, wat: true })), 'the reference tier keeps the table')
  // (two a field: tests of the callee's index and a direct call of each, the pass callClosureFamilies)
  ok(!/call_indirect/.test(compile(two, { optimize: 2, wat: true })), 'two closures in a field: each called by name')
  ok(/call_indirect/.test(compile(two, { optimize: { level: 2, callClosureFamilies: false }, wat: true })), 'with that pass off the table dispatches')
})

// A direct call of a closure body in the module's initialization, the body one of
// two alike that the dedup merges: the call follows the merge (wat/assemble/closure-table.js
// dedupClosureBodies), where it named the body it removed.
test('closures: a top-level call of a field whose closure the dedup merges', () => {
  const src = `const r1 = { f: (x) => x * 2 }
const r2 = { f: (x) => x * 2 }
export let out = r2.f(3) + r1.f(4)
export const g = () => out`
  const want = oracle(src).g()
  for (const optimize of levels(0, 2, 3, 'size')) is(jz(src, { optimize }).exports.g(), want, `at ${optimize}`)
})

// A table of arrows called by index, two of them with one body: the dispatch calls each
// arrow by its name (optimize/devirt.js devirtConstFnArrayCalls), and the dedup, which
// runs before it, renames the table's arrows with the bodies it merges. It left them, so
// the dispatch named a body no longer in the module and the program did not compile at
// level 2 and above ("'closure1' is not a known function", v1.0.3 too).
test('closures: a table of arrows called by index, two of them with one body', () => {
  const programs = {
    'two of three': `const fs = [(x) => x * 2, (x) => x * 2, (x) => x - 1]\nexport const f = (x, i) => fs[i % 3](x)`,
    'two of two': `const fs = [(x) => x + 1, (x) => x + 1]\nexport const f = (x, i) => fs[i & 1](x)`,
    'all three': `const fs = [(x) => x + 1, (x) => x + 1, (x) => x + 1]\nexport const f = (x, i) => fs[i % 3](x)`,
    'reading a module binding': `let b = 1\nconst fs = [(x) => x * 2 + b, (x) => x * 2 + b, (x) => x - b]\nexport const f = (x, i) => fs[i % 3](x)`,
    'of two parameters, the first and the last': `const fs = [(x, y) => x + y, (x, y) => x * y, (x, y) => x + y]\nexport const f = (x, i) => fs[i % 3](x, i)`,
    'in a loop over the table': `const fs = [(x) => x + 1, (x) => x + 1, (x) => x * 3]\nexport const f = (x, i) => { let s = 0; for (let k = 0; k < fs.length; k++) s += fs[k](x); return s + i }`,
  }
  const args = [[0.5, 0], [1.5, 1], [2.5, 2], [3, 3], [4, 4], [5, 5]]
  for (const [name, src] of Object.entries(programs)) {
    const node = oracle(src), want = args.map(a => node.f(...a)).join()
    for (const optimize of levels(0, 1, 2, 3, 'size', 'speed')) {
      const e = jz(src, { optimize }).exports
      is(args.map(a => e.f(...a)).join(), want, `${name}, at ${optimize}`)
    }
  }
})

// A call that may run any of several closures answers what the one it runs returns (ECMA-262 13.3.6.2 EvaluateCall), where
// one of them hands back what its argument answers: the summary kept that one's answer for the call and left the others'
// out, so `f(h) + 1` read a number as text (v1.0.3, v1.0.4 too, silently).
test('closures: a call of one of several closures, one of which hands back what its argument answers', () => {
  const hand = '(g) => g()', kinds = { num: '() => 1.5', str: `() => 'text of many'`, bool: '() => true', arr: '() => [7, 8]' }
  const places = {
    chosen: (a, b) => [`const f = c ? ${a} : ${b}`, 'f(h)'],
    'of a table': (a, b) => [`const t = [${a}, ${b}], f = t[c ? 0 : 1]`, 'f(h)'],
    'a parameter': (a, b) => [`const run = (f) => f(h), p = c ? ${a} : ${b}`, 'run(p)'],
    assigned: (a, b) => [`let f = ${a}; if (!c) f = ${b}`, 'f?.(h)'],
  }
  const uses = [e => `${e} + 1`, e => `typeof ${e}`, e => `${e} ? 'yes' : 'no'`, e => `String(${e})`, e => `${e} === 1.5`, e => `${e}.length`]
  const programs = []
  for (const [place, of] of Object.entries(places)) for (const [k, answer] of Object.entries(kinds)) for (const [g, handed] of Object.entries(kinds)) {
    if (k === g) continue
    const text = [[answer, hand], [hand, answer]].flatMap(([a, b], side) => uses.map((use, u) => {
      const [setup, call] = of(a, b)
      return `export let f${side}${u} = (c) => { const h = ${handed}; ${setup}; return ${use(call)} }`
    })).join('\n')
    programs.push([`${place}, ${k} beside ${g}`, text])
  }
  for (const [name, src] of programs) {
    const node = oracle(src), names = Object.keys(node), answers = (e) => names.map(n => `${e[n](true)} ${e[n](false)}`).join(' | '), want = answers(node)
    for (const optimize of levels(0, 2, 'size')) is(answers(jz(src, { optimize }).exports), want, `${name}, at ${optimize}`)
  }
})
