// Import statement tests
import test from 'tst'
import { is, ok, throws, almost } from 'tst/assert.js'
import { onWasi, adaptI64, levels, belowOpt, ownedLevels } from './_matrix.js'
import { instantiate } from '../interop.js'
import { parse } from '../src/parse.js'
import { blockDeclNames } from '../src/prepare/scope.js'
import { STD_SOURCES } from '../src/std/index.js'
import { jz, compile, oracle } from './util.js'

test('module renaming preserves AST operators that share a binding name', () => {
  const modules = { m: `
    const bool = x => x
    export const flag = bool(true)
    export const f = x => bool(x) === true
  ` }
  for (const optimize of ownedLevels(0, 1, 2, 3, 'fast')) {
    const { exports: e } = jz('import { f, flag } from "m"; export const run = x => f(x) && flag', { modules, optimize })
    is(e.run(true), true)
    is(e.run(false), false)
  }
})

// Helper: compile and run
function run(code) {
  const wasm = compile(code)
  const mod = new WebAssembly.Module(wasm)
  return adaptI64(mod, new WebAssembly.Instance(mod).exports)
}

// Imported initializers execute in __start too: what they hand a call is
// carried as the entry module's is, a unary operator's result as well.
for (const optimize of levels(false, 1, 2, 3)) test(`imported BigInt initializers normalize call arguments O${optimize || 0}`, () => {
  const consumer = `export const consume = bits => Number((bits >> 32n) & 0xffffffffn)`
  for (const expression of ['~(1n << BigInt(32))', '-(1n << BigInt(32))', '1n << BigInt(32)']) {
    const { exports } = jz(`
      import {value} from './init.js'
      import {consume} from './consumer.js'
      export const result = () => value
      export const other = x => consume(x ? 4294967296n : undefined)
    `, { optimize, modules: {
      './consumer.js': consumer,
      './init.js': `import {consume} from './consumer.js'; export const value = consume(${expression})`,
    } })
    const bits = Function(`return ${expression}`)()
    is(exports.result(), Number((bits >> 32n) & 0xffffffffn), expression)
    for (const present of [true, true, false, true]) {
      if (present) is(exports.other(true), 1, 'later calls use the same parameter carrier')
      else throws(() => exports.other(false), /Cannot mix BigInt/, 'absence is not a raw payload')
    }
  }
})

for (const optimize of levels(false, 1, 2, 3)) test(`imported raw BigInt slots normalize at a tagged call boundary O${optimize || 0}`, () => {
  for (const [bits, access] of [
    [0n, 'table.bits'], [0x7ff8000000000000n, 'table.bits'],
    [0x7ffa800000000000n, 'table.bits'], [-1n, 'table.bits'],
    [0x7ffa800000000000n, "table['bits']"],
  ]) for (const shift of [0n, 32n]) {
    const { exports } = jz(`
      import {value} from './init.js'
      import {consume} from './consumer.js'
      export const result = () => value
      export const other = x => consume(x ? 4294967296n : undefined)
      export const poison = (o, k, v) => { o[k] = v; return o }
    `, { optimize, modules: {
      './consumer.js': `export const consume = bits => Number((bits >> ${shift}n) & 0xffffffffn)`,
      './init.js': `
        import {consume} from './consumer.js'
        const table = {bits:${bits}n}
        const load = () => consume(${access})
        export const value = load()
      `,
    } })
    is(exports.result(), Number((bits >> shift) & 0xffffffffn), `raw payload ${bits} >> ${shift} via ${access}`)
    for (const present of [true, true, false, true]) {
      if (present) is(exports.other(true), Number((4294967296n >> shift) & 0xffffffffn), 'other caller retains its tagged carrier')
      else throws(() => exports.other(false), /Cannot mix BigInt/, 'absence is not a raw payload')
    }
  }
})

test('imported start plans preserve effects and retained A→A→B→empty→error→A outputs', () => {
  const source = `
    import {value} from './init.js'
    import {consume} from './consumer.js'
    import {mark, trace} from './state.js'
    mark(4)
    export const result = () => value
    export const readTrace = () => trace
    export const other = c => consume(c ? 4294967296n : undefined)
  `
  const options = shift => ({ optimize: false, modules: {
    './state.js': `export let trace = 0; export function mark(n) { trace = trace * 10 + n; return n }`,
    './consumer.js': `
      import {mark} from './state.js'
      export function consume(bits) { mark(3); return Number((bits >> 32n) & 0xffffffffn) }
    `,
    './init.js': `
      import {mark} from './state.js'
      import {consume} from './consumer.js'
      const record = {buf: new Float64Array([${shift}])}
      mark(1)
      export const value = consume(~(1n << BigInt(record.buf[0] + mark(2) - 2)))
    `,
  } })
  const retained = []
  const build = shift => {
    const bytes = compile(source, options(shift))
    const instance = instantiate(bytes)
    is(instance.exports.readTrace(), 1234, 'dependency → operand → callee → entry, each exactly once')
    is(instance.exports.result(), Number((~(1n << BigInt(shift)) >> 32n) & 0xffffffffn), `shift ${shift}`)
    retained.push({ bytes, instance, shift })
    return bytes
  }
  const a = build(0)
  is(build(0), a, 'A→A bytes')
  build(32)
  for (const code of ['', `import './empty.js'`]) {
    const empty = compile(code, { optimize: false, modules: { './empty.js': '' } })
    ok(WebAssembly.validate(empty), 'zero-work program is valid wasm')
    is(typeof instantiate(empty).exports.result, 'undefined', 'empty program has no retained user export')
  }
  throws(() => compile('export function broken(', options(0)))
  is(build(0), a, 'A after B, empty graphs, and a compile error')
  for (const { bytes, instance, shift } of retained) {
    is(instance.exports.readTrace(), 1234, 'later compiles do not rerun an earlier initializer')
    const fresh = instantiate(bytes)
    is(fresh.exports.readTrace(), 1234, 'retained bytes initialize a fresh instance once')
    is(fresh.exports.result(), Number((~(1n << BigInt(shift)) >> 32n) & 0xffffffffn), 'retained semantic output')
  }
})

// Named imports
test('import { sin } from math', () => {
  const { f } = run(`
    import { sin } from 'math'
    export let f = x => sin(x)
  `)
  almost(f(0), 0, 1e-6)
})

test('import { sin, cos } from math', () => {
  const { f } = run(`
    import { sin, cos } from 'math'
    export let f = x => sin(x) + cos(x)
  `)
  almost(f(0), 1, 1e-6) // sin(0) + cos(0) = 0 + 1
})

test('import { PI, E } from math', () => {
  const { f, g } = run(`
    import { PI, E } from 'math'
    export let f = () => PI
    export let g = () => E
  `)
  almost(f(), Math.PI)
  almost(g(), Math.E)
})

test('import { sqrt, abs } from math', () => {
  const { f } = run(`
    import { sqrt, abs } from 'math'
    export let f = x => sqrt(abs(x))
  `)
  is(f(-16), 4)
})

// Aliased imports
test('import { sin as s } from math', () => {
  const { f } = run(`
    import { sin as s } from 'math'
    export let f = x => s(x)
  `)
  almost(f(0), 0, 1e-6)
})

test('import { PI as pi, sin as sine } from math', () => {
  const { f } = run(`
    import { PI as pi, sin as sine } from 'math'
    export let f = () => sine(pi / 2)
  `)
  almost(f(), 1, 0.01)
})

// Mixed with Math.X (backward compat)
test('import + Math.X coexist', () => {
  const { f } = run(`
    import { sin } from 'math'
    export let f = x => sin(x) + Math.cos(x)
  `)
  almost(f(0), 1, 1e-6)
})

// Error cases
test('import unknown module', () => {
  throws(() => run(`import { x } from 'unknown'`), /not found|unknown/i)
})

test('import unknown symbol', () => {
  throws(() => run(`import { unknown } from 'math'`), /not found|unknown/i)
})

test('multiple import statements', () => {
  const { f } = run(`
    import { sin } from 'math'
    import { cos } from 'math'
    export let f = x => sin(x) * cos(x)
  `)
  almost(f(Math.PI / 4), 0.5, 0.01)
})

// Namespace imports
test('import * as m from math', () => {
  const { f } = run(`
    import * as m from 'math'
    export let f = x => m.sin(x)
  `)
  almost(f(0), 0, 1e-6)
})

test('import * as m - constants', () => {
  const { f } = run(`
    import * as m from 'math'
    export let f = () => m.PI
  `)
  almost(f(), Math.PI)
})

test('import * as m - combined', () => {
  const { f } = run(`
    import * as m from 'math'
    export let f = () => m.sin(m.PI / 2)
  `)
  almost(f(), 1, 0.01)
})

// Default import (treated as namespace)
test('import math from math', () => {
  const { f } = run(`
    import math from 'math'
    export let f = x => math.sqrt(x)
  `)
  is(f(16), 4)
})

