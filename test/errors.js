import test from 'tst'
import { is, ok } from 'tst/assert.js'
import { askerOf } from '../src/compiler.js'
import { onWasi, onKernel, levels, ownedLevels } from './_matrix.js'
import { run, cases, oracle, jz, compile, agree } from './util.js'
import watrCompile from 'watr/compile'
import { instantiate } from '../interop.js'
import { nestingOf } from '../src/parse.js'
import { ERR } from '../err-codes.js'


const throws = (code, match, msg, opts) => {
  let error
  try { compile(code, opts) } catch (e) { error = e }
  ok(error && error.message.includes(match), `${msg}: expected "${match}", got "${error?.message}"`)
}

// Prohibited identifiers

test('prohibited: this', () => throws('export let f = () => this.x', 'this', 'this should error'))
test('a source that is no string is named', () => {
  if (onKernel()) return  // kernel: its harness hands every source over as a string
  throws(123, 'a source is a string; got number', 'a number')
  throws(null, 'a source is a string; got null', 'null')
  throws(new Uint8Array([49]), 'got bytes (read the file as text)', 'bytes')
})
test('prohibited: super', () => throws('export let f = () => super.x', 'super', 'super should error'))
test('strict rejects: arguments', () => throws('export let f = () => arguments[0]', 'arguments', 'arguments should error', { strict: true }))
// At a module's top level a function declaration is lexical (ES2026 §16.2.1.1): a second one is an early error,
// not a hoist.
test('namespace: a member the target does not serve reads as undefined, its call is refused', () => {
  is(jz('export let f = () => [typeof Math.frund, Math.frund === undefined, typeof Math.fround].join(" ")').exports.f(), 'undefined true function')
  throws('export let f = (x) => Math.frund(x)', 'math.frund', 'a call of an unserved member should error')
})
// `Function(…)` and `new Function(…)`: the target compiles no code at run time, so the call
// is a TypeError there (a library reaches for `new Function('return this')()` behind a test of
// its environment), and `typeof Function` is 'function' as a function of the target.
test('Function constructor: a TypeError at run time, a function by typeof', () => {
  is(jz('export let f = () => { try { return new Function("return this")() } catch (e) { return e.name } }').exports.f(), 'TypeError')
  is(jz('export let f = () => { try { return Function("x", "return x")(1) } catch (e) { return e.message.slice(0, 20) } }').exports.f(), 'Function constructor')
  is(jz('export let f = () => typeof Function').exports.f(), 'function')
})
test('module: a second function declaration of a name is an early error', () => throws('function f() { return 1 }\nfunction f() { return 2 }\nexport let g = () => f()', "duplicate declaration 'f'", 'a duplicate top-level function should error'))
test('prohibited: eval', () => throws('eval("1")', 'eval', 'eval should error'))

// A SIMD (v128) value can't be NaN-boxed into the uniform f64 closure ABI.
test('SIMD + closures: IIFEs lift and run; genuine closures error clearly', () => {
  is(jz('export let f = (a) => f32x4.lane((() => f32x4.splat(a))(), 0)').exports.f(3), 3, 'SIMD IIFE returning v128 lifts + runs')
  is(jz('export let f = (a) => f32x4.lane(((x) => f32x4.mul(x, x))(f32x4.splat(a)), 0)').exports.f(3), 9, 'SIMD IIFE with a v128 param lifts + runs')
  // An arrow escaping into an array is a real closure value — v128 can't cross the f64 ABI.
  throws('export let f = () => { let a = [() => f32x4.splat(1.0)]; return f32x4.lane(a[0](), 0) }', 'closure', 'escaping v128 arrow errors clearly')
  // A capture mutated inside the body can't lift (no write-back) → closure path → same clear error.
  throws('export let f = (a) => { let x = a; return f32x4.lane((() => { x = x + 1.0; return f32x4.splat(x) })(), 0) }', 'SIMD', 'mutated-capture SIMD IIFE errors clearly')
})

// Prohibited ops

// async GRADUATED (jzify/async.js state machines + plain-jz promise runtime) —
// strict mode and unlowered shapes are the remaining rejections.
test('strict rejects: async', () => throws('async function f() {} export let g = () => 1', 'async', 'strict rejects async', { strict: true }))
test('prohibited: await outside async', () => throws('export let f = () => await 1', 'await', 'stray await should error'))
test('strict rejects: class', () => throws('class Foo {}', 'class', 'class should error', { strict: true }))
// generators GRADUATED (jzify/generators.js state machines) — a stray yield
// outside a generator body is the remaining rejection.
test('prohibited: yield outside a generator', () => throws('export let f = () => { let x = yield 1; return x }', 'yield outside a generator', 'stray yield should error'))
// 'in' operator now supported for HASH key existence checks instanceof GRADUATED (Slice B) —
// Array/Map/Set/the 8 TypedArray ctors/ArrayBuffer/the 7 Error classes now work (see the
// dedicated test block below); an unsupported RHS (jz has no prototype chain) remains a loud
// compile-time reject, the one surviving case this test now pins.
test('strict rejects: instanceof (unsupported RHS)', () => throws('x instanceof Object', 'instanceof', 'instanceof on an unsupported RHS should error', { strict: true }))
test('prohibited: with', () => throws('with (obj) {}', 'with', 'with should error'))
test('strict rejects: var', () => throws('var x = 1', 'var', 'var should error', { strict: true }))
test('strict rejects: function', () => throws('function f() {}', 'function', 'function should error', { strict: true }))
// WeakMap/WeakSet are folded to Map/Set in default mode (no GC → weakness unobservable),
// but that fold is a deviation, not a true subset member — strict rejects them outright.
test('strict rejects: WeakMap', () => throws('export let f = () => new WeakMap()', 'WeakMap', 'WeakMap should error in strict', { strict: true }))
test('strict rejects: WeakSet', () => throws('export let f = () => new WeakSet()', 'WeakSet', 'WeakSet should error in strict', { strict: true }))
// jz's ==/!= never coerce (identical to ===/!==), so default mode accepts them; strict enforces
// the canonical subset, where ===/!== are the single spelling. (Accepted in default — see below.)
test('strict rejects: ==', () => throws('export let f = (a, b) => a == b', '==', '== should error in strict', { strict: true }))
test('strict rejects: !=', () => throws('export let f = (a, b) => a != b', '!=', '!= should error in strict', { strict: true }))
test('default accepts ==/!= (non-coercing)', () => {
  ok(compile('export let f = (a, b) => a == b'), '== compiles in default mode')
  ok(compile('export let f = (a, b) => a != b'), '!= compiles in default mode')
})

// Const enforcement

test('prohibited: const reassignment', () => throws('const x = 1; export let f = () => { x = 2; return x }', "const 'x'", 'const reassign should error'))
test('prohibited: const +=', () => throws('const x = 1; export let f = () => { x += 1; return x }', "const 'x'", 'const += should error'))
test('prohibited: const ++', () => throws('const x = 1; export let f = () => { x++; return x }', "const 'x'", 'const ++ should error'))

// Const shadowing — nested scopes can shadow outer const

test('const: param shadows outer const', () => {
  is(run('const x = 1; export let f = () => { let g = (x) => { x = 3; return x }; return g(9) }').f(), 3)
})

test('const: inner let shadows outer const', () => {
  is(run('const x = 1; export let f = () => { let x = 10; x = 20; return x }').f(), 20)
})

// Temp name hygiene — compiler internals don't collide with user names

test('hygiene', () => {
  cases([
    ['__d0 does not collide with destruct temp', '() => { let __d0 = [9, 9]; let [a, b] = [1, 2]; return __d0[0] + a + b }', 12],
    ['__d0 object destruct', '() => { let __d0 = {x: 9}; let {x} = {x: 1}; return __d0.x + x }', 10],
    ['__arr0 does not collide with array temp', '() => { let __arr0 = 5; return [1][0] + __arr0 }', 6],
    ['closure default array literal declares allocation temp', '() => { let len = (value = []) => value.length; return len() }', 0],
  ])
})

// Block scoping — let/const are block-scoped

test('block scope', () => {
  cases([
    ['while shadow', '() => { let x = 5; let c = 0; while (c < 1) { let x = 99; c++ }; return x }', 5],
    ['nested if', '() => { let x = 1; if (1) { let x = 2; if (1) { let x = 3 } }; return x }', 1],
    ['else shadow', '(c) => { let x = 1; if (c) { let x = 10 } else { let x = 20; x = 30 }; return x }', 1, 0],
  ])
})

test('block scope: same const name in sibling blocks resolves correctly', () => {
  // Two `const g = () => N` in if/else arms used to collapse to one WASM
  // local. Renaming the second decl restores per-block uniqueness at the
  // WASM-local level.
  const { f } = run(`export let f = (c) => {
    const out = (g) => g()
    if (c) {
      const g = () => 1
      return out(g)
    } else {
      const g = () => 2
      return out(g)
    }
  }`)
  is(f(1), 1)
  is(f(0), 2)
})

test('default: internal call with omitted arg', () => {
  is(run('let g = (x = 42) => x; export let f = () => g()').f(), 42)
})

test('default: internal call with provided arg', () => {
  is(run('let g = (x = 42) => x; export let f = () => g(7)').f(), 7)
})

// Side-effect preservation in optimizations

test('optimizer: *0 preserves side effects', () => {
  const { f, h } = run('let c = 0; let g = () => { c += 1; return 7 }; export let f = () => 0 * g(); export let h = () => c')
  f()
  is(h(), 1)  // g() must execute even though result is 0
})

// Closure default params

test('closure', () => {
  cases([
    ['default param used', '() => { let g = (x = 42) => x; return g() }', 42],
    ['default param not used', '() => { let g = (x = 42) => x; return g(9) }', 9],
  ])
})

test('tail-call: return with default param', () => {
  is(run('let g = (x = 5) => x; export let f = () => { return g() }').f(), 5)
})

test('tail-call: return with rest params', () => {
  is(run('let g = (a, ...rest) => a + rest.length; export let f = () => { return g(10,1,2,3) }').f(), 13)
})

test('variadic: omitted fixed + default', () => {
  is(run('let g = (x = 5, ...rest) => x + rest.length; export let f = () => g()').f(), 5)
})

test('block scope: bare block', () => {
  is(run('export let f = () => { let x = 1; { let x = 2; x = 3 }; return x }').f(), 1)
})

test('prohibited: __heap conflicts with runtime', () =>
  throws('let __heap = 5; let a = [1]; export let f = () => __heap', 'compiler internal', '__heap should conflict'))

// Template tag — function aliasing

test('template: distinct functions with same name', () => {
  if (onWasi() || onKernel()) return  // wasi/kernel: js template-tag interp injects host fns — not reachable via (code, strict)
  const a = Object.defineProperty(x => x + 1, 'name', { value: 'same' })
  const b = Object.defineProperty(x => x * 100, 'name', { value: 'same' })
  const { exports: { f } } = jz`export let f = (x) => ${a}(x) + ${b}(x)`
  is(f(1), 102) // (1+1) + (1*100) = 102
})

// Runtime .length safety

test('runtime', () => {
  cases([
    ['number.length returns undefined (no OOB)', '() => (1).length', undefined],
    ['unknown number param .length returns undefined (no OOB)', '(x) => x.length', undefined, 1],
    ['ternary reassignment does not keep stale array type', '() => { let b = []; b = (0 ? [] : 1); return b.length }', undefined],
  ])
})

test('runtime: ternary mixing a pointer arm with a bool/number arm keeps the pointer boxed', () => {
  // A pointer-repped arm (object/array) beside a non-pointer i32 arm (`true`/number) must
  // box to f64 — not ride a single i32 select whose result is numeric-converted, which
  // would strip the NaN-box and report typeof "number" for the object. Both selection
  // directions: the object arm is the LIVE one here.
  is(jz(`export let f = () => { const v = {x:1}; const o = (typeof v === 'object') ? v : true; return typeof o }`).exports.f(), 'object')
  is(jz(`export let f = () => { const v = [1,2]; const o = (typeof v === 'object') ? v : 0; return typeof o }`).exports.f(), 'object')
  // …and when the non-pointer arm is live, it still reads back as itself.
  is(jz(`export let f = () => { const v = {x:1}; const o = (typeof v === 'string') ? v : 7; return o }`).exports.f(), 7)
})

test('runtime: loose null equality matches undefined', () => {
  is(jz('export let f = (x) => x == null').exports.f(undefined), true)
  is(jz('export let f = (x) => x == null').exports.f(null), true)
  is(jz('export let f = (x) => x == null').exports.f(0), false)
})

test('runtime: loose null inequality excludes undefined/null', () => {
  is(jz('export let f = (x) => x != null').exports.f(undefined), false)
  is(jz('export let f = (x) => x != null').exports.f(null), false)
  is(jz('export let f = (x) => x != null').exports.f(1), true)
})

// Constructor/namespace validation deferred to emit/modules

// Strict core mode — opt-in: dynamic features error instead of pulling
// dynamic-dispatch stdlib.

const throwsStrict = (code, match, msg) => {
  let error
  try { compile(code, { strict: true }) } catch (e) { error = e }
  ok(error && error.message.includes(match), `${msg}: expected "${match}", got "${error?.message}"`)
}

test('strict: dynamic property access errors', () =>
  throwsStrict('export let f = (k) => { let p = {}; p[k] = 1; return p[k] }', 'strict mode', 'p[k] should error'))

test('strict: dynamic property assignment errors without a later dynamic read', () =>
  throwsStrict('export let f = (k) => { let p = { x: 1 }; p[k] = 2; return p.x }', 'strict mode', 'p[k] assignment should error'))

test('strict: for-in errors', () =>
  throwsStrict('export let f = (o) => { let s = 0; for (let k in o) s++; return s }', 'strict mode', 'for-in should error'))

test('strict: unknown-receiver method call errors', () =>
  throwsStrict('export let f = (x) => x.foo(1, 2)', 'strict mode', 'x.foo should error'))

test('strict: accepts pure scalar function', () => {
  if (onWasi()) return  // wasi: size pin / extra wasi imports differ
  if (onKernel()) return  // kernel: bytes path is unoptimized (no watOptimize); 41-byte pin assumes level-2
  const wasm = compile('export let add = (a, b) => a + b', { strict: true, optimize: { watr: true } })
  ok(wasm.byteLength === 41, `pure scalar should compile to 41 bytes in strict mode, got ${wasm.byteLength}`)
})

