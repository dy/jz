// Type coercion (i32/f64), slot-type tracking, typed-array narrowing,
// intCertain lattice
import test from 'tst'
import { is, ok, throws, almost } from 'tst/assert.js'
import { belowOpt, onWasi, onKernel, withBigintStrict, levels } from './_matrix.js'
import { parse } from 'subscript/feature/jessie'
import { UNDEF_NAN, NULL_NAN } from '../interop.js'
import prepare, { GLOBALS } from '../src/prepare/index.js'
import { ctx, reset } from '../src/ctx.js'
import { targetProfileFor } from '../src/session.js'
import { emitter, emissionHooks } from '../src/compile/emit.js'
import { analyzeValTypes, analyzeBody } from '../src/compile/analyze.js'
import { repOf, updateRep, VAL } from '../src/reps.js'
import { T } from '../src/ast.js'
import { summarize, K, kind } from '../src/summary/index.js'
import { hasAmbiguousBoolMerge, censusMaybeUndefinedKind, censusMaybeUndefined, censusShapedNode } from '../src/kind.js'
import { PRESENCE, contractVal } from '../src/summary/index.js'
import { cases, run, jz, compile, funcWat, oracle } from './util.js'

const coerce = v => v === undefined ? UNDEF_NAN : v === null ? NULL_NAN : v


// jz()-based — needed by slot/typed-narrow tests that use full host wiring.
const runHost = (code) => jz(code).exports
// Codegen-shape tests inspect jz's pre-watr structure (helper-function names,
// per-local types, runtime dispatch calls). watr's `inlineOnce` + `treeshake`
// dissolve non-exported helpers into their lone caller and erase them, so the
// `(func $mk …)` regex no longer matches. Compile without watr's post-pass to
// inspect what jz actually emits.
const wat = (src) => compile(src, { wat: true, optimize: { watr: false } })
const countCalls = (text, fn) =>
  (text.match(new RegExp(`call \\$${fn}\\b`, 'g')) || []).length

// Integer preservation

test('type', () => {
  cases([
    ['1 + 2 stays i32 internally', '() => 1 + 2', 3],
    ['1.0 + 2.0 is f64', '() => 1.0 + 2.0', 3],
    ['mixed i32 + f64 promotes', '() => 1 + 2.5', 3.5],
    ['division always f64', '() => 10 / 3', 10 / 3],
    ['i32 chain', '(a, b) => a * 2 + b * 3', 23, 4, 5],
    ['local preserves i32', '() => { let x = 5; let y = 3; return x + y }', 8],
    ['local widens to f64', '() => { let x = 5; x = 2.5; return x }', 2.5],
  ])
})

// Bitwise operators

test('bitwise: & / | / ^ / ~', () => {
  cases([
    ['&', '(a, b) => a & b', 0x0F, 0xFF, 0x0F],
    ['|', '(a, b) => a | b', 0xFF, 0xF0, 0x0F],
    ['^', '(a, b) => a ^ b', 0xF0, 0xFF, 0x0F],
    ['~', '(a) => ~a', -1, 0],
  ])
})

test('bitwise: ~~x truncates to int32 (double-xor folded away)', () => {
  const { f } = run('export let f = (x) => ~~x')
  is(f(3.7), 3)
  is(f(-3.7), -3)
  is(f(2147483648), -2147483648)   // wraps mod 2^32, same as `x | 0`
  // The fold is value-identical to the old double-`~`; the WAT just drops 2 xors.
  const wat = compile('export let f = (x) => ~~x', { wat: true })
  is((wat.match(/i32\.xor/g) || []).length, 0)
})

test('bitwise: << / >> / >>> / floatbeat', () => {
  cases([
    ['<<', '(a, b) => a << b', 256, 1, 8],
    ['>>', '(a, b) => a >> b', 16, 256, 4],
    ['>>>', '(a, b) => a >>> b', 16, 256, 4],
    ['floatbeat t >> 8 & 255', '(t) => t >> 8 & 255', 0x12, 0x1234],
  ])
})

// ToInt32 string coercion (ECMA-262 7.1.6)
// Bitwise ops first ToNumber-coerce non-numeric operands; for strings, that
// parses StringNumericLiteral (decimal, hex, sign, leading whitespace), with
// invalid strings → NaN → ToInt32(NaN) = 0.

test('bitwise: "2026" | 0 → 2026', () => {
  is(jz('export let f = () => { let s = "2026"; return s | 0 }').exports.f(), 2026)
})

test('bitwise: "-42" | 0 → -42', () => {
  is(jz('export let f = () => { let s = "-42"; return s | 0 }').exports.f(), -42)
})

test('bitwise: "3.7" | 0 truncates toward zero → 3', () => {
  is(jz('export let f = () => { let s = "3.7"; return s | 0 }').exports.f(), 3)
})

test('bitwise: "abc" | 0 → 0 (NaN coerces to 0)', () => {
  is(jz('export let f = () => { let s = "abc"; return s | 0 }').exports.f(), 0)
})

test('bitwise: "" | 0 → 0', () => {
  is(jz('export let f = () => { let s = ""; return s | 0 }').exports.f(), 0)
})

test('bitwise: numeric literal | 0 fast path still works', () => {
  is(jz('export let f = () => 3.7 | 0').exports.f(), 3)
  is(jz('export let f = () => -42 | 0').exports.f(), -42)
})

test('bitwise: "0xff" | 0 hex string → 255', () => {
  is(jz('export let f = () => { let s = "0xff"; return s | 0 }').exports.f(), 255)
})

test('bitwise: ~"2026" → -2027', () => {
  is(jz('export let f = () => { let s = "2026"; return ~s }').exports.f(), -2027)
})

test('bitwise: "42" & 0xFF → 42', () => {
  is(jz('export let f = () => { let s = "42"; return s & 0xFF }').exports.f(), 42)
})

test('bitwise: "42" >> 1 → 21', () => {
  is(jz('export let f = () => { let s = "42"; return s >> 1 }').exports.f(), 21)
})

test('bitwise: "42" << 1 → 84', () => {
  is(jz('export let f = () => { let s = "42"; return s << 1 }').exports.f(), 84)
})

test('bitwise: "-1" >>> 0 → 0xFFFFFFFF', () => {
  is(jz('export let f = () => { let s = "-1"; return s >>> 0 }').exports.f(), 4294967295)
})

test('bitwise: "42" ^ 0xFF → 213', () => {
  is(jz('export let f = () => { let s = "42"; return s ^ 0xFF }').exports.f(), 42 ^ 0xFF)
})

test('bitwise: numeric fast path emits no __to_num call', () => {
  const wat = compile(`
    export const main = (n) => (n | 0) + (n & 0xFF) + (n >> 1) + (n << 1) + (n >>> 0)
  `, { wat: true })
  is((wat.match(/\$__to_num/g) || []).length, 0, 'numeric-only operands skip __to_num wrapper')
})

// Named constants

test('constant: true', () => {
  // Real-boolean carrier: the inner function keeps the cheap 0/1 i32 carrier;
  // the export thunk reboxes to the TRUE_NAN atom so the host decodes `true`.
  is(runHost('export let f = () => true').f(), true)
})

test('constant: false', () => {
  is(runHost('export let f = () => false').f(), false)
})

test('constant: null', () => {
  is(run('export let f = () => null').f(), null)
})

test('constant: NaN', () => {
  ok(isNaN(run('export let f = () => NaN').f()))
})

test('constant: Number.NaN', () => {
  ok(isNaN(run('export let f = () => Number.NaN').f()))
})

test('constant: Infinity / true-false in condition', () => {
  cases([
    ['Infinity', '() => Infinity', Infinity],
    ['true in condition', '() => { if (true) return 1; return 0 }', 1],
    ['false in condition', '() => { if (false) return 1; return 0 }', 0],
  ])
})

test('comparison result in bitwise', () => {
  cases([
    ['5 > 3', '(a, b) => (a > b) & 1', 1, 5, 3],
    ['1 > 3', '(a, b) => (a > b) & 1', 0, 1, 3],
  ])
})

// Nullish coalescing

test('??: truthy / zero / null', () => {
  cases([
    ['returns left if truthy', '(a, b) => a ?? b', 5, 5, 10],
    ['0 is NOT nullish (returns 0)', '(a, b) => a ?? b', 0, 0, 10],
    ['null IS nullish (returns right)', '() => null ?? 42', 42],
  ])
})

// void

test('void: returns undefined', () => {
  is(jz('export let f = (x) => void x').exports.f(42), undefined)
})

// typeof

test('typeof: number literal', () => {
  is(jz('export let f = () => typeof 5').exports.f(), 'number')
})

test('typeof: string literal', () => {
  is(jz('export let f = () => typeof "hi"').exports.f(), 'string')
})

test('typeof: undefined', () => {
  is(jz('export let f = () => typeof undefined').exports.f(), 'undefined')
})

test('typeof: boolean true (compile-time fold)', () => {
  // Literal `typeof true` folds to 'boolean' in prepare; a runtime boolean is
  // observed via the carrier (`typeof (x>0)` → 'boolean', see test/booleans.js).
  is(jz('export let f = () => typeof true').exports.f(), 'boolean')
})

test('typeof: boolean false (compile-time fold)', () => {
  is(jz('export let f = () => typeof false').exports.f(), 'boolean')
})

test('typeof: comparison still works', () => {
  is(jz('export let f = (x) => typeof x === "number"').exports.f(5), true)
})

// Unary +

test('unary +: number literal stays number', () => {
  is(jz('export let f = () => +5').exports.f(), 5)
})

test('unary +: coerce string to number', () => {
  is(jz('export let f = (s) => +s').exports.f('42'), 42)
})

test('unary +: coerce boolean to number', () => {
  is(jz('export let f = (b) => +b').exports.f(true), 1)
  is(jz('export let f = (b) => +b').exports.f(false), 0)
})

test('unary +: numeric variable returns same value', () => {
  is(jz('export let f = (x) => +x').exports.f(7), 7)
})

// !! drop in boolean position

test('logical: !!x in a condition drops to plain truthiness', () => {
  // `if/while/for/?:` read only truthiness, so `!!e` ≡ `e` — the double-eqz folds out.
  is(run('export let f = (x) => !!x ? 10 : 20').f(0), 20)
  is(run('export let f = (x) => !!x ? 10 : 20').f(5), 10)
  is(run('export let f = (x) => !!!x ? 1 : 0').f(0), 1)   // odd count → single `!`
  const wat = compile('export let f = (x) => !!x ? 10 : 20', { wat: true })
  is((wat.match(/i32\.eqz/g) || []).length, 0)
})