test('import: a source module wins over a built-in module of the same name', () => {
  const f = (src, opts) => jz(src, opts).exports
  for (const name of ['string', 'math', 'core', 'date', 'console', 'json', 'Map'])
    is(f(`import { x } from "${name}"; export let f = () => x`, { modules: { [name]: 'export let x = 42' } }).f(), 42, name)
  is(f('import m from "math"; export let f = () => m.k', { modules: { math: 'export default { k: 7 }' } }).f(), 7, 'default import')
  is(f('import * as s from "string"; export let f = () => s.x', { modules: { string: 'export let x = 9' } }).f(), 9, 'namespace import')
  if (!onWasi()) is(f('import { a, b } from "string"; export let f = () => a() + b', { imports: { string: { a: () => 1 } }, modules: { string: 'export let b = 2' } }).f(), 3, 'a host import beside the source module')
  almost(f(`import { sin } from 'math'; export let f = x => sin(x)`).f(0), 0, 1e-12, 'the built-in where no module takes the name')
})

// Source module bundling (Tier 2)

test('import: source module basic', () => {
  const { exports } = jz(
    'import { add } from "./math.jz"; export let f = (a, b) => add(a, b)',
    { modules: { './math.jz': 'export let add = (a, b) => a + b' } }
  )
  is(exports.f(3, 4), 7)
})

test('import: source module multiple exports', () => {
  const math = 'export let add = (a, b) => a + b; export let mul = (a, b) => a * b'
  const { exports } = jz(
    'import { add, mul } from "./m.jz"; export let f = (a, b) => add(a, b) + mul(a, b)',
    { modules: { './m.jz': math } }
  )
  is(exports.f(3, 4), 19)  // 7 + 12
})

test('import: transitive imports', () => {
  const base = 'export let base = (x) => x * 2'
  const mid = 'import { base } from "./base.jz"; export let ext = (x) => base(x) + 1'
  const { exports } = jz(
    'import { ext } from "./mid.jz"; export let f = (x) => ext(x)',
    { modules: { './mid.jz': mid, './base.jz': base } }
  )
  is(exports.f(5), 11)  // 5*2 + 1
})

// re-exports

test('re-export: named from module', () => {
  const inner = 'export let val = (x) => x + 1'
  const { exports } = jz(
    'import { val } from "./mid.jz"; export let f = (x) => val(x)',
    { modules: { './mid.jz': 'export { val } from "./inner.jz"', './inner.jz': inner } }
  )
  is(exports.f(41), 42)
})

test('re-export: aliased from module', () => {
  const inner = 'export let val = (x) => x + 1'
  const { exports } = jz(
    'import { fn } from "./mid.jz"; export let f = (x) => fn(x)',
    { modules: { './mid.jz': 'export { val as fn } from "./inner.jz"', './inner.jz': inner } }
  )
  is(exports.f(41), 42)
})

test('re-export: star from module', () => {
  const inner = 'export let add = (a, b) => a + b; export let mul = (a, b) => a * b'
  const { exports } = jz(
    'import { add, mul } from "./mid.jz"; export let f = (x) => add(x, mul(x, 2))',
    { modules: { './mid.jz': 'export * from "./inner.jz"', './inner.jz': inner } }
  )
  is(exports.f(10), 30)  // 10 + 10*2 = 30
})

test('re-export: multi-level chain', () => {
  const base = 'export let val = (x) => x * 3'
  const mid = 'export { val } from "./base.jz"'
  const { exports } = jz(
    'import { val } from "./mid.jz"; export let f = (x) => val(x)',
    { modules: { './mid.jz': mid, './base.jz': base } }
  )
  is(exports.f(14), 42)
})

// Aliased re-export ABI
// `function/const foo; export { foo as bar }` reaches the WASM boundary
// only via sec.customs (`f.exported=false` for the source func — the
// snapshot at defFunc is taken before the `export { … }` statement runs).
// Regression: until the isExported/exportNamesOf split, the rest-param
// custom section + boundary wrapper both keyed on `f.exported`, so
// aliased re-exports skipped rest-pack (NaN args) and skipped boundary
// wrap (narrowed pointer/string params received raw f64 from JS).

test('aliased re-export: rest params packed under alias name', () => {
  const { exports } = jz(`let f = (a, ...rest) => a + rest.length; export { f as g }`)
  is(exports.g(10), 10)
  is(exports.g(10, 1, 2, 3), 13)
})

test('aliased re-export: array param survives boundary', () => {
  const { exports } = jz(`let f = (xs) => xs[0] + xs[1]; export { f as add }`)
  is(exports.add([3, 4]), 7)
})

test('aliased re-export: string param survives boundary', () => {
  const { exports } = jz(`let f = (s) => s.length; export { f as slen }`)
  is(exports.slen('hello'), 5)
})

test('aliased re-export: typeof-narrowed body survives boundary', () => {
  const { exports } = jz(`
    let visit = (n) => {
      if (typeof n === 'string') return n.length
      return n[0]
    }
    export { visit as v }
  `)
  is(exports.v('hi'), 2)
  is(exports.v([42]), 42)
})

test('import: bundled module newline ! after comment', () => {
  const mod = `
    export let f = () => {
      let a
      a ??= 41

      // keep separate statement
      !0 && (a += 1)
      return a
    }
  `
  const { exports } = jz(
    'import { f } from "./m.jz"; export let g = () => f()',
    { modules: { './m.jz': mod } }
  )
  is(exports.g(), 42)
})

test('import: property name colliding with module-scoped binding is not renamed', () => {
  // Module bundling renames module-scoped bindings with a prefix. A property key
  // (`obj.reftype`) is a literal, not a reference — it must survive even when a
  // module-scope `const reftype` exists.
  const mod = `
    const reftype = 99
    const IMM = { reftype: 42, other: 7 }
    export let pick = () => IMM.reftype
    export let viaConst = () => reftype
  `
  const { exports } = jz(
    'import { pick, viaConst } from "./m.jz"; export let a = () => pick(); export let b = () => viaConst()',
    { modules: { './m.jz': mod } }
  )
  is(exports.a(), 42)
  is(exports.b(), 99)
})

test('import: method name colliding with module-scoped binding is not renamed', () => {
  const mod = `
    const slice = () => 0
    export let firstOf = arr => arr.slice(0, 1)
  `
  const { exports } = jz(
    'import { firstOf } from "./m.jz"; export let a = () => firstOf([7, 8, 9])[0]',
    { modules: { './m.jz': mod } }
  )
  is(exports.a(), 7)
})

test('import: a nested arrow\'s default reads a module-scoped binding', () => {
  // The rename walk renamed an arrow's body but not its parameter list, so a
  // default of an arrow inside a function declaration kept the bare name: "'C' is
  // not in scope".
  const mod = `
    const B = 2, C = 3
    function order(n) {
      const pick = (x, alt = C, { k = B } = {}) => x + alt + k
      const same = (C, alt = C) => alt
      return pick(n) + pick(n, 10) + same(7)
    }
    export const f = (x) => order(x)
  `
  const { exports } = jz('import { f } from "./m.jz"; export let a = (n) => f(n)', { modules: { './m.jz': mod } })
  is(exports.a(1), (1 + 3 + 2) + (1 + 10 + 2) + 7)
})

test('import.meta.url lowers from compile option', () => {
  const result = jz('export let f = () => import.meta.url', { importMetaUrl: 'file:///tmp/jz/main.js' })
  is(result.memory.read(result.exports.f()), 'file:///tmp/jz/main.js')
})

test('import.meta.resolve lowers static relative specifier', () => {
  const result = jz('export let f = () => import.meta.resolve("./dep.js")', { importMetaUrl: 'file:///tmp/jz/main.js' })
  is(result.memory.read(result.exports.f()), 'file:///tmp/jz/dep.js')
})

test('new URL(relative, import.meta.url) lowers to href string', () => {
  const result = jz('export let f = () => new URL("../asset.txt", import.meta.url)', { importMetaUrl: 'file:///tmp/jz/src/main.js' })
  is(result.memory.read(result.exports.f()), 'file:///tmp/jz/asset.txt')
})

test('import.meta.url requires importMetaUrl option', () => {
  throws(() => compile('export let f = () => import.meta.url'), /importMetaUrl/)
})

test('import: unknown export errors', () => {
  throws(() => jz(
    'import { nope } from "./m.jz"; export let f = () => nope()',
    { modules: { './m.jz': 'export let add = (a, b) => a + b' } }
  ), /not exported/)
})

// export default + default import

test('export default: arrow function', () => {
  const wasm = compile('export default (x) => x + 1')
  const mod = new WebAssembly.Module(wasm)
  const exports = adaptI64(mod, new WebAssembly.Instance(mod).exports)
  is(exports.default(41), 42)
})

test('export default: alias existing function', () => {
  const wasm = compile('export let add = (a, b) => a + b; export default add')
  const mod = new WebAssembly.Module(wasm)
  const exports = adaptI64(mod, new WebAssembly.Instance(mod).exports)
  is(exports.default(20, 22), 42)
  is(exports.add(1, 2), 3)
})

