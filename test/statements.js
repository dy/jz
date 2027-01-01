import test from 'tst'
import { is, ok, throws, almost } from 'tst/assert.js'
import { onWasi, onKernel, levels } from './_matrix.js'
import math from '../module/math.js'
import { scalarCase } from './_scalar-core-cases.js'
import { agreeScript, cases, run, oracle, jz, compile, wat } from './util.js'


function runScalarCase(id, opts) {
  const entry = scalarCase(id)
  const exports = run(entry.source, opts)
  for (const [name, args, expected] of entry.calls) is(exports[name](...args), expected)
}

function hasSection(wasm, code) {
  const bytes = wasm instanceof Uint8Array ? wasm : new Uint8Array(wasm)
  let i = 8
  const readU32 = () => {
    let value = 0, shift = 0
    while (i < bytes.length) {
      const b = bytes[i++]
      value |= (b & 0x7f) << shift
      if ((b & 0x80) === 0) return value
      shift += 7
    }
    return value
  }
  while (i < bytes.length) {
    const id = bytes[i++]
    const size = readU32()
    if (id === code) return true
    i += size
  }
  return false
}

test('block: let + return', () => runScalarCase('block-let-return'))

test('block: multiple lets / const in body', () => {
  cases([
    ['multiple lets', '(x) => { let a = x + 1; let b = a * 2; return b }', 8, 3],
    ['const in body', '(x) => { const y = x * x; return y + 1 }', 17, 4],
  ])
})

// Assignment operators

test('assignment: =', () => runScalarCase('assignment-set'))

test('assignment: +=', () => {
  is(run('export let f = (x) => { let y = 10; y += x; return y }').f(5), 15)
})

test('assignment: -=', () => runScalarCase('assignment-sub'))

test('assignment: *=', () => runScalarCase('assignment-mul'))

test('assignment: /=', () => runScalarCase('assignment-div'))

test('assignment: >>=', () => runScalarCase('assignment-shr'))

test('assignment: <<=', () => runScalarCase('assignment-shl'))

test('assignment: &= / |= / ^=', () => {
  cases([
    ['&=', '() => { let a = 255; a &= 0x0F; return a }', 15],
    ['|=', '() => { let a = 0; a |= 5; return a }', 5],
    ['^=', '() => { let a = 0xFF; a ^= 0x0F; return a }', 240],
  ])
})

test('assignment: >>>=', () => runScalarCase('assignment-ushr'))

test('assignment: ||= / &&= / ??=', () => {
  cases([
    ['||= on falsy', '() => { let a = 0; a ||= 42; return a }', 42],
    ['||= on truthy', '() => { let a = 5; a ||= 42; return a }', 5],
    ['||= keeps truthy strings', `() => { let a = '\\n'; a ||= ''; return (a + '(').length }`, 2],
    ['&&= on truthy', '() => { let a = 5; a &&= 42; return a }', 42],
    ['&&= updates truthy strings', `() => { let a = 'x'; a &&= 'ok'; return a.length }`, 2],
    ['&&= on falsy', '() => { let a = 0; a &&= 42; return a }', 0],
    ['??= on uninitialized local', '() => { let a; a ??= 42; return a }', 42],
    ['??= on null', '() => { let a = null; a ??= 42; return a }', 42],
    ['??= leaves 0 alone (not nullish)', '() => { let a = 0; a ??= 42; return a }', 0],
    ['??= leaves defined value alone', '() => { let a = 5; a ??= 42; return a }', 5],
  ])
})

// Comma operator

test('comma: returns last value', () => runScalarCase('comma-last'))

test('comma: side effects', () => runScalarCase('comma-effects'))

test('comma: parenthesized comma-expression is a single argument', () => {
  runScalarCase('comma-grouped-call')
  runScalarCase('comma-grouped-nested-call')
  runScalarCase('comma-grouped-second-arg')
})

// BigInt

test('bigint: literal + Number()', () => {
  is(run('export let f = () => Number(7n)').f(), 7)
})

test('bigint: arithmetic', () => {
  is(run('export let f = () => Number(3n + 4n)').f(), 7)
  is(run('export let f = () => Number(10n - 3n)').f(), 7)
  is(run('export let f = () => Number(6n * 7n)').f(), 42)
  is(run('export let f = () => Number(42n / 6n)').f(), 7)
  is(run('export let f = () => Number(17n % 10n)').f(), 7)
})

test('bigint: BigInt64Array reads remain BigInt-typed', () => {
  is(jz(`export let f = () => {
    const buf = new ArrayBuffer(8)
    const arr = new BigInt64Array(buf)
    arr[0] = BigInt('0x7fffffffffffffff')
    return arr[0] === BigInt('0x7fffffffffffffff')
  }`).exports.f(), true)
})

test('bigint: bitwise', () => {
  is(run('export let f = () => Number(255n & 0x7Fn)').f(), 127)
  is(run('export let f = () => Number(0n | 5n)').f(), 5)
  is(run('export let f = () => Number(256n >> 4n)').f(), 16)
  is(run('export let f = () => Number(1n << 7n)').f(), 128)
})

test('bigint: hex literal / negative literal / asIntN / asUintN', () => {
  cases([
    ['hex literal', '() => Number(0xFFn)', 255],
    ['negative literal', '() => Number(-1n)', -1],
    ['BigInt.asIntN', '() => Number(BigInt.asIntN(32, 0xFFFFFFFFn))', -1],
    ['BigInt.asUintN', '() => Number(BigInt.asUintN(32, -1n))', 4294967295],
  ])
})

test('bigint: typeof recognizes BigInt values', () => {
  is(jz('export let f = () => typeof BigInt("1") === "bigint"').exports.f(), true)
})

test('bigint: same-kind ternary preserves BigInt type', () => {
  is(jz('export let f = (x) => Number(x ? BigInt("1") : BigInt("2"))').exports.f(1), 1)
})

test('bigint: typeof guard works through internal function parameter', () => {
  is(jz('const isBig = n => typeof n === "bigint"; export let f = () => isBig(BigInt("1"))').exports.f(), true)
})

test('bigint: compares full unsigned 64-bit bounds', () => {
  // The 0x…n operands are >= 2^52 — audit P0-2 fixed this row: bigint LITERALS are the
  // tagged `['bigint', decimalStr]` node (parse.js), so bigintUnsignedBound (emit.js) reads
  // the magnitude straight off the decimal STRING, unconditionally, on every leg.
  is(jz('export let f = () => 0x7fffffffffffffffn > 0xffffffffffffffffn').exports.f(), false)
  is(jz('export let f = () => 0xffffffffffffffffn > 0x7fffffffffffffffn').exports.f(), true)
  is(jz('export let f = () => -1n < 0n').exports.f(), true)
})

test('Number(): identity', () => {
  is(run('export let f = (x) => Number(x)').f(42), 42)
})

test('Error(): throw', () => {
  throws(() => run('export let f = () => { throw Error("test") }').f())
})

test('Error(): throw surfaces readable message', () => {
  let error
  try {
    jz('export let f = () => { throw Error("test") }').exports.f()
  } catch (caught) {
    error = caught
  }
  ok(error instanceof Error)
  is(error.message, 'test')
})

test('Error(): module-scope throw declares runtime error globals', () => {
  const wat = compile('if (1) throw Error("test"); export let f = () => 1', { wat: true })
  ok(wat.includes('(global $__jz_last_err_bits'), 'last error global should be declared')
  ok(wat.includes('(export "__jz_last_err_bits"'), 'last error global should be exported')
  const wasm = compile('if (1) throw Error("test"); export let f = () => 1')
  ok(wasm instanceof Uint8Array)
})

test('try/catch: catches thrown value / no throw takes normal path', () => {
  cases([
    ['catches thrown value', '(x) => { try { if (x < 0) throw -1; return x * 2 } catch (e) { return e + 100 } }', 99, -1],
    ['no throw takes normal path', '(x) => { try { if (x < 0) throw -1; return x * 2 } catch (e) { return e + 100 } }', 10, 5],
  ])
})

test('try/catch: non-throwing body emits portable wasm', () => {
  const wasm = compile('export let f = () => { try { return 1 } catch (e) { return 2 } }', { host: 'wasi' })
  is(hasSection(wasm, 13), false)
  is(new WebAssembly.Instance(new WebAssembly.Module(wasm)).exports.f(), 1)
})

test('try/catch: thrown string / nested', () => {
  cases([
    ['thrown string', '() => { try { throw "err" } catch (e) { return e.length } }', 3],
    ['nested', '(x) => { try { try { if (x < 0) throw -1; return x } catch (e) { throw e + 10 } } catch (e2) { return e2 + 100 } }', 109, -1],
  ])
})

test('try/finally: normal completion runs cleanup', () => {
  is(run('export let f = () => { let x = 1; try { x += 2 } finally { x *= 10 }; return x }').f(), 30)
})

test('try/finally: non-throwing body emits portable wasm', () => {
  const wasm = compile('export let f = () => { let x = 1; try { x += 2 } finally { x *= 10 }; return x }', { host: 'wasi' })
  is(hasSection(wasm, 13), false)
  is(new WebAssembly.Instance(new WebAssembly.Module(wasm)).exports.f(), 30)
})

test('try/finally: return/throw override behavior', () => {
  cases([
    ['throw runs cleanup before catch', '() => { let x = 0; try { try { throw 2 } finally { x += 10 } } catch (e) { return x + e } }', 12],
    ['return preserves returned value and runs cleanup', '() => { let x = 1; try { return x } finally { x = 9 } }', 1],
    ['finally return overrides return', '() => { try { return 1 } finally { return 2 } }', 2],
    ['finally throw overrides return', '() => { try { try { return 1 } finally { throw 2 } } catch (e) { return e } }', 2],
  ])
})

test('try/catch/finally: cleanup on throw vs normal completion', () => {
  cases([
    ['cleanup runs after handled throw', '() => { let x = 0; try { throw 2 } catch (e) { x = e } finally { x += 10 }; return x }', 12],
    ['cleanup runs on normal completion', '() => { let x = 0; try { x = 5 } catch (e) { x = -1 } finally { x += 10 }; return x }', 15],
  ])
})

test('try/finally: nested cleanup, break, continue', () => {
  cases([
    ['nested finally runs inner to outer', '() => { let x = 0; try { try { x += 1 } finally { x += 10 } } finally { x += 100 }; return x }', 111],
    ['nested finally on throw runs all cleanups', '() => { let x = 0; try { try { throw 1 } finally { x += 10 } } catch (e) { x += e } finally { x += 100 }; return x }', 111],
    ['break in finally', '() => { let s = 0; for (let i = 0; i < 5; i++) { try { s += i } finally { if (i === 2) break } }; return s }', 3],
    ['continue in finally', '() => { let s = 0; for (let i = 0; i < 5; i++) { try { if (i === 2) continue; s += i } finally { s += 10 } }; return s }', 58],
  ])
})

// Finally scoping: a branch runs ONLY the finalizers of trys it actually exits.
// Loop fully inside the try → continue/break stay inside → finally must NOT run
// (the miscompile ran it per-branch: prepareModule's moduleStack drained to -1
// in-kernel and every later func compiled unexported — the hollow-module bug).
test('try/finally: continue in loop inside try does not run finally', () => {
  is(run('let n = 0; export let f = () => { n = 0; try { for (let i = 0; i < 5; i++) { if (i % 2) continue } } finally { n += 1 }; return n }').f(), 1)
})

test('try/finally: break in loop inside try does not run finally', () => {
  is(run('let n = 0; export let f = () => { n = 0; try { for (let i = 0; i < 5; i++) { if (i === 2) break } } finally { n += 1 }; return n }').f(), 1)
})

test('try/finally: labeled continue through try runs its finally each exit', () => {
  is(run('export let f = () => { let n = 0; outer: for (let i = 0; i < 3; i++) { try { for (let j = 0; j < 3; j++) { if (j === 1) continue outer } } finally { n += 1 } }; return n }').f(), 3)
})

test('try/finally: throwable try with inner loop branches runs finally once', () => {
  is(run('let n = 0; export let f = (x) => { n = 0; try { for (let i = 0; i < 5; i++) { if (i % 2) continue; if (i > 90) break } if (x < 0) throw 0; return n } finally { n += 1 } }; export let g = () => { f(1); return n }').g(), 1)
})

test('try/finally: finally with side effects on local', () => {
  is(run('export let f = (x) => { let r = 0; try { r = x * 2 } finally { r += 1 }; return r }').f(5), 11)
})

test('try/catch/finally: catch rethrow triggers finally', () => {
  is(run('export let f = () => { let x = 0; try { try { throw 1 } catch (e) { throw e + 10 } finally { x += 100 } } catch (e2) { return x + e2 } }').f(), 111)
})

test('try/finally: multiple returns — last finally wins', () => {
  is(run('export let f = () => { try { try { return 1 } finally { return 2 } } finally { return 3 } }').f(), 3)
})

test('try/catch/finally: error in catch still triggers finally', () => {
  let err
  try { run('export let f = () => { try { throw 1 } catch (e) { throw e + 10 } finally {} }').f() } catch (e) { err = e }
  ok(err != null, 'catch re-throw should propagate through finally')
})

// Timers

test('setTimeout: callback fires', async () => {
  const result = jz(`
    export let start = () => {
      setTimeout(() => console.log('timer-fired'), 10)
      return 1
    }
  `)
  is(result.exports.start(), 1)
  await new Promise(r => setTimeout(r, 50))
})

test('setTimeout: returns timer ID', () => {
  const result = jz(`
    export let start = () => {
      let id = setTimeout(() => {}, 10)
      return id
    }
  `)
  const id = result.exports.start()
  ok(typeof id === 'number' && id > 0)
})

test('clearTimeout: prevents callback', async () => {
  const result = jz(`
    export let fired = 0
    export let start = () => {
      let id = setTimeout(() => { fired = 1 }, 10)
      clearTimeout(id)
      return 1
    }
  `)
  is(result.exports.start(), 1)
  await new Promise(r => setTimeout(r, 50))
  is(result.exports.fired, 0)
})

test('setInterval: returns timer ID', () => {
  const result = jz(`
    export let start = () => {
      let id = setInterval(() => {}, 10)
      clearInterval(id)
      return id
    }
  `)
  const id = result.exports.start()
  ok(typeof id === 'number' && id > 0)
})

// How many ticks run before the clear depends on when the host runs its
// timers (a loaded machine runs them late): what clearInterval promises is
// that none runs after it.
test('clearInterval: stops interval', async () => {
  const result = jz(`
    export let count = 0
    let id = 0
    export let stop = () => clearInterval(id)
    export let start = () => {
      id = setInterval(() => {
        count = count + 1
        if (count === 3) clearInterval(id)
      }, 10)
      return 1
    }
  `)
  try {
    is(result.exports.start(), 1)
    const deadline = Date.now() + 5000
    while (result.exports.count < 3 && Date.now() < deadline)
      await new Promise(r => setTimeout(r, 10))
    is(result.exports.count, 3)
    await new Promise(r => setTimeout(r, 50))
    is(result.exports.count, 3, 'no callbacks after clearInterval')
  } finally { result.exports.stop() }
})

test('timer callback captures outer scope', async () => {
  const result = jz(`
    export let result = 0
    export let start = () => {
      let x = 41
      setTimeout(() => { result = x + 1 }, 10)
      return 1
    }
  `)
  is(result.exports.start(), 1)
  await new Promise(r => setTimeout(r, 50))
  is(result.exports.result, 42)
})

test('multiple simultaneous timers', async () => {
  const result = jz(`
    export let a = 0, b = 0
    export let start = () => {
      setTimeout(() => { a = 1 }, 10)
      setTimeout(() => { b = 2 }, 20)
      return 1
    }
  `)
  is(result.exports.start(), 1)
  await new Promise(r => setTimeout(r, 50))
  is(result.exports.a, 1)
  is(result.exports.b, 2)
})