test('logical: !! in value position is preserved (still a 0/1 boolean)', () => {
  // Not a boolean position — `!!x` must still normalize to a stored 0/1.
  const { f } = jz('export let f = (x) => { let b = !!x; return b ? 100 : 200 }', { jzify: true }).exports
  is(f(0), 200)
  is(f(9), 100)
})

// Optional call ?.()

test('?.(): non-null callable returns value', () => {
  const { f } = jz(`export let f = () => {
    let g = () => 42
    return g?.()
  }`).exports
  is(f(), 42)
})

test('?.(): null short-circuits to undefined', () => {
  const { f } = jz(`export let f = (n) => {
    let g = n > 0 ? () => 42 : null
    return g?.()
  }`).exports
  is(f(1), 42)
  is(f(0), undefined)
})

test('?.(): with arguments', () => {
  const { f } = jz(`export let f = () => {
    let add = (a, b) => a + b
    return add?.(3, 4)
  }`).exports
  is(f(), 7)
})

// switch

test('switch: with default', () => {
  const { f } = run(`export let f = (x) => {
    switch(x) { case 1: return 10; default: return 0 }
  }`)
  is(f(1), 10)
  is(f(99), 0)
})

test('switch: two cases', () => {
  // Note: parser has recursion limit with many cases in block body
  const { f } = run(`export let f = (x) => {
    switch(x) { case 1: return 10; case 2: return 20 }
    return -1
  }`)
  is(f(1), 10)
  is(f(2), 20)
  is(f(99), -1)
})

test('switch: break stops fall-through', () => {
  const { f } = run(`export let f = (x) => {
    let y = 0
    switch (x) {
      case 1:
        y = 10
        break
      case 2:
        y = 20
        break
      default:
        y = 30
        break
    }
    return y
  }`, { jzify: true })
  is(f(1), 10)
  is(f(2), 20)
  is(f(99), 30)
})

test('switch: jzify strips terminal breaks inside braced cases', () => {
  const { f } = run(`export let f = (x) => {
    let y = 0
    switch (x) {
      case 1: {
        y = 10
        break
      }
      default:
        y = 30
    }
    return y
  }`, { jzify: true })
  is(f(1), 10)
  is(f(2), 30)
})

test('switch: jzify keeps destructured-param function body as statements', () => {
  if (onWasi()) return  // wasi: js-object arg / live JS object passed to wasm
  const { f } = jz(`
    function f(x, { kind }) {
      switch (kind) {
        case "a": return x + 1
        default: return x + 2
      }
    }
    export { f }
  `, { jzify: true }).exports
  is(f(10, { kind: 'a' }), 11)
  is(f(10, { kind: 'b' }), 12)
})

test('switch: jzify lowers nested case breaks', () => {
  const { f } = run(`export let f = (x) => {
    let y = 0
    switch (x) {
      case 1:
        if (y === 0) {
          break
        }
        y = 10
      default:
        y = 20
    }
    return y
  }`, { jzify: true })
  is(f(1), 0)
  is(f(2), 20)
})

// The if/else-if chain the old lowering used could only run one matching body;
// these four pin the capabilities it structurally couldn't express.

test('switch: a breakless case falls through into the next', () => {
  const { f } = run(`export let f = (x) => {
    let y = 0
    switch (x) {
      case 1: y = 1        // no break — falls through
      case 2: y = 2; break
      default: y = 9
    }
    return y
  }`, { jzify: true })
  is(f(1), 2)   // 1 enters at case 1, falls into case 2, then breaks
  is(f(2), 2)
  is(f(3), 9)
})

test('switch: stacked labels share one body', () => {
  const { f } = run(`export let f = (g) => {
    switch (g) {
      case 1:
      case 2: return 10
      default: return 99
    }
  }`, { jzify: true })
  is(f(1), 10)
  is(f(2), 10)
  is(f(3), 99)
})

test('switch: default need not be last', () => {
  const { f } = run(`export let f = (x) => {
    switch (x) {
      case 1: return 10
      default: return 99
      case 2: return 20
    }
  }`, { jzify: true })
  is(f(1), 10)
  is(f(2), 20)
  is(f(3), 99)   // no label matches → default, wherever it sits
})

test('switch: string discriminant matches by value (no temp mis-fold)', () => {
  // String built internally — the local `run` can't marshal a string *argument*
  // (it lands as NaN), but the switch's string `===` matching is what's under test.
  const { f } = run(`export let f = (n) => {
    let s = n === 0 ? "a" : n === 1 ? "b" : "z"
    switch (s) {
      case "a": return 1
      case "b": return 2
      default: return 0
    }
  }`, { jzify: true })
  is(f(0), 1)
  is(f(1), 2)
  is(f(2), 0)
})

// Default params

test('default param: used when arg missing', () => {
  const { f } = run('export let f = (x = 5) => x')
  is(f(), 5)    // missing → NaN → default kicks in
  is(f(0), 0)   // explicit 0 is NOT missing
  is(f(3), 3)
})

test('default param: second param', () => {
  const { f } = run('export let f = (a, b = 10) => a + b')
  is(f(1, 2), 3)
  is(f(1), 11)   // b missing → NaN → default 10
})

// Slot-type tracking — collectProgramFacts observes value kind in `{a:e1,…}`
// literals; ctx.schema.slotVT answers `varName.prop` lookups on the precise
// (bound-schemaId) path.

test('slot-types: monomorphic NUMBER slots — correctness', () => {
  const src = `
    let make = (n) => ({ a: n + 1, b: n * 2 })
    export let f = (n) => { let o = make(n); return o.a + o.b }
  `
  is(runHost(src).f(3), 10)  // (3+1) + (3*2)
})

test('slot-types: NUMBER on .prop AST — direct add', () => {
  const src = `
    let make = () => ({ x: 5, y: 7 })
    export let f = () => { let a = make(); return a.x + a.y }
  `
  is(runHost(src).f(), 12)
})

test('slot-types: STRING slot value preserved end-to-end', () => {
  const src = `
    let make = () => ({ name: "abc", n: 3 })
    export let f = () => { let o = make(); return o.name }
  `
  is(runHost(src).f(), 'abc')
})

test('slot-types: polymorphic slot — both kinds round-trip via separate exports', () => {
  // Same schema (single prop "x") observed twice with different VAL kinds.
  // After the second observation, slot x is null (polymorphic).
  const src = `
    let mkN = () => ({ x: 1 })
    let mkS = () => ({ x: "z" })
    export let getN = () => { let o = mkN(); return o.x }
    export let getS = () => { let o = mkS(); return o.x }
  `
  const { getN, getS } = runHost(src)
  is(getN(), 1)
  is(getS(), 'z')
})

test('slot-types: polymorphic slot — addition still works on each branch', () => {
  // `+` is the most str-key-sensitive site. Both branches must produce correct
  // results when slot kind is null.
  const src = `
    let mkN = () => ({ x: 10 })
    let mkS = () => ({ x: "ab" })
    export let addN = () => { let o = mkN(); return o.x + 5 }
    export let addS = () => { let o = mkS(); return o.x + "c" }
  `
  const { addN, addS } = runHost(src)
  is(addN(), 15)
  is(addS(), 'abc')
})

test('slot-types: nested object — outer .prop returns OBJECT, inner reads work', () => {
  const src = `
    let make = () => ({ inner: { a: 11, b: 22 } })
    export let f = () => { let o = make(); return o.inner.a + o.inner.b }
  `
  is(runHost(src).f(), 33)
})

test('slot-types: schemaId propagates through narrowed call result', () => {
  const src = `
    let make = (n) => ({ x: n, y: n*2, z: n+1 })
    export let f = (n) => { let o = make(n); return o.x + o.y + o.z }
  `
  is(runHost(src).f(4), 4 + 8 + 5)
})

test('slot-types: heterogeneous slot kinds in same schema all monomorphic', () => {
  const src = `
    let make = () => ({ n: 7, s: "hi", b: true })
    export let getN = () => { let o = make(); return o.n }
    export let getS = () => { let o = make(); return o.s }
    export let getB = () => { let o = make(); return o.b }
  `
  const { getN, getS, getB } = runHost(src)
  is(getN(), 7)
  is(getS(), 'hi')
  is(getB(), true)
})

test('slot-types: unobserved slot (param-typed value) does not crash', () => {
  // Slot value `n` has unknown VAL kind at observation time. observeSlot skips
  // on falsy vt so the slot stays undefined; runtime check covers the access.
  const src = `
    let make = (n) => ({ x: n })
    export let f = (n) => { let o = make(n); return o.x + 1 }
  `
  is(runHost(src).f(10), 11)
})

test('slot-types: distinct schemas sharing a prop name — each precise', () => {
  const src = `
    let mkA = () => ({ x: 1, y: 2 })
    let mkB = () => ({ x: 3, z: 4 })
    export let getA = () => { let o = mkA(); return o.x + o.y }
    export let getB = () => { let o = mkB(); return o.x + o.z }
  `
  const { getA, getB } = runHost(src)
  is(getA(), 3)
  is(getB(), 7)
})

test('slot-types: codegen — __is_str_key elided on monomorphic NUMBER slot +', () => {
  const src = `
    let make = (n) => ({ a: n + 1, b: n * 2 })
    export let f = (n) => { let o = make(n); return o.a + o.b }
  `
  const body = funcWat(wat(src), 'f')
  ok(body, 'export $f present in WAT')
  is(countCalls(body, '__is_str_key'), 0, 'no __is_str_key in $f body')
})

test('slot-types: codegen — unrelated allocations sharing a layout keep precise addition', () => {
  // The layout-wide slot is mixed; each allocation and its caller remain precise.
  const src = `
    let mkN = () => ({ x: 10 })
    let mkS = () => ({ x: "ab" })
    export let addS = () => { let o = mkS(); return o.x + "c" }
    export let addN = () => { let o = mkN(); return o.x + 5 }
  `
  const sBody = funcWat(wat(src), 'addS')
  ok(sBody, 'export $addS present in WAT')
  is(countCalls(sBody, '__is_str_key'), 0, 'known string allocation needs no runtime type check')
  const { addS, addN } = jz(src).exports
  is(addS(), 'abc')
  is(addN(), 15)
})