test('import default: bundled module', () => {
  const { exports: { f } } = jz(
    'import add from "./m.jz"; export let f = () => add(20, 22)',
    { modules: { './m.jz': 'const add = (a, b) => a + b; export default add' } }
  )
  is(f(), 42)
})

test('import default: bundled arrow', () => {
  const { exports: { f } } = jz(
    'import dbl from "./d.jz"; export let f = (x) => dbl(x)',
    { modules: { './d.jz': 'export default (x) => x * 2' } }
  )
  is(f(21), 42)
})

test('import: host function', () => {
  const { exports } = jz(
    'import { double } from "host"; export let f = (x) => double(x) + 1',
    { imports: { host: { double: (x) => x * 2 } } }
  )
  is(exports.f(5), 11)
})

// A host import takes every argument as the i64 bits of its value: a number,
// a Boolean (its atom, not the raw 0/1), a string, a missing argument.
test('import: host function arguments cross as values at every level', () => {
  const src = `import { seen } from "host"
    export let num = (x) => seen(x * 2)
    export let bool = (x) => seen(x > 1)
    export let str = (x) => seen('s' + x)
    export let none = () => seen()`
  for (const optimize of ownedLevels(0, 1, 2, 3, 'size')) {
    const got = []
    const { exports } = jz(src, { optimize, imports: { host: { seen: (v) => { got.push(v); return 0 } } } })
    exports.num(3); exports.bool(3); exports.bool(0); exports.str(3); exports.none()
    is(got, [6, true, false, 's3', undefined], `O${optimize}`)
  }
})

test('import: multiple host functions', () => {
  const { exports } = jz(
    'import { a, b } from "mylib"; export let f = (x) => a(x) + b(x)',
    { imports: { mylib: { a: (x) => x + 1, b: (x) => x * 10 } } }
  )
  is(exports.f(3), 34)  // 4 + 30
})

test('import: host numeric constant folds to a literal', () => {
  // A numeric host value (e.g. Math.PI from `{ imports: { math: Math } }`) has no callable ABI —
  // it folds to an f64 literal at the reference site instead of emitting a broken func import.
  const { exports } = jz(
    'import { sin, PI } from "math"; export let f = () => sin(PI / 2)',
    { imports: { math: Math } }
  )
  almost(exports.f(), 1)  // sin(π/2) === 1
})

test('import: host constant is shadowed by a local of the same name', () => {
  const { exports } = jz(
    'import { PI } from "math"; export let f = () => { let PI = 10; return PI }',
    { imports: { math: Math } }
  )
  is(exports.f(), 10)
})

// Host import overrides of built-in globals

test('host override: Math.sin', () => {
  const { exports } = jz(
    'export let f = (x) => Math.sin(x)',
    { imports: { Math: { sin: (x) => x * 2 } } }
  )
  is(exports.f(3), 6)  // 3 * 2
})

test('imported constructors shadow syntax-only builtin lowering', () => {
  if (onWasi()) return
  const calls = []
  const unary = name => function (value) { calls.push([name, value]); return {} }
  const binary = name => function (a, b) { calls.push([name, a, b]); return {} }
  const zeroary = name => function () { calls.push([name]); return {} }
  const constructors = {
    Array: binary('Array'),
    SharedArrayBuffer: unary('SharedArrayBuffer'),
    URLSearchParams: unary('URLSearchParams'),
    Promise: unary('Promise'),
    RegExp: unary('RegExp'),
    WeakMap: unary('WeakMap'),
  }
  const { run } = jz(`
    import { Array, SharedArrayBuffer, URLSearchParams, Promise, RegExp, WeakMap } from 'ctors'
    export let run = value => {
      new Array(3, 4)
      new SharedArrayBuffer(7)
      new URLSearchParams(9)
      new Promise(11)
      new RegExp(value)
      new WeakMap(13)
      return 1
    }
  `, { imports: { ctors: constructors } }).exports
  is(run(12), 1, 'all imported constructor calls complete')
  is(JSON.stringify(calls), JSON.stringify([
    ['Array', 3, 4], ['SharedArrayBuffer', 7], ['URLSearchParams', 9],
    ['Promise', 11], ['RegExp', 12], ['WeakMap', 13],
  ]), 'imported shadows execute once in source order with their original arguments')

  calls.length = 0
  const zero = jz(`
    import { Array } from 'ctors'
    export let f = () => { new Array(); return 1 }
  `, { imports: { ctors: { Array: zeroary('Array') } } }).exports.f
  is(zero(), 1, 'zero-argument imported Array call completes')
  is(JSON.stringify(calls), JSON.stringify([['Array']]),
    'zero-argument imported Array is not folded to a literal')

  calls.length = 0
  const strict = jz(`
    import { WeakMap } from 'ctors'
    export let f = () => { new WeakMap(8); return 1 }
  `, { strict: true, imports: { ctors: constructors } }).exports.f
  is(strict(), 1, 'strict mode rejects only the unshadowed WeakMap builtin')
  is(JSON.stringify(calls), JSON.stringify([['WeakMap', 8]]),
    'strict imported WeakMap reaches its binding')

  calls.length = 0
  const defaultArray = jz(`
    import Array from 'ctors'
    export let f = () => { new Array(3, 4); return 1 }
  `, { imports: { ctors: { default: constructors.Array } } }).exports.f
  is(defaultArray(), 1, 'default-imported Array call completes')
  is(JSON.stringify(calls), JSON.stringify([['Array', 3, 4]]),
    'default-imported Array shadows the builtin')
  throws(() => jz(`
    import Array from 'ctors'
    export let f = () => new Array()
  `, { imports: { ctors: { Other: constructors.Array } } }), /'default' not declared/,
  'a missing host default import rejects before constructor lowering')

  calls.length = 0
  const aliasedArray = jz(`
    import { Constructor as Array } from 'ctors'
    export let f = () => { new Array(3, 4); return 1 }
  `, { imports: { ctors: { Constructor: constructors.Array } } }).exports.f
  is(aliasedArray(), 1, 'aliased Array import call completes')
  is(JSON.stringify(calls), JSON.stringify([['Array', 3, 4]]),
    'aliased import binding shadows the builtin')
})

test('host validator can supply a dynamic RegExp compatibility binding', () => {
  const validate = (pattern, flags) => {
    try { new RegExp(pattern, flags); return '' }
    catch (e) { return e.message }
  }
  const { exports } = jz(`
    import { validate } from 'regex-host'
    let RegExp = (pattern, flags) => {
      let error = validate(pattern, flags)
      if (error !== '') throw new SyntaxError(error)
      return null
    }
    export let f = pattern => { try { new RegExp(pattern, 'u'); return 1 } catch { return 2 } }
  `, { imports: { 'regex-host': { validate } } })
  is(exports.f('a+'), 1, 'valid runtime pattern passes host validation')
  is(exports.f('['), 2, 'host validation error is rethrown inside Wasm and remains catchable')
})

test('host override: Date.now', () => {
  const { exports } = jz(
    'export let f = () => Date.now()',
    { imports: { Date: { now: () => 12345 } } }
  )
  is(exports.f(), 12345)
})

test('host override: console.log with string', () => {
  const captured = []
  const { exports } = jz(
    'export let f = () => { console.log("hello"); return 0 }',
    { imports: { console: { log: (msg) => { captured.push(msg); return 0 } } } }
  )
  exports.f()
  is(captured[0], 'hello')
})

test('host override: console.log with numbers', () => {
  const captured = []
  const { exports } = jz(
    'export let f = () => { console.log(1, 2.5); return 0 }',
    { imports: { console: { log: (a, b) => { captured.push(a, b); return 0 } } } }
  )
  exports.f()
  is(captured[0], 1)
  is(captured[1], 2.5)
})

test('host override: window.alert', () => {
  const captured = []
  const { exports } = jz(
    'export let f = () => { window.alert(42); return 0 }',
    { imports: { window: { alert: (x) => { captured.push(x); return 0 } } } }
  )
  exports.f()
  is(captured[0], 42)
})

test('host override: globalThis.fetch', () => {
  const captured = []
  const { exports } = jz(
    'export let f = () => globalThis.fetch("/api")',
    { imports: { globalThis: { fetch: (url) => { captured.push(url); return 200 } } } }
  )
  is(exports.f(), 200)
  is(captured[0], '/api')
})

test('host override: string return value', () => {
  const { exports } = jz(
    'export let f = () => globalThis.label() + "!"',
    { imports: { globalThis: { label: () => 'ok' } } }
  )
  is(exports.f(), 'ok!')
})