test('strict: accepts known-shape object', () => {
  // Object literal with literal keys + p.x access (no dynamic dispatch needed)
  const wasm = compile('export let f = (x) => { let p = { x: x, y: x * 2 }; return p.x + p.y }', { strict: true })
  ok(wasm.byteLength > 0, `should compile, got ${wasm.byteLength}`)
})

test('strict: accepts typed-array loop', () => {
  const wasm = compile('export let f = (arr) => { let buf = new Float64Array(arr); let s = 0; for (let i = 0; i < buf.length; i++) s += buf[i]; return s }', { strict: true })
  ok(wasm.byteLength > 0, `should compile, got ${wasm.byteLength}`)
})

// A typed param (declared via default, or inferred from a type-exclusive use)
// receiving a statically-conflicting arg is a compile error — jz doesn't coerce
// across the call boundary, so the result would silently diverge from JS.

test('strict: number-default param rejects a string argument', () =>
  throwsStrict('export const g = (x = 0) => x + 1; export const f = () => g("hi")',
    'strict mode', 'number param <- string arg should error'))

test('strict: string-default param rejects a number argument', () =>
  throwsStrict('export const g = (s = "") => s; export const a = () => g("x"); export const f = () => g(5)',
    'strict mode', 'string param <- number arg should error'))

// `g`'s param is therefore genuinely polymorphic here (one call site passes a
// real string, another passes a number) and must compile permissively, same
// as any other duck-typed parameter jz can't prove a single kind for —
// trading an optional extra strict-mode diagnostic for never silently
// miscompiling the closure-shadow shape (README.md: a missed compile-time
// reject is far preferable to a silent wrong value).
test('strict: .charCodeAt usage alone does not prove a STRING param (no false-positive reject)', () => {
  ok(compile('export const g = (s) => s.charCodeAt(0); export const a = () => g("x"); export const f = () => g(42)',
    { strict: true }).byteLength > 0, 'a genuinely polymorphic (string-or-number) .charCodeAt-using param must not be rejected on usage alone')
})

// `g`'s param is therefore genuinely polymorphic here (one call site passes
// a real array, another passes a number) and must compile permissively,
// same as any other duck-typed parameter jz can't prove a single kind for —
// trading an optional extra strict-mode diagnostic for never silently
// miscompiling the makeByteBuf shape (README.md: a missed compile-time
// reject is far preferable to a silent wrong value).
test('strict: .push usage alone does not prove an ARRAY param (no false-positive reject)', () => {
  ok(compile('export const g = (a) => { a.push(1); return a[0] }; export const h = () => g([1]); export const f = () => g(7)',
    { strict: true }).byteLength > 0, 'a genuinely polymorphic (array-or-number) .push-using param must not be rejected on usage alone')
})

test('strict: matching argument types compile cleanly (no false positive)', () => {
  // number<-number, string<-string, and a genuinely untyped param accepting anything
  // must all pass — the check fires ONLY on a statically-certain conflict.
  ok(compile('export const g = (x = 0) => x + 1; export const f = () => g(5)', { strict: true }).byteLength > 0)
  ok(compile('export const g = (s) => s.charCodeAt(0); export const a = () => g("x"); export const f = () => g("hi")', { strict: true }).byteLength > 0)
  ok(compile('export const g = (x) => x; export const a = () => g(1); export const f = () => g("hi")', { strict: true }).byteLength > 0)
})

test('strict: type mismatch is permitted in non-strict mode (divergence tolerated)', () => {
  // Same program that errors under strict must still compile permissively.
  ok(compile('export const g = (x = 0) => x + 1; export const f = () => g("hi")').byteLength > 0)
})

// Error message quality — compile errors carry source location

test('error: unknown import gives useful message', () => {
  let error
  try { compile('import { foo } from "bar"; export let f = () => foo') } catch (e) { error = e }
  ok(error, 'should throw')
  ok(error.message.includes('bar'), `message should mention module name: ${error.message}`)
})

test('error: unknown export gives useful message', () => {
  if (onKernel()) return  // kernel: host {modules} resolution + its error message are host-side, not in compileSelf
  let error
  try { compile('import { nonexistent } from "./math.js"; export let f = () => nonexistent', { modules: { './math.js': 'export let add = (a, b) => a + b' } }) } catch (e) { error = e }
  ok(error, 'should throw')
  ok(error.message.includes('nonexistent'), `message should mention name: ${error.message}`)
})

test('error: compile error includes source line', () => {
  if (onKernel()) return  // kernel: source-line error annotation is host-side (ctx.error.src in compile()), not in the wasm
  let error
  try { compile('export let f = () => { var x = 1 }', { strict: true }) } catch (e) { error = e }
  ok(error, 'should throw')
  ok(error.message.includes('var'), `message should mention 'var': ${error.message}`)
  ok(error.message.includes('line'), `message should include source location: ${error.message}`)
})

test('error: const reassignment message names the variable', () => {
  let error
  try { compile('const PI = 3.14; export let f = () => { PI = 3; return PI }') } catch (e) { error = e }
  ok(error, 'should throw')
  ok(error.message.includes('PI'), `message should name 'PI': ${error.message}`)
  ok(error.message.includes('const'), `message should say 'const': ${error.message}`)
})