// Array-destructure kind preservation — `let [a, b] = [1, BigInt(v)]` used to
// silently drop `b`'s VAL.BIGINT kind while the structurally identical object
// form `let { b } = { b: BigInt(v) }` kept it.

function inspectLocals(src, fnName = 'f', optimize) {
  return compile(src, { wat: true, inspect: true, ...(optimize ? { optimize } : {}) }).inspect.functions[fnName]?.locals || {}
}
// BindingId totality renames locals to `name<T>f<id>_<n>` — resolve a test's source
// spelling to the actual key (mirrors runAnalyze's resolveLocal).
function localVal(locals, name) {
  const serial = k => { const m = new RegExp(`${T}s(\\d+)$`).exec(k); return m ? +m[1] : -1 }
  const keys = Object.keys(locals).filter(k => k === name || k.startsWith(name + T)).sort((a, b) => serial(b) - serial(a))
  const key = keys[0]
  return locals[key]?.val ?? locals[key]?.presentVal
}

test('array-destructure kind: BIGINT element survives `let [a, b] = [1, BigInt(v)]`', () => {
  if (onKernel()) return   // kernel: compile routes through the kernel, which never returns `inspect` (see _matrix.js onKernel)
  const locals = inspectLocals('export let f = (v) => { let [a, b] = [1, BigInt(v)]; return b }')
  is(localVal(locals, 'a'), VAL.NUMBER)
  is(localVal(locals, 'b'), VAL.BIGINT)
})

test('array-destructure kind: matches the object form it was asymmetric with', () => {
  if (onKernel()) return
  const arrLocals = inspectLocals('export let f = (v) => { let [a, b] = [1, BigInt(v)]; return b }')
  const objLocals = inspectLocals('export let f = (v) => { let { a, b } = { a: 1, b: BigInt(v) }; return b }')
  is(localVal(arrLocals, 'b'), localVal(objLocals, 'b'))
  is(localVal(arrLocals, 'b'), VAL.BIGINT)
})

test('array-destructure kind: STRING element survives', () => {
  if (onKernel()) return
  const locals = inspectLocals(`export let f = () => { let [a, b] = [1, "hi"]; return b }`)
  is(localVal(locals, 'b'), VAL.STRING)
})

test('array-destructure kind: BOOL element survives', () => {
  if (onKernel()) return
  const locals = inspectLocals('export let f = (v) => { let [a, b] = [1, v > 0]; return b }')
  is(localVal(locals, 'b'), VAL.BOOL)
})

test('array-destructure kind: OBJECT element survives (array-of-object literal)', () => {
  if (onKernel()) return
  const locals = inspectLocals('export let f = (v) => { let [x] = [{ b: BigInt(v) }]; return x.b }')
  is(localVal(locals, 'x'), VAL.OBJECT)
})

test('array-destructure kind: closure element still dispatches correctly (no elimination hazard)', () => {
  // The inferred element kind must preserve first-class callable identity.
  const { f } = run(`
    let inc = (x) => x + 1
    let dbl = (x) => x * 2
    export let f = (n) => { let [g, h] = [inc, dbl]; return g(n) + h(n) }
  `)
  is(f(5), 16)
})

test('array-destructure kind: assignment-form (no `let`) already preserved it — regression pin', () => {
  if (onKernel()) return
  // `[a, b] = [1, BigInt(v)]` goes through prepare's scalarArrayDestruct, a
  // different (already-correct) path — pinned so a future refactor can't
  // regress it while "fixing" the decl form.
  // the names stay: `b` stands for the temp the element was read into, and would be read as it (plan/alias.js)
  const locals = inspectLocals('export let f = (v) => { let a, b; [a, b] = [1, BigInt(v)]; return b }', 'f', { level: 2, aliases: false })
  is(localVal(locals, 'b'), VAL.BIGINT)
})

// BigInt retirement Slice 1: this test used to document a KNOWN, ACCEPTED gap — a heterogeneous array
// literal (`[1, BigInt(v)]`, element 0 NUMBER, element 1 an unprovable BigInt) passed as a call
// argument, whose per-index kind param destructuring never resolved. STRUCTURALLY IMPOSSIBLE to
// construct the old repro anymore, same class as test/data.js's audit-#11 P0-1 deletion the design
// calls out — converted, not deleted, since the shape itself (heterogeneous-array-literal call-arg)
// remains valuable negative-space coverage.
test('array-destructure kind: a heterogeneous BigInt-element array literal as a call-arg is a "collection" diagnostic under JZ_BIGINT_STRICT (opt-in) (was: silently-unresolved per-index kind)', () => {
  if (onKernel()) return
  if (onKernel()) return
  const src = `
    let g = ([a, b]) => b
    export let f = (v) => g([1, BigInt(v)])
  `
  throws(() => withBigintStrict(() => compile(src, { wat: true, inspect: true })), /BigInt value at this collection/)
})

test('array-destructure behavior: typeof destructured bigint element is "bigint"', () => {
  const { f } = run('export let f = (v) => { let [a, b] = [1, BigInt(v)]; return typeof b }')
  is(f(3), 'bigint')
})

test('array-destructure behavior: destructured bigint element supports bigint arithmetic', () => {
  const { f } = run('export let f = (v) => { let [a, b] = [1, BigInt(v)]; return b * 2n }')
  is(f(3n), 6n)
})

test('array-destructure behavior: destructured nullable-bigint element keeps kind + nullability', () => {
  const src = `export let f = (v, c) => { let [a, b] = [1, c ? BigInt(v) : null]; return c ? b * 2n : -1n }`
  if (!onKernel()) is(localVal(inspectLocals(src), 'b'), VAL.BIGINT)
  const { f } = run(src)
  is(f(3n, true), 6n)
  is(f(3n, false), -1n)
})

// Bare BigInt array-element return (re-audit #6 finding 2): `let a = [1n];
// return a[0]` used to decode as a raw-bit-reinterpreted NUMBER, not the
// BigInt value — the array's own element-kind census (rep.arrayElemValType,
// stamped correctly at emit time by the updateRep loop over
// analyzeBody(body).arrElemValTypes, compile/index.js) was always right; the
// function's RETURN-KIND pre-pass (narrow.js's narrowValResults /
// narrowBoolResults) ran before that whole-program store existed for the
// function under examination, unlike ctx.func.flatObjects (the object-field
// sibling fix).

test('array-elem kind census: BigInt array literal element carries arrayElemValType BIGINT at the 2^62 boundary', () => {
  if (onKernel()) return   // kernel: inspect never reaches through compile (see array-destructure note above)
  const HI = 4611686018427387903n // 2^62 - 1, host-JS-authority
  // (read at a position only the run knows, the list stays a list)
  const locals = inspectLocals(`export let f = () => { let a = [${HI}n]; return a[0] + a[a.length - 1] }`)
  const rep = Object.entries(locals).find(([k]) => k === 'a' || k.startsWith('a' + T))?.[1]
  is(rep?.arrayElemValType, VAL.BIGINT)
})

test('typed-narrow: Float64Array helper — direct index after narrowed call', () => {
  const { f } = runHost(`
    let mk = () => new Float64Array([1.5, 2.5, 3.5])
    export let f = (i) => { let a = mk(); return a[i] }
  `)
  is(f(0), 1.5)
  is(f(1), 2.5)
  is(f(2), 3.5)
})

test('typed-narrow: Int32Array helper — distinct elemType preserved', () => {
  // Int32Array (elemAux=4) must not collide with Float64Array (elemAux=7).
  const { f } = runHost(`
    let mk = () => new Int32Array([10, 20, 30])
    export let f = (i) => { let a = mk(); return a[i] }
  `)
  is(f(0), 10)
  is(f(1), 20)
  is(f(2), 30)
})

test('typed-narrow: chain — outer helper forwards inner narrowed result', () => {
  // Fixpoint: outer narrows only after inner; outer reads inner's
  // f.sig.ptrAux to confirm same elem aux across all returns.
  const { f } = runHost(`
    let inner = () => new Float64Array([7.5, 8.5])
    let outer = () => inner()
    export let f = (i) => { let a = outer(); return a[i] }
  `)
  is(f(0), 7.5)
  is(f(1), 8.5)
})

test('typed-narrow: ?: with two same-elemType arms narrows', () => {
  const { f } = runHost(`
    let mk = (w) => w == 0 ? new Float64Array([1.5, 2.5]) : new Float64Array([3.5, 4.5])
    export let f = (w, i) => { let a = mk(w); return a[i] }
  `)
  is(f(0, 0), 1.5)
  is(f(0, 1), 2.5)
  is(f(1, 0), 3.5)
  is(f(1, 1), 4.5)
})

test('typed-narrow: ?: with mixed elemType does NOT narrow (still correct)', () => {
  // Polymorphic typed-array result — the elem aux disagrees, so it bails.
  // Result stays f64 NaN-boxed; runtime kind dispatch resolves both.
  const { f } = runHost(`
    let mk = (w) => w == 0 ? new Float64Array([1.5, 2.5]) : new Int32Array([10, 20])
    export let f = (w, i) => { let a = mk(w); return a[i] }
  `)
  is(f(0, 0), 1.5)
  is(f(0, 1), 2.5)
  is(f(1, 0), 10)
  is(f(1, 1), 20)
})

test('typed-narrow: bimorphic typed-array param specializes, compiles + runs (self-compile regression)', () => {
  // `sum` is called with BOTH Float64Array and Int32Array, so specializeBimorphicTyped clones it
  // once per concrete element ctor. This pins that bimorphic-typed specialization compiles AND
  // runs through the jz.wasm kernel (test:wasm), not just the JS host (the poly bench was the
  // original repro).
  const { main } = runHost(`
    let sum = (a) => { let s = 0; for (let i = 0; i < a.length; i++) s += a[i]; return s }
    export let main = () => {
      let f = new Float64Array([1.5, 2.5, 3.0])
      let g = new Int32Array([10, 20, 30])
      return sum(f) + sum(g)
    }
  `)
  is(main(), 67)   // (1.5 + 2.5 + 3.0) + (10 + 20 + 30)
})