test('typeof guards distinguish live host globals from absent ones', () => {
  // Guard chains with a leading dynamic operand: `x || typeof g === 'undefined' || g.member`.
  // resolveTypeof folds the middle arm to `true` for a global one host has and another lacks
  // (`process`); prep's dead-arm fold must then drop the g.member read even though the literal
  // sits nested one level deep (left-associativity) — so typeof-guarded debug hooks compile
  // with a clean import section and self-compile builds (whose runner provides no env.process)
  // still instantiate. A host that gives no imports of its own has no `globalThis`: its typeof
  // is 'undefined' there, the guard is settled, and the hook's read is dropped as `process`'s is.
  const src = 'let f = (c) => { if (!c || typeof globalThis === "undefined" || !globalThis.__DBG) return 0; return 1 }; export let g = () => f(1)'
  const wasm = compile(src, { host: 'js' })
  const names = WebAssembly.Module.imports(new WebAssembly.Module(wasm)).map(i => `${i.module}.${i.name}`)
  ok(names.includes('env.globalThis'), 'the read of globalThis is live: env.globalThis imported')
  is(jz(src, { host: 'js' }).exports.g(), 0, 'and the hook reads the host: no __DBG there')
  const standalone = compile(src, { host: 'wasi' })
  ok(!WebAssembly.Module.imports(new WebAssembly.Module(standalone)).some(i => i.module === 'env'), 'WASI: the guard is settled, no host global imported')
  is(jz(src, { host: 'wasi' }).exports.g(), 0, 'and the hook answers as with no __DBG')
  throws(() => compile('export let g = () => globalThis.__DBG', { host: 'wasi' }), /reference to host global `globalThis`/, 'a reference outside such a guard is refused there')
  // `process`, `window`, `self` and `global` are asked of the host; a build that takes no imports (the self-hosted
  // compiler's, scripts/self-compile-build.mjs) settles them as of a host with none, and reads none behind the guard.
  const hook = 'const D = typeof process !== "undefined" && !!process.env; let h = (c) => { if (c && typeof process !== "undefined" && process.env.JZ_NO_SUCH) return 1; return 0 }; export let g = () => h(1) + (D ? 10 : 0)'
  is(jz(hook, { host: 'js' }).exports.g(), 10, 'the host has a process')
  for (const opts of [{ host: 'js', _hostNames: false }, { host: 'wasi' }]) {
    const bare = compile(hook, opts)
    is(WebAssembly.Module.imports(new WebAssembly.Module(bare)).length, 0, `${JSON.stringify(opts)}: the guards are settled, nothing imported`)
    is(jz(hook, opts).exports.g(), 0, `${JSON.stringify(opts)}: as on a host without one`)
  }
  // value-exactness of the fold: `A || B` with A never-falsy IS A, not a coerced boolean
  is(run('export let v = () => { let a = 5; return (a || 9) || 3 }').v(), 5)
})

test('host import return type elides numeric coercion helper', () => {
  const wat = compile('export let f = () => performance.now() + 1', {
    wat: true,
    imports: { performance: { now: { params: 0, returns: 'number' } } },
  })
  ok(!wat.includes('$__to_num'))
})

test('host override: mixed with built-in fallback', () => {
  const captured = []
  const { exports } = jz(
    'import { log, warn } from "console"; export let f = () => { log(1); warn(2); return 0 }',
    { imports: { console: { log: (x) => { captured.push(x); return 0 } } } }
  )
  exports.f()
  is(captured[0], 1)
  // warn uses built-in WASI console (no crash = success)
})

test('import: whole Math object', () => {
  const { exports } = jz(
    'import { sin, cos, sqrt } from "math"; export let f = () => sin(0) + cos(0) + sqrt(4)',
    { imports: { math: Math } }
  )
  almost(exports.f(), 3, 1e-6)
})

test('import: whole Date object', () => {
  const { exports } = jz(
    'import { now } from "date"; export let f = () => now()',
    { imports: { date: Date } }
  )
  const result = exports.f()
  ok(typeof result === 'number' && result > 0)
})

test('import: whole globalThis object', () => {
  const captured = []
  const { exports } = jz(
    'import { parseInt } from "window"; export let f = () => parseInt("42")',
    { imports: { window: globalThis } }
  )
  is(exports.f(), 42)
})

test('import: whole object with method this-binding', () => {
  const captured = []
  const host = {
    obj: { value: 10 },
    getValue() { return this.obj.value }
  }
  const { exports } = jz(
    'import { getValue } from "host"; export let f = () => getValue()',
    { imports: { host: host } }
  )
  is(exports.f(), 10)
})

// The parser yields a trailing null in the comma list for `{a, b,}`. ES2017
// allows the trailing comma in import specifiers, so jz must accept it across
// every import tier (built-in, source-bundled, host).
test('import: trailing comma in built-in module specifier', () => {
  const { f } = run(`
    import { sin, cos, } from 'math'
    export let f = x => sin(x) + cos(x)
  `)
  almost(f(0), 1, 1e-6)
})

test('import: trailing comma in source-module specifier', () => {
  const { exports } = jz(
    `import { a, b, } from './x'\nexport let f = () => a + b`,
    { modules: { './x': 'export let a = 1\nexport let b = 2' } }
  )
  is(exports.f(), 3)
})

test('import: trailing comma in host-module specifier', () => {
  const { exports } = jz(
    `import { add, mul, } from 'host'\nexport let f = () => add(2, 3) + mul(2, 3)`,
    { imports: { host: { add: (a, b) => a + b, mul: (a, b) => a * b } } }
  )
  is(exports.f(), 11)
})

// Regression: calling a user-defined function whose name matches a non-existent
// built-in module (e.g. "polyfill") must not trigger autoload and crash.
test('autoload: user function named like missing built-in', () => {
  const { exports } = jz(
    'export let polyfill = (x) => x + 1; export let f = () => polyfill(41)'
  )
  is(exports.f(), 42)
})

test('autoload: user function wins over internal emitter name', () => {
  const { exports } = jz(`
    function str(value) {
      return typeof value === "string" ? value.length : 0
    }
    export let f = () => str("abcd")
  `, { jzify: true })
  is(exports.f(), 4)
})

// JS calling convention drops extras and pads missing with undefined; wasm
// validates exact arity at every call site.
test('import: extra args truncated to declared arity', () => {
  if (onWasi()) return  // wasi: host import / _interp unavailable
  // Host stub declares 1 param; call site passes 5 → extras dropped, valid wasm
  const wasm = compile(
    `export let f = () => Foo(2024, 0, 1, 12, 30)`,
    { _interp: { Foo: (_a) => 0 } }
  )
  // Validation alone is the assertion — pre-fix this threw RangeError
  ok(new WebAssembly.Module(wasm) instanceof WebAssembly.Module)
})

test('import: missing args padded to declared arity', () => {
  if (onWasi()) return  // wasi: host import / _interp unavailable
  // Host stub declares 3 params; call site passes 1 → padded to 3 with NULL
  const wasm = compile(
    `export let f = () => Foo(7)`,
    { _interp: { Foo: (_a, _b, _c) => 0 } }
  )
  ok(new WebAssembly.Module(wasm) instanceof WebAssembly.Module)
})

test('import: zero-arg callee with arg supplied at call site', () => {
  if (onWasi()) return  // wasi: host import / _interp unavailable
  // Caller passes 1 arg; declared sig is 0 — arg is dropped (was bypassed by
  // `||` falling through to args.length, which always matches itself).
  const wasm = compile(
    `export let f = () => Foo(99)`,
    { _interp: { Foo: () => 0 } }
  )
  ok(new WebAssembly.Module(wasm) instanceof WebAssembly.Module)
})

// A re-exported binding that's also used in-module must keep its original
// cross-module mangled name. Renaming under the consuming module's prefix
// orphans the in-module call site.
test('import: cross-module binding both used and re-exported keeps original mangling', () => {
  const { exports } = jz(
    `import { f } from './b'; export let g = () => f()`,
    {
      modules: {
        './b': `import { x } from './c'; export let f = () => x() + 1; export { x }`,
        './c': `export let x = () => 10`,
      },
    }
  )
  is(exports.g(), 11)
})

test('import: transitive re-export-only chain still resolves', () => {
  // Pure re-export (no in-module use) — was already supported, pinned alongside
  // the use+re-export case so a future bundler change can't quietly break it.
  const { exports } = jz(
    `import { x } from './b'; export let f = () => x()`,
    {
      modules: {
        './b': `import { x } from './c'; export { x }`,
        './c': `export let x = () => 7`,
      },
    }
  )
  is(exports.f(), 7)
})

// Bare side-effect imports — `import './x.js'` (no `from` clause). Must
// compile (sub-module is link-loaded) and run its top-level side effects.

test('bare side-effect import compiles', () => {
  const { exports } = jz(
    `import './sub.js'; export let f = () => 1`,
    { modules: { './sub.js': 'export const x = 1' } }
  )
  is(exports.f(), 1)
})

test('bare side-effect import runs module init', () => {
  const { exports } = jz(
    `import './counter.js'; import { count } from './counter.js'; export let f = () => count`,
    { modules: { './counter.js': 'export let count = 0; count = 42' } }
  )
  is(exports.f(), 42)
})

// Nested imports must not stack prefixes.