// host: 'js' setTimeout/setInterval lower to env imports + the __call_closure
// trampoline, the host's call of any closure it holds (no in-wasm queue). Lock
// the surface in.
test('host:js timers: env.setTimeout/clearTimeout imports, __call_closure export', () => {
  if (onWasi()) return  // wasi: host timer imports
  const wasm = compile(`
    setTimeout(() => {}, 10)
    setInterval(() => {}, 5)
    clearTimeout(1)
    clearInterval(1)
    export let f = () => 1
  `)
  const mod = new WebAssembly.Module(wasm)
  const imports = WebAssembly.Module.imports(mod).map(i => i.module + '.' + i.name).sort()
  const exports = WebAssembly.Module.exports(mod).map(e => e.name)
  ok(imports.includes('env.setTimeout'), `expected env.setTimeout: ${imports}`)
  ok(imports.includes('env.clearTimeout'), `expected env.clearTimeout: ${imports}`)
  ok(!imports.some(i => i.includes('clock_time_get')), `should not import clock_time_get: ${imports}`)
  ok(exports.includes('__jz_call_closure'), `expected __call_closure export: ${exports}`)
  ok(!exports.includes('__jz_timer_tick'), `should not export __timer_tick: ${exports}`)
})

test('host:js timers import only the requested host functions', () => {
  if (onWasi()) return  // wasi: host timer imports
  const timeoutMod = new WebAssembly.Module(compile(`setTimeout(() => {}, 10); export let f = () => 1`))
  const timeoutImports = WebAssembly.Module.imports(timeoutMod).map(i => i.module + '.' + i.name).sort()
  ok(timeoutImports.includes('env.setTimeout'), `expected env.setTimeout: ${timeoutImports}`)
  ok(!timeoutImports.includes('env.clearTimeout'), `setTimeout should not import env.clearTimeout: ${timeoutImports}`)

  const clearMod = new WebAssembly.Module(compile(`clearTimeout(1); export let f = () => 1`))
  const clearImports = WebAssembly.Module.imports(clearMod).map(i => i.module + '.' + i.name).sort()
  ok(clearImports.includes('env.clearTimeout'), `expected env.clearTimeout: ${clearImports}`)
  ok(!clearImports.includes('env.setTimeout'), `clearTimeout should not import env.setTimeout: ${clearImports}`)

  const clearOnly = jz(`clearTimeout(1); clearInterval(1); export let f = () => 1`)
  is(clearOnly.exports.f(), 1)
})

// Property assignment on functions and arrays

test('fn.prop: write + read', () => {
  const { g } = run(`
    export let f = (x) => x
    f.loc = 42
    export let g = () => f.loc
  `)
  is(g(), 42)
})

test('fn.prop: write/read from functions', () => {
  const { set, get } = run(`
    export let err = (msg) => { throw msg }
    err.loc = 0
    export let set = (v) => { err.loc = v }
    export let get = () => err.loc
  `)
  is(get(), 0)
  set(42)
  is(get(), 42)
})

test('fn.prop: function still callable after a property store', () => {
  is(run(`
    export let f = (x) => x + 1
    f.tag = 0
    export let g = () => f(41)
  `).g(), 42)
})

test('fn.prop: arrow extraction + direct call', () => {
  is(run(`
    export let i32 = (n) => n + 1
    i32.parse = (s) => s * 2
    export let f = () => i32.parse(21)
  `).f(), 42)
})

test('fn.prop: reassignment is a mutable slot, not a static direct call', () => {
  // A function-property reassigned more than once (esbuild/jessie
  // wrapper-composition) must dispatch dynamically — the call sees the
  // latest value, an earlier snapshot keeps pointing at the prior one.
  // jz() wires the host imports the dynamic-property call path needs.
  is(jz(`
    let p = (n) => n
    p.s = () => 1
    p.s = () => 2
    export let f = () => p.s()
  `).exports.f(), 2)
  is(jz(`
    let p = (n) => n
    p.s = () => 1
    let old = p.s
    p.s = () => old() + 10
    export let f = () => p.s()
  `).exports.f(), 11)
})

test('local array property/length/index/method', () => {
  cases([
    ['local array property', '() => { let a = [1, 2, 3]; a.x = 99; return a.x }', 99],
    ['local array .length after a property store', '() => { let a = [10, 20, 30]; a.tag = 1; return a.length }', 3],
    ['local array indexing after a property store', '() => { let a = [10, 20, 30]; a.tag = 1; return a[0] + a[1] + a[2] }', 60],
    ['arrow property call (valueOf pattern)', '() => { let a = [1,2]; a.myFn = () => 99; return a.myFn() }', 99],
  ])
})

test('if: early return', () => {
  const { f } = run('export let f = (x) => { if (x > 0) return x; return -x }')
  is(f(5), 5)
  is(f(-3), 3)
})

test('if-else: both branches return', () => runScalarCase('if-else-return'))

test('if: comparison ==', () => {
  const { f } = run('export let f = (x) => { if (x == 0) return 42; return x }')
  is(f(0), 42)
  is(f(7), 7)
})

test('prefix ++i returns new', () => runScalarCase('prefix-increment-value'))

test('postfix i++ returns old', () => runScalarCase('postfix-increment-value'))

test('prefix --i returns new', () => runScalarCase('prefix-decrement-value'))

test('postfix i-- returns old', () => runScalarCase('postfix-decrement-value'))

test('assign postfix: x = i++', () => runScalarCase('assign-postfix-value'))

test('assign prefix: x = ++i', () => runScalarCase('assign-prefix-value'))

test('postfix increments side effect', () => runScalarCase('postfix-side-effect'))

test('postfix preserves the old numeric value across rounding and member coercion', () => {
  for (const value of ['true', "'2'", '-0', '9007199254740992', 'NaN', 'Infinity', '9221120237041090577n']) {
    let src = ''
    for (const [name, init, target] of [['local', value, 'a'], ['field', `{x:${value}}`, 'a.x'], ['element', `[${value}]`, 'a[0]']])
      for (const [suffix, op] of [['inc','++'],['dec','--']])
        src += `export const ${name}${suffix}=()=>{let a=${init};const old=${target}${op};return [old,${target}]};`
    const want = oracle(src)
    for (const optimize of levels(0, 1, 2, 3)) {
      const got = jz(src, { optimize }).exports
      for (const name of Object.keys(want)) is(got[name](), want[name](), `${name}, ${value}, O${optimize}`)
    }
  }
})

test('postfix takes its reference and numeric conversion once before writing', () => {
  const src = `export const f=()=>{
    let events='',x={valueOf(){events+='v';return 9007199254740992}}
    const obj={get value(){events+='g';return x},set value(v){events+='s';x=v}}
    const key={toString(){events+='k';return 'value'}}
    const recv=()=>{events+='r';return obj}
    const old=recv()[key]++
    return [events,old,x]
  }`
  // GetValue retains the converted reference key (ECMA-262 6.2.5.5).
  // Node 25 converts it twice; use the specification's once-only contract,
  // as the compound-update tests in to-primitive.js do.
  for (const optimize of levels(0, 1, 2, 3))
    is(jz(src, { optimize }).exports.f(), ['rkgvs',9007199254740992,9007199254740992], `reference/coercion order O${optimize}`)
})

test('arithmetic around a prefix BigInt update remains ordinary source arithmetic', () => {
  for (const expression of ['(++n)-1', '(--n)+1', '(o.x=++n)-1'])
    throws(() => jz(`export const f=()=>{let n=1n,o={x:n};return ${expression}}`).exports.f(), /Cannot mix BigInt|BigInt.*mix|TypeError/)
})

test('updates apply ToNumeric once when an object produces BigInt', () => {
  for (const target of ['a', 'a.x', 'a[0]']) {
    const value = `{valueOf(){calls++;return 41n}}`
    const init = target === 'a' ? value : target === 'a.x' ? `{x:${value}}` : `[${value}]`
    for (const op of ['++', '--']) for (const prefix of [false, true]) {
      const src = `export const f=()=>{let calls=0,a=${init};const n=${prefix ? op + target : target + op};return [n,${target},calls]}`
      const want = oracle(src).f()
      for (const optimize of levels(0, 1, 2, 3))
        is(jz(src, { optimize }).exports.f(), want, `${prefix ? 'prefix' : 'postfix'} ${target}${op} O${optimize}`)
    }
  }
})

test('array[i++] uses old index', () => {
  is(run('export let f = () => { let a = [10, 20, 30]; let i = 1; return a[i++] }').f(), 20)
})

// NaN truthiness

test('if(NaN) is falsy', () => runScalarCase('if-nan-falsy'))

test('!NaN is true', () => {
  is(run('export let f = (x) => { if (!x) return 1; return 0 }').f(NaN), 1)
})

test('NaN && 1 returns NaN (falsy short-circuit)', () => {
  ok(isNaN(run('export let f = (x) => x && 1').f(NaN)))
})

test('NaN || 1 returns 1 (falsy fallthrough)', () => {
  is(run('export let f = (x) => x || 1').f(NaN), 1)
})

test('1 && NaN returns NaN (truthy passes through)', () => {
  ok(isNaN(run('export let f = (x) => 1 && x').f(NaN)))
})

test('1 || NaN returns 1 (truthy short-circuit)', () => {
  is(run('export let f = (x) => 1 || x').f(NaN), 1)
})

test('NaN ?: constant-folded correctly', () => {
  is(run('export let f = () => NaN ? 1 : 2').f(), 2)
})

test('if(NaN) constant-folded correctly', () => {
  is(run('export let f = () => { if (NaN) return 1; return 2 }').f(), 2)
})

test('if arithmetic NaN stored in local is falsy', () => {
  is(run('export let f = () => { let x = 0 / 0; if (x) return 1; return 0 }', { optimize: 0 }).f(), 0)
})

test('ternary arithmetic NaN condition is falsy', () => {
  is(run('export let f = (x) => { let z = x % 1; return z ? 1 : 0 }', { optimize: 0 }).f(-Infinity), 0)
})

test('numeric composite arithmetic NaN condition is falsy', () => {
  is(run('export let f = (x) => Math.round(0 % Math.trunc(x)) ? 1 : 0', { optimize: 0 }).f(0.1), 0)
})

test('nested literal ternary arithmetic NaN condition is falsy', () => {
  const code = 'export let f = (p0, p1) => { let v = (0 ? 0 : 0) ? p1 : (0 / 0); return v ? 1 : 0 }'
  is(run(code, { optimize: 0 }).f(12345.678, 6995.664226531982), 0)
})

test('nested constant comparison ternary arithmetic NaN condition is falsy', () => {
  const code = 'export let f = (p0, p1) => { let v = (0 > 0) ? p1 : (0 / 0); return v ? 1 : 0 }'
  is(run(code, { optimize: 0 }).f(12345.678, 6995.664226531982), 0)
})

test('nested constant-local ternary arithmetic NaN condition is falsy', () => {
  const code = 'export let f = (p0, p1) => { let v1 = 0; let v3 = v1 ? p1 : (0 / 0); return v3 ? 1 : 0 }'
  is(run(code, { optimize: 0 }).f(12345.678, 6995.664226531982), 0)
})

// A non-canonical NaN (f64.div(0,0) is 0xFFF8… on x86, 0x7FF8… on arm) must never reach the
// bitwise __is_truthy helper, which bit-matches the canonical number-NaN and so mis-reads
// x86's sign-set NaN as TRUTHY. The bug is invisible on arm (its arithmetic NaN is already
// canonical) — so this asserts the codegen INVARIANT, not just a runtime value: if the
// merged result `$<v>` is bit-tested via __is_truthy, its numeric arm must have been
// NaN-canon'd (`select (f64.const nan) … (f64.ne x x)`). Whitespace-insensitive and matches
// both `call`/`return_call`. (Green on arm, red on x86 CI.)
const rawNaNToTruthy = (code, v) => {
  const wat = compile(code, { wat: true, optimize: 0 })
  const body = wat.match(/^  \(func \$f[\s\S]*?^  \)/m)?.[0] || ''
  const bitTested = new RegExp(`__is_truthy\\s*\\(\\s*i64\\.reinterpret_f64\\s*\\(\\s*local\\.get\\s+\\$${v}\\b`).test(body)
  // the BARE canonical token `(f64.const nan)` of the NaN-canon select — not a
  // `nan:0x…` sentinel (e.g. the "" empty-string box), which is not a NaN-canon.
  return bitTested && !/\(f64\.const nan\)/.test(body)
}

test('nested same-truthiness ternary arithmetic NaN condition is falsy', () => {
  for (const code of [
    'export let f = (p0, p1) => { let v0 = p0; let v1 = v0; let v3 = (v1 ? 0 : 0) ? p1 : (v1 / v0); return v3 ? 1 : 0 }',
    'export let f = (p0, p1) => { let v0 = p0; let v1 = v0; let v3 = (v1 ? 0 : 1) ? p1 : (v1 / v0); return v3 ? 1 : 0 }',
  ]) {
    is(run(code, { optimize: 0 }).f(-Infinity, -24.13718504831195), 0)
    ok(!rawNaNToTruthy(code, 'v3'), 'un-canon NaN must not reach __is_truthy')
  }
})

test('nullish-coalescing numeric fallback NaN is falsy', () => {
  // `untyped ?? (a/b)` is value-untyped → routes through __is_truthy; the numeric
  // fallback arm must be NaN-canon'd. Same class as the ternary above.
  const code = 'export let f = (p0, p1) => { let v = p0 ?? (p1 / p0); return v ? 1 : 0 }'
  is(run(code, { optimize: 0 }).f(undefined, 6995.66), 0)   // p0 nullish → v = p1/NaN = NaN → falsy
  ok(!rawNaNToTruthy(code, 'v'), 'un-canon NaN must not reach __is_truthy')
  // `num ?? num` is now value-typed NUMBER (kind.js VT['??']) → read NaN-safe, no canon.
  is(run('export let f = (p0, p1) => { let v = (p0/p1) ?? (p1/p0); return v ? 1 : 0 }', { optimize: 0 }).f(0, 0), 0)
})