test('typed-narrow: codegen — narrowed helper return type is i32', () => {
  const w = wat(`
    let mk = () => new Float64Array([1.5, 2.5, 3.5])
    export let f = (i) => { let a = mk(); return a[i] }
  `)
  const body = funcWat(w, 'mk')
  ok(body, '$mk present in WAT')
  ok(/\(result i32\)/.test(body), '$mk returns i32 (narrowed)')
})

test('typed-narrow: Uint32Array integer reads are i32, not round-tripped through f64', () => {
  // Deopt fix: a packed-pixel fade `p = px[i]; … p & 0xff …` over a Uint32Array must read
  // i32.load directly — NOT i32.load → f64.convert_i32_u → trunc_sat back (with a dead ToInt32
  // Infinity guard).
  const body = funcWat(wat(`
    let px = new Uint32Array(64)
    export let fade = () => { let i = 0; while (i < 64) { let p = px[i]; px[i] = ((p & 0xff) * 249) >> 8; i++ } }
  `), 'fade')
  ok(body, '$fade present in WAT')
  ok(!/f64\.convert_i32_u/.test(body), 'Uint32 read used bitwise must stay i32 (no widen to f64)')
  ok(!/f64\.const Infinity/.test(body), 'no dead ToInt32 Infinity guard on a provably-i32 value')
})

test('typed-narrow: codegen — receiver uses static elem load (no __is_str_key dispatch)', () => {
  const w = wat(`
    let mk = () => new Float64Array([1.5, 2.5, 3.5])
    export let f = (i) => { let a = mk(); return a[i] }
  `)
  const body = funcWat(w, 'f')
  ok(body, '$f present in WAT')
  ok(!/__is_str_key/.test(body), '$f has no __is_str_key dispatch')
})

test('typed-narrow: owned typed-array byteOffset is constant zero', () => {
  const w = wat(`
    export let f = () => {
      let a = new Float64Array(8)
      return a.byteOffset
    }
  `)
  ok(!/__byte_offset/.test(w), 'owned typed-array byteOffset should not pull runtime helper')
  is(runHost(`export let f = () => { let a = new Float64Array(8); return a.byteOffset }`).f(), 0)
})

test('typed-narrow: bytes — narrowed helper + static load is compact', () => {
  if (belowOpt(2)) return  // size pin: needs post-watr fusedRewrite (optimize >= 2)
  if (onKernel()) return   // kernel: compile uses the optimize:false byte leg, so the byte count can't meet an opt-2 size pin (same as the other byte-leg size pins)
  // Threshold tracks recorded baseline with headroom.
  const src = `
    let mk = () => new Float64Array([1.5, 2.5, 3.5])
    export let f = (i) => { let a = mk(); return a[i] }
  `
  // 900→930: the index param `i` rides the i64 boundary carrier (its numericity isn't proven
  // before `a`'s typed-ness is known), so `f` gets a boundary thunk + a jz:i64exp section —
  // metadata, zero runtime cost. Headroom kept for the narrowing/fusedRewrite regression guard.
  const bytes = compile(src).length
  ok(bytes <= 930, `typed helper probe ${bytes}b — narrowing or fusedRewrite likely regressed (>930b)`)
})

test('typed-narrow: escape via store does not break narrowed helper', () => {
  // Receiver consumed in a way that requires reboxing to f64 (passed to an
  // array index store). asF64 path on narrowed-call result must re-pack with
  // correct elemType aux.
  const { f } = runHost(`
    let mk = () => new Float64Array([1.5, 2.5, 3.5])
    export let f = () => {
      let a = mk()
      let arr = [a]
      return arr[0][1]
    }
  `)
  is(f(), 2.5)
})

test('typed-narrow: receiver unbox after .map on TYPED', () => {
  // unboxablePtrs.isFreshInit accepts `arr.map(fn)` shape when arr is in
  // ctx.func.typedElem (locally TYPED with known elem ctor).
  const { f } = runHost(`
    let mk = () => new Float64Array([1.5, 2.5, 3.5])
    export let f = (i) => {
      let a = mk()
      let b = a.map(x => x + 10)
      return b[i]
    }
  `)
  is(f(0), 11.5)
  is(f(1), 12.5)
  is(f(2), 13.5)
})

test('typed-narrow: codegen — .map receiver is i32 + static load', () => {
  // coalescing off: a slot shared with a temp would name the receiver otherwise
  const w = compile(`
    let mk = () => new Float64Array([1.5, 2.5, 3.5])
    export let f = (i) => {
      let a = mk()
      let b = a.map(x => x + 10)
      return b[i] + b[0]
    }
  `, { wat: true, optimize: { watr: false, coalesceLocals: false } })
  const body = funcWat(w, 'f')
  ok(body, '$f present')
  // multi-use receiver so the local survives propagateLocals — exercises the unbox decision on the surviving slot
  ok(/\(local \$b i32\)/.test(body), '$b unboxed to i32 (.map receiver)')
  ok(!/__is_str_key/.test(body), '$f has no __is_str_key after .map receiver unbox')
})

test('typed-narrow: chained .map preserves elem type', () => {
  // a.map(...).map(...) — first .map's result is locally TYPED with same elem
  // ctor.
  const { f } = runHost(`
    let mk = () => new Float64Array([1.0, 2.0, 3.0])
    export let f = (i) => {
      let a = mk()
      let b = a.map(x => x * 2)
      let c = b.map(x => x + 1)
      return c[i]
    }
  `)
  is(f(0), 3)
  is(f(1), 5)
  is(f(2), 7)
})

test('typed-narrow: .map on Int32Array preserves distinct elem aux', () => {
  // Int32Array elemAux=4, Float64Array elemAux=7. Wrong aux → wrong stride.
  const { f } = runHost(`
    let mk = () => new Int32Array([10, 20, 30])
    export let f = (i) => {
      let a = mk()
      let b = a.map(x => x + 100)
      return b[i]
    }
  `)
  is(f(0), 110)
  is(f(1), 120)
  is(f(2), 130)
})

// intCertain: pure analysis, no codegen impact.

// Run analyzer against a single user-defined arrow body. Returns a Proxy that
// yields true for every intCertain-marked local and false otherwise (so tests
// can assert `is(r.n, false)` without distinguishing "not intCertain" from "no
// rep entry"). `paramVals` mirrors what narrowSignatures pre-seeds in the real
// pipeline — needed only for tests that exercise `.length` / receiver-typed.
function runAnalyze(code, paramVals) {
  reset(emitter, GLOBALS, emissionHooks())
  // reset() alone (unlike beginSession) leaves targetProfile at its null default —
  // modules the analyzer pulls in (e.g. module/math.js) read it unconditionally.
  ctx.transform.targetProfile = targetProfileFor(ctx.transform.host)
  // these read what a second write does to a binding: the source's bindings stay whole
  ctx.transform.optimize = { splitBindings: false }
  prepare(parse(code))
  const fn = ctx.funcs.list.find(f => !f.raw && !f.exported && f.body && Array.isArray(f.body))
    || ctx.funcs.list[0]
  const body = fn.body
  // BindingId totality renames locals/params to `name<T>f<id>_<n>` — resolve a
  // test's source spelling to the actual binding key (unique bare prefix).
  const keys = () => [...(ctx.func.locals?.keys() ?? []), ...(fn.sig?.params?.map(p => p.name) ?? []), ...(ctx.func.localReps?.keys() ?? [])]
  const resolveLocal = (name) => keys().find(k => k === name) ?? keys().find(k => k.startsWith(name + T)) ?? name
  if (paramVals) for (const [n, v] of Object.entries(paramVals)) updateRep(resolveLocal(n), { val: v })
  // (the function's own frame: what the walk publishes stays on its reps)
  ctx.func.body = body
  ctx.func.current = fn.sig
  ctx.func.locals = analyzeBody(body).locals
  analyzeValTypes(body)
  return new Proxy({}, { get: (_, name) => repOf(resolveLocal(name))?.intCertain === true })
}

test('intCertain: integer literal init', () => {
  const r = runAnalyze('let f = () => { let i = 0; let j = 1.5 }')
  is(r.i, true); is(r.j, false)
})

test('intCertain: bitwise results are int, a comparison is no number', () => {
  const r = runAnalyze('let f = () => { let x = 5 | 0; let y = 3 & 1; let z = 1 < 2 }')
  is(r.x, true); is(r.y, true); is(r.z, false)
})

test('intCertain: closure under +,-,*,% with int operands', () => {
  const r = runAnalyze('let f = () => { let i = 5; let j = i * 2 + 1; let k = i % 3 }')
  is(r.i, true); is(r.j, true); is(r.k, true)
})

test('intCertain: division poisons', () => {
  const r = runAnalyze('let f = () => { let i = 5; let j = i / 2 }')
  is(r.i, true); is(r.j, false)
})

test('intCertain: self-recursive `i = i + 1` stays int (fixpoint)', () => {
  const r = runAnalyze('let f = () => { let i = 0; i = i + 1 }')
  is(r.i, true)
})

test('intCertain: reassignment with non-int RHS poisons', () => {
  const r = runAnalyze('let f = () => { let i = 0; i = 1.5 }')
  is(r.i, false)
})

test('intCertain: a binding is every value it holds; a read sees the value then', () => {
  // (i holds 0 and 1.5 over its life; j is declared while i holds 0)
  const r = runAnalyze('let f = () => { let i = 0; let j = i + 1; i = 1.5 }')
  is(r.i, false); is(r.j, true)
})

test('intCertain: `++` / `--` preserve', () => {
  const r = runAnalyze('let f = () => { let i = 0; i++; let k = 0; k-- }')
  is(r.i, true); is(r.k, true)
})

test('intCertain: compound `+=` / `-=` / `*=` / `%=` preserve', () => {
  const r = runAnalyze('let f = () => { let a = 0; let b = 0; let c = 0; let d = 0; a += 5; b -= 1; c *= 2; d %= 3 }')
  is(r.a, true); is(r.b, true); is(r.c, true); is(r.d, true)
})

test('intCertain: bitwise compounds with non-int init still poison', () => {
  // Even though bitwise compound result is always int, semantics require ALL
  // defs are int. Init 1.5 is non-int → poison.
  const r = runAnalyze('let f = () => { let a = 1.5; let b = 1.5; a &= 7; b <<= 2 }')
  is(r.a, false); is(r.b, false)
})