test('nested module imports do not stack prefixes', () => {
  const { exports } = jz(
    `import './a.js'; import { f } from './a.js'; export let g = () => f()`,
    { modules: {
      './a.js': `import { x } from './b.js'; export let f = () => x()`,
      './b.js': `export let x = () => 42`,
    } }
  )
  is(exports.g(), 42)
})

// Cross-module array resize

test('cross-module: importer `.length = 0` between owner pushes keeps one array', () => {
  // `.length =` on a global used to be recorded as a schema PROPERTY write,
  // auto-boxing the binding (['__inner__','length']): element reads then
  // deref'd the box while the resize path persisted the raw array ptr into
  // the global — a read/write protocol split that read garbage (62) here.
  const mods = { './state.js': 'export const arr = [7]\nexport let ownerPush = (v) => { arr.push(v); return 0 }\nexport let readLen = () => arr.length' }
  const { exports } = jz(`
    import { arr, ownerPush, readLen } from './state.js'
    export let t = () => {
      ownerPush(42)
      arr.length = 0
      ownerPush(9)
      return readLen() * 10 + arr[0]
    }`, { modules: mods })
  is(exports.t(), 19)
})

// Destructured export declarations

// A destructuring export declaration (`export let { a } = obj`) must register its
// bindings in the module's export table. The single-module form compiles; only the
// cross-module import fails ("'a' is not exported from …"). Fix in prepare's export
// registration, then flip `test.todo` → `test`.
test('cross-module: destructured export declaration registers bindings', () => {
  const { exports } = jz(
    `import { a } from './dep.js'; export let f = () => a`,
    { modules: { './dep.js': 'export let { a } = { a: 1 }' } }
  )
  is(exports.f(), 1)
})

// A factory-produced default export (`export default make(...)` returning a
// closure) compiles when its module is the entry, but loses the binding when
// default-imported from another module: "'thing' is not in scope". Flip
// `test.todo` → `test` when fixed.
test('cross-module: default-imported factory-produced closure', () => {
  const { exports } = jz(
    `import thing from './dep.js'; export let test = (x) => thing(x)`,
    { modules: { './dep.js': `
      let make = (a, b) => (x) => a(x) + b(x)
      let double = (x) => x * 2
      let square = (x) => x * x
      export default make(double, square)` } }
  )
  is(exports.test(3), 15)  // double(3) + square(3)
})

// Binary-encode-only crash: a default-exported function that memoizes state on its
// own function object (the taylor-window idiom `c._w = …; c._N = N`) combined — in
// the same module graph — with an export-only higher-order function (`generate(fn,
// N)` calling an unknown `fn`) dies in encode with "'__a3' is not in scope" (AST
// [";"]), while `--wat` emission of the identical graph succeeds. Either piece alone
// compiles; simplified variants of the memo idiom also compile, so the trigger is
// sensitive to taylor's exact shape — the taylor.js below is verbatim window-function
// source, minimally re-based onto a stub util. Flip `test.todo` → `test` when fixed.
// PARTIAL (2026-07-08): the titled ENCODE CRASH is FIXED — program-facts now records
// bare func-ref RHS in let/const decls (`let c = taylor`) as a VALUE use, so
// resolveClosureWidth sizes the uniform ABI to the fn's full arity and the boundary
// trampoline no longer forwards undeclared $__a{k} slots. Residual: the memo VALUE
// computes wrong cross-module only (returns 1, want 0.4849…; the same fn-attached
// memo idiom works single-module) — a distinct dyn-props-on-closure-receiver or
// default-export-self-name bug.
test('cross-module: function-attached memo state + export-only HOF encodes to binary', () => {
  const util = `
    export let PI = Math.PI
    export let PI2 = 2 * Math.PI
    export let cos = (x) => Math.cos(x)
    export let acosh = (x) => Math.acosh(x)
    export let pow = (x, y) => Math.pow(x, y)
    export let normalize = (w) => {
      let peak = 0
      for (let i = 0; i < w.length; i++) if (Math.abs(w[i]) > peak) peak = Math.abs(w[i])
      if (peak > 0) for (let i = 0; i < w.length; i++) w[i] /= peak
      return w
    }
    export let generate = (fn, N) => {
      let w = new Float64Array(N)
      for (let i = 0; i < N; i++) w[i] = fn(i, N)
      return w
    }`
  const taylor = `
    import { cos, acosh, pow, PI, PI2, normalize } from './util.js'
    export default function taylor (i, N, nbar, sll) {
      if (nbar == null) nbar = 4
      if (sll == null) sll = 30
      let c = taylor
      if (c._N !== N || c._nb !== nbar || c._s !== sll) {
        let A = acosh(pow(10, sll / 20)) / PI
        let s2 = nbar * nbar / (A * A + (nbar - 0.5) * (nbar - 0.5))
        let Fm = new Float64Array(nbar - 1)
        for (let m = 1; m < nbar; m++) {
          let num = 1, den = 1
          for (let n = 1; n < nbar; n++) {
            num *= 1 - m * m * s2 / (A * A + (n - 0.5) * (n - 0.5))
            if (n !== m) den *= 1 - m * m / (n * n)
          }
          Fm[m - 1] = (m % 2 ? 1 : -1) * num / (2 * den)
        }
        let w = new Float64Array(N)
        for (let n = 0; n < N; n++) {
          let v = 1
          for (let m = 1; m < nbar; m++) v += 2 * Fm[m - 1] * cos(PI2 * m * (n - (N - 1) / 2) / N)
          w[n] = v
        }
        c._w = normalize(w); c._N = N; c._nb = nbar; c._s = sll
      }
      return c._w[i]
    }`
  const { exports } = jz(
    `import taylor from './taylor.js'; export let test = () => taylor(1, 8)`,
    { modules: { './taylor.js': taylor, './util.js': util } }
  )
  ok(Math.abs(exports.test() - 0.48492204743452627) < 1e-6)  // reference: same source under node
})

// A top-level const in a NON-ENTRY bundled module initialized by a Math.* call reads
// back truncated to its integer part — Math.PI * 2 → 6, Math.sqrt(2) → 1, Math.cos(1)
// → 0 — both when imported by name and when read inside its own module's functions. A
// plain-arithmetic const in the same position (`1.1 * 2`) is exact, and the same
// Math.* const in the ENTRY module is exact. Compiles and runs clean — silently
// wrong. Flip `test.todo` → `test` when fixed.
test('cross-module: Math.*-initialized const in a dep module reads back exact', () => {
  const { exports } = jz(
    `import { TWO_PI, R2 } from './util.js'
     export let f = () => TWO_PI
     export let g = () => R2`,
    { modules: { './util.js': 'export const TWO_PI = Math.PI * 2\nexport const R2 = Math.sqrt(2)' } }
  )
  is(exports.f(), Math.PI * 2)
  is(exports.g(), Math.sqrt(2))
})

// A dependency module — non-entry, imported by another module — that both CALLS a
// private function internally AND re-exports it under an alias (`export { helper
// as poles }`) failed to compile: "'helper' is not in scope".
test('cross-module: dependency module calling AND aliased-re-exporting the same private helper', () => {
  const { exports } = jz(
    `import outer from './dep.js'; export let f = (n) => outer(n)`,
    { modules: { './dep.js': `
      export default function outer (n) { return helper(n) }
      function helper (n) {
        let arr = []
        for (let i = 0; i < n; i++) arr.push(i * 2)
        return arr
      }
      export { helper as poles }` } }
  )
  is(exports.f(3), [0, 2, 4])
})

// This already worked before the fix above (exportName === the only reference
// to `helper` is the export itself, so the missing walk-lookup key was never
// actually consulted) — pinned so the fix doesn't accidentally narrow the
// working case while widening the broken one.
test('cross-module: aliased re-export with no internal call to the aliased name', () => {
  const { exports } = jz(
    `import { poles } from './dep.js'; export let f = (n) => poles(n)`,
    { modules: { './dep.js': `
      function helper (n) { return n * 3 }
      export { helper as poles }` } }
  )
  is(exports.f(4), 12)
})

// Same bug, reached through `export default helper` instead of a named `as`
// alias — `export default X` is itself an aliased export (exportName
// 'default' vs localName `X`), the deferred resolution branch `exportLocal`
// now also covers. `helper` here is the CALLEE (not the caller) of an
// unexported sibling `caller`, re-exported so `caller` stays reachable.
test('cross-module: dependency module calling AND default-exporting the same private helper', () => {
  const { exports } = jz(
    `import { go } from './dep.js'; export let f = (n) => go(n)`,
    { modules: { './dep.js': `
      function caller (n) { return helper(n) }
      function helper (n) { return n * 2 }
      export default helper
      export let go = (n) => caller(n)` } }
  )
  is(exports.f(21), 42)
})

// The original repro's shape restated explicitly: the function that CALLS the
// aliased helper is itself the module's `export default` — pins that a
// default-exported caller (not just a default-exported callee, above) keeps
// resolving its internal call after the callee gets renamed under its alias.
test('cross-module: default-exported caller invoking an aliased-re-exported callee', () => {
  const { exports } = jz(
    `import outer from './dep.js'; export let f = (n) => outer(n)`,
    { modules: { './dep.js': `
      export default function outer (n) { return helper(n) * 10 }
      function helper (n) { return n + 1 }
      export { helper as poles }` } }
  )
  is(exports.f(4), 50)
})