// A raw NaN-minting arithmetic op tee'd straight into a truthiness bit-test — the &&/||
// CONDITION bug. Whitespace-stripped so the match is unambiguous across wat formatting.
const condBitTestsRawDiv = (code) =>
  /__is_truthy\(i64\.reinterpret_f64\(local\.tee\$\w+\(f64\.div/
    .test(compile(code, { wat: true, optimize: 0 }).replace(/\s/g, ''))

test('&& / || with an arithmetic operand: no raw NaN reaches __is_truthy', () => {
  // `(a/b) && s` tests a/b's truthiness in the CONDITION and may return a/b as the result; a
  // non-numeric arm (string `s`) makes the merge value-untyped → its truthiness routes through
  // __is_truthy. Codegen assertion — the bug is arm-invisible (arm's arithmetic NaN is already
  // canonical).
  for (const code of [
    'export let f = (p, q, s) => { s = s + ""; let v = (p / q) && s; return v ? 1 : 0 }',
    'export let f = (p, q, s) => { s = s + ""; let v = s && (p / q); return v ? 1 : 0 }',
    'export let f = (p, q, s) => { s = s + ""; let v = s || (p / q); return v ? 1 : 0 }',
  ]) {
    ok(!rawNaNToTruthy(code, 'v'), 'un-canon NaN must not reach __is_truthy')
    ok(!condBitTestsRawDiv(code), 'an a/b condition must be NaN-safe')
  }
  // Both-numeric `(a/b) && (c/d)`: the result is value-typed NUMBER (read NaN-safe), but the
  // CONDITION still tests `a/b` — it must lower to numericTruthy, not __is_truthy on a raw div.
  ok(!condBitTestsRawDiv('export let f = (p, q, r, t) => { let v = (p / q) && (r / t); return v ? 1 : 0 }'),
    'both-numeric && condition must be NaN-safe')
})

test('reassigned modulo NaN remains falsy in later ternary condition', () => {
  const code = 'export let f = (p0, p1) => { p0 = p0 % 1; p0 = p0 ? p1 : 0; return p0 }'
  is(run(code, { optimize: 0 }).f(-Infinity, 0.5), 0)
})

test('void preserves side effects', () => {
  is(run('export let f = () => { let x = 0; void (x = 5); return x }').f(), 5)
})

test('void returns undefined', () => {
  is(jz('export let f = () => void 42').exports.f(), undefined)
})

test('strict mode prohibits void', () => {
  throws(() => run('export let f = () => void 42', { strict: true }), /strict mode: `void` is prohibited/)
})

test('undefined keyword returns undefined', () => {
  const r = jz('export let f = () => undefined')
  is(r.exports.f(), undefined)
})

test('null keyword returns null', () => {
  const r = jz('export let f = () => null')
  is(r.exports.f(), null)
})

test('null-flow: a variable holding null/undefined coerces in arithmetic (ToNumber)', () => {
  // A binding assigned a nullish literal coerces per JS ToNumber when used arithmetically:
  // null → +0, undefined → NaN. (Previously the raw sentinel propagated, so `a + 1` was `null`.)
  is(jz('export let f = () => { let a = null; return a + 1 }').exports.f(), 1)
  is(jz('export let f = () => { let a = null; return a * 5 }').exports.f(), 0)
  is(Number.isNaN(jz('export let f = () => { let a = undefined; return a + 1 }').exports.f()), true)
  // Conditional reassignment: the coerce is a runtime check, so it's correct for either value.
  const { f } = jz('export let f = (c) => { let a = null; if (c) { a = 5 } return a + 1 }').exports
  is(f(0), 1); is(f(1), 6)
  // Returning the binding directly (no arithmetic) still yields null — coercion is arithmetic-only.
  is(jz('export let f = () => { let a = null; return a }').exports.f(), null)
})

test('null and undefined are both nullish inside jz', () => {
  const r = jz('export let f = (x) => x == null')
  is(r.exports.f(null), true)
  is(r.exports.f(undefined), true)
  is(r.exports.f(0), false)
})

test('null vs undefined: loose == equal, strict === distinct (per ES spec)', () => {
  // Both are nullish so `==` treats them equal, but `===` compares exact identity:
  // null and undefined are different sentinels, so `null === undefined` is false.
  is(jz('export let f = () => null == undefined').exports.f(), true)
  is(jz('export let f = () => null === undefined').exports.f(), false)
  is(jz('export let f = () => undefined === null').exports.f(), false)
  is(jz('export let f = () => null === null').exports.f(), true)
  is(jz('export let f = () => undefined === undefined').exports.f(), true)
})

test('?? triggers on null/undefined', () => {
  const r = jz('export let f = (x) => x ?? 42')
  is(r.exports.f(null), 42)
  is(r.exports.f(undefined), 42)
  is(r.exports.f(0), 0)
  is(r.exports.f(10), 10)
})

test('default params trigger only on undefined (per ES spec)', () => {
  const r = jz('export let f = (x = 99) => x')
  is(r.exports.f(), 99)
  is(r.exports.f(null), null)
  is(r.exports.f(undefined), 99)
  is(r.exports.f(5), 5)
})

test('host boundary: null and undefined preserve identity', () => {
  const r = jz('export let id = (x) => x')
  is(r.exports.id(null), null)
  is(r.exports.id(undefined), undefined)
  is(r.exports.id(42), 42)
})

test('host boundary: returning null vs undefined', () => {
  const r = jz('export let n = () => null; export let u = () => undefined')
  is(r.exports.n(), null)
  is(typeof r.exports.n(), 'object')
  is(r.exports.u(), undefined)
  is(typeof r.exports.u(), 'undefined')
})

// for...of

test('for...of: array iteration', () => {
  cases([
    ['sum array', '() => { let s = 0; for (let x of [1, 2, 3]) s += x; return s }', 6],
    ['named array', '() => { let a = [5, 10, 15]; let s = 0; for (let x of a) s += x; return s }', 30],
    ['early return', '() => { for (let x of [1, 2, 3]) { if (x > 1) return x }; return 0 }', 2],
  ])
})

// for...in

// typeof string comparisons

test('typeof: number check', () => {
  is(jz('export let f = (x) => typeof x === "number"').exports.f(42), true)
  is(jz('export let f = () => typeof "hello" === "number"').exports.f(), false)
})

test('typeof: NaN is still "number" (not a NaN-box pointer)', () => {
  is(jz('export let f = (x) => typeof x === "number"').exports.f(NaN), true)
  is(jz('export let f = (x) => typeof x !== "number"').exports.f(NaN), false)
  // Sibling compare paths (general !==/===/==/!= dispatch, not the typeof fast
  // path) were already correct — pinned alongside so a future regression in
  // either direction is caught.
  is(jz('export let f = (x) => x !== x').exports.f(NaN), true)
  is(jz('export let f = (x) => x === x').exports.f(NaN), false)
  is(jz('export let f = (x) => x == x').exports.f(NaN), false)
  is(jz('export let f = (x) => x != x').exports.f(NaN), true)
})

test('typeof: string check', () => {
  is(jz('export let f = () => typeof "hello" === "string"').exports.f(), true)
  is(jz('export let f = () => typeof 42 === "string"').exports.f(), false)
})

test('typeof: undefined check distinguishes null', () => {
  is(jz('export let f = () => typeof undefined === "undefined"').exports.f(), true)
  is(jz('export let f = () => typeof null === "undefined"').exports.f(), false)
  is(jz('export let f = () => typeof 1 === "undefined"').exports.f(), false)
})

test('=== is strict (no coercion on statically-typed operands)', () => {
  // Same-type operands behave like ==.
  is(jz('export let f = (a, b) => a === b').exports.f(3, 3), true)
  is(jz('export let f = (a, b) => a !== b').exports.f(3, 4), true)
  // A statically-known type mismatch folds to false with no coercion — unlike
  // loose ==, which would coerce. (`true == 1` is true; `true === 1` is false.)
  is(jz('export let f = () => true === 1').exports.f(), false)
  is(jz('export let f = () => "1" === 1').exports.f(), false)
  is(jz('export let f = () => 1 !== true').exports.f(), true)
})

test('for...in: count keys', () => {
  is(run('export let f = () => { let o = {x: 1, y: 2, z: 3}; let c = 0; for (let k in o) c++; return c }').f(), 3)
})

test('for...in: enumerates dynamically-added keys, consistent with Object.keys', () => {
  // for-in iterates `Object.keys(src)`, so a key added via computed assignment (`o[k]=v`) shows up
  // in the loop, and both enumerations agree. (Regression: for-in used to unroll from the static
  // schema only and miss it.)
  is(run("export let f = () => { let o = {x: 1}; let k = 'z'; o[k] = 2; let c = 0; for (let p in o) c++; return c }").f(), 2)
  is(run("export let f = () => { let o = {a: 1}; let k = 'b'; o[k] = 2; return Object.keys(o).length }").f(), 2)
  is(run("export let f = () => { let a = [10, 20, 30]; let n = 0; for (let i in a) n++; return n }").f(), 3)
})

test('for...in: null/undefined source is a no-op (no throw)', () => {
  // ES ForIn/OfHeadEvaluation returns a break completion for null/undefined → zero iterations,
  // never a throw — even though the Object.keys(null|undefined) the desugar uses would throw.
  is(run('export let f = () => { let n = 0; for (let k in undefined) n++; return n }').f(), 0)
  is(run('export let f = () => { let n = 0; for (let k in null) n++; return n }').f(), 0)
  is(run('export let f = () => { let n = 0; for (var x in null) n++; return n }').f(), 0)
  // a dynamically-null variable (not a static literal) is guarded at runtime too
  is(run('export let f = () => { let o = null; let n = 0; for (let k in o) n++; return n }').f(), 0)
  // non-nullish sources still enumerate normally (no regression)
  is(run('export let f = () => { let o = {a: 1, b: 2}; let n = 0; for (let k in o) n++; return n }').f(), 2)
})

// The source of a for-in is any expression, and one that gives null or undefined enumerates
// nothing (ECMA-262 14.7.5.6 ForIn/OfHeadEvaluation, the enumerate arm: "If exprValue is either
// undefined or null, return a break completion"). A name was guarded; a member, a call, an
// element and an assignment went to the key list as they were, and it threw for a nullish one.
const FOR_IN_NULLISH = `const o = { values: null, u: undefined, rows: { a: 1, b: 2 }, list: [5, 6, 7], s: 'xy' }
  const st = { n: 0 }
  const mk = (k) => k ? { p: 1, q: 2 } : null
  const und = () => undefined
  export const nul = () => { let s = ''; for (const k in o.values) s += k; return s }
  export const un = () => { let s = ''; for (const k in o.u) s += k; return s }
  export const rows = () => { let s = ''; for (const k in o.rows) s += k; return s }
  export const list = () => { let s = ''; for (const k in o.list) s += k; return s }
  export const str = () => { let s = ''; for (const k in o.s) s += k; return s }
  export const callNull = () => { let s = ''; for (const k in mk(0)) s += k; return s }
  export const callObj = () => { let s = ''; for (const k in mk(1)) s += k; return s }
  export const callUnd = () => { let s = ''; for (const k in und()) s += k; return s }
  export const once = () => { st.n = 0; const f = () => { st.n++; return { a: 1, b: 2, c: 3 } }; let s = ''; for (const k in f()) s += k; return s + st.n }
  export const elem = () => { const a = [{ x: 1 }, , null, { y: 2 }]; let s = ''; for (let i = 0; i < a.length; i++) for (const k in a[i]) s += k; return s }
  export const tern = () => { let s = ''; for (const k in (st.n > 100 ? { z: 1 } : null)) s += k; return s }
  export const brk = () => { let s = ''; for (const k in o.rows) { s += k; break } return s }
  export const nested = () => { let s = ''; for (const k in o.rows) for (const j in o.values) s += k + j; return s + 'x' }
  export const assignForm = () => { let k = 'none', s = ''; for (k in o.values) s += k; return s + k }
  export const opt = () => { let s = ''; for (const k in o.values?.x) s += k; return s }
  export const held = () => { let s = '', h, k; for (k in h = o.values) s += k; return s + String(h) }
  export const heldRows = () => { let s = '', h, k; for (k in h = o.rows) s += k + h[k]; return s }
  export const heldUnd = () => { let s = '', h = 1, k; for (k in h = undefined) s += k; return s + typeof h }
  export const heldCall = () => { let s = '', h, k; for (k in h = mk(0)) s += k; for (k in h = mk(1)) s += k + h[k]; return s }`

test('for...in: a member, a call or an element that gives null or undefined enumerates nothing', () => {
  const host = oracle(FOR_IN_NULLISH)
  for (const optimize of levels(0, 1, 2, true, 3, 'size', 'speed')) {
    const wasm = run(FOR_IN_NULLISH, { optimize })
    for (const f of Object.keys(host)) is(wasm[f](), host[f](), `${f}() at ${JSON.stringify(optimize)}`)
  }
})

test('for...in: comma/sequence Expression in the head RHS', () => {
  // The for-in head RHS is an Expression, so a comma sequence is legal: evaluate left-to-right
  // for side effects, iterate the LAST value. (test262 for-in/head-{decl,expr}-expr.)
  is(run('export let f = () => { let n = 0; for (let x in null, {key: 0}) n++; return n }').f(), 1)
  is(run('export let f = () => { let n = 0; for (let k in {a: 1}, {b: 2, c: 3}) n++; return n }').f(), 2)
  // the source is the LAST element, even with a non-nullish leading element
  is(run('export let f = () => { let n = 0; for (let k in 42, {p: 1, q: 2, r: 3}) n++; return n }').f(), 3)
})

test('for...in: member / computed / cover-paren LHS', () => {
  // The head LHS may be a member (`x.y`), computed member (`o[k]`), or cover-parenthesized
  // identifier (`(x)`) — each gets the enumerated key assigned to that target per step rather than
  // bound fresh. (test262 head-lhs-{member,cover}.) Uses full host wiring so the assign lands.
  is(jz('export let f = () => { let x = {}; let last = ""; for (x.y in {a: 1, b: 2, c: 3}) last = x.y; return last }').exports.f(), 'c')
  is(jz('export let f = () => { let o = {}; let k = 0; let n = 0; for (o[k] in {a: 1, b: 2}) n++; return n }').exports.f(), 2)
  is(jz('export let f = () => { let x = 0; let last = ""; for ((x) in {a: 1, b: 2}) last = x; return last }').exports.f(), 'b')
})

test('for...in: continue in runtime HASH iteration advances', () => {
  const code = `export let f = () => {
    let o = {}
    o.x = 1
    o.y = 2
    o.z = 3
    let c = 0
    for (let k in o) {
      if (k == "y") continue
      c++
    }
    return c
  }`
  const wat = compile(code, { wat: true, optimize: false })
  ok(wat.includes('$cont'))
  const wasm = compile(code)
  const { f } = new WebAssembly.Instance(new WebAssembly.Module(wasm), { env: { __ext_set() {} } }).exports
  is(f(), 2)
})

test('for...in: break in runtime HASH iteration exits', () => {
  const code = `export let f = () => {
    let o = {}
    o.x = 1
    o.y = 2
    o.z = 3
    let c = 0
    for (let k in o) {
      c++
      break
    }
    return c
  }`
  const wat = compile(code, { wat: true, optimize: false })
  ok(!wat.includes('$cont'))
  const wasm = compile(code)
  const { f } = new WebAssembly.Instance(new WebAssembly.Module(wasm), { env: { __ext_set() {} } }).exports
  is(f(), 1)
})

test('if(0) still falsy', () => runScalarCase('if-zero-falsy'))

test('if(1) still truthy', () => runScalarCase('if-one-truthy'))

// Ternary

test('ternary: a ? b : c', () => {
  const { f } = run('export let f = (x) => x > 0 ? x : 0')
  is(f(5), 5)
  is(f(-3), 0)
})

// For loop

test('for: sum 0..n', () => runScalarCase('for-sum'))

test('for: factorial', () => runScalarCase('for-factorial'))

test('for: nested', () => runScalarCase('for-nested'))

test('for: omitted init and step with condition', () => runScalarCase('for-omitted-init-step', { jzify: true }))

test('for: omitted init condition and step', () => runScalarCase('for-infinite-return', { jzify: true }))

// Do-while loop (jzify lowers to for + once-flag)

test('do-while: basic', () => runScalarCase('do-basic', { jzify: true }))

test('do-while: executes body at least once', () => runScalarCase('do-once', { jzify: true }))

test('do-while: works in strict mode (prepare lowers it; jzify is skipped)', () => runScalarCase('do-strict', { strict: true }))

test('do-while: break', () => runScalarCase('do-break', { jzify: true }))

test('do-while: continue runs cond, not body', () => runScalarCase('do-continue-condition', { jzify: true }))

test('do-while: continue at terminating cond exits cleanly (no infinite loop)', () => runScalarCase('do-continue-exit', { jzify: true }))

test('do-while: nested', () => runScalarCase('do-nested', { jzify: true }))

test('break: exits loop', () => runScalarCase('break-loop'))

test('break: exits labeled if statement', () => runScalarCase('break-labeled-if', { jzify: true }))

test('break: exits labeled outer loop from nested loop', () => runScalarCase('break-labeled-outer', { jzify: true }))

test('continue: labeled continue targets the outer loop (runs its step)', () => runScalarCase('continue-labeled-outer'))

test('continue: labeled continue on while', () => runScalarCase('continue-labeled-while'))

test('continue: skips iteration', () => runScalarCase('continue-skip'))

test('try/finally: break/continue runs cleanup in loop', () => {
  cases([
    ['break runs cleanup before exit', '() => { let s = 0; for (let i = 0; i < 5; i++) { try { if (i == 2) break; s += i } finally { s += 10 } } return s }', 31],
    ['continue runs cleanup before next iteration', '() => { let s = 0; for (let i = 0; i < 3; i++) { try { if (i == 1) continue; s += i } finally { s += 10 } } return s }', 32],
  ])
})

// Logical operators

test('&&: short-circuit', () => {
  const entry = scalarCase('logical-and')
  const { f } = run(entry.source)
  for (const [, args, expected] of entry.calls.slice(0, 2)) is(f(...args), expected)
})

test('||: short-circuit', () => {
  const entry = scalarCase('logical-or')
  const { f } = run(entry.source)
  for (const [, args, expected] of entry.calls.slice(0, 2)) is(f(...args), expected)
})

test('&&: chained', () => runScalarCase('logical-and-chain'))

test('||: chained', () => runScalarCase('logical-or-chain'))

// Combined patterns

test('abs via if', () => {
  const { f } = run('export let f = (x) => { if (x < 0) return -x; return x }')
  is(f(5), 5)
  is(f(-5), 5)
  is(f(0), 0)
})

test('clamp via if', () => {
  const { f } = run(`export let f = (x, lo, hi) => {
    if (x < lo) return lo
    if (x > hi) return hi
    return x
  }`)
  is(f(5, 0, 10), 5)
  is(f(-1, 0, 10), 0)
  is(f(15, 0, 10), 10)
})

test('power via loop', () => {
  // x^n via repeated multiplication
  const { f } = run(`export let f = (x, n) => {
    let r = 1
    for (let i = 0; i < n; i++) r *= x
    return r
  }`)
  is(f(2, 0), 1)
  is(f(2, 10), 1024)
  is(f(3, 4), 81)
})

test('with math module', () => {
  const { f } = run(`export let f = (x) => {
    let y = Math.abs(x)
    return Math.sqrt(y)
  }`, { modules: [math] })
  is(f(16), 4)
  is(f(-16), 4)
})

test('inter-function call from block body', () => {
  const { f } = run(`
    let square = x => x * x
    export let f = (x) => {
      let y = square(x)
      return y + 1
    }
  `)
  is(f(3), 10)
  is(f(5), 26)
})

// Static `delete obj.x` would change a fixed-shape slot's structural type and
// stays a compile error.

test('delete: computed key removes a dynamically-added property', () => {
  // Uses `jz()` directly — runtime needs the dynamic-property host imports
  // that the bare-instance `run()` in this file doesn't wire up.
  const { f } = jz(`export let f = () => {
    let ctx = {a: 1}
    ctx['c'] = 99
    delete ctx['c']
    return ctx['c']
  }`).exports
  is(f(), undefined)
})

test('delete: computed key clears a matching schema slot', () => {
  const { f } = jz(`export let f = (k) => {
    let ctx = {a: 1, b: 2}
    delete ctx[k]
    return ctx[k]
  }`).exports
  is(f('a'), undefined)
})

test('delete: leaves other keys intact', () => {
  const { f } = jz(`export let f = (k) => {
    let ctx = {a: 1, b: 2}
    delete ctx[k]
    return ctx['b']
  }`).exports
  is(f('a'), 2)
})

test('delete: computed keys retain their bindings, conversion and catch effects', () => {
  const cases = [
    `export function f(mode){const key={toString(){return mode?'missing':'x'}};
      const o={x:1};delete o[key];return [o.x,'x' in o]}`,
    `export function f(mode){let trace='',out={x:1};const old=out;
      const key={toString(){trace+='k';out={x:9};if(mode===2)throw 7;return mode?'missing':'x'}};
      try{delete out[key];return[old.x,out.x,trace]}
      catch(e){return[e,old.x,out.x,trace]}}`,
    `export function f(mode){let trace='',out={x:1};const old=out;
      function recv(){trace+='r';return out}
      function key(){trace+='k';out={x:9};if(mode===2)throw 7;return mode?'missing':'x'}
      try{delete recv()[key()];return[old.x,out.x,trace]}
      catch(e){return[e,old.x,out.x,trace]}}`,
  ]
  for (let i=0;i<cases.length;i++) for (const optimize of levels(0,1,2,3,'size')) {
    const src=cases[i], got=jz(src,{optimize}).exports, want=oracle(src)
    for (const mode of [0,0,1,2,0,2]) is(got.f(mode),want.f(mode),`delete reference ${i} O${optimize}, ${mode}`)
  }
})

test('delete: successful and missing keys retain Boolean results and own storage', () => {
  const src = `const held={x:1};const grown=[1];const alias=grown;
    export function f(mode){'use strict';const key=mode?'missing':'x';
      const o={x:1,y:2}, d={};d[key]=3;
      const out=[delete o[key],delete o[key],typeof(delete o[key]),o.x,o.y,
        delete d[key],delete d[key],Object.keys(d).length];
      held[key]=4;out.push(delete held[key],delete held[key],held[key]);
      grown.push(2,3,4,5,6,7,8,9);const index=mode?100:0;
      out.push(delete alias[index],delete alias[index],index in grown,grown.length);
      return out}`
  for(const optimize of levels(0,1,2,3,'size')){
    const got=jz(src,{optimize}).exports,want=oracle(src)
    for(const mode of [0,0,1,0,1])is(got.f(mode),want.f(mode),`delete storage O${optimize}, ${mode}`)
  }
})

test('delete: primitive and built-in own properties follow strict deletion rules', () => {
  const src = `export function f(mode,key){'use strict';
    const value=mode===0?null:mode===1?undefined:mode===2?NaN:mode===3?Infinity:
      mode===4?-Infinity:mode===5?-0:mode===6?1.0000000000000002:mode===7?true:
      mode===8?12n:mode===9?'':mode===10?'abc':mode===11?'A😀B':
      mode===12?[4,5]:mode===13?new Uint8Array([4,5]):
      mode===14?new Float64Array([4,5]):mode===15?new BigInt64Array([4n,5n]):
      mode===16?new Uint8Array([1,4,5,8]).subarray(1,3):
      mode===17?new Uint8Array(0):new DataView(new ArrayBuffer(8));
    try {const result=delete value[key];return[result,typeof result]}
    catch(e){return e.name}}`
  const keys=[0,-0,1,2,3,-1,0.5,NaN,Infinity,2147483647,2147483648,4294967294,4294967295,
    '0','-0','01','1.0','+0','1e0','length','missing','0\0']
  for(const optimize of levels(0,1,2,3,'size')){
    const got=jz(src,{optimize}).exports,want=oracle(src)
    for(let mode=0;mode<19;mode++)for(const key of keys)
      is(got.f(mode,key),want.f(mode,key),`delete exotic O${optimize}, ${mode}, ${JSON.stringify(key)}`)
    for(const mode of [13,13,10,0,16,17,13])is(got.f(mode,0),want.f(mode,0),`delete reuse O${optimize}, ${mode}`)
  }
})

test('delete: nullish bases precede key conversion and other keys convert once', () => {
  const src = `export function f(mode){'use strict';let trace='',obj={x:1};const old=obj;
    function recv(){trace+='r';return mode===0||mode===5?null:mode===1?undefined:mode===2?3:obj}
    function key(){trace+='k';if(mode===5)throw 9;return {toString(){trace+='s';obj={x:9};if(mode===4)throw 7;return 'x'}}}
    try{return [delete recv()[key()],trace,old.x,obj.x]}
    catch(e){return [e===7||e===9?e:e.name,trace,old.x,obj.x]}}`
  for(const optimize of levels(0,1,2,3,'size')){
    const got=jz(src,{optimize}).exports,want=oracle(src)
    for(const mode of [0,1,2,3,4,5,4,3,0,3])is(got.f(mode),want.f(mode),`delete key O${optimize}, ${mode}`)
  }
})

test('delete: a receiver that may be a Number deletes from the shapes it may hold', () => {
  // `recv()` joins a Number with the object: its shape lives in a mixed cell, and
  // the deleted field must read undefined through every name, not a canonical NaN.
  const src = `export function f(mode){let obj={x:1};const old=obj;
    function recv(){return mode===2?3:obj}
    function key(){return {toString(){return 'x'}}}
    return [delete recv()[key()],old.x,obj.x]}`
  for(const optimize of levels(0,1,2,3,'size')){
    const got=jz(src,{optimize}).exports,want=oracle(src)
    for(const mode of [0,2,0])is(got.f(mode),want.f(mode),`delete via union O${optimize}, ${mode}`)
  }
})

test('delete: property keys preserve primitive identities before coercion', () => {
  const sources=[
    `export function f(){'use strict';const a={'true':4,'false':5,'1':6,'undefined':7,'null':8};
      const u=undefined,n=null;
      return[delete a[true],delete a[false],delete a[1n],delete a[u],delete a[n],Object.keys(a)]}`,
    `export function f(mode){'use strict';let calls=0;const a={get x(){calls++;return 3},y:4};
      const key=mode?'missing':'x';const removed=delete a[key];return[removed,calls,Object.keys(a)]}`,
    `export function f(mode){'use strict';const a=[1],old=a;let calls=0;
      const key={toString(){calls++;a.push(2,3,4,5,6,7,8,9);return mode?'length':'0'}};
      try{return[delete old[key],calls,0 in a,a.length]}
      catch(e){return[e.name,calls,0 in a,a.length]}}`,
  ]
  for(const optimize of levels(0,1,2,3,'size'))for(const src of sources){
    const got=jz(src,{optimize}).exports,want=oracle(src)
    for(const mode of [0,0,1,0])is(got.f(mode),want.f(mode),`delete coercion O${optimize}, ${mode}`)
  }
})

test('delete: typed named properties and views keep their element storage', () => {
  const src = `export function f(view,key){'use strict';const root=new Int16Array([1,4,5,8]);
    const a=view?root.subarray(1,3):root;a['01']=7;a.extra=undefined;
    let result;try{result=delete a[key]}catch(e){result=e.name}
    return[result,a[0],a[1],a.length,Object.hasOwn(a,'01'),Object.hasOwn(a,'extra')]}`
  for(const optimize of levels(0,1,2,3,'size')){
    const got=jz(src,{optimize}).exports,want=oracle(src)
    for(const view of [0,1,1,0])for(const key of ['01','extra','0','-0','4','length','missing'])
      is(got.f(view,key),want.f(view,key),`delete typed props O${optimize}, ${view}, ${key}`)
  }
})

test('delete: a key written out', () => {
  for (const src of [
    `export let _run = () => { let o = { x: 1 }; delete o.x; return o.x === undefined ? 1 : 0 }`,
    `export let _run = () => { let o = { x: 1, y: 2 }; const was = delete o['x']; o.z = 3; return [was, 'x' in o, Object.keys(o).join('+'), JSON.stringify(o)].join() }`,
    `const o = { a: 1, b: 2 }\nexport let _run = () => { delete o.a; o.a = 5; return Object.keys(o).join() + o.a }`,
  ]) for (const jzify of [false, true]) is(jz(src, { jzify }).exports._run(), oracle(src)._run(), src)
})

// Unicode identifiers (test262 identifiers/start-unicode-*, part-unicode-*)

test('unicode escape in identifier — \\u{XXXX} compiles and runs', () => {
  if (onKernel()) return  // non-ASCII identifier — see byte-vs-codeunit note below
  const exports = run(`export let _run = () => { var \\u{0860} = 1; return \\u{0860} }`, { jzify: true })
  is(exports._run(), 1)
})

test('non-ASCII identifier — bare codepoint works', () => {
  // Kernel strings are UTF-8 byte-oriented; native subscript runs on host UTF-16.
  // Non-ASCII identifiers are an architectural boundary (byte- vs codeunit-oriented
  // source), the same root as the UTF-8 string-length difference; making them work
  // needs UTF-8-aware ID_Continue scanning in the parser.
  if (onKernel()) return
  const exports = run(`export let _run = () => { var ࡠ = 1; return ࡠ }`, { jzify: true })
  is(exports._run(), 1)
})

// Lexical grammar basics (test262: ASI, comments, line terminators, directive prologue)

test('lexical grammar: ASI, comments, whitespace, line terminators, directive prologue', () => {
  const exports = run(`"use strict";
    export let _run = () => {
      let a = 1	/* multi-line comment */
      let b = 2 // single-line comment
      return a +
        b
    }`, { jzify: true })
  is(exports._run(), 3)
})

test('hashbang is accepted as a first-line comment', () => {
  const exports = run(`#! /usr/bin/env jz
export let _run = () => 1`, { jzify: true })
  is(exports._run(), 1)
})

test('debugger statement: parse and ignore at runtime', () => {
  const exports = run(`export let _run = () => { let x = 1; debugger; return x + 1 }`, { jzify: true })
  is(exports._run(), 2)
})

// Redeclarations (test262)
// jzify lowers `function`→`const` and `var`→`let`; dedup keeps a single binding
// per name so a `var` redeclaration after a function declaration is a no-op.

test('redeclaration: function declaration followed by var of the same name', () => {
  const exports = run(`export let _run = () => { function f() { return 42 } var f; return f() }`, { jzify: true })
  is(exports._run(), 42)
})

test('redeclaration: var of a name later (re)declared as a function', () => {
  const exports = run(`export let _run = () => { var f; function f() { return 9 } return f() }`, { jzify: true })
  is(exports._run(), 9)
})

test('redeclaration: repeated var keeps the first initializer', () => {
  const exports = run(`export let _run = () => { var x = 3; var x; return x }`, { jzify: true })
  is(exports._run(), 3)
})

// for-in with `let` as identifier (test262 identifier-let-allowed)

test('for-in with let as identifier compiles and runs', () => {
  is(agreeScript(`var let; for (let in { a: 1, b: 2 }) {} return let`), 'b')
})

// `**=` — was the one compound op missing from ASSIGN_OPS/emit (leaked "Unknown op").
// Full desugar to `name = name ** val`; ** is always f64 with its own lowering.
test('statements: **= compound assignment', () => {
  is(run(`export let f = (x) => { x **= 2; return x }`).f(3), 9)
  is(run(`export let f = () => { let o = { v: 3 }; o.v **= 2; return o.v }`).f(), 9)
  is(run(`export let f = () => { let a = [2]; a[0] **= 3; return a[0] }`).f(), 8)
  is(run(`export let f = (x) => { x **= 0.5; return x }`).f(16), 4)
})

// BigInt mixed-type semantics (2026-07-10): arithmetic with a proven non-BigInt
// side is a compile error (JS TypeError) — was raw f64-bit reinterpretation;
// comparisons coerce mathematically via f64 (5n > 3, 0n < 0.5); unary + on a
// BigInt rejects (the one coercion BigInt refuses); ** on BigInt rejects.
test('statements: BigInt mixed ops', () => {
  is(run(`export let f = () => 5n > 3 ? 1 : 0`).f(), 1)
  is(run(`export let f = () => 0n < 0.5 ? 1 : 0`).f(), 1)
  is(run(`export let f = () => 5n > NaN ? 1 : 0`).f(), 0)
  is(run(`export let f = () => Number(2n + 3n)`).f(), 5)
  throws(() => run(`export let f = () => Number(1n + 1)`), /Cannot mix BigInt/)
  throws(() => run(`export let f = () => Number(1n * 2)`), /Cannot mix BigInt/)
  is(run(`export let f = () => { try { return +(1n) } catch(e) { return e instanceof TypeError } }`).f(), true)
  is(run(`export let f = () => Number(2n ** 3n)`).f(), 8)
})

// Compound-assign / inc-dec on a BigInt rode compoundAssign's generic f64
// arithmetic path, which silently rounds away magnitude >= 2^53 — `n += 1n` on
// a large accumulator was a no-op (f64.add(n, 1) === n once n exceeds f64's
// integer precision). Boundary values (2^62±1) and both signs, authority: host
// JS BigInt semantics.
test('statements: compound-assign on BigInt uses i64 arithmetic, not f64', () => {
  is(run(`export let f = () => { let n = 4611686018427387903n; n += 1n; return n }`).f(), 4611686018427387903n + 1n)
  is(run(`export let f = () => { let n = -4611686018427387903n; n -= 1n; return n }`).f(), -4611686018427387903n - 1n)
  is(run(`export let f = () => { let n = -4611686018427387904n; n += -1n; return n }`).f(), -4611686018427387904n + -1n)
  is(run(`export let f = () => { let n = 3000000000n; n *= 3000000000n; return n }`).f(), 3000000000n * 3000000000n)
  is(run(`export let f = () => { let n = 9223372036854775800n; n /= 3n; return n }`).f(), 9223372036854775800n / 3n)
  is(run(`export let f = () => { let n = 9223372036854775800n; n %= 7n; return n }`).f(), 9223372036854775800n % 7n)
  is(run(`export let f = () => { let n = -17n; n /= 5n; return n }`).f(), -17n / 5n)          // truncates toward 0
  is(run(`export let f = () => { let n = -17n; n %= 5n; return n }`).f(), -17n % 5n)          // sign follows dividend
  // Complex-LHS compound-assign (obj.prop, arr[i]) is untouched by this fix — it
  // already desugars to `name = name + val` at the '+='/etc dispatch, BEFORE ever
  // reaching compoundAssign, so it hits the binary op's own BIGINT arm directly
  // (that pre-existing desugar path is separately flaky under object-schema-census
  // reuse across compiles — a distinct, out-of-scope finding — so it's not pinned here).
  // Mix-reject: a genuinely mixed BigInt/Number compound-assign is a TypeError in
  // JS, same as the spelled-out binary form (`statements: BigInt mixed ops` above).
  throws(() => run(`export let f = () => { let n = 8n; n += 1; return n }`), /Cannot mix BigInt/)
  throws(() => run(`export let f = () => { let n = 8n; n -= 1; return n }`), /Cannot mix BigInt/)
})

test('statements: ++/-- on a BigInt uses i64 arithmetic, not f64', () => {
  // Void-position (statement) form — the common accumulator shape.
  is(run(`export let f = () => { let n = 4611686018427387903n; n++; return n }`).f(), 4611686018427387903n + 1n)
  is(run(`export let f = () => { let n = -4611686018427387903n; n--; return n }`).f(), -4611686018427387903n - 1n)
  // Value-producing form, materialized through a local (the ++/-- table entry's
  // own fix): prefix returns the NEW value, postfix returns the OLD value.
  is(run(`export let f = () => { let n = 4611686018427387903n; let r = ++n; return r }`).f(), 4611686018427387903n + 1n)
  is(run(`export let f = () => { let n = 4611686018427387903n; let r = n++; return r }`).f(), 4611686018427387903n)
  is(run(`export let f = () => { let n = -4611686018427387903n; let r = n--; return r }`).f(), -4611686018427387903n)
  // Postfix value-position recovery `(++n)-1`/`(--n)+1`: the compiler-synthesized
  // literal 1 must never trip the BigInt/Number mix-reject guard — exercised by
  // the "materialized" postfix cases above (their non-void '(n++)' RHS already
  // takes this path).
})

// A sibling gap surfaced by the SAME fix, in a DIFFERENT phase: exprType's
// (src/type.js) bitwise-ops i32-narrowing gate used the identical locals-blind
// valTypeOf(expr) BigInt check — left uncorrected, a proven-BIGINT local's
// `~`/`&`/etc. return tail narrowed the function's WASM result to i32 while
// narrowValResults (this fix) correctly claimed BIGINT for the same tail, a
// WAT-validation crash (the two phases' facts about one expression must agree).
test('statements: return-kind inference: unary BigInt family (u- ~ ++ --) proves through a local', () => {
  is(run(`export let f = () => { let n = 4611686018427387903n; return ++n }`).f(), 4611686018427387903n + 1n)
  is(run(`export let f = () => { let n = -4611686018427387903n; return --n }`).f(), -4611686018427387903n - 1n)
  is(run(`export let f = () => { let n = 4611686018427387903n; return -n }`).f(), -4611686018427387903n)
  is(run(`export let f = () => { let n = 4611686018427387903n; return ~n }`).f(), ~4611686018427387903n)
  // The compound-assign report's own repro, unmodified: bare `return ++n`.
  is(run(`export let f = () => { let n = 8n; return ++n }`).f(), 9n)
  // Sound: a plain NUMBER local's unary return tail is UNCHANGED (still a
  // Number, not accidentally promoted to BigInt).
  is(run(`export let f = () => { let n = 5; return ~n }`).f(), ~5)
  is(run(`export let f = () => { let n = 5; return -n }`).f(), -5)
})

test('statements: bitwise compound-assign on BigInt rejects a Number mix like the binary operator does', () => {
  is(run(`export let f = () => { let n = 4611686018427387903n; n &= 15n; return n }`).f(), 4611686018427387903n & 15n)
  is(run(`export let f = () => { let n = 1n; n <<= 40n; return n }`).f(), 1n << 40n)
  throws(() => run(`export let f = () => { let n = 8n; n &= 1; return n }`), /Cannot mix BigInt/)
})

//  Boundary values 2^62±1, host-JS-authority — same convention as the
//      sibling tests above.
test('statements: member (obj.prop / arr[i]) BigInt ++/--/compound-assign uses i64 arithmetic', () => {
  const HI = 4611686018427387903n // 2^62 - 1
  // obj.prop — fully fixed, incl. the bare-return boundary kind.
  is(run(`export let f = () => { let o = {n: ${HI}n}; o.n++; return o.n }`).f(), HI + 1n)
  is(run(`export let f = () => { let o = {n: ${HI}n}; ++o.n; return o.n }`).f(), HI + 1n)
  is(run(`export let f = () => { let o = {n: ${HI}n}; o.n--; return o.n }`).f(), HI - 1n)
  is(run(`export let f = () => { let o = {n: ${HI}n}; --o.n; return o.n }`).f(), HI - 1n)
  is(run(`export let f = () => { let o = {n: ${HI}n}; return o.n++ }`).f(), HI)           // postfix: OLD value
  is(run(`export let f = () => { let o = {n: ${HI}n}; return ++o.n }`).f(), HI + 1n)      // prefix: NEW value
  is(run(`export let f = () => { let o = {n: ${HI}n}; o.n += 1n; return o.n }`).f(), HI + 1n)
  is(run(`export let f = () => { let o = {n: ${HI}n}; o.n = o.n + 1n; return o.n }`).f(), HI + 1n) // hand-written, no += token
  is(run(`export let f = () => { let o = {n: ${HI}n}; o.n = o.n - 1n; return o.n }`).f(), HI - 1n)
  // arr[i] — arithmetic fixed (mix-reject false-positive gone, i64 exact);
  // `+ 0n` sidesteps re-emit through the arithmetic path, kept as an
  // independent cross-check alongside the direct bare-return pins below.
  is(run(`export let f = () => { let a = [${HI}n]; a[0]++; return a[0] + 0n }`).f(), HI + 1n)
  is(run(`export let f = () => { let a = [${HI}n]; ++a[0]; return a[0] + 0n }`).f(), HI + 1n)
  is(run(`export let f = () => { let a = [${HI}n]; a[0]--; return a[0] + 0n }`).f(), HI - 1n)
  is(run(`export let f = () => { let a = [${HI}n]; return a[0]++ + 0n }`).f(), HI)
  is(run(`export let f = () => { let a = [${HI}n]; a[0] += 1n; return a[0] + 0n }`).f(), HI + 1n)
  is(run(`export let f = () => { let a = [${HI}n]; a[0] = a[0] + 1n; return a[0] + 0n }`).f(), HI + 1n)
  // arr[i] — bare (unembedded) return of the boundary-kind pre-pass, no `+ 0n`
  // arithmetic-path sidestep: re-audit #6 finding 2's own fix, direct pins.
  is(run(`export let f = () => { let a = [${HI}n]; a[0]++; return a[0] }`).f(), HI + 1n)
  is(run(`export let f = () => { let a = [${HI}n]; ++a[0]; return a[0] }`).f(), HI + 1n)
  is(run(`export let f = () => { let a = [${HI}n]; a[0]--; return a[0] }`).f(), HI - 1n)
  is(run(`export let f = () => { let a = [${HI}n]; return a[0]++ }`).f(), HI)
  is(run(`export let f = () => { let a = [${HI}n]; a[0] += 1n; return a[0] }`).f(), HI + 1n)
  is(run(`export let f = () => { let a = [${HI}n]; a[0] = a[0] + 1n; return a[0] }`).f(), HI + 1n)
  // No writes at all — the ORIGINAL repro (re-audit #6 finding 2): a bare
  // `let a = [1n]; return a[0]` misdecoded as an unrelated Number (the i64
  // bit pattern reinterpreted as f64) with zero mutation involved.
  is(run(`export let f = () => { let a = [${HI}n]; return a[0] }`).f(), HI)
  // Genuine BigInt/Number mix through a member still TypeErrors (not masked by
  // the synthesized-1 exemption, which only matches prepare's own ±1 shape).
  throws(() => run(`export let f = () => { let o = {n: 8n}; o.n = o.n + 2; return o.n }`), /Cannot mix BigInt/)
  throws(() => run(`export let f = () => { let a = [8n]; return a[0] + 2 }`), /Cannot mix BigInt/)
  throws(() => run(`export let f = () => { let o = {n: 8n}; o.n += 1; return o.n }`), /Cannot mix BigInt/)
})

// Ratchet: the fix above must change NOTHING for plain-NUMBER member ++/--/
// compound-assign — bigint-gated paths only. Exact values (not almost()),
// mirroring the pre-existing plain-number member-mutation coverage in
// test/objects.js and test/minimal-output.js.
test('statements: member Number ++/--/compound-assign unaffected by the BigInt member fix', () => {
  is(run(`export let f = () => { let o = {n: 5}; o.n++; return o.n }`).f(), 6)
  is(run(`export let f = () => { let o = {n: 5}; ++o.n; return o.n }`).f(), 6)
  is(run(`export let f = () => { let o = {n: 5}; o.n--; return o.n }`).f(), 4)
  is(run(`export let f = () => { let o = {n: 5}; return o.n++ }`).f(), 5)
  is(run(`export let f = () => { let o = {n: 5}; o.n += 1; return o.n }`).f(), 6)
  is(run(`export let f = () => { let o = {n: 5}; o.n = o.n + 1; return o.n }`).f(), 6)
  is(run(`export let f = () => { let a = [5]; a[0]++; return a[0] }`).f(), 6)
  is(run(`export let f = () => { let a = [5]; ++a[0]; return a[0] }`).f(), 6)
  is(run(`export let f = () => { let a = [5]; return a[0]++ }`).f(), 5)
  is(run(`export let f = () => { let a = [5]; a[0] += 1; return a[0] }`).f(), 6)
})

// `>>>` has no BigInt arm at all (ES2020 §6.1.6.2.11 defines no
// BigInt::unsignedRightShift) — unlike the other bitwise ops, which fall to
// i64.<op>, this one is a TypeError for ANY BigInt operand, mixed or not.
test('statements: BigInt has no >>> (unsigned right shift) — TypeError', () => {
  throws(() => run(`export let f = () => 5n >>> 1n`), /unsigned right shift|TypeError/)
  throws(() => run(`export let f = () => 5n >>> 1`), /unsigned right shift|TypeError/)
  throws(() => run(`export let f = () => { let n = 5n; n >>>= 1n; return n }`), /unsigned right shift|TypeError/)
  throws(() => run(`export let f = () => { let o = {n: 5n}; o.n >>>= 1n; return o.n }`), /unsigned right shift|TypeError/)
  // Plain Number >>> is unaffected.
  is(run(`export let f = () => 5 >>> 1`).f(), 2)
  is(run(`export let f = () => { let n = 5; n >>>= 1; return n }`).f(), 2)
})

// Repeated-compile stability: the ledger flagged the obj-member BigInt shape
// as "FLAKY across repeated compiles" (attributed to schema-census reuse).
// Not reproduced under direct investigation (compiling the same and varying
// object shapes 20-200x in one process gave identical results every time —
// ctx.js's reset() rebuilds ctx.schema fresh per beginSession call, and
// resetFactStore() rebuilds the program-facts store fresh too); pinned here
// as a standing regression guard for exactly the shape the ledger named,
// across enough repeated compiles in one process to catch any reintroduced
// cross-compile state bleed (a fresh jz() call per iteration, deliberately —
// same process, independent compiles).
test('statements: member BigInt ++ is stable across repeated compiles (no schema-census bleed)', () => {
  const HI = 4611686018427387903n
  const src = `export let f = () => { let o = {n: ${HI}n}; o.n++; return o.n }`
  for (let i = 0; i < 40; i++) is(run(src).f(), HI + 1n, `compile #${i}`)
  // Interleaved with a DIFFERENT shape (same prop name, different kind) to
  // stress cross-compile schema-id reuse specifically.
  const srcNum = `export let f = () => { let o = {n: 5}; o.n++; return o.n }`
  for (let i = 0; i < 20; i++) {
    is(run(src).f(), HI + 1n, `interleaved bigint #${i}`)
    is(run(srcNum).f(), 6, `interleaved number #${i}`)
  }
})

// for-of / spread over null/undefined throws (ES: "x is not iterable") — the
// silent zero-iteration masked two real self-compile miscompiles before it was
// flipped to a throw (see __iter_arr).
test('statements: for-of over nullish throws', () => {
  cases([
    ['nullish parameter', `(x) => { let n = 0; try { for (let v of x) n++ } catch (e) { n = -1 } return n }`, -1, null],
    ['null literal', `() => { let n = 0; try { for (let v of null) n++ } catch (e) { n = -1 } return n }`, -1],
  ])
})

// A source of a known kind that may be missing (a field set on first use)
// iterates as that kind once present, and throws while missing.
test('statements: for-of over a maybe-missing array, string and set', () => {
  for (const [name, init, want] of [['array', '[1, 2, 3]', 6], ['string', "'abc'", 3], ['set', 'new Set([4, 5])', 9]]) {
    const src = `const st = { n: 1 }
      export let f = (c) => { if (c) st.xs ??= ${init}; let s = 0; try { for (const v of st.xs) s += typeof v === 'string' ? 1 : v } catch (e) { s = -1 } return s }`
    const { f } = run(src)
    is(f(0), -1, `${name}: missing throws`)
    is(f(1), want, `${name}: present iterates`)
    is(f(0), want, `${name}: still present`)
  }
})

// Predicate builtins carry BOOL (kind-traits CALLEE_VAL): the === compare is
// a truth-value compare, not raw-bits vs the TRUE/FALSE atom; SWAR reduce accs
// seed BIGINT from a bigint init.
test('statements: predicate === boolean + bigint reduce acc', () => {
  is(run(`export let f = () => Array.isArray([]) === true ? 1 : 0`).f(), 1)
  is(run(`export let f = () => isFinite(Infinity) === false ? 1 : 0`).f(), 1)
  is(run(`export let f = () => { let r = [1, 2].reduce((a, b, k) => a | (BigInt(b) << BigInt(8 * k)), 0n); return Number(r & 511n) }`).f(), 1)
})

// Labeled non-loop statements (ES LabelledStatement over a block): the grammar
// gate was the only blocker — the label/break machinery already handles blocks.
test('statements: labeled block with break', () => {
  is(run(`export let f = () => { let r = 0; top: { r = 1; break top; r = 2 } return r }`).f(), 1)
  is(run(`export let f = () => { let r = 0; a: { b: { break a } r = 9 } return r }`).f(), 0)
  is(run(`export let f = () => { let n = 0; outer: for (let i = 0; i < 3; i++) { for (let j = 0; j < 3; j++) { if (j === 1) continue outer; n++ } } return n }`).f(), 3)
})

test('statements: bare loop transfers cross labelled blocks and run finalizers', () => {
  const sources = [
    `export function f(n){let i=0;const out=[];
      while(i<n){try{tag:{i++;if(i===2)continue;if(i===3)break;out.push(i)}}finally{out.push(-i)}}
      return[out,i]}`,
    `export function f(n){const out=[];
      outer:for(let i=0;i<n;i++){if(i<3)tag:{if(i===1)continue;out.push(i)}else other:{break}}
      return out}`,
    `export function f(n){let i=0;const out=[];
      do{tag:{i++;if(i===2)continue;out.push(i);if(i===3)break}}while(i<n);
      return[out,i]}`,
    `export function f(n){const out=[];
      a:b:for(let i=0;i<n;i++){for(let j=0;j<2;j++){out.push(i,j);if(j===0)continue a}break b}
      return out}`
  ]
  for (const src of sources) for (const optimize of levels(0, 1, 2, 3, 'size')) {
    const expected = oracle(src).f, actual = jz(src, { optimize }).exports.f
    for (const n of [0,4,4,1,3,0]) is(actual(n), expected(n), `O${optimize}, n=${n}`)
  }
})

test('statements: chained loop labels retain validation and object-key domains', () => {
  throws(() => compile(`export function f(){a:b:{continue a}}`), /stands before no loop/)
  throws(() => compile(`export function f(){a:a:while(true){break a}}`), /duplicate label/)
  throws(() => compile(`export function f(){a:if(true)for(;;){continue a}}`), /stands before no loop/)
  is(run(`export function f(){const x={a:{b:{c:3}}};return x.a.b.c}`).f(),3)
})

// A label hands its statement the slot it fills: a labelled function is never
// a statement's body (IsLabelledFunction), and `let [` opens no labelled item.
test('statements: a labelled item is checked in the slot its label fills', () => {
  for (const src of ['while (0) a: b: function f(){}', 'if (1) ; else L: function f(){}',
    'for (;;) L: function f(){}', 'do L: function f(){} while (0)'])
    throws(() => compile(src), /function declaration requires a block in statement position/, src)
  throws(() => compile('"use strict"; L: function f(){}'), /a label holds one in sloppy code alone/)
  throws(() => compile('if (0) { L: let\n[a] = 0 }'), /a label stands before a statement, not a let declaration/)
  is(agreeScript('a: b: function f() { return 3 } return f()'), '3')
  is(agreeScript('var let = [0]; L: (let)[0] = 1; return let[0]'), '1')
})

// What a loop's head declares, or a catch's pattern, may not be a `var` of what it binds over (ECMA-262 14.7.4.1,
// 14.7.5.1, 14.15.1; B.3.4 lets a catch's plain name be one): refused where JavaScript refuses it, and nowhere else.
test('statements: a var is no name the head of its loop or its catch declares', () => {
  const sources = ['for (let x; n > 9; ) { var x }', 'for (const x = 1; n > 9; ) var x', 'for (let x of []) { { if (n) for (var x of []) ; } }',
    'for (const x in {}) { var [x] = [1] }', 'for (let [a, { b: x }] of []) { var x = 1 }', 'for (let i = 0, x = 1; i < 0; i++) for (var x = 0; x < 1; x++) ;',
    'try {} catch ([x]) { var x }', 'try {} catch ({ x }) { for (;n > 9;) { var x } }',
    'for (let x of []) { let x = 1 }', 'for (var x of []) { var x }', 'for (let x of []) { const g = () => { var x = 1; return x }; g() }', 'try {} catch (x) { var x }',
    'for (let x of []) ; { var x }', 'for (let y of []) { var x }', 'for (let x = 0; x < 1; x++) { var y = x }']
  for (const body of sources) for (const src of [`export const f = (n) => { ${body}; return 1 }`, `const n = 1; ${body}; export const f = () => 1`]) {
    let valid = true
    try { oracle(src) } catch (e) { valid = false }
    if (valid) is(run(src).f(1), 1, src)
    else throws(() => compile(src), /duplicate declaration 'x'/, src)
  }
})

// The '{}' node is OVERLOADED: `['{}',[':',…]]` is both a single-prop literal
// and a single-labeled-statement block. Labels of blocks are recognized ONLY
// in statement positions — an object prop whose value is a literal must never
// convert (this exact confusion once vanished nested literal props).
test('statements: labeled block vs object-literal prop disambiguation', () => {
  is(run(`export let f = () => Object.keys({x: 1, y: {z: 2}}).join(",")`).f(), 'x,y')
  is(run(`export let f = () => { let o = {x: 1, y: {z: 2}}; return o.y.z }`).f(), 2)
  is(run(`export let f = () => ({ y: { z: 5 } }).y.z`).f(), 5)
})

// A module literal read only by static keys is folded into its reads (plan/literals.js
// foldStaticConstAggregates). An element that reads a binding the program writes is the
// value the binding held where the literal was made, whatever the binding holds later.
test('assignment: a module literal keeps what its element held when a binding is written after', () => {
  const programs = {
    array: `let A = [1, 2, 3]; const O = { a: A }; export let q = () => O.a.length * 10 + O.a[0]; export let m = () => { A = [7, 8]; return A.length }`,
    number: `let A = 5; const O = { a: A }; export let q = () => O.a * 10; export let m = () => { A = 6; return A }`,
    string: `let A = 'xy'; const O = { a: A }; export let q = () => O.a.length * 10; export let m = () => { A = 'pqr'; return A.length }`,
    object: `let A = { v: 1 }; const O = { a: A }; export let q = () => O.a.v * 10; export let m = () => { A = { v: 2 }; return A.v }`,
    typed: `let A = new Float64Array([1, 2, 3]); const O = { a: A }; export let q = () => O.a.length * 10 + O.a[0]; export let m = () => { A = new Float64Array([7, 8]); return A.length }`,
    'in a list': `let A = [1, 2, 3]; const O = [A]; export let q = () => O[0].length * 10 + O[0][0]; export let m = () => { A = [7, 8]; return A.length }`,
    'a let holder': `let A = [1, 2, 3]; let O = { a: A }; export let q = () => O.a.length * 10 + O.a[0]; export let m = () => { A = [7, 8]; return A.length }`,
    'an expression': `let A = 3; const O = { a: A + 1, b: -A }; export let q = () => O.a * 10 + O.b; export let m = () => { A = 10; return A }`,
    'an update': `let n = 1; const O = { a: n }; export let q = () => O.a * 10; export let m = () => { n++; return n }`,
    'a compound assignment': `let n = 1; const O = [n]; export let q = () => O[0] * 10; export let m = () => { n += 5; return n }`,
    'a logical assignment': `let A = 0; const O = { a: A }; export let q = () => O.a * 10; export let m = () => { A ||= 4; return A }`,
    'a destructuring': `let A = 1, B = 2; const O = { a: A, b: B }; export let q = () => O.a * 10 + O.b; export let m = () => { [A, B] = [B, A]; return A }`,
    'a loop head': `let A = 1; const O = { a: A }; export let q = () => O.a * 10; export let m = () => { for (A of [4, 5]) {} return A }`,
    'a write in a closure': `let A = [1, 2, 3]; const O = { a: A }; const set = () => { A = [7, 8] }; export let q = () => O.a.length * 10 + O.a[0]; export let m = () => { [0].forEach(() => set()); return A.length }`,
    'a write at start': `let A = 5; const O = { a: A }; A = 6; export let q = () => O.a * 10; export let m = () => A`,
    'a function': `let f = () => 1; const O = { f }; export let q = () => O.f() * 10; export let m = () => { f = () => 2; return f() }`,
    shorthand: `let a = 1, b = 2; const O = { a, b }; export let q = () => O.a * 10 + O.b; export let m = () => { a = 7; b = 8; return a + b }`,
    var: `var A = [1, 2, 3]; var O = { a: A }; export let q = () => O.a.length * 10 + O.a[0]; export let m = () => { A = [7, 8]; return A.length }`,
    'a closure made before the literal': `let A = [1, 2, 3]; const set = () => { A = [7, 8] }; const O = { a: A }; export let q = () => O.a.length * 10 + O.a[0]; export let m = () => { set(); return A.length }`,
    'a callback called before the literal': `let A = 5; [0].forEach(() => { A = 6 }); const O = { a: A }; export let q = () => O.a * 10; export let m = () => A`,
    // (what the fold may still do: a binding nothing writes after the literal is made)
    'a write before the literal': `let A = 1; A = 2; const O = { a: A }; export let q = () => O.a * 10; export let m = () => A`,
    'set in a branch before the literal': `var H, L; if (new Uint8Array(new Uint16Array([1]).buffer)[0] === 1) { H = 1; L = 0 } else { H = 0; L = 1 } var ix = { H: H, L: L }; var h = ix.H; export let q = () => h * 10 + ix.L; export let m = () => ix.H`,
    'a const, its array pushed to': `const A = [1, 2, 3]; const O = { a: A }; export let q = () => O.a.length * 10 + O.a[0]; export let m = () => { A.push(4); return A.length }`,
    'functions of a table': `const add = (a, b) => a + b, sub = (a, b) => a - b; const ops = { add, sub }; export let q = () => ops.add(3, 4) * 10 + ops.sub(3, 4); export let m = () => ops.add(1, 1)`,
  }
  for (const [name, src] of Object.entries(programs)) {
    const node = oracle(src), want = [node.q(), node.m(), node.q()]
    for (const optimize of levels(0, 1, 2, 3, 'size', 'speed')) {
      const e = jz(src, { optimize }).exports
      is([e.q(), e.m(), e.q()], want, `${name} @${optimize}`)
    }
  }
})

// A labeled `break` in a case keeps its target: a block inside the case, a loop
// around the switch, or the switch's own label. The lowering took every break
// for the switch's and gated the rest of the case on it.
test('statements: a labeled break inside a switch case keeps its target', () => {
  const progs = [
    `export let f = (x, y) => { let s = 0; switch (x) { case 1: L: { if (y) break L; s = 1 } s += 10; break; default: s = -1 } return s }`,
    `export let f = (x, y) => { let s = 0; outer: for (let i = 0; i < 3; i++) { switch (x) { case 1: if (y) break outer; s += 1; break; default: s += 100 } s += 10 } return s }`,
    `export let f = (x, y) => { let s = 0; S: switch (x) { case 1: s = 1; if (y) break S; s += 5; case 2: s += 20; break S; default: s = -1 } return s + 100 }`,
    `export let f = (x, y) => { let s = 0; out: for (let i = 0; i < 4; i++) { switch (x) { case 1: B: { if (y === i) break B; if (y > 2) break out; s += 1 } s += 10; if (i === 2) break; s += 100; case 2: s += 1000 } } return s }`,
  ]
  for (const src of progs) {
    const want = oracle(src).f, got = run(src).f
    for (const [x, y] of [[1, 0], [1, 1], [2, 0], [1, 2], [1, 3], [3, 1]]) is(got(x, y), want(x, y), `f(${x}, ${y}): ${src.slice(25, 90)}`)
  }
})

// A switch no clause of which falls into the next is an else-if chain (jzify/switch.js
// switchChain): the labels compared in JavaScript's order until one matches, one body run.
// A clause that falls through, or a default sharing a clause with labels ahead of the
// last, keeps the two-phase form, whose entry index (`swst`) the chain has none of.
test('statements: a switch with no fall-through is an else-if chain', () => {
  const J = (n, f) => Array.from({ length: n }, (_, i) => f(i)).join(' ')
  const head = `let log = 0\nconst t = (k) => { log = log * 10 + k; return k }\n`
  const progs = {
    'stacked labels, the default last': `export let f = (x, y) => { let s = 0; switch (x) { case 1: case 2: s = 12; break; case 3: s = 3; break; default: s = -1 } return s }`,
    'the default first': `export let f = (x, y) => { let s = 0; switch (x) { default: s = -1; break; case 1: s = 1; break; case 2: s = 2 } return s }`,
    'the default sharing a clause ahead of the last': `export let f = (x, y) => { let s = 0; switch (x) { case 1: s = 1; break; default: case 2: s = 2; break; case 3: s = 3 } return s }`,
    'the default sharing the last clause': `export let f = (x, y) => { let s = 0; switch (x) { case 1: s = 1; break; case 2: default: s = 2 } return s }`,
    'labels with effects, in order': head + `export let f = (x, y) => { log = 0; let s = 0; switch (x) { case t(1): s = 1; break; default: s = 9; break; case t(2): s = 2 } return s * 1000 + log }`,
    'a discriminant with an effect, once': head + `export let f = (x, y) => { log = 0; let s = 0; switch (t(x)) { case 1: s = 1; break; case 2: s = 2; break; default: s = 9 } return s * 1000 + log }`,
    'a break inside a clause': `export let f = (x, y) => { let s = 0; switch (x) { case 1: if (y) break; s = 1; break; case 2: s = 2; if (y > 1) break; s += 20; break; default: s = -1 } return s }`,
    'continue, return and throw': `export let f = (x, y) => { let s = 0; try { for (let i = 0; i < 4; i++) { switch ((x + i) % 5) { case 0: s += 1; continue; case 1: if (y) return s; s += 10; break; case 4: throw 7; case 2: s += 100; break; default: s += 1000 } s += 5 } } catch (e) { s = -s - e } return s }`,
    'a switch in a clause': `export let f = (x, y) => { let s = 0; switch (x) { case 1: switch (y) { case 0: s = 10; break; case 1: s = 11; break; default: s = 12 } break; case 2: s = 2; break; default: s = -1 } return s }`,
    'kinds of discriminant': `export let f = (x, y) => { const k = [1, '1', NaN, -0, undefined, 2][x % 6]; let s = 0; switch (k) { case 1: s = 1; break; case '1': s = 2; break; case NaN: s = 3; break; case 0: s = 4; break; case undefined: s = 5; break; default: s = 6 } return s }`,
    'an empty last clause': `export let f = (x, y) => { let s = 0; switch (x) { case 1: s = 1; break; case 2: } return s }`,
    'a clause falling through': `export let f = (x, y) => { let s = 0; switch (x) { case 1: s += 1; case 2: s += 2; break; default: s = 9 } return s }`,
    'returns past LEN': `export let f = (x, y) => { switch (x) { ${J(70, i => `case ${i}: return ${i * 3 + 1};`)} } return -1 }`,
    'breaks past LEN, a default': `export let f = (x, y) => { let s = 0; switch (x) { ${J(70, i => `case ${i}: s = ${i * 5}; ${i % 9 ? '' : 'if (y) break; s++;'} break;`)} default: s = -2 } return s }`,
  }
  for (const [name, src] of Object.entries(progs)) {
    const want = oracle(src).f
    for (const optimize of [false, true, 'speed']) {
      const got = run(src, { optimize }).f
      for (const x of [0, 1, 2, 3, 4, 5, 8, 69, 70]) for (const y of [0, 1, 2]) is(got(x, y), want(x, y), `${name} @${optimize}: f(${x}, ${y})`)
    }
    const fallsThrough = name === 'the default sharing a clause ahead of the last' || name === 'a clause falling through'
    is(/swst/.test(String(compile(src, { optimize: false, wat: true }))), fallsThrough, `${name}: the two-phase entry index`)
  }
})

// A parenthesized comma expression as the only argument of a call is one argument, its
// value the last operand. prepare holds it as a group of one (prepSole); a pass
// that rebuilt the argument list wrote one argument bare, and a bare comma reads as a list:
// where the constant folder folded an operand, `id((1 + 2, x))` called `id(3, x)` (v1.0.3
// too), and `f.call(o, (a, b))` lost the group with its receiver. One encoder now writes
// every argument list (src/ast.js argList).
// An argument a rewrite makes a sequence, never written as one, is one argument too: a call
// through `.call` or `.apply` whose receiver runs first and a destructuring assignment's steps
// (prepare), a call through a member that holds one function, past its receiver's test
// (plan/scope.js devirtHeldCalls). Bare, `use(api.g(3, 2))` handed `use` the receiver and the
// call's result as its second argument, `Math.abs(g.call(mk(), x))` took the receiver's
// absolute value, and `use([a, b] = r)` did not validate.
test('calls: a parenthesized comma expression as the only argument is one argument', () => {
  const head = `let log = ''\nconst n = (i, x) => { log += i; return x }\nconst id = (r) => r\nconst cnt = (...a) => a.length * 1000 + a[a.length - 1]
const o = { m(r) { return r } }\nclass C { constructor(r) { this.r = r } m(r) { return r + this.r } static s(r) { return r } }
class D extends C { constructor(r) { super((1 + 1, r)) } m(r) { return super.m((2 * 2, r)) } }\nconst arr = [5, 6, 7]\nlet t = 0\nconst done = (r) => { const s = r + '|' + log; log = ''; return s }
const g = (a, k) => a * k + 1\nexport const api = { g }\nclass H { constructor(v) { this.v = v; this.g = g } }\nconst hs = [new H(1), new H(2)]\nlet p = 0, q = 0\n`
  const parts = [['1 + 2', 'x'], ['x', '6 & 3'], ['1 + 2', '3 * 4'], ['n(1, 0)', 'x'], ['t = 1 + 2', 't + x'], ['n(1, 0)', '2 + 2', 'n(3, x)'], [`'a' + 'b'`, 'x'], ['x', 'Math.max(2, 3)']]
  const calls = [e => `id(${e})`, e => `cnt(${e})`, e => `o.m(${e})`, e => `new C(1).m(${e})`, e => `C.s(${e})`, e => `new C(${e}).r`, e => `new D(${e}).m(${e})`,
    e => `id.call(null, ${e})`, e => `Math.abs(${e})`, e => `String(${e})`, e => `arr.indexOf(${e})`, e => `id(id(${e}))`, e => `id((${e}))`, e => `cnt(${e}, 4)`, e => `cnt(4, ${e})`]
  const made = ['id.call(n(1, null), x)', 'id.apply(n(2, null), [x])', '[p, q] = [x, x + 1]', '{ p, q } = { p: x, q: 2 }', 'api.g(x, 2)', 'hs[x & 1].g(x, 3)', 'new H(x).g(x, 4)']
  const check = (expr) => {
    const src = head + `export const f = (x) => done(${expr})`
    const node = oracle(src), want = [0, 2, 5].map(x => node.f(x)).join(';')
    for (const optimize of levels(0, 1, 2, 3, 'size', 'speed')) {
      const e = jz(src, { optimize }).exports
      is([0, 2, 5].map(x => e.f(x)).join(';'), want, `${expr} @${optimize}`)
    }
  }
  for (const call of calls) { for (const p of parts) check(call(`(${p.join(', ')})`)); for (const e of made) check(call(e)) }
})

// `f?.(a, b)` of a function the program declares is the call `f(a, b)`: the function is never
// nullish. An optional call holds its arguments flat after its callee where a call holds them
// in one slot, and the program facts read the one slot of both (program-facts/walk-facts.js):
// of `f?.(a, b)` they saw the argument `a` alone, the emitter then took `f` as a value no
// closure form was made for, and the program did not compile ("'__a0' is not in scope", v1.0.3
// too); a comma expression as the argument was two arguments; a pass that wrote a site's
// arguments back wrote the one slot (plan/lanes.js, an object argument's fields shifted).
test('calls: an optional call of a declared function is the call', () => {
  const programs = {
    'two arguments': `const two = (a, b) => a * 100 + b\nexport const f = (x) => two?.(x, 5)`,
    'the second varies': `const two = (a, b) => a * 100 + b\nexport const f = (x) => two?.(1, x)`,
    'a string': `const two = (a, b) => a + ':' + b\nexport const f = (x) => two?.(x, 'k')`,
    'a default': `const two = (a, b = 7) => a * 100 + b\nexport const f = (x) => two?.(x, 5) + two?.(x)`,
    'three arguments': `const three = (a, b, c) => a * 100 + b * 10 + c\nexport const f = (x) => three?.(1, 2, x)`,
    'beside a plain call': `const two = (a, b) => a * 100 + b\nexport const f = (x) => two(1, 2) + two?.(x, 0.5)`,
    'an argument missing at one site': `const two = (a, b) => b === undefined ? -1 : a + b\nexport const f = (x) => two?.(x, 3) + two(x)`,
    'a comma expression': `const id = (r) => r\nexport const f = (x) => id?.((3, x))`,
    'a declaration': `function two(a, b) { return a * 100 + b }\nexport const f = (x) => two?.(x, 5.5)`,
    'a typed array': `const two = (a, b) => a + b[0]\nexport const f = (x) => two?.(x, new Float64Array([2.5]))`,
    'an object literal': `const two = (a, b) => a + b.k\nexport const f = (x) => two?.(x, { k: 2.5 })`,
    'a closure': `const two = (a, g) => a + g(1)\nexport const f = (x) => two?.(x, (v) => v + 0.5)`,
    'at the module start': `const two = (a, b) => a * 100 + b\nconst K = two?.(1, 2.5)\nexport const f = (x) => K + x`,
    // (a local of the function's name is the local: the call stays optional)
    'a parameter of its name, null': `const two = (a, b) => a * 2 + b\nconst run = (two, x) => two?.(x, 1) ?? -1\nexport const f = (x) => run(x > 1 ? null : (a, b) => a + 100 + b, x) + two(1, 2)`,
    'a local of its name, null': `const two = (a, b) => a * 2 + b\nexport const f = (x) => { let two = x > 1 ? null : (a, b) => a + b; return two?.(x, 1) ?? -1 }`,
  }
  for (const [name, src] of Object.entries(programs)) {
    const node = oracle(src), want = [0, 2, 3.5].map(x => String(node.f(x))).join()
    for (const optimize of levels(0, 1, 2, 3, 'size', 'speed')) {
      const e = jz(src, { optimize }).exports
      is([0, 2, 3.5].map(x => String(e.f(x))).join(), want, `${name} @${optimize}`)
    }
  }
})

// A statement that opens with `{` is a block whatever it holds, and braces in an
// expression's position are an object literal whatever they hold: prepare tells them
// apart by position (src/prepare/handlers.js prepBraces, jzify/transform.js
// transformStatement) and writes a block's statements as a `;` list, which every later
// stage reads (src/ast.js isBlockBody). A block whose first statement was no statement
// keyword (`{ a && f() }`, `{ { n++ } }`, `{ L: for … }`) was read as an object literal
// and its statements dropped. Each first statement in each place a block stands, each
// kernel of a write in nested blocks, and each content an object literal can hold in
// each expression position, against Node at the levels this leg owns. One module a
// place: a function `t<i>` of each row, called in order, the module's counter `n` shared
// as in Node's run of the same module.
const LEVELS = levels(false, true, 'size', 'speed')
const show = (v) => typeof v === 'number' ? (Object.is(v, -0) ? '-0' : String(v)) : JSON.stringify(v) ?? String(v)
const answers = (f, calls) => calls.map(a => { try { return show(f(...a)) } catch (e) { return 'throws ' + e.name } }).join(' ')
const C = [[3], [0]]
const agreeRows = (label, src, rows, opts = {}) => {
  for (const optimize of LEVELS) {
    const got = jz(src, { optimize, ...opts }).exports, want = oracle(src)
    rows.forEach((row, i) => is(answers(got['t' + i], C), answers(want['t' + i], C), `${label}${row ? ': ' + row : ''} @${optimize}`))
  }
}

// Each first statement changes `n` (a module counter) or `x`.
const PRE = `let n = 0\nconst bump = () => { n++; return 1 }\nclass K { constructor() { n += 5 } }\nconst o = { k: 1, m() { n += 7; return 1 } }\n`
const FIRST = {
  'a nested block': `{ n++ }`,
  'a && call': `x >= 0 && bump()`,
  'a || call': `x < 0 || bump()`,
  'a ?? call': `null ?? bump()`,
  'a ?: of calls': `x >= 0 ? bump() : 0`,
  'a labeled loop': `L: for (;;) { n++; break L }`,
  'a labeled expression': `L: n++`,
  'a labeled block': `L: { n++; break L }`,
  'a do-while': `do { n++ } while (n < 0)`,
  'a new': `new K()`,
  'an optional call': `o?.m()`,
  'a parenthesized increment': `(n++)`,
  'a comma of increments': `n++, n++`,
  'a not of a call': `!bump()`,
  'a void of a call': `void bump()`,
  'a template of a call': `\`\${bump()}\``,
  'a var': `var y = 2; n += y`,
  'a function declaration': `function g() { n += 3 } g()`,
  'a member call': `o.m()`,
  'a call': `bump()`,
  'an increment': `n++`,
  'a prefix increment': `++n`,
  'an assignment': `n = n + 1`,
  'a typeof of a call': `typeof bump()`,
  'a unary minus of a call': `-bump()`,
  'a comparison of a call': `bump() > 0`,
  'a sum of calls': `bump() + bump()`,
  'an index store': `arr[0] = n + 1; n = arr[0]`,
  'a string': `'use x'; n++`,
  'an empty statement': `; n++`,
  'a class': `class Q { static v = n++ }`,
  'a name': `x; n++`,
}
const PLACE = {
  'bare': (s, i) => `export let t${i} = (x) => { const arr = [0]; { ${s} } return n * 10 }`,
  'an arrow body': (s, i) => `export let t${i} = (x) => { const arr = [0]; const g = () => { ${s} }; const r = g(); return n * 10 + (r === undefined ? 0 : 5) }`,
  'an if body': (s, i) => `export let t${i} = (x) => { const arr = [0]; if (x >= 0) { ${s} } return n * 10 }`,
  'an else body': (s, i) => `export let t${i} = (x) => { const arr = [0]; if (x < 0) n--; else { ${s} } return n * 10 }`,
  'a loop body': (s, i) => `export let t${i} = (x) => { const arr = [0]; for (let i = 0; i < 2; i++) { ${s} } return n * 10 }`,
  'a try body': (s, i) => `export let t${i} = (x) => { const arr = [0]; try { ${s} } finally { n += 100 } return n * 10 }`,
  'a method body': (s, i) => `const H${i} = { run(x, arr) { ${s} } }\nexport let t${i} = (x) => { const arr = [0]; const r = H${i}.run(x, arr); return n * 10 + (r === undefined ? 0 : 5) }`,
  'a block in a block': (s, i) => `export let t${i} = (x) => { const arr = [0]; { { ${s} } } return n * 10 }`,
  'a switch arm': (s, i) => `export let t${i} = (x) => { const arr = [0]; switch (x) { case 3: { ${s} } break; default: { ${s} } } return n * 10 }`,
  'a function declaration body': (s, i) => `function h${i}(x, arr) { ${s} }\nexport let t${i} = (x) => { const arr = [0]; h${i}(x, arr); return n * 10 }`,
}
const placeModule = (pre, wrap, firsts) => pre + firsts.map((first, i) => wrap(FIRST[first], i)).join('\n')

test('blocks: each first statement in each place a block stands', () => {
  for (const [place, wrap] of Object.entries(PLACE)) agreeRows(place, placeModule(PRE, wrap, Object.keys(FIRST)), Object.keys(FIRST))
})

// Strict source skips jzify: its braces reach prepare as the parse wrote them.
const STRICT_PRE = `let n = 0\nconst bump = () => { n++; return 1 }\nconst o = { k: 1, m: () => { n += 7; return 1 } }\n`
const STRICT_FIRST = ['a nested block', 'a && call', 'a || call', 'a ?? call', 'a ?: of calls', 'a do-while', 'an optional call',
  'a parenthesized increment', 'a comma of increments', 'a not of a call', 'a template of a call', 'a member call',
  'a call', 'an increment', 'an assignment', 'a typeof of a call', 'a sum of calls', 'an index store', 'an empty statement', 'a name']
test('blocks: each first statement in each place a block stands, strict', () => {
  for (const place of ['bare', 'an arrow body', 'an if body', 'an else body', 'a loop body', 'a try body', 'a block in a block'])
    agreeRows(place, placeModule(STRICT_PRE, PLACE[place], STRICT_FIRST), STRICT_FIRST, { strict: true })
})

// A write inside nested blocks: `{ { x++ } }` lost the write.
test('blocks: writes in nested blocks', () => {
  for (const [name, src] of [
    ['x++ in two blocks', `export let t0 = (x) => { { { x++ } }; return x }`],
    ['x++ in three blocks', `export let t0 = (x) => { { { { x++ } } } return x }`],
    ['x = x + 1 in two blocks', `export let t0 = (x) => { { { x = x + 1 } } return x }`],
    ['x += 2 in two blocks', `export let t0 = (x) => { { { x += 2 } } return x }`],
    ['a local written in two blocks', `export let t0 = (x) => { let y = 1; { { y = x + 5 } } return y }`],
    ['two statements in the inner block', `export let t0 = (x) => { { { x++; x++ } } return x }`],
    ['a statement beside the inner block', `export let t0 = (x) => { { x++; { x++ } } return x }`],
    ['a store to a field in two blocks', `export let t0 = (x) => { const o = { v: x }; { { o.v++ } } return o.v }`],
    ['a store to an element in two blocks', `export let t0 = (x) => { const a = [x]; { { a[0] += 3 } } return a[0] }`],
    ['a module binding written in two blocks', `let M = 0\nexport let t0 = (x) => { { { M = x + 1 } } return M }`],
    ['a let of the outer block written in the inner', `export let t0 = (x) => { { let y = x; { y++ } x = y } return x }`],
    ['a call in two blocks', `let n = 0\nconst bump = () => { n++ }\nexport let t0 = (x) => { { { bump() } } return n + x }`],
    ['a labeled block in a block', `export let t0 = (x) => { { L: { x++; if (x > 100) break L; x++ } } return x }`],
    ['a try in a block in a block', `export let t0 = (x) => { { { try { x++ } finally { x++ } } } return x }`],
    ['two blocks, then an if', `export let t0 = (x) => { { { x++ } } if (x > 0) x += 10; return x }`],
    ['an empty block in a block beside a write', `export let t0 = (x) => { { { } x++ } return x }`],
    // the form real code has: a switch arm's block of a guarded call
    ['a switch arm of a guarded call, then a break', `let n = 0\nconst cb = (v) => { n += v }\nexport let t0 = (x) => { switch (x) { case 3: { cb && cb(x); break } default: { cb(1) } } return n }`],
    ['a last switch arm of a guarded call', `let n = 0\nconst cb = (v) => { n += v }\nexport let t0 = (x) => { switch (x) { case 0: n += 50; break; case 3: { cb && cb(x) } } return n }`],
  ]) agreeRows(name, src, [''])
})

// Braces in an expression's position hold an object literal, whatever its content would
// read as in a statement's: a label (`{ a: 1 }`), an expression (`{ a }`, `{ a, b }`).
const CONTENT = {
  'nothing': ``,
  'a shorthand': `a`,
  'two shorthands': `a, b`,
  'a pair': `a: 1`,
  'a pair of a call': `L: bump()`,
  'a pair of an increment': `k: n++`,
  'a pair of an object': `k: { j: n++ }`,
  'a spread': `...src`,
  'a method': `m() { n++; return 1 }`,
  'two pairs': `a: 1, b: bump()`,
}
const EXPR = {
  'a statement in parentheses': (c) => `({ ${c} }); return n * 100`,
  'an assignment': (c) => `let y; y = { ${c} }; return n * 100 + Object.keys(y).length`,
  'a declaration': (c) => `let y = { ${c} }; return n * 100 + Object.keys(y).length`,
  'an argument': (c) => `const id = (v) => v; const y = id({ ${c} }); return n * 100 + Object.keys(y).length`,
  'an arrow body': (c) => `const g = () => ({ ${c} }); const y = g(); return n * 100 + Object.keys(y).length`,
  'a return': (c) => `const g = () => { return { ${c} } }; const y = g(); return n * 100 + Object.keys(y).length`,
  'an array element': (c) => `const y = [{ ${c} }][0]; return n * 100 + Object.keys(y).length`,
  'a conditional arm': (c) => `const y = x >= 0 ? { ${c} } : { z: 1 }; return n * 100 + Object.keys(y).length`,
}
const OPRE = `let n = 0\nconst bump = () => { n++; return 1 }\nconst a = 1, b = 2, src = { s: 1, t: 2 }\n`

test('blocks: braces in an expression are an object literal', () => {
  const contents = Object.keys(CONTENT)
  for (const [place, wrap] of Object.entries(EXPR))
    agreeRows(place, OPRE + contents.map((c, i) => `export let t${i} = (x) => { ${wrap(CONTENT[c])} }`).join('\n'), contents)
})

// Strict source destructures a parameter in prepare, ahead of the body: an object the
// arrow returns stays a value returned (its pairs were spliced in as statements).
test('blocks: an arrow of a destructured parameter returns an object, strict', () => {
  agreeRows('an arrow of a destructured parameter', [
    `export let t0 = (x) => { const f = ({ a }) => ({ b: a, c: 1 }); return f({ a: x }).b }`,
    `export let t1 = (x) => { const f = ([a]) => ({ b: a, c: 1 }); return f([x]).b + f([x]).c }`,
    `export let t2 = (x) => { const f = ({ a }) => ({}); return typeof f({ a: x }) }`,
  ].join('\n'), ['an object pattern', 'an array pattern', 'an empty object'], { strict: true })
})

// A call, then a block on the line after it, is two statements wherever a statement
// stands: a `{` behind a call is a method's body in an object literal's braces and a
// class body's alone. Read so in any braces, every place below but the module's lost
// the call and the block, or was refused as a labelled function.
const CB_PRE = `let n = 0\nconst f = (a) => { n += a }\n`, CB = `f(x)\n{ n += 10 }`
const CALL_THEN_BLOCK = {
  'an arrow body': `export let t0 = (x) => { ${CB}\nreturn n }`,
  'an arrow body, after a let': `export let t0 = (x) => { let y = x\n${CB}\nreturn n + y }`,
  'a function declaration body': `function g(x) { ${CB}\nreturn n }\nexport let t0 = (x) => g(x)`,
  'a function expression body': `const g = function (x) { ${CB}\nreturn n }\nexport let t0 = (x) => g(x)`,
  'an object method body': `const o = { g(x) { ${CB}\nreturn n } }\nexport let t0 = (x) => o.g(x)`,
  'a class method body': `class K { g(x) { ${CB}\nreturn n } }\nexport let t0 = (x) => new K().g(x)`,
  'a getter body': `let x = 4\nconst o = { get g() { ${CB}\nreturn n } }\nexport let t0 = (y) => o.g + y`,
  'an if arm': `export let t0 = (x) => { if (x > 0) { ${CB} }\nreturn n }`,
  'an else arm': `export let t0 = (x) => { if (x < 0) n = 1; else { ${CB} }\nreturn n }`,
  'a for body': `export let t0 = (x) => { for (let i = 0; i < 2; i++) { ${CB} }\nreturn n }`,
  'a while body': `export let t0 = (x) => { let i = 0; while (i++ < 2) { ${CB} }\nreturn n }`,
  'a do body': `export let t0 = (x) => { let i = 0; do { ${CB} } while (++i < 2)\nreturn n }`,
  'a try block': `export let t0 = (x) => { try { ${CB} } catch (e) { n = -1 }\nreturn n }`,
  'a catch block': `export let t0 = (x) => { try { throw 1 } catch (e) { ${CB} }\nreturn n }`,
  'a finally block': `export let t0 = (x) => { try { n++ } finally { ${CB} }\nreturn n }`,
  'a case clause': `export let t0 = (x) => { switch (x) { case 3: ${CB}\nbreak\ndefault: n = -1 }\nreturn n }`,
  'the module': `let x = 5\n${CB}\nexport let t0 = (y) => n + y`,
  'a generator body': `function* g(x) { ${CB}\nyield n }\nexport let t0 = (x) => g(x).next().value`,
  'an arrow in an object literal': `const o = { k: (x) => { ${CB}\nreturn n } }\nexport let t0 = (x) => o.k(x)`,
  'an arrow in a call argument': `const ap = (g, x) => g(x)\nexport let t0 = (x) => ap((x) => { ${CB}\nreturn n }, x)`,
  'an if without braces before the block': `export let t0 = (x) => { if (x > 0) f(x)\n{ n += 10 }\nreturn n }`,
  'a return of the call, the block never reached': `export let t0 = (x) => { if (x > 100) { return f(x)\n{ n += 10 } }\nreturn n + x }`,
  'a member call': `const o = { f }\nexport let t0 = (x) => { o.f(x)\n{ n += 10 }\nreturn n }`,
  'two calls and two blocks': `export let t0 = (x) => { f(x)\n{ n += 10 }\nf(x)\n{ n *= 2 }\nreturn n }`,
  // a bare block is read by the literal's rule, and told from one by where its `{` stands
  'a block': `export let t0 = (x) => { { ${CB} }\nreturn n }`,
  'a labelled block': `export let t0 = (x) => { L: { ${CB} }\nreturn n }`,
  'a block in a block of two labels': `export let t0 = (x) => { L: M: { { ${CB} } }\nreturn n }`,
  'a block of a case': `export let t0 = (x) => { switch (x) { case 3: { ${CB} } }\nreturn n }`,
  'a static block': `let x = 5\nclass S { static { ${CB} } }\nexport let t0 = (y) => n + y`,
}
test('blocks: a call, then a block on the line after it, is two statements', () => {
  for (const [place, src] of Object.entries(CALL_THEN_BLOCK)) agreeRows(place, CB_PRE + src, [''])
})

// A member's body may open on the line after its head: there the `{` is the method's.
test('blocks: a method whose body opens on the line after its head is a method', () => {
  for (const [place, src] of Object.entries({
    'an object method': `const o = { m(a)\n{ return a + 2 } }\nexport let t0 = (x) => o.m(x)`,
    'a second object method': `const o = { k: 1, m(a)\n{ return a + o.k } }\nexport let t0 = (x) => o.m(x)`,
    'a class method': `class K { m(a)\n{ return a + 1 } }\nexport let t0 = (x) => new K().m(x)`,
    'a class method after a field': `class K { k = 5\nm(a)\n{ return a + this.k } }\nexport let t0 = (x) => new K().m(x)`,
    'a static method': `class K { static m(a)\n{ return a + 7 } }\nexport let t0 = (x) => K.m(x)`,
    'a constructor': `class K { constructor(a)\n{ this.a = a } }\nexport let t0 = (x) => new K(x).a`,
    'an object literal in an arrow body': `export let t0 = (x) => { const o = { m(a)\n{ return a + 3 } }\nreturn o.m(x) }`,
    'an object literal returned': `const mk = () => { return { m(a)\n{ return a + 4 } } }\nexport let t0 = (x) => mk().m(x)`,
    'an object literal an arrow answers': `const mk = () => ({ m(a)\n{ return a + 5 } })\nexport let t0 = (x) => mk().m(x)`,
    'an object literal as an argument': `const ap = (o, x) => o.m(x)\nexport let t0 = (x) => ap({ m(a)\n{ return a + 6 } }, x)`,
    'an object literal in an object literal': `const o = { p: { m(a)\n{ return a + 8 } } }\nexport let t0 = (x) => o.p.m(x)`,
  })) agreeRows(place, src, [''])
})

// A const that holds a function's or a class's name is that function to what is prepared
// after it, and holds no value (prepare/handlers.js registerFnAlias). A function declaration
// stands above the module's statements and its body is prepared first: one that reads such
// a const read a name with no storage, "'A' is not in scope". Read early, the const keeps
// its storage (ctx.scope.early).
test('aliases: a function declaration reads a const that holds a class or a function', () => {
  const B = `class B { constructor() { this.n = 0 } get() { return 4 } put(k) { this.n += k } }\n`
  const src = [
    `function mk0() { return new A0() }\nconst A0 = B\nexport let t0 = (x) => mk0().get() + x`,
    `function mk1() { return new A2() }\nconst A1 = B\nconst A2 = A1\nexport let t1 = (x) => mk1().get() + x`,
    `const A3 = B\nfunction mk3() { return new A3() }\nclass S3 { static made = mk3() }\nexport let t2 = (x) => S3.made.get() + x`,
    `const A4 = B\nfunction table4() { const d = new A4(); d.put(3); d.put(4); return d }\nclass S4 { static t = table4() }\nexport let t3 = (x) => S4.t.n + x`,
    `function table5() { const d = new A5(); d.put(3); d.put(4); return d }\nconst A5 = B\nclass S5 { static t = table5() }\nexport let t4 = (x) => S5.t.n + x`,
    `function mk6() { return new A6() }\nlet A6\nA6 = B\nexport let t5 = (x) => mk6().get() + x`,
    `function g7() { return 4 }\nconst A7 = g7\nfunction f7() { return A7() }\nexport let t6 = (x) => f7() + x`,
    `const A8 = B\nconst f8 = () => new A8().get()\nexport let t7 = (x) => f8() + x`,
    // read as a member's object and as a value, not called: a static of the class, a local that holds it
    `class S9 { static of() { return 8 } }\nconst A9 = S9\nfunction mk9() { return A9.of() }\nexport let t8 = (x) => mk9() + x`,
    `const A10 = B\nfunction mk10() { const K = A10; return new K() }\nexport let t9 = (x) => mk10().get() + x`,
    // of a const arrow, which its own statement lifts after the function declared beside it is prepared
    `const g11 = () => 4\nconst A11 = g11\nfunction f11() { return A11() }\nexport let t10 = (x) => f11() + x`,
    `function f12() { return A12() + B12() }\nconst g12 = (k) => 4\nconst A12 = g12\nconst B12 = A12\nexport let t11 = (x) => f12() + x`,
  ].join('\n')
  const whole = B + src, want = oracle(whole)
  for (const optimize of LEVELS) {
    const got = jz(whole, { optimize }).exports
    for (let i = 0; i < 12; i++) is(got['t' + i](3), want['t' + i](3), `t${i} @${optimize}`)
  }
})

// A `const` is written by no one, wherever the write stands: a function declared above it, a pattern, a loop's head,
// the frame of a machine (prepare/scope.js prescanBlockDecls, jzify/generators.js). Each was silently assigned.
test('const: a write is refused where a function above it, a pattern, a loop or a machine makes it', () => {
  for (const src of [
    `function g() { c = 1 } const c = null; export const f = () => { g(); return c }`,
    `export const f = () => { const g = () => { c = 1 }; const c = null; g(); return c }`,
    `function g() { c = 5 } const [c, y] = [1, 2].map(q => q); export const f = () => { g(); return c }`,
    `export const f = () => { const { c } = { c: 1 }; const g = () => { c = 3 }; g(); return c }`,
    `const { c } = { c: 1 }; export const f = () => { [c] = [3]; return c }`,
    `export const f = () => { for (const [c, v] of [[1, 2]]) { const g = () => { c = 4 }; g() } }`,
    `export const f = () => { for (const c of [1, 2]) c = 4 }`,
    `export const f = () => { for (const c in { a: 1 }) c += 'b' }`,
    `export const f = () => { for (const c = 0; c < 2; c++) ; }`,
    `export const f = async () => { const c = 1; await 0; c++; return c }`,
    `export const f = async () => { for (const c of [1, 2]) { await 0; ({ c } = { c: 4 }) } }`,
    `export const f = async () => { const c = null; for await ([c] of [[1]]) ; }`,
    `const c = 0; export function* f() { c = yield 1 }`,
  ]) throws(() => compile(src), /Assignment to const 'c'/, src)
})
test('const: a name shadowed, read above its declaration or bound by a pattern is no write', () => {
  const src = `const [x] = [1].map(q => q)
export let shadowed = () => { { let x = 1; x = 2 } return x }
export let above = () => { const g = () => h(); function h() { return a + b.c + d } const a = 1, b = { c: 2 }, [d] = [3]; { let a = 1; a++ } for (const k of [1, 2]) { let w = k; w++ } return g() }
export let patterns = () => { const [a, [b, c = 2], ...d] = [1, [2], 3, 4].map(q => q); const g = () => a + b + c; { const [a] = [9].map(q => q); let q = a; q++ } return [g(), ...d].join() }
export let rounds = () => { let t = 0; for (let i = 0; i < 7; i++) { const [x, y] = [i, 2].map(q => q); t += x * 10 + y } return t }`
  const want = oracle(src), got = run(src)
  for (const name of Object.keys(want)) is(got[name](), want[name](), name)
})

// `delete` of a name takes nothing away: false for one declared, true for one that is not (ECMA-262 13.5.1.2, a sloppy
// program's). A builtin's own member is not kept as a property, so its delete is refused.
test('delete: a name, and a builtin\'s member', () => {
  is(agreeScript(`var v = 1; function g() {} const f = (p) => { let q = 2; return [delete p, delete q, delete v, delete g, delete nowhere].join() + v + q }; return f(1)`), 'false,false,false,false,true12')
  throws(() => compile(`export let f = (p) => delete p`), /'p' is a name, which strict code cannot delete/)
  for (const place of ['Math.max', 'JSON.parse', 'Array.from']) throws(() => compile(`export let f = () => delete ${place}`), /`delete` of a member of/, place)
})

// An expression in a statement's place is the statements it stands for (src/prepare/sequences.js): a minifier's spelling compiles
// to the code of the one written out.
test('steps: a comma, a choice and a short circuit whose value nobody reads are statements', () => {
  for (const [name, small, whole] of [
    ['a sequence', `(xs, n) => { let s = 0, i = 0, w; for (; i < n; i++) w = xs[i], s += w * w; return s }`,
      `(xs, n) => { let s = 0, i = 0, w; for (; i < n; i++) { w = xs[i]; s += w * w } return s }`],
    ['what a return ends', `(a, b) => { let s = 0; return s = a * 3, s + b }`, `(a, b) => { let s = 0; s = a * 3; return s + b }`],
    ['what a test ends', `(a, b) => { let n; if (n = a - b, n > 1) return n; return 0 }`, `(a, b) => { let n; n = a - b; if (n > 1) return n; return 0 }`],
    ['a short circuit', `(a, b) => { let s = 0, t = 0; a > b && (s = 1, t = a); a < b || (t += 2); return s + t }`,
      `(a, b) => { let s = 0, t = 0; if (a > b) { s = 1; t = a } if (!(a < b)) t += 2; return s + t }`],
    ['a choice', `(a, b) => { let s = 0; a > b ? s = a : a < 0 ? (s = b, s++) : s--; return s }`,
      `(a, b) => { let s = 0; if (a > b) s = a; else if (a < 0) { s = b; s++ } else s--; return s }`],
    ['what opens a loop', `(n) => { let s, i; for (s = n, i = 0; i < 9; i++) s += i * n; return s }`, `(n) => { let s, i; s = n; for (i = 0; i < 9; i++) s += i * n; return s }`],
    ['a throw', `(a) => { try { let e; throw e = a + 1, e * 2 } catch (e) { return e } }`, `(a) => { try { let e; e = a + 1; throw e * 2 } catch (e) { return e } }`],
  ]) is(wat(`export let f = ${small}`), wat(`export let f = ${whole}`), name)
})
test('steps: each runs once, in order, and takes its scope with it', () => {
  const src = `let log = []; const t = (x) => (log.push(x), x), done = (r) => { const out = [r, ...log].join(); log = []; return out }
export const seq = (a) => { t(1), t(2), a && t(3), a || t(4), a ? t(5) : (t(6), t(7)); return done(0) }
export const nested = (a) => { a && (t(1), a > 1 ? (t(2), t(3)) : t(4)) || t(5); return done(0) }
export const heads = (a) => { if (t(1), a) t(2); else t(3), t(4); while (t(5), a-- > 0) t(6), t(7); do t(8), a++; while (a < 1); return t(9), done(a) }
export const bodies = (a) => { for (let i = 0; i < a; i++) t(i), i === 1 && t('one'); for (const k of [1, 2]) t(k), t(-k); for (const k in { p: 1, q: 2 }) t(k), t(k + k); out: for (;;) { t('l'); if (a) break out; a = 1 } return done(a) }
export const closures = (a) => { const fs = []; for (let i = 0; i < 3; i++) fs.push(() => i), a && fs.push(() => i * 10); return done(fs.map((f) => f()).join('-')) }
export const objects = (a) => { let o; ({ o } = { o: a }), t(o); [o] = [a + 1], t(o); (function () { t('f') })(), (() => t('g'))(); return done(o) }
export const missing = (a) => { let u, r = 0; try { a ? u.x : t(1), t(2) } catch (e) { r = e.name } return done(r) }
export const last = (a) => (t(1), a && t(2), a ? t(3) : t(4))
export const directive = (a) => { 'x', t(1), 'y'; ({}), t(2); return done(a) }`
  const want = oracle(src), got = run(src)
  for (const name of Object.keys(want)) for (const a of [0, 1, 2]) is(got[name](a), want[name](a), `${name}(${a})`)
})
// `??` beside `||` or `&&` is a syntax error (ECMA-262 13.13): the source's to say, before a statement of the kind becomes an `if`
test('steps: `??` takes no `||` or `&&` beside it without parentheses', () => {
  for (const src of ['a ?? b || c', 'a || b ?? c', 'a && b ?? c', 'a ?? b && c'])
    for (const at of [`{ ${src}; return 1 }`, src, `{ if (${src}) return 1; return 0 }`])
      throws(() => compile(`export let f = (a, b, c) => ${at}`), /parentheses/, at)
  is(run(`export let f = (a, b) => { let c = 0; (a ?? b) || (c = 1); a ?? (b && (c += 2)); return c }`).f(undefined, 0), 1)
})
// a loop is known by its body where its rounds give their memory back (analyze/frame-effects.js): one whose body is a
// name alone, or folds to nothing, has none, and its test may make a string a round still
test('loops: a test that may make a value, over a body of nothing', () => {
  const src = `export let folded = (x) => { var j; j = x; try { j += 1 } catch (e) { while (4 + j) if (0) {} } return j }
export let run = (x) => { let s = x, n = 0; try { if (x > 1) throw 1 } catch (e) { while ((s + 'a' + n).length < 5 && n++ < 9) if (0) { n = 0 } for (; ('b' + s + n++).length < 6;) ; } return n }
export let named = (x) => { let s = '', n = 0; try { if (x) throw 1 } catch (e) { while ((s += x).length < 40) n; } return s.length + n }`
  const want = oracle(src)
  for (const optimize of levels(0, 2, 3, 'size')) { const got = run(src, { optimize }); for (const name of Object.keys(want)) for (const a of [0, 1, 2, 'ab']) is(got[name](a), want[name](a), `${name}(${a}) at ${optimize}`) }
})