test('intCertain: bitwise compounds with int init stay int', () => {
  const r = runAnalyze('let f = () => { let a = 1; let b = 1; a &= 7; b <<= 2 }')
  is(r.a, true); is(r.b, true)
})

test('intCertain: `/=` / `**=` poison', () => {
  const r = runAnalyze('let f = () => { let a = 4; let b = 2; a /= 2; b **= 2 }')
  is(r.a, false); is(r.b, false)
})

test('intCertain: ?: / && / || conciliate both branches', () => {
  // z's `c && 1` left-operand `c` is param of unknown val — conservative: not int.
  const r = runAnalyze('let f = (c) => { let x = c ? 1 : 2; let y = c ? 1 : 1.5; let z = c && 1 }')
  is(r.x, true); is(r.y, false); is(r.z, false)
})

test('intCertain: && / || when both operands provably int', () => {
  const r = runAnalyze('let f = () => { let a = 5; let b = 0 || a; let c = 1 && 2 }')
  is(r.a, true); is(r.b, true); is(r.c, true)
})

test('intCertain: Math.{imul, clz32, floor, ceil, round, trunc} are int', () => {
  const r = runAnalyze('let f = () => { let a = Math.imul(3, 4); let b = Math.floor(1.5); let c = Math.clz32(1); let d = Math.round(2.7) }')
  is(r.a, true); is(r.b, true); is(r.c, true); is(r.d, true)
})

test('intCertain: Math.sqrt / Math.sin / Math.cos poison', () => {
  const r = runAnalyze('let f = () => { let a = Math.sqrt(4); let b = Math.sin(1); let c = Math.cos(2) }')
  is(r.a, false); is(r.b, false); is(r.c, false)
})

test('intCertain: generic TYPED may be DataView; only sized receivers prove length', () => {
  const r1 = runAnalyze('let f = (arr) => { let n = arr.length }', { arr: VAL.TYPED })
  is(r1.n, false)
  const r2 = runAnalyze('let f = (s) => { let n = s.length }', { s: VAL.STRING })
  is(r2.n, true)
  const r3 = runAnalyze('let f = (a) => { let n = a.length }', { a: VAL.ARRAY })
  is(r3.n, true)
})

test('intCertain: .length on unknown receiver does not claim int', () => {
  const r = runAnalyze('let f = (x) => { let n = x.length }')
  is(r.n, false)
})

test('intCertain: transitive — j = i + 1 follows i', () => {
  const r1 = runAnalyze('let f = () => { let i = 5; let j = i + 1; let k = j * 2 }')
  is(r1.i, true); is(r1.j, true); is(r1.k, true)
  const r2 = runAnalyze('let f = () => { let i = 5.5; let j = i + 1 }')
  is(r2.i, false); is(r2.j, false)
})

// mayBeUndefined REP field — pure analysis, no codegen impact YET. Honest
// boundary, stated up front so a future reader doesn't mistake this for a
// black-box regression suite: VT['[]']/VT['.']/VT['()']
// (dictValueKindOf/mapValueKindOf's OWN exact-kind fold) stay DORMANT until
// design §8 Slice 4 — every existing censusMaybeUndefined chokepoint (ir.js
// toNumF64/toStrI64, emit.js nullableOperand/bigIntOperand/bigIntUnary,
// module/string.js/number.js/ console.js) gates ITS OWN call to
// censusMaybeUndefined behind `valTypeOf(node) === VAL.SOMETHING` first, and
// `valTypeOf` for a dict/Map read stays null while that VT fold is dormant — so
// this slice cannot yet change a single compiled byte or a single JS-observable
// return value (verified: test/dyn-keys.js's audit-#9 repro table asserts
// identical values before and after this slice). What DOES change, and what this
// section pins: `analyzeValTypes` (analyze.js) now derives `mayBeUndefined` on a
// decl'd/reassigned local exactly the way it already derives `nullable` (same
// call site, `mayBeNullish` sibling), and `censusMaybeUndefinedKind` (kind.js)
// now answers a bare NAME carrying that flag, not just the original read node —
// the exact machinery Slice 4 needs already in place, so re-enabling the VT fold
// then doesn't have to reinvent decl propagation under time pressure the way
// audit #9 found it missing.
// `dynWriteVarNames` mirrors `runAnalyze`'s `paramVals` pre-seed: the real
// pipeline populates `ctx.types.dynWriteVars` whole-program (plan/index.js,
// program-facts.js), which this per-function-only harness never runs — a
// bare `const d = {}; d[k] = v` decl needs it to even classify `d` as
// HASH dict-mode (analyze.js's own `dict` check) before dictValueKindOf has
// anything to read. Seeded AFTER `ctx.func.locals` resolves binding names
// (BindingId totality) so plain source spellings translate correctly.
function runAnalyzeMayBeUndefined(code, dynWriteVarNames) {
  reset(emitter, GLOBALS, emissionHooks())
  ctx.transform.targetProfile = targetProfileFor(ctx.transform.host)
  // these read what a second write does to a binding: the source's bindings stay whole
  ctx.transform.optimize = { splitBindings: false }
  prepare(parse(code))
  const fn = ctx.funcs.list.find(f => !f.raw && !f.exported && f.body && Array.isArray(f.body))
    || ctx.funcs.list[0]
  const body = fn.body
  ctx.summary = summarize(null, { funcs: ctx.funcs.list, schemas: ctx.schema.list,
    brandOf: ctx.schema.brandOf, imports: new Map(), exported: () => true })
  ctx.func.current = fn.sig
  ctx.func.locals = analyzeBody(body).locals
  const keys = () => [...(ctx.func.locals?.keys() ?? []), ...(fn.sig?.params?.map(p => p.name) ?? []), ...(ctx.func.localReps?.keys() ?? [])]
  const resolveLocal = (name) => keys().find(k => k === name) ?? keys().find(k => k.startsWith(name + T)) ?? name
  if (dynWriteVarNames) ctx.types.dynWriteVars = new Set(dynWriteVarNames.map(resolveLocal))
  analyzeValTypes(body)
  return new Proxy({}, { get: (_, name) => repOf(resolveLocal(name))?.mayBeUndefined === true })
}

test('mayBeUndefined: decl RHS is a direct Map .get() census read (inline-read arm)', () => {
  const r = runAnalyzeMayBeUndefined(`let f = () => {
    const m = new Map(); m.set('a', 1)
    let x = m.get('missing')
  }`)
  is(r.x, true)
})

test('mayBeUndefined: decl RHS is a direct dict [] census read (inline-read arm)', () => {
  const r = runAnalyzeMayBeUndefined(`let f = () => {
    const d = {}; const wk = 'a'; d[wk] = 1
    let x = d['zz']
  }`, ['d'])
  is(r.x, true)
})

test('mayBeUndefined: reassignment (not just decl) carries the same inline-read arm', () => {
  const r = runAnalyzeMayBeUndefined(`let f = () => {
    const m = new Map(); m.set('a', 1)
    let x
    x = m.get('missing')
  }`)
  is(r.x, true)
})

test('mayBeUndefined: copies through a bare-name alias (REP fallback arm, one hop away)', () => {
  const r = runAnalyzeMayBeUndefined(`let f = () => {
    const m = new Map(); m.set('a', 1)
    let x = m.get('missing')
    let y = x
  }`)
  is(r.x, true); is(r.y, true)
})

test('mayBeUndefined: ordinary decl (no census-shaped RHS) never sets the flag', () => {
  const r = runAnalyzeMayBeUndefined(`let f = () => {
    let x = 5
    let y = x + 1
  }`)
  is(r.x, false); is(r.y, false)
})

test('mayBeUndefined: an empty Map read is absent', () => {
  const r = runAnalyzeMayBeUndefined(`let f = () => { const m = new Map(); let x = m.get('missing') }`)
  is(r.x, true)
})

test('censusMaybeUndefinedKind: bare-name REP fallback answers only when BOTH mayBeUndefined and presentVal are set', () => {
  reset(emitter, GLOBALS, emissionHooks())
  ctx.transform.targetProfile = targetProfileFor(ctx.transform.host)
  prepare(parse('let f = () => 0'))
  updateRep('probeBoth', { presentVal: VAL.NUMBER, mayBeUndefined: true })
  is(censusMaybeUndefinedKind('probeBoth'), VAL.NUMBER)
  is(censusMaybeUndefined('probeBoth'), true)
  updateRep('probePresentValOnly', { presentVal: VAL.NUMBER })
  is(censusMaybeUndefinedKind('probePresentValOnly'), null, 'presentVal without the flag must not be treated as maybeUndefined')
  updateRep('probeFlagOnly', { mayBeUndefined: true })
  is(censusMaybeUndefinedKind('probeFlagOnly'), null, 'the flag alone (no presentVal/val) has nothing to claim')
  // `val` is a DELIBERATE, KEPT fallback (§15) for exactly the param shape —
  // a param's `val` comes from narrow.js's own call-site-argument fixpoint,
  // entirely independent of census provenance, so it can be legitimately
  // non-null alongside `mayBeUndefined` with no `presentVal` ever set
  // (params get no presentVal producer in this slice). See kind.js's own
  // doc comment ("found LIVE... a param-hop regression pin flipped").
  updateRep('probeValFallback', { val: VAL.STRING, mayBeUndefined: true })
  is(censusMaybeUndefinedKind('probeValFallback'), VAL.STRING, '`val` is consulted as a fallback when presentVal is absent')
  // presentVal takes PRIORITY over val when both happen to be set.
  updateRep('probeBothPresentAndVal', { val: VAL.STRING, presentVal: VAL.BIGINT, mayBeUndefined: true })
  is(censusMaybeUndefinedKind('probeBothPresentAndVal'), VAL.BIGINT, 'presentVal wins over val when both are set')
})