// Deeper: the alias survives a SECOND module hop — a middle module imports the
// already-aliased name and re-exports it again under yet another alias, while
// ALSO calling the original module's caller (so both mangled names from the
// first hop's rename must still resolve correctly).
test('cross-module: aliased re-export survives a second module hop', () => {
  const { exports } = jz(
    `import { roots } from './mid.js'; export let f = (n) => roots(n)`,
    { modules: {
      './dep.js': `
        export default function outer (n) { return helper(n) }
        function helper (n) { return n * 2 }
        export { helper as poles }`,
      './mid.js': `
        import outer, { poles } from './dep.js'
        export let go = (n) => outer(n)
        export { poles as roots }`,
    } }
  )
  is(exports.f(5), 10)
})

test('module-level destructuring takes the module prefix like a plain declaration', () => {
  // Two modules destructuring the same names kept one shared global (and the
  // second declaration was reported as a compiler-internal name conflict).
  const { exports } = jz(`import { fa } from './a.js'; import { fb } from './b.js'
    const [Xw, Yw] = [7, 8]
    export let f = () => fa() * 100 + fb() * 10 + Xw + Yw`, {
    modules: {
      './a.js': 'const wp = [1, 2, 3]\nconst [Xw, Yw, Zw] = wp\nexport let fa = () => Xw + Yw + Zw',
      './b.js': 'const [Xw, Yw, Zw] = [4, 5, 6]\nexport let fb = () => Xw * Zw',
    },
  })
  is(exports.f(), 6 * 100 + 24 * 10 + 15)
})

test('a local export shadows the same name from export *', () => {
  const src = `import * as wf from './wf.js'
    export function cola (win, hop) { return wf.cola(win, hop) + win }
    export * from './wf.js'`
  const modules = { './wf.js': `export function cola (fn, N) { return fn * N }\nexport function gen (n) { return n * 2 }` }
  const { exports } = jz(src, { modules })
  is(exports.cola(2, 3), 8)
  is(exports.gen(4), 8)
  const first = jz(`export * from './wf.js'\nexport function cola (win, hop) { return 1 }`, { modules }).exports
  is(first.cola(2, 3), 1)
})

test('a function local may shadow an import; the module init is a statement', () => {
  // The imported module's `export default 7` init was emitted in value context,
  // leaving the assignment's value on the start function's stack.
  const mods = { './rgb.js': 'const rgb = { name: "rgb" }\nexport default rgb', './n.js': 'export default 7' }
  const a = jz(`import rgb from './rgb.js'\nexport let f = (h) => { let rgb = [0, 0, 0]; if (h > 0) { rgb[0] = 1; rgb[1] = h } else { rgb[2] = 2 } return rgb[0] + rgb[1] * 10 }`, { modules: mods }).exports
  is(a.f(3), 31)
  const b = jz(`import n from './n.js'\nexport let f = (h) => { let n = 5; return n + h }`, { modules: mods }).exports
  is(b.f(3), 8)
})

test('export * as ns from a module binds the namespace for importers', () => {
  const { exports } = jz(`import { allpass, lowpass } from './biquad.js'
    export let f = (x) => allpass.first(x) * 10 + allpass.second(x) + lowpass(x)`, { modules: {
    './biquad.js': `export { default as lowpass } from './lowpass.js'\nexport * as allpass from './allpass.js'`,
    './lowpass.js': `export default (x) => x + 1`,
    './allpass.js': `export function first (x) { return x * 2 }\nexport function second (x) { return x * 3 }`,
  } })
  is(exports.f(2), 49)
})

// A namespace holds its module's exports alone: a key it reads by value names no
// internal binding of the module, so the module's helpers stay helpers (a
// factory whose closure a loop calls splices into that loop).
test('imports: a namespace read by a computed key holds the exports alone', () => {
  const c = `function lcg (seed) { let s = seed >>> 0 || 1; return () => { s = (s * 1103515245 + 12345) & 0x7fffffff; return s / 0x3fffffff - 1 } }
function whiteN (n, seed) { let rand = lcg(seed); let d = new Float32Array(n); for (let i = 0; i < n; i++) d[i] = rand() * 0.9; return d }
export function white (n, seed) { return whiteN(n, seed) }
export function twice (n, seed) { return whiteN(n, seed).map(x => x * 2) }`
  const src = `import * as c from './c.js'
export let f = (k, n) => { const fn = c[k]; return typeof fn === 'function' ? fn(n, 3)[n - 1] : -1 }`
  const host = new Function(c.replace(/export /g, '') + '; return { white, twice }')()
  const want = (k, n) => typeof host[k] === 'function' ? host[k](n, 3)[n - 1] : -1
  for (const optimize of levels(0, 2)) {
    const { f } = jz(src, { modules: { './c.js': c }, optimize }).exports
    for (const [k, n] of [['white', 4], ['twice', 5], ['whiteN', 4], ['lcg', 2], ['white', 1]]) is(f(k, n), want(k, n), `c['${k}'] at ${optimize}`)
  }
  if (belowOpt(2)) return
  const text = compile(src, { modules: { './c.js': c }, optimize: 2, wat: true })
  ok(!/tramp_\S*(lcg|whiteN)\b/.test(text), 'no internal function is a namespace value')
  const indirect = text.split('\n  (func ').filter(b => /call_indirect/.test(b)).map(b => b.split(/\s/)[0])
  ok(indirect.every(n => n === '$f$exp' || n === '$__call_closure'), `the loop calls the generator directly: ${indirect}`)
})

// `export let idx, cur, parse = …` (subscript's parser state): a declarator with no
// value is an export like the others, by name and on the namespace.
test('imports: a declarator with no value is exported', () => {
  const modules = { './p.js': 'export let idx, cur = 5, bump = () => (idx = (idx ?? 0) + 1)' }
  is(jz(`import { idx, cur, bump } from './p.js'\nexport let f = () => { bump(); bump(); return idx * 10 + cur }`, { modules }).exports.f(), 25)
  const { g } = jz(`import * as p from './p.js'\nexport let g = (k) => { p.bump(); return typeof p[k] }`, { modules }).exports
  is([g('idx'), g('bump'), g('nope')], ['number', 'function', 'undefined'])
})

// A module's scope is the builtins plus its own declarations and imports; it
// never sees the importing module's bindings (ES module scopes do not nest).
test('bundling: an importer\'s alias does not leak into a module prepared beneath it', () => {
  const modules = {
    './core.js': 'export default (x) => x + 100',
    './a.js': 'import core from "./core.js"\nimport { g } from "./b.js"\nexport const f = () => core(1) + g()',
    './b.js': 'const core = (k) => k * 2\nexport const g = () => core(5)',
  }
  is(jz('import { f } from "./a.js"\nexport const main = () => f()', { modules }).exports.main(), 111)
  // The same collision through a named import, and a module-level value binding.
  const modules2 = {
    './util.js': 'export const scale = (x) => x * 1000\nexport const K = 7',
    './a.js': 'import { scale, K } from "./util.js"\nimport { g } from "./b.js"\nexport const f = () => scale(1) + K + g()',
    './b.js': 'const scale = (k) => k * 2\nconst K = 3\nexport const g = () => scale(5) + K',
  }
  is(jz('import { f } from "./a.js"\nexport const main = () => f()', { modules: modules2 }).exports.main(), 1000 + 7 + 10 + 3)
  // A namespace alias is the module's own too: `u` names a different module in each.
  const modules3 = {
    './x.js': 'export const v = 1',
    './y.js': 'export const v = 1000',
    './a.js': 'import * as u from "./x.js"\nimport { g } from "./b.js"\nexport const f = () => u.v + g()',
    './b.js': 'import * as u from "./y.js"\nexport const g = () => u.v',
  }
  is(jz('import { f } from "./a.js"\nexport const main = () => f()', { modules: modules3 }).exports.main(), 1001)
})

// A bundled module's source positions follow the program's (prepareModule
// shifts its AST's `loc`s), so an error at a node of that module names the
// module and quotes its own line (ctx.js locate), not the entry's.
test('imports: an error in a bundled module names the module and its line', () => {
  const main = `import { f } from './e.js'\nexport let r = () => f({ k: 1 })`
  const modules = { './e.js': `const k = 1\nexport const f = (o) => {\n  with (o) { return k }\n}\n` }
  let msg = null
  try { jz(main, { modules }) } catch (e) { msg = e.message }
  // (`with` is refused)
  ok(msg != null && /at \.\/e\.js:3:3\n\s+with \(o\)/.test(msg), `names the module: ${JSON.stringify(msg?.slice(0, 160))}`)
  try { jz(`export let r = () => {\n  with (r) { return k }\n}`) } catch (e) { msg = e.message }
  ok(/at line 2:\d+\n/.test(msg), `the program's own error keeps its plain line: ${JSON.stringify(msg?.slice(0, 160))}`)
})