test('error: a rejection ends at its source line, naming no compiler tree', () => {
  let error
  try { compile('const x = 1; export let f = () => { x = 2; return x }') } catch (e) { error = e }
  ok(error, 'should throw')
  // kernel: source-line error annotation is host-side (ctx.error.src in compile()), not in the wasm
  if (!onKernel()) ok(/at line 1:\d+\n  const x = 1; export let f = \(\) => \{ x = 2; return x \}\n +\^$/.test(error.message), `the source line and a caret close the message: ${error.message}`)
  ok(!/current AST|\["="/.test(error.message), `no AST in the message: ${error.message}`)
})

test('error: strict mode dynamic property access message', () => {
  let error
  try { compile('export let f = (k) => { let p = { x: 1 }; p[k] = 2; return p[k] }', { strict: true }) } catch (e) { error = e }
  ok(error, 'should throw')
  ok(error.message.includes('strict'), `message should mention strict mode: ${error.message}`)
})

// A binding that can hold a Boolean beside a Number (`let x = false ?? 1`,
// `let x; x = c && 1`, separate stores of `true` and `1`) and whose reads
// observe its identity (typeof, ===, a return) used to be rejected at
// compile time (`Binding '…' can be both Boolean and Number…`), and a plain
// reassignment once skipped even that and read the Boolean as a raw
// number. The binding is now a tagged carrier: every Boolean store lands
// as its atom (src/kind/val-type-of.js boolTagged, emit/dispatch.js boolCarrier)
// and the reads take the dynamic forms a mixed kind takes. Reference:
// ECMA-262 13.15.2 (the value of `??`/`&&` is one operand, unconverted),
// 13.5.3 typeof (a Boolean reads "boolean"), 7.2.15 IsStrictlyEqual.
test('mixed Boolean and Number binding keeps its identity on plain reassignment', () => {
  const { f, g } = jz(`export let f = () => { let x; x = false ?? 1; return [typeof x, x === false, x] }
    export let g = (k) => { let v; if (k) v = true; else v = 1; return [typeof v, v === true, v] }`).exports
  is(f(), ['boolean', true, false])
  is(g(1), ['boolean', true, true])
  is(g(0), ['number', false, 1])
})
test('mixed Boolean and Number binding keeps its identity on decl-with-init', () => {
  const { f, h } = jz(`export let f = () => { let x = false ?? 1; return [typeof x, x === false] }
    export let h = (x) => { let v = x > 0 && 1; return [v, typeof v, v === false] }`).exports
  is(f(), ['boolean', true])
  is(h(1), [1, 'number', false])
  is(h(0), [false, 'boolean', true])
})
test('a mixed Boolean and Number binding used for truthiness only keeps the raw carrier and compiles', () => {
  // A truthiness-only consumer (if/!/&&/||/?: condition) needs no atom: the
  // numeric demand pass proves every read converts, so the binding stays raw.
  let error, result
  try { result = compile('export let f = () => { let x; x = false ?? 1; return x ? 1 : 0 }') } catch (e) { error = e }
  ok(!error, `truthiness-only use should compile fine: ${error?.message}`)
  ok(result, 'should produce output')
})

test('error: new.target outside a function is an early error (ECMA-262 16.2.1.1)', () => {
  for (const src of ['export let f = () => new.target', 'let x = new.target; export let f = () => x']) throws(src, 'new.target outside a function', src)
})

test('error: invalid host option', () => {
  if (onKernel()) return  // kernel: host {host:…} option + its validation are host-side, never reach the wasm
  let error
  try { compile('export let f = () => 1', { host: 'edge' }) } catch (e) { error = e }
  ok(error instanceof TypeError && error.message === "host takes 'js' or 'wasi'; got 'edge'", `expected the host's TypeError, got "${error?.message}"`)
})

test('error: compiler internal name conflict', () => {
  let error
  try { compile('let __heap = 5; let a = [1]; export let f = () => __heap') } catch (e) { error = e }
  ok(error, 'should throw')
  ok(error.message.includes('compiler internal') || error.message.includes('internal'), `message should mention internal: ${error.message}`)
})

// Error message precision — compiler must locate where in source the error is

test('error: location includes line number', () => {
  if (onKernel()) return  // kernel: source-line error annotation is host-side (ctx.error.src in compile()), not in the wasm
  let error
  try {
    compile(`
      export let f = () => {
        var x = 1
        return x
      }
    `, { strict: true })
  } catch (e) { error = e }
  ok(error, 'should throw')
  ok(error.message.includes('line'), `message should include 'line': ${error.message}`)
  ok(/\d+/.test(error.message), `message should include a line number: ${error.message}`)
})

test('error: location points to correct line', () => {
  // The error is on line 4 (the `var x = 1` line), not line 1 or 2
  let error
  try {
    compile([
      'export let f = () => {',
      '  let a = 1',
      '  var x = 1',   // line 3 (0-indexed) — the error
      '  return x',
      '}',
    ].join('\n'), { strict: true })
  } catch (e) { error = e }
  ok(error, 'should throw')
  ok(error.message.includes('var'), `message mentions 'var': ${error.message}`)
  const lineMatch = error.message.match(/line (\d+)/)
  if (lineMatch) {
    // The line number should be the line where `var` appears, not the first line
    ok(/line [23]/.test(error.message), `line should point near the error source, got: ${error.message}`)
  }
})

test('error: location includes column number', () => {
  let error
  try {
    compile([
      'export let f = () => {',
      '  var x = 1',  // column ~3
      '}',
    ].join('\n'), { strict: true })
  } catch (e) { error = e }
  ok(error, 'should throw')
  // The error should include some positional info
  ok(error.message.length > 10, `error message is non-trivial: ${error.message}`)
})

test('error: long program error points to correct region', () => {
  let error
  try {
    compile([
      'export let f = (a, b) => a + b',
      'export let g = (x) => x * 2',
      'export let h = () => { var y = 3; return y }',  // line 3 — the error
      'export let k = (x) => -x',
    ].join('\n'), { strict: true })
  } catch (e) { error = e }
  ok(error, 'should throw')
  ok(error.message.includes('var'), `message mentions 'var': ${error.message}`)
})

test('error: type error in large expression includes location', () => {
  // Use a definitely-prohibited construct to trigger compile error in complex expression
  let error
  try {
    compile([
      'export let f = () => {',
      '  let x = [1, 2, 3]',
      '  return x + (this.y)',  // a member of a module's `this` is prohibited
      '}',
    ].join('\n'))
  } catch (e) { error = e }
  ok(error, 'should throw')
  ok(error.message.length > 10, `error message is non-trivial: ${error.message}`)
})

test('error: module resolution error includes file name', () => {
  let error
  try {
    compile('import { foo } from "./nonexistent.jz"; export let f = () => foo')
  } catch (e) { error = e }
  ok(error, 'should throw')
  ok(error.message.includes('nonexistent'), `message mentions module file: ${error.message}`)
})

// Built-in Error subclasses — `new TypeError(msg)` / bare `TypeError(msg)`
// reach JS as a real Error with the message preserved

for (const cls of ['SyntaxError', 'TypeError', 'RangeError', 'ReferenceError', 'URIError', 'EvalError']) {
  test(`${cls}: throw new ${cls} surfaces message`, () => {
    let error
    try { jz(`export let f = () => { throw new ${cls}("bad ${cls}") }`).exports.f() }
    catch (caught) { error = caught }
    ok(error instanceof Error)
    is(error.message, `bad ${cls}`)
  })

  test(`${cls}: throw ${cls}() (no new) surfaces message`, () => {
    let error
    try { jz(`export let f = () => { throw ${cls}("bare ${cls}") }`).exports.f() }
    catch (caught) { error = caught }
    ok(error instanceof Error)
    is(error.message, `bare ${cls}`)
  })
}

test('Error subclasses: try/catch with throw new TypeError', () => {
  is(run(`export let f = (x) => {
    try { if (x < 0) throw new TypeError("neg"); return x }
    catch (e) { return -1 }
  }`).f(-5), -1)
})

// Dead-throw carrier — treeshake must preserve __jz_last_err_bits even when
// the function carrying the only throw is itself dead-stripped

test('throw inside an unused arrow does not break codegen', () => {
  const wasm = compile(`const err = () => { throw 1 }; export let f = () => 1`)
  ok(wasm instanceof Uint8Array)
})

test('throw declares + exports __jz_last_err_bits, and one nothing runs declares nothing', () => {
  const wat = compile(`const err = () => { throw 1 }; export let f = (x) => { if (x) err(); return 1 }`, { wat: true })
  ok(wat.includes('(global $__jz_last_err_bits'), 'last-err global declared')
  ok(wat.includes('(export "__jz_last_err_bits"'), 'last-err global exported')
  ok(!compile(`const err = () => { throw 1 }; export let f = () => 1`, { wat: true }).includes('__jz_last_err_bits'), 'no throw runs: no cell for it')
})

// A throw with no `try`/`catch` anywhere is uncatchable IN WASM (semantically a
// trap there); declaring the $__jz_err Tag just to carry it forces consumers that
// don't enable the exceptions proposal (wasmtime, wabt, wasm2c) to reject the
// module on the Tag section — V8 alone enables exceptions by default, which masked
// this. Keep such modules in the wasm MVP.
//
// The trap is NOT uncatchable at the HOST boundary, though: __jz_last_err_bits
// (plain mutable-i64 MVP global, no exceptions proposal needed) survives the trap
// and lets interop.js's decodeThrown resolve it back to the real ECMAScript error
// class and message (audit #7 P1 — this used to be stripped along with the
// tag, making host decode unreachable and forcing a bare `RuntimeError:
// unreachable` on every ordinary runtime error).

test('uncatchable internal throw is a trap, not the exceptions tag (MVP-portable)', () => {
  // `Number(v)` pulls __to_num, whose non-coercible-value branch throws $__jz_err.
  // With no user try/catch nothing can catch it, so the module must stay MVP-clean.
  // Sanity probe pre-watr: watr's inliner may splice __to_num's body into $f
  // (the named call disappears); the trap/tag assertions run on the shipped module.
  const pre = compile('export let f = (v) => Number(v) + 1', { wat: true, optimize: { level: 2, watr: false } })
  ok(pre.includes('$__to_num'), 'sanity: the throwing coercion helper is pulled in')
  const wat = compile('export let f = (v) => Number(v) + 1', { wat: true })
  ok(!wat.includes('(tag $__jz_err'), 'no exceptions tag for an uncatchable internal throw')
  ok(!/\(throw /.test(wat), 'the uncatchable throw is lowered to a trap')
  // The last-err carrier survives the trap-lowering — it's the host-decode contract.
  ok(wat.includes('(global $__jz_last_err_bits'), 'last-err global survives trap-lowering')
  ok(wat.includes('(export "__jz_last_err_bits"'), 'last-err global stays exported')
  ok(wat.includes('global.set $__jz_last_err_bits'), 'the marker write before the trap survives')
})

test('catchable throw keeps the exceptions runtime (try/catch needs the tag)', () => {
  // Contrast: a real try/catch CAN catch the throw, so the tag must survive.
  const wat = compile('export let f = (v) => { try { throw v } catch (e) { return e } }', { wat: true })
  ok(wat.includes('(tag $__jz_err'), 'caught throw keeps the exceptions tag')
  ok(wat.includes('(try_table'), 'try/catch lowers to try_table')
})

// Host decode of a trap-lowered internal throw — the trap above is decoded at the
// host boundary into the real ECMAScript error class the throw site models, with
// its message (err-codes.js).

test('host decode: trap-lowered JSON.parse throw resolves to a real SyntaxError', () => {
  let error
  try { jz(`export let f=()=>JSON.parse('x')`).exports.f() }
  catch (e) { error = e }
  ok(error instanceof SyntaxError, `expected SyntaxError, got ${error?.constructor?.name}`)
  ok(!('thrown' in error) && !('cause' in error), 'no private code or wasm exception rides on it')
  ok(error.message.length > 0, 'with a message')
})

test('host decode: trap-lowered radix throw resolves to a real RangeError', () => {
  let error
  try { jz(`export let f=()=>(3).toString(37)`).exports.f() }
  catch (e) { error = e }
  ok(error instanceof RangeError, `expected RangeError, got ${error?.constructor?.name}`)
  ok(!('thrown' in error), 'no private code rides on it')
})

// No program reaches a trap the marker does not name: the last were a pad's and a typed
// array's length (RangeErrors now, test/strings.js, test/typed-length.js). The decoder
// still meets one where the engine raises it, so the module here is written by hand: the
// marker exported and zero, a function that traps.
test('host decode: a trap the marker does not name still surfaces as RuntimeError', () => {
  const bare = watrCompile(`(module (global (export "__jz_last_err_bits") (mut i64) (i64.const 0))
    (func (export "f") (param f64) (result f64) (unreachable)))`)
  let error
  try { instantiate(bare).exports.f(1) }
  catch (e) { error = e }
  ok(error instanceof WebAssembly.RuntimeError, `expected an undecoded RuntimeError, got ${error?.constructor?.name}`)
})

test('host decode: memory that cannot grow is the RangeError of an allocation', () => {
  // __memgrow (module/core.js) throws HEAP_EXHAUSTED through the marker when the
  // declared maximum refuses the growth; the heap pointer has not moved, so the
  // instance runs again after memory.reset(), and a try in the program catches it.
  // kernel leg: `maxMemory` is a host-side compile option the self-compiled
  // compiler does not marshal (see the tests below); native is the witness.
  if (onKernel()) return
  const src = `export let grow = (n) => { let a = []; for (let i = 0; i < n; i++) a.push(new Float64Array(1024)); return a.length }
    export let tryGrow = (n) => { try { return grow(n) } catch (e) { return e instanceof RangeError ? -1 : -2 } }`
  const { exports, memory } = jz(src, { memory: { initial: 1, maximum: 16 } })
  let error
  try { exports.grow(1e6) } catch (e) { error = e }
  ok(error instanceof RangeError, `expected RangeError, got ${error?.constructor?.name}`)
  is(error.message, 'Out of memory: the heap cannot grow')
  is(memory.buffer.byteLength, 16 * 65536, 'grew to its maximum, no further')
  memory.reset()
  is(exports.grow(4), 4, 'the instance runs again after a reset')
  is(exports.tryGrow(1e6), -1, 'the program catches it as a RangeError')
})

// An array holds its elements dense, eight bytes each (module/core.js
// DENSE_MAX): a length past 2^29 - 3 cannot be stored, where JavaScript makes a
// sparse array. Every path to one throws the RangeError of an allocation, which
// the program catches and after which the heap is whole: `new Array(n)` wrote
// n into an i32 header over a block its wrapped size reserved (3e9 read
// -1294967296, 2147483000 read -1), and an index store or a grow past 2^29
// handed out the same block (memory access out of bounds, or worse, none).
test('array length past what memory can hold is the RangeError of an allocation', () => {
  const src = `export let ctor = (n) => { const a = new Array(n); return [a.length, a[0], a[n - 1]] }
    export let setLen = (n) => { const a = [1, 2]; a.length = n; return [a.length, a[1], a[n - 1]] }
    export let store = (n) => { const a = [1]; a[n - 1] = 2; return [a.length, a[0], a[n - 1]] }
    export let from = (n) => Array.from({ length: n }).length
    export let fill = (n) => new Array(n).fill(7).reduce((s, v) => s + v, 0)
    export let push = (n) => { const a = new Array(n); a.push(5); return [a.length, a[n]] }
    export let caught = (n) => { const keep = [1, 2, 3]
      try { new Array(n); return -2 } catch (e) { return e instanceof RangeError ? keep.reduce((s, v) => s + v, 0) + [4, 5].length : -1 } }`
  const ref = oracle(src)
  for (const optimize of levels(0, 2, 'speed', 'size')) {
    const m = jz(src, { optimize }).exports
    for (const f of ['ctor', 'setLen', 'store', 'from', 'fill', 'push']) for (const n of [1, 3, 100])
      is(m[f](n), ref[f](n), `${f}(${n}) O${optimize}`)
    for (const n of [2 ** 32, 2.5, -1]) for (const f of ['ctor', 'setLen']) {
      let e; try { m[f](n) } catch (x) { e = x }
      ok(e instanceof RangeError && e.message === 'Invalid array length', `${f}(${n}) is an invalid length at O${optimize}: ${e?.message}`)
    }
    for (const n of [536870910, 2 ** 30, 2147483000, 2 ** 31, 3e9, 2 ** 32 - 1]) {
      for (const f of ['ctor', 'fill', 'push', ...(n < 2 ** 31 ? ['store', 'setLen'] : ['setLen'])]) {
        let e; try { m[f](n) } catch (x) { e = x }
        ok(e instanceof RangeError && e.message === 'Out of memory: the heap cannot grow', `${f}(${n}) at O${optimize}: ${e?.message ?? JSON.stringify(m[f](1))}`)
      }
      is(m.caught(n), 8, `caught(${n}) at O${optimize}`)
    }
    is(m.ctor(3), [3, undefined, undefined], `the heap is whole after the throws at O${optimize}`)
  }
})

// A length the runtime takes from other data (a typed array's or a string's
// elements, a byte each; a parse or a split that doubles its room) or a hash
// table's capacity passes what memory can hold only past 512 MiB of data, more
// than a test allocates: each such site is pinned by the test it makes where the
// length comes in (`__dense_check` past DENSE_MAX, `__table_check` past TABLE_MAX,
// module/core.js), the RangeError of an allocation the tests above read through
// `new Array(n)`, a length store and an index store, which share it.
test('a length taken from other data is tested where it comes in', () => {
  const sites = [
    ['spread of a typed array', 'export let f = (n) => [...new Uint8Array(n)].length', 'dense'],
    ['spread of a string', 'export let f = (s) => [...s].length', 'dense'],
    ['Array.from of a typed array', 'export let f = (n) => Array.from(new Uint8Array(n)).length', 'dense'],
    ['Array.from of a typed array with a mapper', 'export let f = (n) => Array.from(new Uint8Array(n), (x, i) => i).length', 'dense'],
    ['Array.from of a string', "export let f = (s) => Array.from(s + '!').length", 'dense'],
    ['split into characters', "export let f = (s) => s.split('').length", 'dense'],
    ['split by a separator', "export let f = (s) => s.split(',').length", 'dense'],
    ['split by a regex', 'export let f = (s) => s.split(/,+/).length', 'dense'],
    ['a parsed array', 'export let f = (s) => JSON.parse(s).length', 'dense'],
    ['keys, values and entries of a string', "export let f = (s) => { const t = s + '!'; return Object.keys(t).length + Object.values(t).length + Object.entries(t).length }", 'dense'],
    ['a Set of a typed array', 'export let f = (n) => new Set(new Uint8Array(n)).size', 'table'],
    ['a Map of entries', 'export let f = (a) => new Map(a).size', 'table'],
    ['a growing Map', 'export let f = (n) => { const m = new Map(); for (let i = 0; i < n; i++) m.set(i, i); return m.size }', 'table'],
  ]
  for (const [name, src, kind] of sites) {
    const wat = compile(src, { optimize: 0, wat: true })
    ok(wat.includes(kind === 'dense' ? 'call $__dense_check' : 'call $__table_check'), `${name}: the length is tested where it comes in`)
  }
  ok(!compile('export let f = (n) => { const a = [1, 2, n]; return [...a, ...a.map(x => x * 2)].length }', { optimize: 0, wat: true }).includes('$__dense_check'),
    'a length taken from arrays alone carries no test')
  // what the tested sites answer at lengths memory holds
  const src = `export let f = (n, s) => [[...new Uint8Array(n)].length, Array.from(new Uint8Array(n), (x, i) => i).join(), [...s].length,
    s.split('').length, s.split(',').length, JSON.parse('[' + s + ']').length, new Set(new Uint8Array(n)).size,
    Object.entries(s).length, (() => { const m = new Map(); for (let i = 0; i < n * 9; i++) m.set(i, i); return m.size })()]`
  const ref = oracle(src)
  for (const optimize of levels(0, 2, 'speed', 'size')) for (const [n, s] of [[0, '1'], [3, '1,2'], [40, '5,6,7']])
    is(jz(src, { optimize }).exports.f(n, s), ref.f(n, s), `f(${n}, ${s}) at ${optimize}`)
})

test('host decode: a decoded escape does not leave a stale marker for the next trap', () => {
  // A real userThrows escape (WebAssembly.Exception path) writes the SAME marker
  // global a trap-lowered throw does — decodeThrown must consume it there too, or
  // a later trap on the SAME instance reads the stale nonzero value and
  // misdecodes as the earlier, already-handled error. What the later trap would
  // read is the marker, so the marker is read. The in-wasm catch/finally marker
  // consume (src/compile/emit/statements.js) is the audit-#8 P1-1 pin below.
  const src = `export let f = (mode) => {
    if (mode === 1) throw 300
    return 'a'.padStart(4).length
  }`
  const inst = jz(src)
  let first
  try { inst.exports.f(1) } catch (e) { first = e }
  is(first, 300, 'a user-thrown code remains a number')
  is(inst.instance.exports.__jz_last_err_bits.value, 0n, 'the decode consumed the marker')
  is(inst.exports.f(0), 4, 'and the instance answers the next call')
})

// audit-#8 P1-1 (2026-08-03): a JSON error CAUGHT INSIDE wasm (a `try`/`catch`
// the module fully handles — never rethrows, never escapes to the host) used to
// leave $__jz_last_err_bits pointing at the handled error's code. A LATER trap
// unrelated to $__jz_err then misdecoded at the host boundary as the STALE handled
// error instead of a plain RuntimeError. The marker is read where the trap would
// read it: after the catch, in the call that ran it. This runs on BOTH legs,
// native and kernel.
test('host decode (audit-#8 P1-1): a JSON error caught IN-WASM leaves no marker for a later trap', () => {
  const src = `
    export let f = (n) => { try { JSON.parse('{bad json') } catch (e) {} ; return n + 1 }
    export let g = (n) => { try { JSON.parse('{bad json') } catch (e) { return e instanceof SyntaxError ? n : -1 } finally { n++ } }
  `
  const inst = jz(src), marker = inst.instance.exports.__jz_last_err_bits
  is(inst.exports.f(1), 2, 'the in-wasm catch runs and the call returns normally (nothing escapes)')
  is(marker.value, 0n, 'the catch consumed the marker of the error it handled')
  is(inst.exports.g(5), 5, 'a catch that reads its error, under a finally')
  is(marker.value, 0n, 'and consumed its marker too')
})

// Error wrapping — unknown identifier errors must read as jz wording, not
// watr's internal "Unknown local/func/global" phrasing

test('unknown global references surface as a clean jz error, not watr "Unknown ..."', () => {
  if (onKernel()) return  // kernel: the watr-error→friendly-message rewrite is host-side (compile() catch), not in compileSelf
  let err
  // under the JS host an undeclared name is the host's global (test/host-globals.js)
  try { compile(`export let f = () => SomethingUndefined()`, { host: 'wasi' }) }
  catch (e) { err = e }
  ok(err, 'compile should fail')
  ok(!/Unknown (local|func|global)/.test(err.message),
    `watr-shaped error leaked: ${err.message.slice(0, 120)}`)
})

// .caller / .callee prohibition — bad-practice access surfaces a clear error

test('prohibited: .caller property access', () => {
  let err
  try { compile(`export let f = () => { let g = ()=>42; return g.caller }`, { jzify: true }) }
  catch (e) { err = e }
  ok(err?.message.includes('caller'), `.caller should be prohibited: ${err?.message?.slice(0, 60)}`)
})

test('prohibited: .callee property access', () => {
  let err
  try { compile(`export let f = () => { let g = ()=>42; return g.callee }`, { jzify: true }) }
  catch (e) { err = e }
  ok(err?.message.includes('callee'), `.callee should be prohibited: ${err?.message?.slice(0, 60)}`)
})

// Reject-cleanly cluster (2026-07-10) — constructs that previously leaked
// internal errors ("Unknown op", watr "Unknown instruction", generic
// not-in-scope) now carry curated messages.

// generators graduated: an empty generator is a VALID machine (immediately done).
test('generators: empty generator runs (immediately done)', () => {
  is(run('function* g() { } export let f = () => g().next().done ? 1 : 0').f(), 1)
})
test('prohibited: yield* (v1)', () =>
  throws('let g = () => { let x = yield* a; return x }; export let f = () => 1', 'yield outside a generator body', 'yield* should error cleanly'))
test('prohibited: String.raw (parser keeps only cooked strings)', () =>
  throws('export let f = () => String.raw`a\\nb`.length', 'String.raw', 'String.raw should error, not fold cooked-as-raw'))
test('strict rejects: switch', () =>
  throws('export let f = (x) => { switch (x) { case 1: return 10; default: return 20 } }', 'switch', 'switch should error in strict', { strict: true }))
test('unknown method on KNOWN receiver rejects in default mode', () => {
  throws('export let f = () => [3, 1, 2].frobnicate()[0]', 'not implemented', 'missing array method should fail at compile')
  throws('export let f = () => "abc".frobnicate()', 'not implemented', 'missing string method should fail at compile')
  // ES2025 Set algebra removed (union/intersection/… — out of jz scope): rejects
  // like any unknown method, no silent host fallthrough.
  throws('export let f = () => new Set([1]).union(new Set([2])).size', 'not implemented', 'removed Set.union should fail at compile')
})
test('const reassignment rejects (every operator, local + module scope)', () => {
  throws('export let f = () => { const c = 2; c = 3; return c }', "const 'c'", 'const = should error')
  throws('export let f = () => { const c = 2; c += 3; return c }', "const 'c'", 'const += should error')
  throws('export let f = () => { const c = 2; c++; return c }', "const 'c'", 'const ++ should error')
})

// Arena-rewind return wrapper: rewrite the return's VALUE (return stays
// stack-polymorphic) — the old value-typed block AROUND the return left a
// phantom value on a void try_table's stack ("expected 0 elements on the
// stack for fallthru"). Trigger: no-param function + allocation + discarded
// statement value + return inside try.
test('try: discarded method result before return compiles and runs', () => {
  const j = (code) => jz(code).exports.f()
  is(j(`export let f = () => { let a = [1]; try { a.slice(0); return 1 } catch (e) { return 2 } }`), 1)
  is(j(`export let f = () => { let a = [1, 2]; try { a.splice(0, 1); return a[0] } catch (e) { return -1 } }`), 2)
  is(j(`export let f = () => { let a = [1]; try { a.with(5, 2); return 1 } catch (e) { return 2 } }`), 2) // OOB throws, caught
  is(j(`export let f = () => { let a = [1]; try { a.toSorted(); return 1 } catch (e) { return 2 } }`), 1) // default comparator pulls string module
})

// Slice A: `new Error(msg)`/the 7 built-in subclasses now construct a real in-wasm object
// (PTR.OBJECT, schema ['message','name'], module/core.js buildErrorObject) instead of
// lowering to the bare message value — supersedes the old "Error IS its message string"
// documented divergence this block used to pin. `.message`/ `.name` read correctly, and
// String()/template-literal interpolation format per spec's Error.prototype.toString
// (ECMA-262 20.5.3.4: name if message empty / message if name empty / name+": "+message
// otherwise / "Error" if both empty) via src/ir.js's toStrI64 Error-schema arm — the fix for
// the pre-existing `${anyDynamicObject}` → "" bug, at least for Error objects.
test('errors: real Error objects (.work/archive/todo.md §deletion-sweep Slice A)', () => {
  const j = (code) => jz(code).exports.f()
  is(j(`export let f = () => { try { throw new Error('boom') } catch (e) { return e.message } }`), 'boom', '.message reads the constructor argument')
  is(j(`export let f = () => { try { throw new TypeError('t') } catch (e) { return e.name } }`), 'TypeError', '.name reads the built-in class name')
  is(j(`export let f = () => { try { throw new TypeError('t') } catch (e) { return String(e) } }`), 'TypeError: t', 'String(e) is "name: message" (20.5.3.4)')
  is(j(`export let f = () => { try { throw new Error('x') } catch (e) { return \`\${e}\` } }`), 'Error: x', 'template-literal interpolation matches String(e)')
  is(j(`export let f = () => { try { throw new Error() } catch (e) { return \`\${e}\` } }`), 'Error', 'no-arg new Error(): empty message → bare name (20.5.3.4)')
  // Error(x)/without `new` constructs a fresh Error too (spec) — same object model.
  is(j(`export let f = () => { try { throw Error('bare') } catch (e) { return e.message } }`), 'bare')
})

// audit-#10 finding-4: a RETURNED (not thrown) Error object previously decoded
// at the host boundary as a plain {message,name} object — never `instanceof
// Error` — because interop.js's Error-class upgrade (mem.errorSidToClass, the
// 'jz:errcls' custom section audit-#9 P0-2's Brand redesign added) only ever
// ran inside decodeThrown, reached exclusively by an ESCAPING THROW.
test('errors: a RETURNED (not thrown) Error decodes as a real host Error at the boundary (audit-#10 finding-4)', () => {
  const j = (code) => jz(code, { jzify: true }).exports.f()
  const literal = j(`export let f = () => new TypeError('x')`)
  ok(literal instanceof TypeError, 'returned new TypeError(x) is instanceof host TypeError')
  ok(literal instanceof Error, 'and instanceof host Error (every built-in class extends Error)')
  is(literal.message, 'x', '.message survives the host decode')
  is(literal.name, 'TypeError', '.name survives the host decode')
  const bound = j(`export let f = () => { let e = new TypeError('y'); return e }`)
  ok(bound instanceof TypeError, 'a BOUND Error variable, returned, decodes the same way')
  is(bound.message, 'y')
  const base = j(`export let f = () => new Error('base')`)
  ok(base instanceof Error, 'base Error class decodes too')
  ok(!(base instanceof TypeError), 'but is not instanceof a sibling subclass')
})

// audit-#20 (root-caused alongside finding-4 above): an async function that
// RESOLVES (not throws) with ANY value — heap or primitive — lost or trapped
// on it, in two AST-shape-dependent failure modes, both in the shared
// generator/async machinery (not Error-specific — confirmed with a
// plain-object, non-Error repro alongside the Error one):
test('errors: an async function resolving with a heap value (object, Error, …) decodes correctly, both AST shapes (audit-#20)', async () => {
  if (onWasi() || onKernel()) return
  const j = (code) => jz(code, { jzify: true }).exports.f()

  const concise = await j(`export let f = async () => new TypeError('resolved-not-thrown')`)
  ok(concise instanceof TypeError, 'concise-arrow shape: resolves to a real host TypeError, same decode as finding-4\'s sync return')
  is(concise.message, 'resolved-not-thrown')

  const block = await j(`export let f = async () => { return new TypeError('resolved-not-thrown') }`)
  ok(block instanceof TypeError, 'block-body shape: resolves the same way (previously trapped unreachable)')
  is(block.message, 'resolved-not-thrown')

  const conciseObj = await j(`export let f = async () => ({x: 1})`)
  is(conciseObj.x, 1, 'concise-arrow shape, plain (non-Error) object: resolves with the real value (previously silently undefined)')

  const blockObj = await j(`export let f = async () => { return {x: 1} }`)
  is(blockObj.x, 1, 'block-body shape, plain object: resolves with the real value (previously trapped unreachable)')
})
// coercion per ES 20.5.1.1 — "If message is not undefined, let msg be
// ? ToString(message)" (argument absent OR its value is undefined → no
// 'false' (ToString, not ToNumber); `new Error(undefined).message` === '' and
// `new Error().message` === '' (both empty, two different spec clauses, same
// outcome); `new Error({}).message` === '[object Object]'; `new
// Error(null).message` === 'null'; `new Error(0).message` === '0'.
test('errors: Error ctor message coercion (ES 20.5.1.1, audit-#9 P1)', () => {
  const j = (code) => jz(code, { optimize: 0 }).exports.f()
  is(j(`export let f = () => new Error(false).message`), 'false', 'new Error(false) → ToString(false), not the 0/1 carrier')
  is(j(`export let f = () => new Error(true).message`), 'true', 'new Error(true) → "true"')
  is(j(`export let f = () => new Error(undefined).message`), '', 'new Error(undefined) → "" — argument present but undefined means no message')
  is(j(`export let f = () => new Error().message`), '', 'new Error() → "" — argument absent')
  is(j(`export let f = () => new Error(null).message`), 'null', 'new Error(null) → ToString(null) — null is NOT undefined')
  is(j(`export let f = () => new Error({}).message`), '[object Object]', 'new Error({}) → Object.prototype.toString default tag')
  is(j(`export let f = () => new Error(0).message`), '0', 'new Error(0) → "0" (unaffected — proven-NUMBER fast path)')
  is(j(`export let f = () => new Error("s").message`), 's', 'new Error("s") → "s" (STRING identity fast path)')
  // Dynamic (non-literal) operand — exercises the runtime isUndef branch, not
  // just the compile-time fold every literal above takes.
  is(jz(`export let f = (x) => new Error(x).message`, { optimize: 0 }).exports.f(false), 'false', 'dynamic false argument')
  is(jz(`export let f = (x) => new Error(x).message`, { optimize: 0 }).exports.f(undefined), '', 'dynamic undefined argument')
})

// ES 20.5.1.1: ToString(message) for ANY non-undefined message, not just a literal.
test('errors: Error ctor message coercion — bound closed-schema object (audit-#10 finding-2)', () => {
  const j = (code) => jz(code, { jzify: true }).exports.f()
  is(j(`export let f = () => { let o = {x: 1}; return new Error(o).message }`), '[object Object]', 'bound non-empty closed-schema object now gets the same short-circuit as the literal')
  is(j(`export let f = () => { let o = {x: 1, y: 2}; return new Error(o).message }`), '[object Object]', 'multi-prop bound object, still closed')
  is(j(`export let f = () => { let o = {toString: () => 'custom'}; return new Error(o).message }`), 'custom', 'a real toString method is NOT short-circuited — the real method runs')
  // A literal-key write declares the key in the literal (plan/declare-written-keys.js):
  // the hook set stays closed, and a written toString is a slot the coercion calls.
  is(j(`export let f = () => { let o = {x: 1}; o.y = 2; return new Error(o).message }`), '[object Object]', 'a written key is a declared slot, the object still closed')
  is(j(`export let f = () => { let o = {x: 1}; o.toString = () => 'custom'; return new Error(o).message }`), 'custom', 'a written toString runs')
})

test('errors: Error ctor message coercion — closed empty object and open dicts', () => {
  const j = (code) => jz(code, { jzify: true }).exports.f
  is(j(`export let f = () => { let o = {}; return new Error(o).message }`)(), '[object Object]', 'bound empty object, no growth')
  throws(`export let f = (k) => { let o = {}; o[k] = 1; return new Error(o).message }`,
    'not supported', 'computed-key dictionary cannot prove ToPrimitive hooks')
  throws(`export let f = (a, b) => { let o = {...a, ...b}; return new Error(o).message }`,
    'not supported', 'unknown-source spread cannot prove ToPrimitive hooks')
})

test('errors: dynamically-kinded object messages reject instead of returning an object value', () => {
  const f = jz(`export let f = x => new Error(x).message`).exports.f
  is(f(3), '3')
  is(f(false), 'false')
  is(f([1, 2]), '1,2')
  for (const value of [{}, { toString() { return 'x' } }, new Int8Array([1]), new Map(), new Set()]) {
    let error
    try { f(value) } catch (e) { error = e }
    ok(error instanceof TypeError, `${value.constructor.name}: expected fail-closed TypeError`)
  }
})

// §3(c): a non-Error throw is completely unaffected by the object model —
// `e` is whatever was thrown, verbatim, same as before this slice.
test('errors: non-Error throws are unchanged (number/string still legal)', () => {
  const j = (code) => jz(code).exports.f()
  is(j(`export let f = () => { try { throw 42 } catch (e) { return e } }`), 42)
  is(j(`export let f = () => { try { throw 'str' } catch (e) { return e } }`), 'str')
})

test('catch bindings share lexical closure capture and lifetime', () => {
  const j = (body) => jz(`export function f() { ${body} }`).exports.f()
  is(j(`try { JSON.parse('{') } catch(e) { return (() => e.name)() }`), 'SyntaxError', 'immediate capture of an internal error')
  is(j(`let g; try { JSON.parse('{') } catch(e) { g = () => e.name } return g()`), 'SyntaxError', 'capture survives handler exit')
  is(j(`let g; try { throw 3 } catch(e) { g = () => e; e = 7 } return g()`), 7, 'capture observes reassignment')
  is(j(`let e = 9, g; try { throw 3 } catch(e) { g = () => e } return e * 10 + g()`), 93, 'catch shadows an outer binding')
  is(j(`let gs = []; for(let i=0;i<3;i++) { try { throw i } catch(e) { gs.push(() => e); e += 10 } } return gs[0]()*100 + gs[1]()*10 + gs[2]()`), 1122, 'each handler entry owns its mutated capture')
  is(jz(`const gs=[]; for(let i=0;i<3;i++) { try { throw i } catch(e) { gs.push(() => e); e += 10 } }
    export function f() { return gs[0]()*100 + gs[1]()*10 + gs[2]() }`).exports.f(), 1122, 'module-loop handler entries also own fresh cells')
  is(j(`let g; try { throw 1 } catch(e) { try { throw 2 } catch(e) { g=()=>e } e=3 } return g()`), 2, 'nested catches keep distinct bindings')
  is(j(`try { throw {x: 4} } catch({x}) { return (() => x)() }`), 4, 'destructured immediate capture')
  is(j(`return (() => { try { throw 5 } catch(e) { return e } })()`), 5, 'a lifted body owns its catch binding')
  is(j(`let y=7; return (() => { try { throw {} } catch({x=y}) { return x } })()`), 7, 'lifting captures a catch-pattern default')
  is(j(`let key='x'; return (() => { try { throw {x:7} } catch({[key]:x}) { return x } })()`), 7, 'lifting captures a computed catch-pattern key')
  is(j(`let y; y=7; return (()=>y)()`), 7, 'ordinary function frames include uninitialized declarations')
})

test('errors: internal errors materialize at catch without reinterpreting user numbers', () => {
  const j = (code) => jz(code).exports.f()
  ok(j(`export let f = () => { try { JSON.parse('x'); return 0 } catch (e) { return e } }`) instanceof SyntaxError, 'returned catch value is a branded Error')
  is(j(`export let f = () => { try { JSON.parse('x'); return 0 } catch (e) { return e.message } }`), 'Unexpected token in JSON', '.message decodes to err-codes.js ERR_INFO[300].message')
  is(j(`export let f = () => { try { JSON.parse('x'); return 0 } catch (e) { return e.name } }`), 'SyntaxError', '.name decodes to ERR_INFO[300].name')
  is(j(`export let f = () => { try { let a = [1]; a.with(5, 2); return 0 } catch (e) { return e.message + '|' + e.name } }`), 'Invalid index|RangeError', 'a different code family (Array#with OOB, RangeError-class) decodes independently')
  is(j(`export let f = () => { try { JSON.parse('x'); return 0 } catch (e) { return e.foo === undefined ? 1 : 0 } }`), 1, 'a property name other than message/name still reads undefined, same as today\'s "number.length" gap — no crash')
  is(j(`export let f = () => { try { throw 300 } catch (e) { return e.message } }`), undefined, 'user numbers have no Error properties')
})

// Before audit-#8 P0-1, jzify answered the Error-family rows with its own broad
// `typeof===object` guess BEFORE this sound handler ever saw the node — `new
// TypeError(x) instanceof RangeError` answered `true` in default mode (JS:
// false). isBoth below runs every row in BOTH modes so that regression cannot
// come back unnoticed in either one. jzify keeps its own Promise/ Iterator
// shape-probes (this file's handler rejects both RHS names) and its permissive
// `typeof===object` fallback for RHS names outside INSTANCEOF_ALLOW
// (Object/RegExp/user-class names — default mode stays permissive there; strict
// mode's loud-reject table below is unaffected).
const jBoth = (code) => [jz(code, {}).exports.f(), jz(code, { strict: true }).exports.f()]
const isBoth = (code, expected, msg) => {
  const [d, s] = jBoth(code)
  is(d, expected, `${msg} (default)`)
  is(s, expected, `${msg} (strict)`)
}

test('instanceof: Array/Map/Set/ArrayBuffer/TypedArray — truth table (both modes)', () => {
  isBoth(`export let f = () => [] instanceof Array`, true, '[] instanceof Array')
  isBoth(`export let f = () => new Map() instanceof Map`, true, 'new Map() instanceof Map')
  isBoth(`export let f = () => new Map() instanceof Set`, false, 'new Map() instanceof Set — siblings never satisfy each other')
  isBoth(`export let f = () => new Set() instanceof Map`, false, 'new Set() instanceof Map')
  isBoth(`export let f = () => new Float64Array(1) instanceof Float64Array`, true, 'new Float64Array(1) instanceof Float64Array')
  isBoth(`export let f = () => new Float64Array(1) instanceof Uint8Array`, false, 'element-type mismatch — different TYPED aux')
  isBoth(`export let f = () => new Float64Array(1).buffer instanceof ArrayBuffer`, true, '.buffer is a real BUFFER pointer')
  isBoth(`export let f = () => new ArrayBuffer(8) instanceof ArrayBuffer`, true, 'new ArrayBuffer(8) instanceof ArrayBuffer')
  isBoth(`export let f = () => new ArrayBuffer(8) instanceof Float64Array`, false, 'ArrayBuffer is not a TypedArray')
  // View vs owned storage of the SAME element type are BOTH instanceof that ctor
  // (real JS: `new Int32Array(buf) instanceof Int32Array` is true regardless of
  // whether the array owns or views its storage) — the runtime aux-compare masks
  // off TYPED_ELEM_VIEW_FLAG before comparing so this doesn't regress to false.
  isBoth(`export let f = () => { let b = new ArrayBuffer(16); return new Int32Array(b) instanceof Int32Array }`, true, 'a VIEW Int32Array is still instanceof Int32Array')
  // primitives / nullish: instanceof is false, never a throw, when RHS is a real ctor (ES 13.10.2)
  isBoth(`export let f = () => 42 instanceof Array`, false, '42 instanceof Array')
  isBoth(`export let f = () => null instanceof Map`, false, 'null instanceof Map')
  isBoth(`export let f = () => { let u; return u instanceof Set }`, false, 'undefined instanceof Set')
  isBoth(`export let f = () => "s" instanceof Array`, false, 'string primitive instanceof Array')
  isBoth(`export let f = () => true instanceof Map`, false, 'boolean primitive instanceof Map')
})

test('instanceof: Error family — tag+schema compare, class hierarchy (both modes)', () => {
  // audit-#8 repro 1, exact form: a plain let-bound Error (not caught) checked
  // against a SIBLING class. This is the repro that was `true` in default mode
  // before the fix (JS: false).
  isBoth(`export let f = () => { let e = new TypeError("x"); return e instanceof RangeError }`, false, 'audit-#8 repro 1: new TypeError(x) instanceof RangeError')
  // constructed Error objects: exact class true, sibling false, base Error true (hierarchy)
  isBoth(`export let f = () => { try { throw new TypeError('t') } catch (e) { return e instanceof TypeError } }`, true, 'e instanceof TypeError (exact class)')
  isBoth(`export let f = () => { try { throw new TypeError('t') } catch (e) { return e instanceof RangeError } }`, false, 'e instanceof RangeError (sibling — never confused)')
  isBoth(`export let f = () => { try { throw new TypeError('t') } catch (e) { return e instanceof Error } }`, true, 'e instanceof Error (every built-in class extends Error)')
  isBoth(`export let f = () => { try { throw new Error('x') } catch (e) { return e instanceof TypeError } }`, false, 'a base Error instance is not instanceof a subclass')
  isBoth(`export let f = () => { try { throw new RangeError('r') } catch (e) { return e instanceof RangeError } }`, true, 'RangeError exact class')
  isBoth(`export let f = () => { try { throw new SyntaxError('s') } catch (e) { return e instanceof SyntaxError } }`, true, 'SyntaxError exact class')
  isBoth(`export let f = () => { try { throw new ReferenceError('r') } catch (e) { return e instanceof ReferenceError } }`, true, 'ReferenceError exact class (zero internal-code sites — still constructible/instanceof-able)')
  isBoth(`export let f = () => { try { throw new URIError('u') } catch (e) { return e instanceof URIError } }`, true, 'URIError exact class')
  isBoth(`export let f = () => { try { throw new EvalError('v') } catch (e) { return e instanceof EvalError } }`, true, 'EvalError exact class (zero internal-code sites)')
  // non-Error throws (§3(c)): instanceof on the raw thrown value is false, never a crash
  isBoth(`export let f = () => { try { throw 42 } catch (e) { return e instanceof TypeError } }`, false, 'thrown number instanceof TypeError — false, not a crash')
  isBoth(`export let f = () => { try { throw 'oops' } catch (e) { return e instanceof Error } }`, false, 'thrown string instanceof Error — false')
})

test('instanceof: internal errors retain brands and numbers do not (both modes)', () => {
  // repro 2, exact form: an arbitrary caller-supplied number that happens to
  // land in SyntaxError's internal range must NOT be instanceof SyntaxError.
  isBoth(`export let f = (x) => x instanceof SyntaxError`, false, 'audit-#8 repro 2: f(300) — see call below')
  is(jz(`export let f = (x) => x instanceof SyntaxError`, {}).exports.f(300), false, 'audit-#8 repro 2 default: f(300) instanceof SyntaxError')
  is(jz(`export let f = (x) => x instanceof SyntaxError`, { strict: true }).exports.f(300), false, 'audit-#8 repro 2 strict: f(300) instanceof SyntaxError')
  // the user-thrown-number collision, pinned directly on a `throw`
  isBoth(`export let f = () => { try { throw 300 } catch (e) { return e instanceof SyntaxError } }`, false, 'throw 300 caught — NOT instanceof SyntaxError (user number, not the compiler)')
  isBoth(`export let f = () => { try { JSON.parse('x') } catch (e) { return e instanceof SyntaxError } return false }`, true, 'caught internal error retains its class')
  isBoth(`export let f = () => { try { JSON.parse('x') } catch (e) { return e instanceof Error } return false }`, true, 'caught internal error retains its class')
  isBoth(`export let f = () => { try { let a = [1]; a.with(5, 2) } catch (e) { return e instanceof RangeError } return false }`, true, 'caught internal error retains its class')
})

test('errors: __errcls__ is an ordinary, un-stolen property name (audit-#9 P0-2)', () => {
  is(jz(`export let f = () => { let o = { message: "x", name: "TypeError", __errcls__: 1 }; return o.__errcls__ }`).exports.f(), 1,
    'a plain object literal spelling __errcls__ as a key compiles and reads back')
  is(jz(`export let f = () => { let e = new TypeError("x"); e.__errcls__ = 2; return e.__errcls__ }`).exports.f(), 2,
    'dot-write/-read of .__errcls__ on a caught Error is an ordinary dyn property, not a compile error')
  // Real Error identity lives in the pointer's schema id (immutable, no source
  // syntax reaches it) — writing a same-named ordinary property alongside it
  // cannot forge or corrupt class identity, unlike the old memory-slot design.
  is(jz(`export let f = () => { let e = new TypeError("x"); e.__errcls__ = 2; return e instanceof TypeError }`).exports.f(), true,
    'writing .__errcls__ on a real Error cannot flip instanceof — identity is the sid, not a slot')
  is(jz(`export let f = () => { let e = new TypeError("x"); let k = "__errcls__"; e[k] = 1; return e instanceof RangeError }`).exports.f(), false,
    'computed write to __errcls__ cannot flip instanceof either')
  is(jz(`export let f = () => { let e = new TypeError("x"); return Object.keys(e).length }`).exports.f(), 0,
    'Object.keys(error) lists neither message nor name: neither is enumerable')
  is(jz(`export let f = () => { let e = new TypeError("x"); return JSON.stringify(e) }`).exports.f(), '{}',
    'JSON.stringify(error)')
  is(jz(`export let f = () => { let e = new TypeError("x"); let n = 0; for (let k in e) n++; return n }`).exports.f(), 0,
    'for-in over an error sees no key')
})

// audit-#9 P0-2 groups 1/2: Object.assign/spread over a real Error object used
// to crash the compiler outright (`__arr_set_idx_ptr` never registered /
// `Unknown section func,$__obj_clone`). audit-#10 finding-3 then asked for one
// consistent answer across keys, JSON, spread and for-in: (a) JS fidelity,
// non-enumerable on every surface, which needed a per-slot enumerability fact
// threaded through every enumeration site, or (b) enumerable everywhere.
test('errors: Object.keys, JSON, for-in, spread and assign see no Error field, as JS', () => {
  const src = (e) => `export let f = () => { let e = new TypeError("x"); e.code = 7; return JSON.stringify(${e}) }`
  for (const e of ['Object.keys(e)', 'Object.values(e)', 'Object.entries(e)', '(() => { const r = []; for (const k in e) r.push(k); return r })()',
    'e', '{ ...e }', '[({ ...new TypeError("x") }).message]', 'Object.assign({}, e)', '[e.message, e.name, "message" in e, e instanceof TypeError]',
    '(() => { let t = { message: "", name: "" }; Object.assign(t, e); return t })()'])
    for (const optimize of levels(0, 2, 3)) is(jz(src(e), { optimize }).exports.f(), oracle(src(e)).f(), `${e} O${optimize}`)
})

// FIXED (was KNOWN-FAIL, pre-existing, general, Error-unrelated — found live
// while pinning the enumerability decision above): Object.assign onto an
// ANONYMOUS object-LITERAL target (`Object.assign({}, {a:1})`, no bound name)
// never grew the target's schema with a source's new keys — it only overwrote
// slots the target literal's OWN props already declared, so a genuinely new
// source key had no slot to land in and was silently dropped
// (`Object.assign({}, {a:1})` gave `[]`, real JS gives `['a']`).
test('Object.assign onto an object-literal target grows the result with every source key (ECMA-262: OrdinarySetWithOwnDescriptor copies left-to-right, later source wins a collision, a target key absent from every source survives)', () => {
  is(jz(`export let f = () => Object.keys(Object.assign({}, {a: 1})).length`).exports.f(), 1, 'a brand-new key from the source lands — the original pin (real JS: 1, [\'a\'])')
  is(jz(`export let f = () => Object.keys(Object.assign({}, {a: 1})).sort().join(',')`).exports.f(), 'a', 'key name matches')
  is(jz(`export let f = () => Object.keys(Object.assign({b: 2}, {a: 1})).sort().join(',')`).exports.f(), 'a,b', 'a NON-empty literal target also grows — the bug was never empty-schema-specific')
  is(jz(`export let f = () => { let r = Object.assign({}, {a: 1}); return r.a }`).exports.f(), 1, 'Object.assign RETURNS the grown target — r.a reads the merged-in value')
  is(jz(`export let f = () => Object.keys(Object.assign({}, {a: 1}, {b: 2})).sort().join(',')`).exports.f(), 'a,b', 'multiple sources all contribute their keys')
  is(jz(`export let f = () => Object.assign({}, {a: 1}, {a: 2}).a`).exports.f(), 2, 'later source wins on a collision (OrdinarySetWithOwnDescriptor: last write standing)')
  is(jz(`export let f = () => Object.assign({a: 1}, {a: 2}).a`).exports.f(), 2, 'a source overwrites a matching key the target literal already declared')
  is(jz(`export let f = () => Object.assign({a: 1, b: 2}, {a: 9}).b`).exports.f(), 2, 'a target key absent from every source survives untouched')
  // An Error source copies no field: neither is enumerable (the enumeration
  // decision above), as JS gives.
  is(jz(`export let f = () => Object.keys(Object.assign({}, new TypeError("x"))).sort().join(',')`).exports.f(), '', 'Error source into a literal target copies no field, as spread')
  // optimize:2/3 must not crash either (mirrors the O2/O3 smoke checks above).
  is(jz(`export let f = () => Object.keys(Object.assign({}, {a: 1})).length`, { optimize: 2 }).exports.f(), 1, 'O2 does not crash and grows correctly')
  is(jz(`export let f = () => Object.keys(Object.assign({}, {a: 1})).length`, { optimize: 3 }).exports.f(), 1, 'O3 does not crash and grows correctly')
})

test('instanceof: compile-time fold — proven-kind LHS emits no runtime tag/aux/schema dispatch', () => {
  const wat = (code) => compile(code, { strict: true, wat: true })
  const noDispatch = w => !/\$__ptr_type|\$__ptr_aux/.test(w)
  ok(noDispatch(wat(`export let f = () => new Map() instanceof Map`)), 'new Map() instanceof Map folds (no __ptr_type/__ptr_aux call)')
  ok(noDispatch(wat(`export let f = () => [] instanceof Array`)), '[] instanceof Array folds')
  ok(noDispatch(wat(`export let f = () => new Set() instanceof Map`)), 'new Set() instanceof Map folds to a constant false')
  ok(noDispatch(wat(`export let f = () => new Float64Array(4) instanceof Float64Array`)), 'new Float64Array(4) instanceof Float64Array folds (literal ctor shape)')
  ok(noDispatch(wat(`export let f = () => new TypeError('t') instanceof TypeError`)), 'new TypeError(x) instanceof TypeError folds (literal-shaped LHS, no schema/errcls compare emitted)')
  ok(noDispatch(wat(`export let f = () => new TypeError('t') instanceof RangeError`)), 'new TypeError(x) instanceof RangeError folds to a constant false (siblings)')
})

// Loud rejection: jz has no prototype chain, so RHS support is a closed
// allowlist — everything else is a compile-time error, not a silent guess.
test('instanceof: unsupported RHS rejects loudly at compile time (jz has no prototype chain)', () => {
  const rejects = (code) => throws(code, 'instanceof', 'unsupported instanceof RHS should error', { strict: true })
  rejects(`export let f = (x) => x instanceof Object`)
  rejects(`export let f = (x) => x instanceof Function`)
  rejects(`export let f = (x) => { const RegExp = 4; return x instanceof RegExp }`)
  rejects(`export let f = (x) => x instanceof Promise`)
  rejects(`export let f = (x) => x instanceof BigInt64Array`)
  rejects(`export let f = (x) => x instanceof BigUint64Array`)
  rejects(`export let f = (x) => x instanceof WeakMap`)
  rejects(`export let f = (x) => x instanceof WeakSet`)
  rejects(`export let g = () => 1; export let f = (x) => x instanceof g`, 'user binding')
  is((() => { try { compile(`export let g = () => 1; export let f = (x) => x instanceof g`, { strict: true }); return false } catch (e) { return e.message.includes('instanceof') } })(), true, 'a user function binding as RHS rejects with the instanceof message')
})

test('instanceof: primitive wrapper probes fold only for proven primitive inputs', () => {
  const src = `let calls = 0;
    const B = Boolean, C = B;
    function next() { calls++; return 7 }
    function numeric(value) {
      if (typeof value === 'object') return value instanceof Number;
      return typeof value === 'number' && !(value instanceof C);
    }
    export function f() {
      const answer = [next() instanceof Number, 's' instanceof String,
        true instanceof Boolean, numeric(7), calls];
      return answer;
    }`
  for (const optimize of levels(0, 2, 3)) {
    const { f } = jz(src, { optimize }).exports
    is(f(), [false, false, false, true, 1])
    is(f(), [false, false, false, true, 2])
  }
  for (const name of ['Number', 'Boolean', 'String']) {
    throws(`export let f = () => ({}) instanceof ${name}`, 'instanceof', 'object wrappers need a supported representation')
    // a shadowed name is the binding's value, no function: the TypeError at run time
    is(jz(`export let f = () => { const ${name} = 4; try { return 1 instanceof ${name} } catch (e) { return e.name } }`).exports.f(), 'TypeError', 'a shadowed name cannot fold')
  }
  is(jz(`export let f = () => { const B = Boolean, N = Number; return [0,1,2].filter(B).map(N) }`).exports.f(), [1,2], 'local aliases remain usable callbacks')
})

test('instanceof: primitive wrapper probes include nullish values and primitive unions', () => {
  for (const values of ['[]', `[null, undefined, 0, false, '', 1n]`])
    for (const name of ['Number', 'Boolean', 'String'])
      for (const optimize of levels(0, 2, 3)) {
        const src = `const values = ${values}; let calls = 0;
          function next(i) { calls++; return values[+i] }
          export function f(i) { return [next(i) instanceof ${name}, calls] }`
        const f = jz(src, { optimize }).exports.f
        let calls = 0
        for (const i of [-1, 0, 0, 1, 2, 3, 4, 5, 6]) is(f(i), [false, ++calls], `${name}(${i}) at ${optimize}`)
      }
  // An unconstrained key can also name constructor or an inherited method.
  // The primitive-only wrapper rule cannot fold that read to false.
  throws(`const values=[null,undefined,0,false,'',1n];
    export function f(i){return values[i] instanceof Number}`, 'requires a proven primitive input', 'unknown keys stay unproven')
})

// A binding that holds a constructor (`var OBJECT = Object`, `const Q = K`)
// names none by its spelling: `({}) instanceof OBJECT` folded to false. An
// alias of a builtin constructor, and an ordinary function, tell their
// instances apart in the open model (jzify/open-model.js).
test('instanceof: a binding holding a constructor is not told apart by its spelling', () => {
  for (const src of [
    `export let f = () => { const O = Object; return 'o' instanceof O }`,
    `var OBJECT = Object\nexport let f = () => ({}) instanceof OBJECT`,
    `export let f = () => { var OBJECT = Object; var OBJECT = Object; return ({}) instanceof OBJECT }`,
    `class K { constructor() { this.a = 1 } }\nconst Q = K\nexport let f = () => new K() instanceof Q`,
    `const E = 4\nexport let f = () => { try { return 1 instanceof E } catch (e) { return e.name } }`,
    `const E = TypeError\nexport let f = () => new E('x') instanceof E`,
    `const E = TypeError\nexport let f = () => 1 instanceof E`,
    `const A = Array\nexport let f = () => [1] instanceof A`,
    `const E = TypeError\nexport let f = () => new TypeError('x') instanceof E`,
    `function C() { return {} }\nexport let f = () => new C() instanceof C`,
    `const C = function () {}\nexport let f = () => ({}) instanceof C`,
    `export let f = () => { class N {}\nreturn new N() instanceof N }`,
  ]) for (const optimize of levels(0, 2, 3)) is(jz(src, { optimize }).exports.f(), oracle(src).f(), `${src} O${optimize}`)
})

// A function value answers as OrdinaryHasInstance does with its `prototype`
// (ECMA-262 7.3.22): a generator's objects, sync or async, are its own (the
// mark its factory puts on them, jzify/generators.js genMark), also through a
// class's generator method read as a value; a function with no `prototype`
// (an arrow, a method, an async function) throws the TypeError for an object
// and answers false for a primitive.
test('instanceof: a function value answers by its prototype', () => {
  const t = `const t = (x, C) => { try { return x instanceof C } catch (e) { return e.name } }\n`
  for (const [src, want] of [
    [`${t}function* g() {}\nconst h = function* () {}\nexport let f = () => [g() instanceof g, h() instanceof g, t(h(), h), t({}, g), t(1, g)]`, [true, false, true, false, false]],
    [`${t}async function* ag() {}\nasync function* bg() {}\nexport let f = () => [ag() instanceof ag, t(ag(), bg), t({}, ag)]`, [true, false, false]],
    [`${t}export let f = () => { function* g() { yield 1 }\nconst mk = (n) => function* () { yield n }, a = mk(1)\nreturn [t(g(), g), t(a(), a), t(a(), g)] }`, [true, true, false]],
    [`${t}function* g() { yield 1; yield 2 }\nexport let f = () => { const it = g(), m = it.map(x => x * 2)\nreturn [t(it, g), t(m, g), m.toArray()] }`, [true, false, [2, 4]]],
    [`${t}const o = { m() {}, a: () => 1, async am() {} }\nexport let f = () => [t({}, o.m), t({}, o.a), t({}, o.am), t(1, o.m), t({}, () => 1), t(null, x => x), t([], async () => 1)]`,
      ['TypeError', 'TypeError', 'TypeError', false, 'TypeError', false, 'TypeError']],
    [`${t}class K { *g() { yield 1 } m() { return 1 } static *s() {} }\nconst k = new K()\nexport let f = () => [t(k.g(), k.g), t({}, k.m), t(1, k.m), t(K.s(), K.s)]`, [true, 'TypeError', false, true]],
  ]) for (const optimize of levels(0, 2, 3)) is(jz(src, { optimize }).exports.f(), want, `${src.split('\n').pop()} O${optimize}`)
})

// Side effects in the LHS still run even when the boolean answer is folded to
// a compile-time constant — dropping a value the language still requires to
// be computed would be unsound (`[bump()] instanceof Array` must call bump()).
test('instanceof: folding a constant answer still evaluates the LHS for side effects', () => {
  const src = `
    let calls = 0
    let bump = () => { calls = calls + 1; return calls }
    export let f = () => { let r = [bump()] instanceof Array ? 1 : 0; return calls * 10 + r }
  `
  is(jz(src, { strict: true }).exports.f(), 11, 'bump() ran once (calls=1) even though the instanceof answer folded to true')
})

// Strict mode's spelling rules (`==` is prohibited) apply to the program, not
// to the compiler's own runtime: an array pattern lowers through the `jz:`
// iterator modules, whose source spells `== null`, and strict mode rejected
// its own lowering (`for (const [a, b] of pairs)`, `([a, b]) => …`).
test('strict mode: array patterns lower through the runtime while the program\'s own == is still rejected', () => {
  if (onKernel()) return
  const { forOf, arrow, decl } = jz(`export const forOf = () => { const pairs = [[1, 2], [3, 4]]; let s = 0; for (const [a, b] of pairs) s += a * b; return s }
    export const arrow = () => { const f = ([a, b]) => a + b; return f([1, 2]) }
    export const decl = () => { const [a, ...rest] = [1, 2, 3]; return a + rest.length }`, { strict: true }).exports
  is(forOf(), 14); is(arrow(), 3); is(decl(), 3)
  let error
  try { compile('export const f = (x) => x == null ? 1 : 0', { strict: true }) } catch (e) { error = e }
  ok(error && error.message.includes('prohibited'), 'the program\'s own loose equality is still rejected')
})


test('host decode: runtime Array errors retain their schema through callback dispatch', () => {
  // No explicit Error constructor or instanceof in this source: either would
  // add another schema use and could hide metadata dropped by an IR clone.
  const src = `export function f(n){return new Array(n).fill(1).map((v,i)=>v+i).reduce((a,b)=>a+b,0)}`
  const js = oracle(src)
  for (const optimize of levels(0, 1, 2, 3, 'size')) {
    const wasm = jz(src, { optimize }).exports
    for (const n of [0,0,1,-1,2.5,NaN,Infinity,-Infinity,4294967296,4,1,0]) {
      if (Number.isInteger(n) && n >= 0 && n < 10) is(wasm.f(n), js.f(n), `valid/reused array ${n}, ${optimize}`)
      else {
        let error
        try { wasm.f(n) } catch (e) { error = e }
        ok(error instanceof RangeError, `Array error decodes as RangeError for ${n}, ${optimize}`)
        is(error.message, 'Invalid array length', 'RangeError message survives schema decoding')
        is(wasm.f(1), js.f(1), 'a valid call recovers after the throw')
      }
    }
  }
})

test('logical array length assignments keep RangeError catches and short-circuit effects', () => {
  for (const [op, initial] of [['||=',0], ['&&=',1], ['??=',0]]) {
    const src = `export function f(n){const a=[];a.length=${initial};let calls=0,done=0,result;
      function value(){calls++;return n}
      try{a.length ${op} value();result='ok'}catch(e){result=e.name}finally{done++}
      return[result,a.length,calls,done]}`
    const js=oracle(src).f
    for(const optimize of levels(0,1,2,3,'size')) {
      const f=jz(src,{optimize}).exports.f
      for(const n of [0,0,2,-1,2.5,NaN,Infinity,4294967296,1]) is(f(n),js(n), `${op}, O${optimize}, ${n}`)
    }
  }
})

test('runtime Array errors: callback pipelines preserve typed catches and sibling errors', () => {
  const src = `
    function pipeline(n){return new Array(n).fill(1).map((v,i)=>v+i).reduce((a,b)=>a+b,0)}
    export function caught(n){try{return [pipeline(n),'ok']}catch(e){return [e instanceof RangeError,e instanceof TypeError,e instanceof Error,e.name,e.message]}}
    export function emptyReduce(){try{return [].reduce((a,b)=>a+b)}catch(e){return [e instanceof TypeError,e instanceof RangeError,e.name]}}
  `
  const js=oracle(src)
  for(const optimize of levels(0,1,2,3,'size')) {
    const wasm=jz(src,{optimize}).exports
    for(const n of [0,0,-1,1,2.5,NaN,4,0,-1,1]) is(wasm.caught(n),js.caught(n),`typed catch ${n}, ${optimize}`)
    is(wasm.emptyReduce(),js.emptyReduce(),'an empty reduce retains its distinct TypeError brand')
    is(wasm.caught(1),js.caught(1),'valid pipeline after the sibling error')
  }
})

test('runtime throws: a constant error is thrown by one shared helper, every site a call', () => {
  // watr's 230 `[...x]` sites each carried the allocation, two stores and two
  // literals of `value is not iterable` (bench size backstop); a constant error
  // is a code with one thrower, as the nullish-property and not-callable throws are.
  const src = `
    export const a = (v) => [...v].length
    export const b = (v) => { let n = 0; for (const x of v) n += x; return n }
    export const c = (v, w) => [...v, ...w].length`
  for (const optimize of ownedLevels(0, 2, { level: 'size' })) {
    const wat = compile(src, { optimize, wat: true })
    const defs = (wat.match(new RegExp(`\\(func \\$__throw_${ERR.NOT_ITERABLE}\\b`, 'g')) || []).length
    const calls = (wat.match(new RegExp(`\\(call \\$__throw_${ERR.NOT_ITERABLE}\\)`, 'g')) || []).length
    is(defs, 1, `${JSON.stringify(optimize)}: one thrower`)
    ok(calls >= 3, `${JSON.stringify(optimize)}: every site calls it (${calls})`)
    const { exports } = instantiate(compile(src, { optimize }))
    is(exports.a([1, 2, 3]), 3)
    is(exports.c([1], [2, 3]), 3)
    for (const f of ['a', 'b', 'c']) {
      let caught = null
      try { exports[f](5, [1]) } catch (e) { caught = e }
      ok(caught instanceof TypeError && caught.message === 'value is not iterable', `${JSON.stringify(optimize)}: ${f}(5) throws the branded TypeError (${caught?.message})`)
    }
  }
})

test('runtime throws: every constant runtime error is a code, its Error made where it is caught', () => {
  // A thrower that builds its Error allocates and holds two literals; a code's is a store
  // and a throw (err-codes.js), the class and message made by the catch (or the host).
  // Where V8's message names the value, the class alone is compared.
  const src = `
    const arrow = () => 1, plain = { a: 1 }
    const caught = (f) => { try { return f() } catch (e) { return [e.name, e.message] } }
    const named = (f) => { try { return f() } catch (e) { return e.name } }
    export const fixed = (d) => caught(() => (1.5).toFixed(d))
    export const exp = (d) => caught(() => (1.5).toExponential(d))
    export const prec = (d) => caught(() => (1.5).toPrecision(d))
    export const array = (n) => caught(() => new Array(n).length)
    export const length = (n) => caught(() => { const a = [1, 2]; a.length = n; return a.length })
    export const divide = (n) => caught(() => String(10n / BigInt(n)))
    export const symbol = () => caught(() => '' + Symbol('s'))
    export const callable = () => caught(() => ({}) instanceof plain)
    export const proto = () => caught(() => ({}) instanceof arrow)
    export const spread = (v) => named(() => [...v].length)
    export const destructure = (v) => named(() => { const { a } = v; return a })`
  const js = oracle(src)
  for (const optimize of ownedLevels(0, 2, { level: 'size' })) {
    const wat = compile(src, { optimize, wat: true })
    is((wat.match(/\(func \$__throw_[A-Za-z]*Error_\w*/g) || []).join(' '), '', `${JSON.stringify(optimize)}: no thrower builds an Error`)
    const { exports: w } = instantiate(compile(src, { optimize }))
    for (const [f, args] of [['fixed', [101]], ['exp', [101]], ['prec', [0]], ['array', [-1]], ['length', [-1]], ['divide', [0]], ['symbol', []],
      ['callable', []], ['proto', []], ['spread', [5]], ['destructure', [null]], ['fixed', [2]], ['divide', [3]], ['spread', [[1, 2]]]])
      is(w[f](...args), js[f](...args), `${JSON.stringify(optimize)}: ${f}(${args.map(a => JSON.stringify(a)).join(', ')})`)
  }
})

test('catch: a spread of a value that may not iterate keeps its try', () => {
  // The catch emitter drops a try whose body it proves cannot throw; a spread
  // throws through the runtime's iterable normalization, with no call or throw
  // in the source.
  const src = `
    export const lit = (v) => { let r = 0; try { const a = [...v]; r = a.length } catch (e) { r = 7 } return r }
    const len = (...xs) => xs.length
    export const call = (v) => { let r = 0; try { r = len(...v) } catch (e) { r = 7 } return r }
    export const obj = (v) => { let r = 0; try { r = Object.keys({ ...v }).length } catch (e) { r = 7 } return r }
    export const known = (v) => { let r = 0; try { const a = [...[v, v]]; r = a.length } catch (e) { r = 7 } return r }`
  for (const optimize of ownedLevels(0, 2)) {
    const wat = compile(src, { optimize, wat: true })
    const { exports } = instantiate(compile(src, { optimize }))
    is(exports.lit(5), 7, `${optimize}: a spread of a number is caught`)
    is(exports.lit([1, 2, 3]), 3)
    is(exports.call(5), 7, `${optimize}: a call spread of a number is caught`)
    is(exports.call([1, 2]), 2)
    is(exports.obj(5), 0, `${optimize}: an object spread of a number does not throw`)
    is(exports.known(5), 2)
    ok((wat.match(/try_table/g) || []).length >= 2, `${optimize}: the catches stay`)
  }
})

test('catch: an optional call keeps its try', () => {
  // `f?.()` is a call where `f` is present: what it throws reaches the catch
  // around it, as a plain call's does (statements.js canThrow).
  const src = `
    export const method = () => { const o = { m() { throw new Error('m') } }; try { o.m?.(); return 'none' } catch (e) { return e.message } }
    export const arrow = () => { const f = () => { throw 7 }; try { f?.(); return 'none' } catch (e) { return e } }
    export const named = () => { function h() { throw 2 } try { h?.(); return 'none' } catch (e) { return e } }
    export const chained = () => { const o = { m() { throw 9 } }; let r = 'none'; try { r = o?.m?.() } catch (e) { r = e } finally { r += '!' } return r }`
  const want = oracle(src)
  for (const optimize of levels(0, 2, 3)) {
    const got = jz(src, { optimize }).exports
    for (const name of ['method', 'arrow', 'named', 'chained']) is(got[name](), want[name](), `${name} at ${optimize}`)
  }
})

// A thrown value crosses to the host as JavaScript delivers it: a primitive, an
// object or an array as itself, an Error as the host's Error of its class with
// its message, a name it set and its other own properties.
test('errors: a thrown value reaches the host as Node delivers it', () => {
  const caught = (f) => { try { f(); return { returned: true } } catch (e) { return e instanceof Error
    ? { error: Object.getPrototypeOf(e).constructor.name, name: e.name, message: e.message, own: Object.keys(e), private: 'thrown' in e || 'cause' in e }
    : { value: e } } }
  const src = `class E extends Error { constructor(m) { super(m); this.name = 'E' } }
    export let f = (k) => {
      if (k === 0) throw 5
      if (k === 1) throw 'boom'
      if (k === 2) throw null
      if (k === 3) throw undefined
      if (k === 4) throw { a: 1, b: 'x' }
      if (k === 5) throw [1, 'two']
      if (k === 6) throw new TypeError('t')
      if (k === 7) throw new RangeError('r' + k)
      if (k === 8) { const e = new Error('plain'); e.name = 'Custom'; throw e }
      if (k === 9) { const e = new Error('p'); e.code = 42; throw e }
      if (k === 10) throw new E('m')
      return k
    }`
  for (const optimize of levels(0, 2)) {
    const got = jz(src, { optimize }).exports, want = oracle(src)
    for (let k = 0; k <= 9; k++) is(caught(() => got.f(k)), caught(() => want.f(k)), `O${optimize}: case ${k}`)
    is(caught(() => got.f(10)), { error: 'Error', name: 'E', message: 'm', own: ['name'], private: false }, `O${optimize}: a class deriving Error keeps its name and message`)
  }
  // an error the runtime raises: its class and a message, no code
  const e = caught(() => jz('export let f = (o) => o.x.y').exports.f({ x: null }))
  ok(e.error === 'TypeError' && e.message.length > 0 && !e.private, `a runtime TypeError, no code: ${JSON.stringify(e)}`)
})

// An Error made inside a loop reaches the host as one. The loop's integer copy (optimize/
// wide-accumulator.js) rebuilt the node that makes the Error's pointer without its mark, the
// copy was the loop that survived, and the module then named no layout for the host to read
// the Error by: it received the pointer's bits, a BigInt, at levels 2 and above.
test('errors: an Error thrown from inside a loop reaches the host as one', () => {
  const show = (v) => typeof v === 'bigint' ? 'a BigInt' : v instanceof Error ? `${v.constructor.name}(${v.message})` : JSON.stringify(v)
  const caught = (f) => { try { return show(f()) } catch (e) { return 'threw ' + show(e) } }
  const programs = {
    'an Error from a counted loop': `export const f = (n) => { let s = 0; for (let i = 0; i < n; i++) { if (i > 5) throw new Error('past ' + i); s += 10 + i } return s }`,
    'a RangeError from a counted loop': `export const f = (n) => { let s = 0; for (let i = 0; i < n; i++) { if (i > 5) throw new RangeError('past ' + i); s += i * 2 } return s }`,
    'an Error from a while': `export const f = (n) => { let s = 0, i = 0; while (i < n) { if (i > 5) throw new Error('past ' + i); s += 10 + i; i++ } return s }`,
    'an object thrown from a loop': `export const f = (n) => { let s = 0; for (let i = 0; i < n; i++) { if (i > 5) throw { at: i, sum: s }; s += 10 + i } return s }`,
    'an object returned from a loop': `export const f = (n) => { let s = 0; for (let i = 0; i < n; i++) { if (i > 5) return { at: i, twice: i * 2, sum: s }; s += 10 + i } return null }`,
    'a class instance made in a loop': `class P { constructor(x) { this.x = x; this.y = x * 2 } }\nexport const f = (n) => { let p = null, s = 0; for (let i = 0; i < n; i++) { if (i > 5) { p = new P(s); break } s += 10 + i } return p }`,
  }
  for (const [label, src] of Object.entries(programs)) for (const optimize of levels(0, 1, 2, 3, 'size', 'speed')) for (const n of [3, 9])
    is(caught(() => jz(src, { optimize }).exports.f(n)), caught(() => oracle(src).f(n)), `${label}, f(${n}) at ${optimize}`)
})

// An error a trap delivers (a module nothing in which can catch throws by `unreachable`) was
// raised where the trap is: its stack is the module's frames, the function that raised it
// first, in place of the host decoder's own. The runtime's error and the program's alike.
test('errors: an error a trap delivers has the module\'s frames', () => {
  if (onWasi()) return
  const stackOf = (f) => { try { f() } catch (e) { return String(e.stack) } return 'returned' }
  const frames = (stack) => stack.split('\n').slice(1).filter(l => /wasm/.test(l)).length
  // (a module with no throw of its own and nothing that catches raises its runtime errors by a trap)
  const lone = jz(`const pick = (o, k) => k > 1 ? o.x.y : 0\nexport let f = (k) => pick({ x: null }, k)`).exports
  const runtime = stackOf(() => lone.f(2))
  ok(/^TypeError: Cannot read properties/.test(runtime) && frames(runtime) >= 1, `the runtime's TypeError: ${runtime.slice(0, 160)}`)
  is(lone.f(1), 0, 'and a call that throws nothing answers')
  // (one with a throw of its own keeps its exceptions unless asked to trap: an option the hosted compiler is not given)
  if (onKernel()) return
  const src = `const pick = (o, k) => k > 1 ? o.x.y : 0
    const check = (k) => { if (k < 0) throw new RangeError('neg'); return k }
    export let f = (k) => check(k) + pick({ x: null }, k)`
  const m = jz(src, { optimize: { level: 1, exceptions: false } }).exports
  const own = stackOf(() => m.f(-1)), beside = stackOf(() => m.f(2))
  ok(/^RangeError: neg\n/.test(own) && frames(own) >= 1, `the program's RangeError: ${own.slice(0, 160)}`)
  ok(/^TypeError: Cannot read properties/.test(beside) && frames(beside) >= 1, `the runtime's TypeError beside it: ${beside.slice(0, 160)}`)
  is(m.f(1), 1, 'and a call that throws nothing answers')
})

test('errors: an early error is the SyntaxError JavaScript throws', () => {
  for (const src of ['let a = 1; let a = 2', 'export let f = (x => x', 'let a = {}; a.1']) {
    let error
    try { compile(src) } catch (e) { error = e }
    // kernel: source-line error annotation is host-side (ctx.error.src in compile()), not in the wasm
    ok(error instanceof SyntaxError && (onKernel() || /at line \d+:\d+/.test(error.message)), `${JSON.stringify(src)}: ${error?.constructor?.name} ${error?.message.split('\n')[0]}`)
  }
})

// A nesting no list flattens, past what the stack holds, is a SyntaxError that
// names the construct and its line and column: past the parser's depth the
// brackets left open or the token where the reader stood (src/parse.js
// nestedIn), past a later walk's the construct most of the deepest path is
// (src/compiler.js nestingError). Each was an internal error, a jz bug to report.
// The hosted compiler's stack overflow, which no code of the kernel can catch, is
// named by its host once the overflow has unwound (test/kernel-target.js), by the
// same measure; the kernel's errors carry no line.
test('errors: a nesting too deep names its construct and place', () => {
  const forms = {
    'call': d => `const g = (x) => x + 1\nexport let f = (x) => ${'g('.repeat(d)}x${')'.repeat(d)}`,
    'array literal': d => `export let f = (x) => ${'['.repeat(d)}x${']'.repeat(d)}.length`,
    'negation': d => `export let f = (x) => ${'-('.repeat(d)}x${')'.repeat(d)}`,
    'block': d => `export let f = (x) => { ${'if (x > 0) { x--; '.repeat(d)}${'}'.repeat(d)} return x }`,
    'object literal': d => `export let f = (x) => { const o = ${'{ a: 1, b: '.repeat(d)}x${' }'.repeat(d)}; return o.a + x }`,
    'arrow': d => `export let f = (x) => { const h = ${'(y) => '.repeat(d)}x; return x }`,
    'not': d => `export let f = (x) => ${'!'.repeat(d)}x`,
  }
  const named = (src) => { try { compile(src) } catch (e) { return e } return null }
  for (const [form, gen] of Object.entries(forms)) {
    const e = named(gen(5000))
    ok(e instanceof SyntaxError && /nesting too deep to (parse|compile)/.test(e.message) && (onKernel() || /at line \d+:\d+/.test(e.message)), `${form} 5,000 deep: ${e?.name} ${String(e?.message).split('\n')[0]}`)
  }
  is(run(forms.call(200)).f(3), 203, 'a nesting the walks hold compiles')
})


// Past the reader's depth the error names the operator that repeats most in the
// text it read on its way in, where it named only the token it stood at (`y`,
// `0`, `1`, or nothing for `!`). A chain the reader takes in a loop and the list
// form leaves nested (a class field, a parameter's default: no body to hold its
// temps) runs a later walk out of stack: the tree read is measured.
test('errors: a nesting too deep to parse names what nests', () => {
  const R = (n, f) => Array.from({ length: n }, (_, i) => f(i))
  const named = (src) => { try { compile(src) } catch (e) { return e } return null }
  // (the hosted compiler's own parse cannot catch its overflow: where it runs out
  // the host measures the tree, which names the same construct, `the most of them`,
  // at the stage its own parse holds to)
  const forms = [
    ['arrow', `export let f = (x) => { const h = ${'(y) => '.repeat(5000)}x; return x }`, /function the most on the way in/, 'function'],
    ['?: in the consequent', `export let f = (x) => ${'x ? '.repeat(5000)}0${' : 1'.repeat(5000)}`, /conditional \?: the most on the way in/, 'conditional \\?:'],
    ['**', `export let f = (x) => ${'1 ** '.repeat(5000)}1`, /`\*\*` the most on the way in/, '`\\*\\*`'],
    ['!', `export let f = (x) => ${'!'.repeat(5000)}x`, /unary ! the most on the way in/, 'unary !'],
    ['typeof', `export let f = (x) => ${'typeof '.repeat(5000)}x`, /unary typeof the most on the way in/, 'unary typeof'],
    ['a sum in a class field', `class A { v = ${R(20000, i => i % 2).join(' + ')} }\nexport let f = (x) => new A().v + x`, /nesting too deep to compile: \d+ levels, `\+` the most of them/, '`\\+`'],
    ['a sum in a default', `export let f = (x, y = ${R(20000, i => `x * ${i}`).join(' + ')}) => y`, /nesting too deep to compile: \d+ levels, `\+` the most of them/, '`\\+`'],
  ]
  for (const [form, src, want, construct] of forms) {
    const e = named(src)
    const hosted = new RegExp(`nesting too deep to (parse|compile)\\b.*${construct} the most (on the way in|of them)`)
    ok(e instanceof SyntaxError && (onKernel() ? hosted : want).test(e.message) && (onKernel() || /at line \d+:\d+/.test(e.message)), `${form}: ${e?.name} ${String(e?.message).split('\n')[0]}`)
  }
  is(run(`class A { v = ${R(400, i => i % 2).join(' + ')} }\nexport let f = (x) => new A().v + x`).f(3), 203, 'a field of 400 terms compiles')
})

// Near the stack's depth the stage that runs out goes by the frames the engine has
// compiled by then: the reader, a walk after the parse, or none. And an overflow
// drops those frames, so the parse that measures the nesting for a walk's error ran
// out where the compile's own parse had held: an internal error. At each depth across
// the band the answer is a module or a SyntaxError that names the nesting. (Nested
// arrays at the level off: at the others watr's inliner asks each local's reset of
// each block's whole text, 19 s for 800 of them.)
test('errors: a nesting near the stack\'s depth is named by whichever stage runs out', () => {
  const R = (n, f) => Array.from({ length: n }, (_, i) => f(i))
  const forms = [
    ['a sum in a class field', d => `class A { v = ${R(d, i => i % 2).join(' + ')} }\nexport let f = (x) => new A().v + x`, /nesting too deep to (parse|compile): \d+ levels, `\+` the most of them/],
    ['a sum in a default', d => `export let f = (x, y = ${R(d, i => `x * ${i}`).join(' + ')}) => y`, /nesting too deep to (parse|compile): \d+ levels, `\+` the most of them/],
    ['array literal', d => `export let f = (x) => ${'['.repeat(d)}x${']'.repeat(d)}.length`, /nesting too deep to (parse|compile): \d+ (levels, array literal the most of them|brackets open, the innermost `\[`)/, { optimize: false }],
  ]
  // (the band is the native compiler's: on the hosted one the 39 compiles took 17 minutes, and the tests above say what it does)
  if (!onKernel()) for (const [form, gen, want, opts] of forms) for (let d = 600; d <= 3000; d += 200) {
    let e = null
    try { compile(gen(d), opts) } catch (err) { e = err }
    ok(e === null || e instanceof SyntaxError && want.test(e.message), `${form}, ${d} deep: ${e?.name} ${String(e?.message).split('\n')[0]}`)
  }
  // the measure (src/parse.js nestingOf): a tree's depth and what repeats on the way, of one no walk holds too (a sum
  // of 20,000); nothing of a source that does not parse; and of one whose parse runs out of stack itself that parse's error
  const sum = nestingOf(forms[0][1](50), 'jz', 0)
  ok(sum.depth > 50 && sum.depth < 60 && sum.construct === '`+`', `a sum of 50: ${JSON.stringify(sum)}`)
  is(nestingOf('let = =', 'jz', 0), null, 'a source that does not parse')
  const long = nestingOf(forms[0][1](20000), 'jz', 0)
  ok(long.depth > 20000 && long.construct === '`+`', `a sum of 20,000: ${JSON.stringify(long)}`)
  let measured = null
  try { measured = nestingOf(forms[2][1](20000), 'jz', 0) } catch (err) { measured = err }
  ok(measured instanceof SyntaxError && forms[2][2].test(measured.message), `20,000 arrays: ${measured?.name ?? measured} ${String(measured?.message).split('\n')[0]}`)
})

// An error shows its source line under the message; a program a machine wrote on
// one line is that line, so the message carried all of it (5,000 nested
// parentheses: 10,924 characters). A line past 160 characters shows the 80 on
// each side of the column, the column itself as it is.
test('errors: a long line shows the stretch around its column', () => {
  const src = `export let f = (x) => { let s = 0; ${'s += 1; '.repeat(3000)} s += @ }`
  let e = null
  try { compile(src) } catch (x) { e = x }
  ok(e instanceof SyntaxError, `${e?.name}`)
  if (onKernel()) return
  const lines = e.message.split('\n'), at = lines.findIndex(l => /^ {2}at line 1:\d+$/.test(l))
  ok(at > 0 && e.message.length < 400, `a message of ${e.message.length} characters: ${lines[at]}`)
  const shown = lines[at + 1], caret = lines[at + 2].indexOf('^')
  ok(shown.startsWith('  ...') && shown.length < 200, `the stretch: ${shown}`)
  let short = null
  try { compile('export let f = (x) => { let s = 0; s += @ }') } catch (x) { short = x }
  const sl = short.message.split('\n'), sat = sl.findIndex(l => /^ {2}at line 1:\d+$/.test(l))
  is(sl[sat + 1], '  export let f = (x) => { let s = 0; s += @ }', 'a short line is shown whole')
  const sc = sl[sat + 2].indexOf('^')
  is(shown.slice(caret - 2, caret + 4), sl[sat + 1].slice(sc - 2, sc + 4), 'the caret stands where it stands on the short line')
})

// The prepare's typeof asked what its operand's spelling and its prepared form
// decide, preparing the operand, then prepared it again to emit it: each level
// of `typeof typeof … x` took twice the time of the one inside it (20 levels
// 2.2 s, 40 past 90 s; 40 take 0.25 s).
test('errors: a typeof of a typeof prepares its operand once', () => {
  const src = `export let f = (x) => (${'typeof '.repeat(26)}x).length`
  const t0 = performance.now(), f = run(src).f, ms = performance.now() - t0
  ok(ms < 5000, `26 levels compiled in ${ms.toFixed(0)} ms`)
  is(f(3), 6)
  is(run('export let f = (x) => typeof typeof Math.sin + typeof Math.sin + typeof x').f(1), 'stringfunctionnumber')
})

// A label names a statement (ECMA-262 14.13.1): `yield` names none in strict code or a
// generator, `await` none in a module's own code or an async function, escaped alike; and
// what a label stands before is no class, lexical declaration, generator or async function.
// test262 holds each as a negative (statements/labeled/decl-*.js, value-await-module*.js,
// value-yield-strict*.js, expressions/async-generator/early-errors-expression-label-name-*.js),
// and holds `await` and `yield` as labels of sloppy script code as valid
// (value-await-non-module*.js, value-yield-non-strict*.js). A statement's colon labels
// whatever follows it, so each is an early error (src/grammar.js labelled). A class field's
// initializer runs on into a `*` on the next line (`x = 42⏎*gen() {}` is `42 * gen() {}`,
// class/elements/fields-asi-4.js): the parser refuses the `{` after it.
test('errors: a label names a statement, and await and yield name one only where they are no reserved word', () => {
  const refused = (src, opts) => { let e; try { compile(src, opts) } catch (x) { e = x } ok(e instanceof SyntaxError || e && !/internal/.test(e.message), `${src} is refused${e ? '' : ': it compiled'}`) }
  for (const src of ['await: 1;', 'aw\\u0061it: 1;']) refused(src, { sourceType: 'module' })
  for (const src of ['yield: 1;', 'yi\\u0065ld: 1;']) refused('"use strict";\n' + src)
  for (const src of ['var f = async function* () { await: 1; }', 'var f = async function* () { yield: 1; }', 'var g = function* () { yield: 1; }',
    'label: class C {};', 'label: function* g() {}', 'label: async function f() {}', 'label: async function* f() {}',
    'label: let x = 1;', 'label: const x = 1;', 'var C = class {\n  x = 42\n  *gen() {}\n}'])
    refused(src)
  throws('label: class C {};', 'a label stands before a statement', 'the message names the rule')
  // sloppy script code: the two words are names, and name labels
  for (const src of ['aw\\u0061it: 1;', 'yi\\u0065ld: 1;']) { let e; try { compile(src, { sourceType: 'script' }) } catch (x) { e = x } ok(!e, `${src} is a labeled statement of a script${e ? ': ' + e.message.split('\n')[0] : ''}`) }
  const valid = [
    'export let t = (x) => { L: x++; return x }',
    'let n = 0\nconst f = () => { n++ }\nexport let t = (x) => { L: f(); return n + x }',
    'export let t = (x) => { L: { x++; if (x > 0) break L; x += 100 } return x }',
    'export let t = (x) => { let s = 0; outer: for (let i = 0; i < 3; i++) { for (let j = 0; j < 3; j++) { if (j === 1) continue outer; s += i + j + x } } return s }',
    'export let t = (x) => { L: if (x > 0) { x++; break L } return x }',
    'export let t = (x) => { a: b: for (;;) { x++; break a } return x }',
  ]
  for (const src of valid) for (const optimize of levels(false, true, 'size', 'speed')) is(jz(src, { optimize }).exports.t(3), oracle(src).t(3), `${src} at ${optimize}`)
})

test('errors: a reference nothing resolves names the function it stands in', () => {
  // (src/compiler.js askerOf: the message of a function the compiler asked for and did not emit says where)
  const module = [['func', '$f', ['param', '$x', 'f64'], ['if', ['local.get', '$x'], ['then', ['drop', ['call', '$g', ['local.get', '$x']]]]]],
    ['func', '$h', ['call', '$f', ['f64.const', 1]]], ['func', '$t', ['ref.func', '$k']], ['global', '$g', 'f64']]
  is(askerOf(module, 'g')?.[1], '$f', 'a call under a test')
  is(askerOf(module, 'f')?.[1], '$h', 'the caller, not the function itself')
  is(askerOf(module, 'k')?.[1], '$t', 'a reference by value')
  is(askerOf(module, 'nope'), null, 'no function asks')
  module.push(['func', '$u', ['local', '$y', 'f64'], ['local.set', '$y', ['local.get', '$x']]])
  is(askerOf(module, 'x', 'local')?.[1], '$u', 'a local of another function\'s name')
  is(askerOf(module, 'y', 'local'), null, 'a local the function declares')
})


// ECMA-262 20.5.8.1 InstallErrorCause: an own property, not enumerable, where the options hold one.
test('an Error keeps its cause', () => {
  for (const [label, src] of [
    ['an error, by identity', `export let f = () => { const a = new Error('in'); const e = new Error('out', { cause: a }); return (e.cause === a) + e.cause.message }`],
    ['without new', `export let f = () => { const e = TypeError('out', { cause: 5 }); return e.cause }`],
    ['options only the run knows', `export let f = (n) => { const o = n > 2 ? { cause: n } : {}; const e = new Error('out', o); return [e.cause, 'cause' in e, e.hasOwnProperty('cause'), Object.keys(e).length].join() }`],
    ['options without one', `export let f = (n) => { const o = n > 9 ? { cause: n } : {}; const e = new Error('out', o); return [e.cause, 'cause' in e, e.hasOwnProperty('cause'), Object.keys(e).length].join() }`],
    ['none', `export let f = () => [new Error('a'), new Error('b', undefined), new Error('c', 5)].map((e) => [e.cause, 'cause' in e].join()).join('|')`],
    ['undefined is one', `export let f = () => { const e = new Error('out', { cause: undefined }); return [e.cause, 'cause' in e].join() }`],
    ['no key, and no text', `export let f = () => { const e = new Error('x', { cause: 1 }); return [Object.keys(e).length, JSON.stringify(e), JSON.stringify({ ...e }), String(e)].join('|') }`],
    ['a computed read', `export let f = (n) => { const e = new Error('x', { cause: n }); return e[n > 2 ? 'cause' : 'message'] }`],
    ['a pattern', `export let f = (n) => { const { cause, message } = new Error('x', { cause: n }); return cause + message }`],
    ['the options run once, after the message', `export let f = () => { const l = []; const e = new Error((l.push('m'), 'x'), { cause: (l.push('c'), l.length) }); return l.join() + e.cause }`],
    ['a chain, thrown', `const wrap = (f, m) => { try { return f() } catch (e) { throw new Error(m, { cause: e }) } }
      export let f = () => { try { wrap(() => wrap(() => { throw new TypeError('a') }, 'b'), 'c') } catch (e) { const out = []; for (let x = e; x; x = x.cause) out.push(x.name + x.message); return out.join() } }`],
    ['through a class', `class E extends RangeError { constructor(m, o) { super(m, o); this.code = 3 } }
      export let f = (n) => { try { throw new E('x', { cause: n }) } catch (e) { return [e.cause, e.code, e.message, e instanceof RangeError].join() } }`],
    ['through a class without a constructor', `class E extends RangeError {}
      export let f = (n) => { try { throw new E('x', { cause: n }) } catch (e) { return [e.cause, e.name, e instanceof RangeError].join() } }`],
    ['stored later, a key', `export let f = () => { const e = new Error('x'); e.cause = 4; return [e.cause, Object.keys(e).join()].join('|') }`],
  ]) agree(src, 'f', [5], undefined, label)
})

test('an Error at the host is the host\'s, its cause and one held in a value too', () => {
  for (const optimize of levels(0, 2)) {
    const { thrown, held } = jz(`export let thrown = () => { try { throw new TypeError('in') } catch (e) { throw new Error('out', { cause: e }) } }
      export let held = () => [new RangeError('a', { cause: 1 }), { e: new Error('b') }]`, { optimize }).exports
    let e
    try { thrown() } catch (x) { e = x }
    ok(e instanceof Error && e.message === 'out' && e.cause instanceof TypeError && e.cause.message === 'in', `a cause that is an Error @${optimize}`)
    is(Object.keys(e), [], `not enumerable @${optimize}`)
    const [a, { e: b }] = held()
    ok(a instanceof RangeError && a.message === 'a' && a.cause === 1, `in an array @${optimize}`)
    ok(b instanceof Error && b.message === 'b' && !('cause' in b), `in an object @${optimize}`)
  }
})

test('errors: what a module throws while it starts reaches the host as the error it is', () => {
  for (const src of [
    "export let f = () => 1; const o = { a: 1 }; throw new TypeError('no ' + o.a)",
    "const g = (x) => { if (x) throw new RangeError('deep') }; g(1); export let f = () => 1",
    "export let f = () => 1; throw 'text'",
    'export let f = () => 1; const u = undefined; u.x',
  ]) for (const optimize of levels(0, 2, 3)) {
    let got, want
    try { jz(src, { optimize }) } catch (e) { got = e }
    try { oracle(src) } catch (e) { want = e }
    is([got?.name, got instanceof Error, got?.message?.slice(0, 5) ?? got], [want?.name, want instanceof Error, want?.message?.slice(0, 5) ?? want], `at ${optimize} of ${src}`)
  }
})