// `presentVal` differs from `mayBeUndefined` in one load-bearing way this
// section exists to pin — it is an exact KIND claim, not a monotonic boolean,
// so it must POISON (not merely stay true) the moment any write to the same
// binding disagrees, exactly like `val` itself already does.
function runAnalyzePresentVal(code, dynWriteVarNames) {
  reset(emitter, GLOBALS, emissionHooks())
  ctx.transform.targetProfile = targetProfileFor(ctx.transform.host)
  // these read what a second write does to a binding: the source's bindings stay whole
  ctx.transform.optimize = { splitBindings: false }
  prepare(parse(code))
  const fn = ctx.funcs.list.find(f => !f.raw && !f.exported && f.body && Array.isArray(f.body))
    || ctx.funcs.list[0]
  const body = fn.body
  ctx.summary = summarize(null, { funcs: ctx.funcs.list, schemas: ctx.schema.list,
    brandOf: ctx.schema.brandOf, imports: new Map(), exported: () => true })
  ctx.func.current = fn.sig
  ctx.func.locals = analyzeBody(body).locals
  const keys = () => [...(ctx.func.locals?.keys() ?? []), ...(fn.sig?.params?.map(p => p.name) ?? []), ...(ctx.func.localReps?.keys() ?? [])]
  const resolveLocal = (name) => keys().find(k => k === name) ?? keys().find(k => k.startsWith(name + T)) ?? name
  if (dynWriteVarNames) ctx.types.dynWriteVars = new Set(dynWriteVarNames.map(resolveLocal))
  analyzeValTypes(body)
  return new Proxy({}, { get: (_, name) => repOf(resolveLocal(name))?.presentVal ?? null })
}

test('presentVal: decl RHS is a direct Map .get() census read claims the census kind', () => {
  const r = runAnalyzePresentVal(`let f = () => {
    const m = new Map(); m.set('a', 5n)
    let x = m.get('missing')
  }`)
  is(r.x, VAL.BIGINT)
})

test('presentVal: decl RHS is a direct dict [] census read claims the census kind', () => {
  const r = runAnalyzePresentVal(`let f = () => {
    const d = {}; const wk = 'a'; d[wk] = 'str'
    let x = d['zz']
  }`, ['d'])
  is(r.x, VAL.STRING)
})

test('presentVal: copies through a bare-name alias (one hop), matching mayBeUndefined\'s own copy-through arm', () => {
  const r = runAnalyzePresentVal(`let f = () => {
    const m = new Map(); m.set('a', 5n)
    let x = m.get('missing')
    let y = x
  }`)
  is(r.x, VAL.BIGINT); is(r.y, VAL.BIGINT)
})

test('presentVal: ordinary decl (no census-shaped RHS) never sets it', () => {
  const r = runAnalyzePresentVal(`let f = () => {
    let x = 5
    let y = x + 1
  }`)
  is(r.x, null); is(r.y, null)
})

test('presentVal: a later reassignment to a DIFFERENT census kind poisons (disagreement, like val itself)', () => {
  const r = runAnalyzePresentVal(`let f = () => {
    const m = new Map(); m.set('a', 5n); m.set('b', 'str')
    let x = m.get('a')
    x = m.get('b')
  }`)
  is(r.x, null, 'mapValueValType itself already poisons on mixed writes (dictValueKindOf/mapValueKindOf soundness carve-out) — presentVal must not resurrect a stale single kind')
})

test('presentVal: a later reassignment to an ORDINARY (non-census) value poisons — flow-insensitive, matching val\'s own documented cost', () => {
  const r = runAnalyzePresentVal(`let f = () => {
    const m = new Map(); m.set('a', 5n)
    let x = m.get('missing')
    x = 5
  }`)
  is(r.x, null, 'x is unconditionally overwritten by a plain literal here, but presentVal has no CFG/dominance info either, same accepted cost as val')
})

test('presentVal: an ordinary decl later reassigned to a census read stays unset — the SAME flow-insensitive cost in the other direction', () => {
  const r = runAnalyzePresentVal(`let f = () => {
    const m = new Map(); m.set('a', 5n)
    let x = 5
    x = m.get('missing')
  }`)
  is(r.x, null, 'the ordinary decl write already poisoned x — a later census-shaped write cannot un-poison it, mirroring val\'s own "no un-poisoning" rule')
})

test('presentVal and val are mutually exclusive by construction — never both non-null for the same binding', () => {
  const r1 = runAnalyzePresentVal(`let f = () => { let x = 5 }`)
  is(r1.x, null)
  const r2 = runAnalyzePresentVal(`let f = () => {
    const m = new Map(); m.set('a', 5n)
    let x = m.get('missing')
  }`)
  is(r2.x, VAL.BIGINT)
})

// mayBeUndefined Slice 2 — whole-program propagation (param/return/closure).
// Same honest-boundary framing as Slice 1 above: every consumer still gates
// behind `valTypeOf(node) === VAL.SOMETHING` first, and `valTypeOf` for a
// name/argument/return that traces to a census-shaped read stays null at
// EVERY hop (decl, param, return) as long as VT['[]']/VT['.']/VT['()'] stay
// dormant — a program-wide invariant, not slice-specific, so this section
// pins the MECHANISM the same pure-analysis way Slice 1 did.

// shared structural predicates (kind.js)

test('censusShapedNode: recognizes dict [] / . reads and Map .get() calls; rejects everything else', () => {
  is(censusShapedNode(['[]', 'd', 'k']), true)
  is(censusShapedNode(['.', 'd', 'prop']), true)
  is(censusShapedNode(['()', ['.', 'm', 'get'], 'k']), true)
  is(censusShapedNode(['()', ['.', 'm', 'set'], 'k']), false, '.set() is not a read')
  is(censusShapedNode(['+', 1, 2]), false)
  is(censusShapedNode('bareName'), false)
  is(censusShapedNode(5), false)
  is(censusShapedNode(null), false)
})

test('summary presence: aliases retain missing reads and arithmetic removes absence', () => {
  const body = ['{}', [';',
    ['let', ['=', 'm', ['()', 'new.Map', null]]],
    ['()', ['.', 'm', 'set'], [',', [null, 'key'], [null, 1]]],
    ['let', ['=', 'x', ['()', ['.', 'm', 'get'], [null, 'missing']]]],
    ['let', ['=', 'alias', 'x']],
    ['let', ['=', 'y', ['+', 'x', [null, 1]]]],
  ]]
  const previous = ctx.summary
  try {
    ctx.summary = summarize(null, { funcs: [{ name: 'f', sig: { params: [] }, body }],
      schemas: [], brandOf: () => null, imports: new Map(), exported: () => true })
    is(ctx.summary.at(body).mayBeNullishExpr('x'), true)
    is(ctx.summary.at(body).mayBeNullishExpr('alias'), true)
    is(ctx.summary.at(body).mayBeNullishExpr('y'), false)
    is(ctx.summary.at(body).kindOfExpr('unknown') === kind(K.ANY), true, 'unknown values cannot prove presence')
    is(ctx.summary.at(body).mayBeNullishExpr(['+', [null, 1], [null, 2]]), false)
  } finally { ctx.summary = previous }
})

test('mayBeUndefined param: a call-site arg tracing to a census read flags the callee param', () => {
  if (onKernel()) return   // kernel: compile routes through the kernel, which never returns `inspect`
  // sourceInline:false — useIt's trivial pass-through body is an inlining
  // candidate; inlined away, there is no separate function left to narrow.
  const insp = compile(`
    const useIt = (x) => x
    export let f = () => {
      const m = new Map(); m.set('a', 1)
      let y = m.get('missing')
      return useIt(y)
    }
  `, { wat: true, inspect: true, optimize: { sourceInline: false } }).inspect
  is(insp.functions.useIt.params[0].mayBeUndefined, true)
  // programFacts.paramReps' own verdict — visible even ahead of the compile/
  // index.js seed into ctx.func.localReps (reps.js callerReps channel).
  is(insp.functions.useIt.callerReps[0].mayBeUndefined, true)
})

test('mayBeUndefined param: an ordinary (non-census) forwarded arg never sets the flag', () => {
  if (onKernel()) return
  const insp = compile(`
    const useIt = (x) => x
    export let f = (n) => useIt(n + 1)
  `, { wat: true, inspect: true, optimize: { sourceInline: false } }).inspect
  is(insp.functions.useIt.params[0].mayBeUndefined, undefined)
})

test('mayBeUndefined param: a directly census-shaped call-site arg (no intermediate local) also flags it', () => {
  if (onKernel()) return
  const insp = compile(`
    const useIt = (x) => x
    export let f = () => {
      const m = new Map(); m.set('a', 1)
      return useIt(m.get('missing'))
    }
  `, { wat: true, inspect: true, optimize: { sourceInline: false } }).inspect
  is(insp.functions.useIt.params[0].mayBeUndefined, true)
})

// The summary's contract of the closure `f` inside the exported `g`, read by
// its parameter node (the closure's identity through emission): the value
// kind and the presence are one record, where the return-kind pre-pass kept two.
function closureContract(body) {
  compile(`export let g = () => { let f = () => {${body}}, held = f; return held() }`, { optimize: 0 })
  const arrow = n => Array.isArray(n) ? n[0] === '=>' ? n : n.map(arrow).find(Boolean) : null
  return ctx.summary.resultContract(arrow(ctx.funcs.list.find(fn => fn.name === 'g').body)[1])
}

test('closure contract: a return whose local decl traces to a Map read may be undefined', () => {
  if (onKernel()) return   // kernel: this process's ctx never sees the kernel's own compile
  const c = closureContract(`
    const m = new Map(); m.set('a', 1)
    let x = m.get('missing')
    return x
  `)
  is(c.presence, PRESENCE.MAYBE_UNDEF)
  is(contractVal(c), VAL.NUMBER, 'the value kind beside the absence')
})

test('closure contract: an ordinary body is present (negative control)', () => {
  if (onKernel()) return
  const c = closureContract(`
    let x = 5
    return x
  `)
  is(c.presence, PRESENCE.PRESENT)
  is(contractVal(c), VAL.NUMBER)
})

test('mayBeUndefined closure capture: a flagged outer binding seeds the closure body record', () => {
  if (onKernel()) return   // kernel: this process's ctx never sees the kernel's own compile
  compile(`
    export let f = (v) => {
      const m = new Map(); m.set('a', 1)
      let x = m.get('missing')
      let g = () => x, held = g
      return held()
    }
  `, { wat: true, optimize: { sourceInline: false } })
  const cb = ctx.closure.bodies.find(b => b.captures?.some(c => c.startsWith('x')))
  ok(cb, 'expected a closure body capturing x')
  const xName = cb.captures.find(c => c.startsWith('x'))
  ok(cb.mayBeUndefineds?.has(xName), 'captured x should carry mayBeUndefined into the closure body')
})