test('namespace computed reads respect lexical bindings and evaluate keys once', async () => {
  const dep = 'export let a=1; export const b=2; export const c=3; export const set=v=>a=v; const n0=11,nfalse=12,nundef=13; export {n0 as "0",nfalse as false,nundef as undefined}'
  const source = `
    import * as ns from './dep.js'
    import * as empty from './empty.js'
    const read = (ns, key) => ns[key]
    export const shadow = () => {
      let out = read({b:13}, 'b')
      { const ns={b:17}; out += ns['b'] }
      return out + ns.b
    }
    export const once = flag => {
      let calls=0
      const key=()=>{calls++; return flag ? 'c' : 'missing'}
      const value=ns[key()]
      return [value,calls]
    }
    export const coercion = flag => {
      let calls=0
      const key={toString(){calls+=10;return flag?'missing':'b'},valueOf(){calls+=100;return 'a'}}
      const value=ns[key]
      return [value,calls]
    }
    export const noExports = () => {
      let calls=0
      const key={toString(){calls++;return 'a'}}
      const value=empty[key]
      return [value,calls]
    }
    export const throwsKey = () => {
      let calls=0
      try { const value=empty[{toString(){calls++;throw new TypeError('key')}}]; return [value,calls] }
      catch(e) { return [e.name,calls] }
    }
    const readKey = key => ns[key]
    export const primitives = () => [readKey(0),readKey(false),readKey(undefined),readKey(0n)]
    export const live = () => ns[(ns.set(9),'a')]
    export const symbols = () => [ns[Symbol('a')]===undefined,ns[{toString(){return Symbol('b')}}]===undefined]
    export const shadowString = () => { const String=()=> 'b', __property_key=()=> 'a'; return [ns[{toString(){return 'b'}}],ns[String('a')]] }
    export const literalMiss = () => ns['missing']===undefined && ns.missing===undefined
  `
  const uri = text => 'data:text/javascript,' + encodeURIComponent(text)
  const reference = await import(uri(source.replaceAll('./dep.js', uri(dep)).replaceAll('./empty.js', uri('export {}'))))
  const modules = {'./dep.js': dep, './empty.js': 'export {}'}
  for (const optimize of levels(0,1,2,3,'size')) {
    const actual = jz(source,{modules,optimize}).exports
    for (const name of ['shadow','once','coercion','noExports','throwsKey','primitives','live','symbols','shadowString','literalMiss'])
      for (const flag of [0,1,0]) is(actual[name](flag),reference[name](flag), `${name}(${flag}), O${optimize}`)
  }
})

test('quoted and keyword module names survive imports and re-exports', () => {
  const modules = {
    './dep.js': 'const f=x=>x+11; export {f as "", f as "π space", f as false}',
    './via.js': 'export {"" as blank, "π space" as " spaced ", false as flag} from "./dep.js"; export * as "namespace" from "./dep.js"',
  }
  const source = `import {blank, " spaced " as spaced, flag, "namespace" as ns} from './via.js'
    const key=()=>''
    export const f=()=>blank(1)+spaced(2)+flag(3)+ns[''](4)+ns[key()](5)`
  for (const optimize of levels(0,1,2,3,'size')) {
    const {f} = jz(source,{modules,optimize}).exports
    is(f(),70,`quoted names, O${optimize}`)
    is(f(),70,`repeated call, O${optimize}`)
  }
  throws(() => compile('const n=1; export {n as 1}'), /unexpected '1': a name expected/)
})

// A module's names are prefixed by its specifier with every character but a letter or a
// digit written `_`: two specifiers that spell one prefix shared it, so one module's `v`
// was the other's (the first answered for both), and a module-level `n` in each was "a
// compiler internal" (prepare/handlers.js prepareModule).
test('imports: two specifiers that spell one prefix are two modules', () => {
  const main = (a, b) => `import { v as p } from '${a}'; import { v as q } from '${b}'; export let f = () => p() * 10 + q()`
  for (const [a, b] of [['./a-b', './a_b'], ['./a/b.js', './a_b.js'], ['./a.b', './a-b'], ['./m0_x', './m0-x']]) {
    for (const optimize of levels(0, 2)) {
      is(jz(main(a, b), { optimize, modules: { [a]: 'export const v = () => 1', [b]: 'export const v = () => 2' } }).exports.f(), 12, `${a} and ${b}, O${optimize}`)
      is(jz(main(a, b), { optimize, modules: { [a]: 'let n = 1; export const v = () => n', [b]: 'let n = 2; export const v = () => n' } }).exports.f(), 12, `${a} and ${b} with a binding each, O${optimize}`)
    }
  }
})

// A function is called with the arguments of the call (ECMA-262 13.3.6.2 EvaluateCall,
// 10.2.1 [[Call]]), whichever way its value reached the callee position. A reference a
// bundled module's own statements hold as a value (an element, an argument, a stored
// property, a function's own property read by a computed key) was a root and nothing more:
// its parameters were narrowed to what the calls by name pass, an integer for `g(1)`, and
// a call through the value was truncated to it, or answered with the constant every call
// by name passes (program-facts/walk-facts.js initCallSites). The oracle is the same
// statements in one module, which Node runs.
test('imports: a function a module holds as a value is called with the call\'s own arguments', () => {
  const show = (v) => JSON.stringify(v)
  const cases = [
    ['an element', 'list, direct', `const g = (a) => a + 1\nexport const list = [g]\nexport const direct = () => g(1) + g(2)`,
      `export const f = (i) => [direct(), list[i](0.25)]`, 0],
    ['an argument', 'handlers, direct', `const u = (a) => a * 10\nexport const handlers = {}\nconst reg = (fn) => { handlers.r = fn }\nreg(u)\nexport const direct = () => u(1) + u(2)`,
      `export const f = () => [direct(), handlers.r(0.25)]`],
    ['a stored property', 'handlers, direct', `const h = (a) => a - 1\nexport const handlers = {}\nhandlers.h = h\nexport const direct = () => h(4) + h(5)`,
      `export const f = (k) => [direct(), handlers[k](0.25)]`, 'h'],
    ['a literal\'s entry', 'tbl, direct', `const g = (a) => a * 2\nexport const tbl = { g }\nexport const direct = () => g(2) + g(3)`,
      `export const f = (k) => [direct(), tbl[k](0.25)]`, 'g'],
    ['a function\'s property read by a key', 'N', `export function N(x) { return x }\nN.inc = (a) => a + 1\nN.dbl = (a) => a * 2`,
      `export const f = (k) => { const m = N[k]; return [N.inc(1), N.dbl(2), m(0.25), N[k](0.75), [0.5].map(N[k])[0]] }`, 'dbl'],
    ['a function\'s property read by a constant key', 'N', `export function N(x) { return x }\nN.inc = (a) => a + 1\nN.dbl = (a) => a * 2`,
      `export const f = () => { const k = 'dbl', m = N[k], n = N.inc; return [N.inc(1), N.dbl(2), m(0.25), n(0.5)] }`],
    ['an arrow\'s property through a second name', 'M', `export const M = (x) => x\nM.half = (a) => a / 2`,
      `export const f = (k) => { const o = M, m = M[k]; return [M.half(8), o[k](0.25), m(0.5)] }`, 'half'],
    ['registered by one module, run by another', 'call, direct', `import { register, run } from './r.js'\nconst inc = (a) => a + 1\nregister('inc', inc)\nexport const direct = () => inc(1) + inc(2)\nexport const call = (k, x) => run(k, x)`,
      `export const f = (k) => [direct(), call(k, 0.5)]`, 'inc'],
  ]
  const r = `export const handlers = {}\nexport const register = (name, fn) => { handlers[name] = fn }\nexport const run = (name, x) => handlers[name](x)`
  const plain = (src) => src.replace(/^import .*\n/gm, '').replace(/^export (?=const|function)/gm, '')
  for (const [name, names, m, body, ...args] of cases) {
    const one = `${m.includes('./r.js') ? plain(r) + '\n' : ''}${plain(m)}\n${body}`
    for (const optimize of levels(0, 1, 2, 3, 'speed', 'size'))
      is(show(jz(`import { ${names} } from './m.js'\n${body}`, { optimize, modules: { './m.js': m, './r.js': r } }).exports.f(...args)), show(oracle(one).f(...args)), `${name} O${optimize}`)
  }
})

// The program as Node evaluates it, each module a data: URL spliced in for its specifier
// (a quote of its text would close the specifier's string).
const nodeModule = (src, modules) => import('data:text/javascript,' + encodeURIComponent(Object.keys(modules).reduce((text, spec) =>
  text.replaceAll(spec, 'data:text/javascript,' + encodeURIComponent(modules[spec]).replaceAll("'", '%27')), src)))

// A builtin's name is seeded with the module that serves it (`parseFloat` → number,
// `Math` → math): a bundled module's binding spelled as that module is the module's own
// while its statements are prepared (its names are mangled only after), and an import
// of that spelling is the import.
test('imports: a binding named as the module serving a builtin is the binding, in a bundled module too', async () => {
  const dep = `let number = 5
const math = (x) => -x
const web = { a: 2 }
export const g = (s, x) => [parseFloat(s), parseInt(s), isNaN(s), isFinite(s), number, Math.sqrt(x), Math.max(...[x, 3]), Math.PI, math(x), web.a].join('|')
export { number, math, web }`
  const src = `import { g, number, math, web } from './dep.js'
export const f = (s, x) => [g(s, x), parseFloat(s), parseInt(s), number, Math.sqrt(x), Math.max(x, 2), math(x), web.a].join('|')`
  const reference = await nodeModule(src, { './dep.js': dep })
  for (const optimize of levels(0, 1, 2, 3, 'speed', 'size')) {
    const { f } = jz(src, { optimize, modules: { './dep.js': dep } }).exports
    for (const [s, x] of [['12.5px', 16], ['x', 2.25]]) is(f(s, x), reference.f(s, x), `f(${s}, ${x}), O${optimize}`)
  }
})

// A module's key is `@math` (src/ctx.js modKey), a spelling no binding has: in a bundled
// module an alias of Math beside a function `math` is Math, an object named as a module
// destructures as the object, and so does its import.
test('imports: an alias of Math beside a function math is Math, in a bundled module too', async () => {
  const dep = `const number = { sqrt: 5 }
const { sqrt } = number
const M = Math
function math(x) { return -x * x }
export const g = (x) => [sqrt, number.sqrt, M.sqrt(x), M.PI, math(x)].join('|')
export { number }`
  const src = `import { g, number } from './dep.js'
const { sqrt } = number
const J = JSON
export const f = (x) => [g(x), sqrt, J.stringify([x])].join('|')`
  const reference = await nodeModule(src, { './dep.js': dep })
  for (const optimize of levels(0, 1, 2, 3, 'speed', 'size')) {
    const { f } = jz(src, { optimize, modules: { './dep.js': dep } }).exports
    is(f(16), reference.f(16), `O${optimize}`)
  }
})

// A module's scope is its own over the builtins (ES module scopes do not nest). Without
// jzify an import statement brings its module in as it comes, so the module imported
// second was prepared under the entry's import of `parseInt` and called it.
test('imports: a module does not see its importer\'s imports', async () => {
  const { compileInternal } = await import('../src/compiler.js')
  const modules = { './a.js': 'export const parseInt = (s) => -1', './b.js': 'export const g = (s) => parseInt(s)' }
  const src = `import { parseInt } from './a.js'\nimport { g } from './b.js'\nexport const f = (s) => [g(s), parseInt(s)].join('|')`
  const reference = await nodeModule(src, modules)
  for (const optimize of levels(0, 1, 2, 3, 'speed', 'size'))
    is(instantiate(compileInternal(src, { optimize, modules })).exports.f('17'), reference.f('17'), `O${optimize}`)
})

// A local is spelled by the number of its function, and each fact kept by that name (its layout, whether a source of it
// is unseen) is that function's alone. The modules a program imports are prepared ahead of it; the program's own numbers
// began anew, so its third function gave its locals' facts to the imported third's. The oracle is the two texts in one.
// (Every pair of such locals: test/module-locals-population.js.)
test('imports: a local of an imported function is not the program\'s local of one name', () => {
  for (const [label, made, used] of [
    ['a dictionary beside a record', "export const g = (x) => { const o = {}; o['k' + x] = 5; return Object.keys(o).length }",
      'const h = (x) => { const o = { a: x, b: 2 }; o.a += 1; return o.a * 10 + o.b }'],
    ['nothing at first beside a record', 'export const g = (x) => { let o; if (x > 0) o = { a: x }; return o ? o.a : 0 }',
      'const h = (x) => { const o = { b: x, c: 3, a: 7 }; o.b += 2; return o.b * 100 + o.c + o.a }'],
    ['a class beside a class', 'class A { constructor(v) { this.v = v } go() { return this.v * 3 } }\nexport const g = (x) => new A(x).go()',
      'class B { constructor(v) { this.v = v } go() { return this.v * 5 } }\nconst h = (x) => new B(x).go()'],
    ['an instance beside an instance', 'class P { constructor(v) { this.v = v } go() { return this.v * 3 } }\nexport const g = (x) => { const o = new P(x); return o.go() + o.v }',
      'class P { constructor(v) { this.v = v } go() { return this.v * 5 } }\nconst h = (x) => { const o = new P(x); return o.go() + o.v }'],
  ]) {
    const program = `${used}\nexport const f = (x) => g(x) + ' ' + h(x)`
    const want = new Function(`"use strict"; const g = (() => { ${made.replace('export ', '')}; return g })(); ${program.replace('export ', '')}; return f`)()(4)
    for (const optimize of levels(0, 1, 2, 3, 'speed', 'size'))
      is(jz(`import { g } from './a.js'\n${program}`, { optimize, modules: { './a.js': made } }).exports.f(4), want, `${label} at ${optimize}`)
  }
})
// jz's own modules are brought in where a construct they serve stands, in the middle of a function too: the function's
// names were read in the module's text (`pool` and `record` beside a list's pattern, `read` and `next` beside `new RegExp`
// of a text), and the program refused.
test('imports: a local is not a name of the module jz brings in beside it', () => {
  for (const [spec, use, given] of [
    ['jz:iter', 'const [a, b] = xs, r = a + b', '[1, 2]'], ['jz:iter', "const r = Object.groupBy(xs, (x) => x > 1 ? 'a' : 'b').a.length", 'h()'], ['jz:regexp', "const r = new RegExp('^' + xs[0] + '$').test('1')", '[1, 2]'],
  ]) {
    // (by turns a number, a text, a function)
    const names = [...blockDeclNames(parse(STD_SOURCES[spec]))].filter(name => !name.startsWith('__')), value = (i) => [i, `'t${i}'`, `() => ${i}`][i % 3]
    const src = `function* h() { yield 1; yield 2 }
      const g = (xs) => { const ${names.map((name, i) => `${name} = ${value(i)}`).join(', ')}; ${use}; return [r, ${names.map((name, i) => i % 3 === 2 ? `${name}()` : name).join(', ')}].join() }
      export const f = () => g(${given})`
    const want = oracle(src).f()
    for (const optimize of levels(0, 2)) is(jz(src, { optimize }).exports.f(), want, `${names.length} locals beside ${use}, O${optimize}`)
  }
})
// A loop's head writes the variable it names, the module's too: `for (X in o)` made one of its own in every function of an
// imported module, and in the program's where it stood above the declaration.
test("imports: a loop's head that names the module's variable writes it", () => {
  const places = {
    'a function above': (declared, head) => `export function g(o) { ${head}; return X }\n${declared}`, 'a function below': (declared, head) => `${declared}\nexport function g(o) { ${head}; return X }`,
    "a function's function": (declared, head) => `export const g = (o) => { const w = () => { ${head} }; w(); return X }\n${declared}`, 'the level': (declared, head) => `const o = { q: 1 }\n${declared}\n${head}\nexport const g = () => X`,
  }
  for (const declared of ["let X = 'none'", 'let X', 'var X', "export let X = 'none'"]) for (const [place, text] of Object.entries(places)) for (const head of ['for (X in o) ;', 'for (X of Object.keys(o)) ;']) {
    const made = `${text(declared, head)}\nexport const h = () => X`, use = `export const f = () => [g({ a: 1, b: 2 }), h()].join()`
    const whole = `${made.replace(/^export /gm, '')}\n${use}`, want = oracle(whole).f()
    for (const optimize of levels(0, 2)) {
      is(jz(whole, { optimize }).exports.f(), want, `${head} in ${place}, ${declared}, O${optimize}`)
      is(jz(`import { g, h } from './a.js'\n${use}`, { optimize, modules: { './a.js': made } }).exports.f(), want, `${head} in ${place} of an imported module, ${declared}, O${optimize}`)
    }
  }
})
test('imports: a class without a constructor over a base of another module answers with its own members', () => {
  const base = 'class A { constructor() { this.k = 1; this.init() } init() { this.k = 10 } get v() { return 1 } }'
  const use = (name) => `class C extends ${name} { init() { this.k = 20 } get v() { return 2 } }\nexport const f = () => { const o = new C(); return [o.k, o.v].join() }`
  const want = oracle(`${base}\n${use('A')}`).f(), modules = { './a.js': `export ${base}`, './d.js': `export default ${base}`, './r.js': "export { A as Q } from './a.js'" }
  for (const [line, name] of [["import { A } from './a.js'", 'A'], ["import { A as Q } from './a.js'", 'Q'], ["import Q from './d.js'", 'Q'], ["import { Q } from './r.js'", 'Q']])
    for (const optimize of levels(0, 1, 2, 3, 'speed', 'size')) is(jz(`${line}\n${use(name)}`, { optimize, modules }).exports.f(), want, `${line} at ${optimize}`)
})