test('mayBeUndefined closure capture: an ordinary captured binding is not flagged (negative control)', () => {
  if (onKernel()) return
  // `x = v + 5` (not a bare literal) so it survives as a real capture instead
  // of const-folding away before ctx.closure.make ever sees it.
  compile(`
    export let f = (v) => {
      let x = v + 5
      let g = () => x, held = g
      return held()
    }
  `, { wat: true, optimize: { sourceInline: false } })
  const cb = ctx.closure.bodies.find(b => b.captures?.some(c => c.startsWith('x')))
  ok(cb, 'expected a closure body capturing x')
  is(cb.mayBeUndefineds, null)  // fixed-shape closure record: absent facts use null
})

//
// Unlike closureBodyReturnMayBeUndefined (independently resolvable via an
// externally-injected capturedKinds map, proven live just above),
// narrowValResults' `vt0`/`allSame` fold and the mayBeUndefined trace both
// read the SAME body evidence for a bare-name return (bodyFacts.valTypes vs.
// exprMayBeUndefinedIn's own raw-AST walk) — empirically, whenever a return
// site traces to a census-shaped write, bodyFacts.valTypes ALSO fails to
// settle a kind for that same name (the identical "unresolved write poisons"
// behavior Slice 1's own decl producer already documented), so `vt0`/
// `allSame` never holds at the same time a live mayBeUndefined trace would
// apply — no black-box positive repro exists for this ONE join site the way
// it does for the param and closure-capture joins above. The mechanism
// itself (the `exprs.some(e => exprMayBeUndefinedIn(e, body))` OR-fold) is
// still landed and correct — pinned here as a negative control so a future
// change to bodyFacts.valTypes' settling rule that DOES make this live
// doesn't silently ship unpinned.
test('mayBeUndefined valResult: an ordinary settled return never sets valResultMayBeUndefined', () => {
  if (onKernel()) return
  const insp = compile(`
    const useIt = (x) => x.length
    export let f = () => useIt([1, 2, 3])
  `, { wat: true, inspect: true, optimize: { sourceInline: false } }).inspect
  ok(insp.functions.useIt, 'expected useIt to survive as a separate function')
  is(insp.functions.useIt.valResultMayBeUndefined, undefined)
})

// `x.toString(16)` / `x.toFixed(d)` where x's static kind is erased (polymorphic
// slot, mixed-element array) used to fall through every dispatch strategy to a
// dynamic property lookup → `undefined`.

test('untyped receiver: toString(radix) dispatches the number emitter', () => {
  const { f } = runHost(`
    let mk = (x) => ({ v: x })
    export let f = () => {
      let a = mk(240)
      let b = mk('s')
      return a.v.toString(16)
    }`)
  is(f(), 'f0')
})

test('untyped receiver: toFixed dispatches the number emitter', () => {
  const { f } = runHost(`
    let mk = (x) => ({ v: x })
    export let f = () => {
      let a = mk(2.5)
      let b = mk('s')
      return a.v.toFixed(1)
    }`)
  is(f(), '2.5')
})

// A program with no closure has no own method to probe for: a Number takes
// the builtin, any other value the unknown receiver's dispatch (a host
// object's method, a TypeError for a missing one).
test('untyped receiver: a closure-free program calls a Number method on a value of unknown kind', () => {
  const src = `export let fixed = (s) => JSON.parse(s).b.toFixed(1)
    export let local = (s) => { const v = JSON.parse(s).b; return v.toPrecision(3) }
    export let missing = (s) => { try { return JSON.parse(s).b.toFixed(1) } catch (e) { return e instanceof TypeError } }
    export let host = (h) => h.x.toFixed(1)`
  for (const optimize of levels(0, 2, 'size')) {
    const m = jz(src, { optimize }).exports
    is([m.fixed('{"b":2.25}'), m.local('{"b":2.25}'), m.missing('{"c":1}')], ['2.3', '2.25', true], `O${optimize}`)
    if (!onWasi()) is(m.host({ x: 1.25 }), '1.3', `host object O${optimize}`)
  }
})

// A dot read the summary cannot kind takes the host-aware dispatcher, which the
// collection module serves: a program that loaded it nowhere else failed to link it.
test('untyped receiver: a dot read through a value of no single kind links its dispatcher', () => {
  const src = `const a = { toUpperCase: () => 5, k: 1 }; const pick = (k) => k ? a : 'str'
    export let f = (v) => { const p = pick(v); const m = p.toUpperCase; return m() }`
  for (const optimize of levels(0, 2, 'size')) is(jz(src, { optimize }).exports.f(1), 5, `O${optimize}`)
})

// A builtin's name says nothing of a receiver that may hold the member itself,
// an object of the program with a field of the name (kind-traits
// methodValType).
test('untyped receiver: a method named like a builtin on a receiver that may own it', () => {
  // one module each: what one export links must not decide another's lookup
  const own = `const a = { charCodeAt: (x) => x, toUpperCase: () => 5, startsWith: () => 7 }
    const pick = (k) => k ? a : 'str'\n`
  const calls = [
    ['(v) => { const r = pick(v.length).charCodeAt(v); r.type = "i32"; return r.type }', [[1, 2]], 'i32'],
    ['(v) => pick(v).toUpperCase()', [1], 5], ['(v) => pick(v).toUpperCase()', [0], 'STR'],
    ['(v) => pick(v).startsWith("s")', [1], 7], ['(v) => pick(v).startsWith("s")', [0], true],
  ]
  for (const [fn, args, want] of calls) for (const optimize of levels(0, 2, 'size'))
    is(jz(`${own}export let f = ${fn}`, { optimize }).exports.f(...args), want, `${fn} ${JSON.stringify(args)}, O${optimize}`)
})

// A value the host hands the module (an exported function's argument, what an
// import returns, a callback's argument) may be a host object owning a method
// of any name: the host calls it (method-dispatch hostReceiverFork).
// Only the guard types the call's result, and what reads the whole expression has none: the Boolean is its atom.
test('a builtin\'s Boolean under a guard, its name also a member of the program\'s', () => {
  const rows = {
    every: ['Array.isArray(n)', '[1, 2]', 'x => x > 0'], some: ['n instanceof Int32Array', 'new Int32Array(3).fill(2)', 'x => x === 2'],
    includes: ['Array.isArray(n)', '[1, 2]', '2'], hasOwnProperty: ['Array.isArray(n)', '[1]', '0'], startsWith: ["typeof n === 'string'", "'cab'", "'c'"],
    test: ['n instanceof RegExp', '/a/', "'cab'"], has: ['n instanceof Set', 'new Set([3])', '3'], delete: ['n instanceof Map', 'new Map([[1, 2]])', '1'],
  }
  for (const [name, [guard, recv, arg]] of Object.entries(rows)) for (const body of [`${guard} ? n.${name}(x) : 'no'`, `${guard} && n.${name}(x)`, `!(${guard}) || n.${name}(x)`]) {
    const src = `const o = { ${name}: 1 }
      const g = (n, x) => ${body}
      export let f = () => { const r = g(${recv}, ${arg}); return [r === true, r, typeof r, [r].includes(true), g(1, 2), o.${name}].join() }`
    for (const optimize of levels(0, 2)) is(jz(src, { optimize }).exports.f(), oracle(src).f(), body)
  }
})

// A member some object of the program holds beyond its layout says nothing of a guarded array's:
// its builtin's Boolean is one, and an array handed a method through a parameter of any kind runs it.
test('a builtin\'s Boolean where a store names its method, and an array\'s own method stored through any receiver', () => {
  const stores = [`const o = JSON.parse('{"a":1}'); o.some = 1`, `const o = l[k]; o.some = 1`, `const o = k ? { x: 1 } : { y: 1 }; o.hasOwnProperty = 1`]
  const reads = ['(n, x) => Array.isArray(n) && n.some(x)', "(n, x) => Array.isArray(n) ? n.some(x) : 'no'", "(n, x) => { if (!Array.isArray(n)) return 'no'; return n.some(x) }",
    '(n, x) => { let r = 0; if (Array.isArray(n)) r = n.some(x); return r }', '(n, x) => { const l = [0]; if (Array.isArray(n)) l[0] = n.some(x); return l[0] }', '(n, x) => Array.isArray(n) && (x(n) || n.some(x))',
    "(n, x) => { const h = JSON.parse('{\"a\":1}'); return h.hasOwnProperty('a') && x(2) }", "(n, x) => ({ a: 1 }).hasOwnProperty('a')"]
  for (const store of stores) for (const read of reads) {
    const src = `const l = [{ x: 1 }, { y: 1 }]
      const g = ${read}
      export let f = (k, v) => { ${store}; const a = v ?? [1, 2], r = g(a, x => x === 2); return [r === true, r, typeof r, [r].includes(true)].join() }`
    for (const optimize of levels(0, 2)) is(jz(src, { optimize }).exports.f(1, [1, 2]), oracle(src).f(1, [1, 2]), `${store} | ${read}`)
  }
  for (const [m, own, call] of [['some', '[1, 2]', 'b.some(x => x === 2)'], ['map', '[1, 2]', 'b.map(x => x)'], ['has', 'new Map()', 'b.has(3)']]) {
    const src = `const put = (t, v) => { t.${m} = v }
      export let f = (a) => { const l = [${own}, a]; put(l[a.length - 2], () => 5); const b = l[0]; return b instanceof Map || Array.isArray(b) ? ${call} : 0 }`
    for (const optimize of levels(0, 2)) is(jz(src, { optimize }).exports.f([1, 2]), 5, `${m}, O${optimize}`)
  }
})

// One array, Map or Set of the program holds a method of its own under the name: what the builtin does to
// every other is counted all the same (the length `syms.length` reads was 0 past two pushes).
test('a builtin under a name one receiver of its kind holds a method by', () => {
  const rows = {
    push: `const hs = []\nhs.push = (x) => x\nconst syms = []\nexport let f = () => { syms.push('a'); const n = syms.length; syms.push('b'); return [n, syms.length, syms.join(), hs.push(4)].join('|') }`,
    set: `const hs = new Map()\nhs.set = (x) => x\nexport let f = () => { const a = [], m = new Map(); for (let i = 0; i < 9; i++) { a.push(i); m.set(i, a) } return [m.size, m.get(3).length, hs.set(4)].join('|') }`,
    add: `const hs = new Set()\nhs.add = (x) => x\nexport let f = () => { const s = new Set(); for (let i = 0; i < 9; i++) s.add([i]); let t = 0; for (const x of s) t += x[0]; return [s.size, t, hs.add(4)].join('|') }`,
    splice: `const hs = []\nhs.splice = (x) => x\nconst a = [1, 2]\nexport let f = () => { a.splice(1, 0, 'x', [5]); return [a.length, a.join(), a[2][0], hs.splice(4)].join('|') }`,
    unshift: `const hs = []\nhs.unshift = (x) => x\nconst a = [1, 2]\nexport let f = () => { a.unshift('x', [5]); return [a.length, a.join(), a[1][0], hs.unshift(4)].join('|') }`,
    fill: `const hs = []\nhs.fill = (x) => x\nconst a = new Array(3)\nexport let f = () => { a.fill('x'); return [a.length, a.join(), a[1] + 1, hs.fill(4)].join('|') }`,
    sort: `const hs = []\nhs.sort = (x) => x\nconst a = [[3, 'c'], [1, 'a']]\nexport let f = () => { a.sort((x, y) => x[0] - y[0]); return [a.length, a.join(), a[0][1], hs.sort(4)].join('|') }`,
    map: `const hs = []\nhs.map = (x) => x\nconst a = [3, 4]\nexport let f = () => { const b = a.map(x => [x]); return [b.length, b[1][0], hs.map(4)].join('|') }`,
    filter: `const hs = []\nhs.filter = (x) => x\nconst a = [3, 4]\nexport let f = () => { const b = a.filter(x => x > 3); b.push('q'); return [b.length, b[1] + 1, hs.filter(4)].join('|') }`,
    forEach: `const hs = []\nhs.forEach = (x) => x\nconst a = [3, 4]\nexport let f = () => { let t = 'q'; a.forEach(x => { t = x }); return [t + 1, hs.forEach(4)].join('|') }`,
    tset: `const hs = new Uint8Array(2)\nhs.set = (x) => x\nconst a = new Uint8Array(4)\nexport let f = () => { a.set([7, 8], 1); return [a.join(), hs.set(4)].join('|') }`,
    pop: `const hs = []\nhs.pop = () => 1\nconst a = [3, 4]\nexport let f = () => { const x = a.pop(); return [a.length, x, a.pop(), a.pop(), hs.pop()].join('|') }`,
    del: `const hs = new Map()\nhs.delete = () => 1\nconst a = new Map([[3, 4]])\nexport let f = () => { const x = a.delete(3); return [a.size, x, a.get(3), hs.delete()].join('|') }`,
    clos: `const hs = []\nhs.push = (x) => x\nconst fns = []\nconst g = (h) => { fns.push(h) }\nexport let f = () => { g(x => x + 'a'); g(x => x * 2); return [fns.length, fns[0](1), fns[1](4), hs.push(2)].join('|') }`,
  }
  for (const [name, src] of Object.entries(rows)) for (const optimize of levels(0, 2)) is(String(jz(src, { optimize }).exports.f()), String(oracle(src).f()), `${name}, O${optimize}`)
})

test('untyped receiver: a host object\'s method named like a builtin is its own', () => {
  if (onWasi()) return  // wasi: host objects
  const host = { charCodeAt: (i) => i + 6, includes: () => 'yes', toUpperCase: () => 5, slice: () => 42, indexOf: (o) => o.k + 1, lastIndexOf: () => '3', split: () => 'xy' }
  const src = `export let code = (o) => o.charCodeAt(1)
    export let has = (o) => o.includes(1)
    export let upper = (o) => o.toUpperCase()
    export let cut = (o) => o.slice(1)
    export let find = (o) => o.indexOf({ k: 1 })
    export let last = (o) => o.lastIndexOf('a') + 1
    export let parts = (o) => o.split(',')[0]
    let cur
    export let scan = (s) => { cur = s; let c = cur.charCodeAt(0); return c <= 32 }`
  const imports = { host: { get: () => host, each: (cb) => cb(host) } }
  const viaHost = `import { get, each } from 'host'
    export let got = () => get().charCodeAt(1)
    export let given = () => { let r = 0; each((o) => { r = o.toUpperCase() }); return r }`
  // a program with closures dispatches an unknown receiver through its own-member probe first
  for (const extra of ['', '\nconst id = (x) => x\nexport let z = () => id(1)']) for (const optimize of levels(0, 2, 'size')) {
    const m = jz(src + extra, { optimize }).exports, at = `${extra ? 'closures' : 'no closures'}, O${optimize}`
    is([m.code(host), m.has(host), m.upper(host), m.cut(host), m.find(host), m.last(host), m.parts(host), m.scan(host)], [7, true, '5', 42, 2, '31', 'x', true], `host object, ${at}`)
    is([m.code('abc'), m.has('a1'), m.upper('ab'), m.cut('abc'), m.last('aba'), m.parts('a,b'), m.scan(' x'), m.scan('x')], [98, true, 'AB', 'bc', 3, 'a', true, false], `string, ${at}`)
    const v = jz(viaHost + extra, { optimize, imports }).exports
    is([v.got(), v.given()], [7, '5'], `from an import, ${at}`)
  }
})

test('untyped receiver: string toString(radix) ignores the radix (JS semantics)', () => {
  const { f } = runHost(`
    let mk = (x) => ({ v: x })
    export let f = () => {
      let a = mk('abc')
      let b = mk(1)
      return a.v.toString()
    }`)
  is(f(), 'abc')
})

test('untyped receiver: own-property toFixed closure shadows the builtin', () => {
  const { f } = runHost(`
    let mk = (x) => ({ v: x })
    export let f = () => {
      let o = mk(7)
      let p = mk('s')
      o.toFixed = (d) => 'custom'
      return o.toFixed(1)
    }`)
  is(f(), 'custom')
})

// hasAmbiguousBoolMerge — pure structural predicate, mirroring kind.js
// VT['?:']/VT['&&']/['||']/['??']'s own truth table branch-for-branch. No
// ctx/reset() needed: every case below is a literal AST shape or a bare-name cond
// whose literalTruthiness is unresolved (`valTypeOf`/`lookupValType` degrade to
// null without a live ctx.func, which is exactly the "no claim" case both VT and
// the predicate already handle).

// AST node shorthands mirroring parser output: bigint/string literals are
// self-describing op-tagged nodes (kind.js VT.bigint / VT.strcat); a bare
// numeric/boolean primitive is its own AST leaf (kind.js valTypeOf's op==null
// fast path); 's'/'t' are unresolved bare names (no literalTruthiness, no
// lookupValType fact — the "condition/operand unknown" case).
const bigint5 = ['bigint', '5']
const str_ = ['str', 'x']
const undef = []

test('hasAmbiguousBoolMerge ?: — BOOL-then/NUMBER-else fires (the s?1:false shape, arms swapped)', () => {
  ok(hasAmbiguousBoolMerge(['?:', 's', false, 1]))
})

test('hasAmbiguousBoolMerge ?: — NUMBER-then/BOOL-else fires (s?1:false itself)', () => {
  ok(hasAmbiguousBoolMerge(['?:', 's', 1, false]))
})

test('hasAmbiguousBoolMerge ?: — both-BOOL arms: sound, does not fire', () => {
  ok(!hasAmbiguousBoolMerge(['?:', 's', true, false]))
})

test('hasAmbiguousBoolMerge ?: — both-NUMBER arms: sound, does not fire', () => {
  ok(!hasAmbiguousBoolMerge(['?:', 's', 1, 2]))
})

test('hasAmbiguousBoolMerge ?: — BOOL vs STRING (opaque, not NUMBER): already boxed elsewhere, not this predicate\'s trigger', () => {
  ok(!hasAmbiguousBoolMerge(['?:', 's', str_, false]))
})

test('hasAmbiguousBoolMerge ?: — BIGINT + nullish-literal carve-out stays excluded', () => {
  ok(!hasAmbiguousBoolMerge(['?:', 's', bigint5, undef]))
})

test('hasAmbiguousBoolMerge ?: — literally-resolved (truthy) condition recurses into the live arm only', () => {
  // cond=true → VT['?:'] resolves valTypeOf(thenArm) alone (line 143-144); the
  // else arm (never live) must not spuriously trigger the predicate.
  ok(!hasAmbiguousBoolMerge(['?:', true, false, 1]))
  ok(hasAmbiguousBoolMerge(['?:', true, ['?:', 't', false, 1], 2]))
})

test('hasAmbiguousBoolMerge ?: — literally-resolved (falsy) condition recurses into the live (else) arm', () => {
  ok(hasAmbiguousBoolMerge(['?:', false, 2, ['?:', 't', false, 1]]))
})

test('hasAmbiguousBoolMerge ?: — recursive through nested merges: a same-kind (NUMBER) collapse inherits a nested arm\'s ambiguity', () => {
  ok(hasAmbiguousBoolMerge(['?:', 's', ['?:', 't', false, 1], 2]))
})

test('hasAmbiguousBoolMerge ?: — same-kind collapse of two NON-ambiguous merges stays sound', () => {
  ok(!hasAmbiguousBoolMerge(['?:', 's', ['?:', 't', 1, 2], 3]))
})

test('hasAmbiguousBoolMerge && — BOOL guard beside a NUMBER value fires (the (x>0)&&1 live-bug shape)', () => {
  ok(hasAmbiguousBoolMerge(['&&', ['>', 'x', 0], 1]))
})

test('hasAmbiguousBoolMerge && — BOOL guard beside a STRING value: opaque, not this predicate\'s trigger', () => {
  ok(!hasAmbiguousBoolMerge(['&&', ['>', 'x', 0], str_]))
})

test('hasAmbiguousBoolMerge || — NUMBER-then-BOOL fires symmetrically', () => {
  ok(hasAmbiguousBoolMerge(['||', 1, false]))
})

test('hasAmbiguousBoolMerge ?? — both-NUMBER: sound, does not fire', () => {
  ok(!hasAmbiguousBoolMerge(['??', 1, 2]))
})

test('hasAmbiguousBoolMerge — non-merge nodes and non-array leaves never fire', () => {
  ok(!hasAmbiguousBoolMerge(['+', 1, 2]))
  ok(!hasAmbiguousBoolMerge('s'))
  ok(!hasAmbiguousBoolMerge(1))
  ok(!hasAmbiguousBoolMerge(false))
  ok(!hasAmbiguousBoolMerge(null))
})
