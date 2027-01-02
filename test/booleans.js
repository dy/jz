// Real-boolean carrier: booleans carry as the cheap 0/1 i32 internally, and a
// real boolean is materialized lazily only where boolean-ness is *observed* —
// the host boundary, typeof, String, JSON.stringify. Branches and arithmetic
// pay nothing. See README "Booleans carry as numbers, surface as booleans".
// The second half pins boolean IDENTITY across untyped carriers — the
// self-compile mother bug.
import test from 'tst'
import { is, ok, throws } from 'tst/assert.js'
import { alike, run, oracle, jz, compile, funcWat } from './util.js'
import { onKernel, levels } from './_matrix.js'

const fn = (code) => run(code).f
const wat = (code) => compile(code, { wat: true, optimize: { watr: false } })
// A boolean-returning export boxes its 0/1 carrier into a FALSE/TRUE NaN atom —
// `(i32.or (i32.const 4) <bit>)` fed to `$__mkptr` — inside its `$f$exp` boundary
// wrapper, the boolean carrier's only footprint.
// (read at level 2, before watr: the default pools the two atoms' constants)
const boxesResult = (code) => /\(func \$f\$exp[\s\S]*?\(select\s+\(f64\.const nan:0x7FF8000500000000\)\s+\(f64\.const nan:0x7FF8000400000000\)/.test(compile(code, { wat: true, optimize: { level: 2, watr: false } }))

test('bool identity: named recursive callbacks preserve raw and boxed false results', () => {
  const src = `
    const has = v => v === 42 || (Array.isArray(v) ? v.some(has)
      : !!v && typeof v === 'object' && Object.values(v).some(has));
    export const f = n => has([{}, {a:1}, {a:{}}, {a:{b:1}}, {a:[1]},
      {a:{b:42}}, {a:[{b:42}]}, {a:null}, [], [false], 42][n]);
  `
  const expected = oracle(src).f
  for (const optimize of levels(0, 1, 2, 3, 'size')) {
    const f = run(src, {optimize}).f
    // Empty containers, nested false, matching leaves, and repeated calls
    // exercise both primitive and boxed Boolean returns through the same ABI.
    for (const n of [0, 1, 2, 2, 3, 4, 5, 6, 7, 8, 9, 10, 2, 5])
      is(f(n), expected(n), `case ${n}, O${optimize}`)
  }
})

test('bool identity: nullable accumulator retains boolean stores', () => {
  for (const init of ['null', 'undefined']) {
    const src = `export function f(n, fail) {
      let value = ${init};
      function update(i) { value = value !== false && i !== fail }
      for (let i = 0; i < n; i++) update(i)
      return [value, typeof value, value === true, value === false, value == null]
    }`
    const expected = oracle(src).f
    for (const optimize of levels(0, 1, 2, 3, 'size')) {
      const f = run(src, {optimize}).f
      for (const [n, fail] of [[0, -1], [3, -1], [3, -1], [3, 1], [0, 0], [3, -1]])
        is(f(n, fail), expected(n, fail), `${init}: O${optimize}, n=${n}, fail=${fail}`)
    }
  }
})

test('bool identity: absent locals and captured callback writes retain Boolean atoms', () => {
  const src = `export function f(n) { const a = [n]; let value;
      a.forEach(x => { value = x === '4' }); return [value, a[0] * 2] }
    export function empty(n, run) { const a = run ? [n] : []; let value;
      a.forEach(x => { value = x === '4' }); return [value, typeof value, value === true, value === false] }
    export function local(k) { let value; if (k) value = k > 1;
      return [value, typeof value, value === true, value === false, String(value), +value] }
    export function element(k) { const a = [true, false]; let value = a[k];
      const read = () => value; return [read(), typeof value, value === true, value === false] }`
  for (const optimize of levels(0, 1, 2, 3, 'size')) {
    const got = jz(src, { optimize }).exports, want = oracle(src), retained = []
    for (const n of ['4', '4', '5', 4, undefined, null, '4']) {
      const result = got.f(n); retained.push([result, want.f(n)])
      is(result, want.f(n), `captured callback O${optimize}`)
    }
    for (const [n, run] of [['4', 0], ['4', 0], ['4', 1], ['5', 1], ['4', 0], ['4', 1]])
      is(got.empty(n, run), want.empty(n, run), `zero-work callback O${optimize}`)
    for (const k of [0, 0, 1, 2, -1, 0, 2]) {
      is(got.local(k), want.local(k), `nullable local O${optimize}`)
      is(got.element(k), want.element(k), `nullable element O${optimize}`)
    }
    for (const [result, expected] of retained) is(result, expected, 'later calls preserve prior Boolean results')
  }
})

test('bool identity: retained absent capture survives write, error and reset', () => {
  const src = `let state;
    export function init() { let value; state = { read: () => value,
      write: x => { if (x < 0) throw new Error('negative'); value = x > 0 }, clear: () => { value = undefined } } }
    export function read() { return [state.read(), typeof state.read(), state.read() === true, state.read() === false] }
    export function write(x) { state.write(x) }
    export function clear() { state.clear() }`
  for (const optimize of levels(0, 1, 2, 3, 'size')) {
    const got = jz(src, { optimize }).exports, want = oracle(src)
    for (let i = 0; i < 2; i++) {
      got.init(); want.init(); is(got.read(), want.read(), `absent initial capture O${optimize}`)
      for (const x of [1, 1, 0, 1]) { got.write(x); want.write(x); is(got.read(), want.read(), 'write/change/repeat') }
      throws(() => got.write(-1), /negative/); throws(() => want.write(-1), /negative/)
      is(got.read(), want.read(), 'throw leaves the prior Boolean intact')
      got.clear(); want.clear(); is(got.read(), want.read(), 'reset restores undefined')
      got.write(0); want.write(0); is(got.read(), want.read(), 'a valid write after error and reset keeps false')
    }
  }
})

// Surface as a real boolean at the host boundary

test('bool: literal true/false decode at boundary', () => {
  is(fn('export let f = () => true')(), true)
  is(fn('export let f = () => false')(), false)
})

test('bool: relational operators surface as boolean', () => {
  is(fn('export let f = (a, b) => a < b')(1, 2), true)
  is(fn('export let f = (a, b) => a <= b')(2, 2), true)
  is(fn('export let f = (a, b) => a > b')(2, 3), false)
  is(fn('export let f = (a, b) => a >= b')(2, 3), false)
})

test('bool: equality operators surface as boolean', () => {
  is(fn('export let f = (a, b) => a == b')(1, 1), true)
  is(fn('export let f = (a, b) => a != b')(1, 2), true)
  is(fn('export let f = (a, b) => a === b')(1, 1), true)
  is(fn('export let f = (a, b) => a !== b')(1, 2), true)
})

test('bool: logical not surfaces as boolean', () => {
  is(fn('export let f = () => !0')(), true)
  is(fn('export let f = () => !1')(), false)
  is(fn('export let f = (x) => !x')(5), false)
})

test('bool: stored logical guards preserve false beside pointer values', () => {
  for (const value of ['[1]', '{ x: 1 }', 'new Map()']) {
    const body = `const p = x > 0 && ${value}; return !p`
    const expected = Function('x', body)
    for (const optimize of levels(0, 2, 3)) {
      const f = jz(`export let f = x => { ${body} }`, { optimize }).exports.f
      for (const x of [-1, 0, 1]) is(f(x), expected(x), `${value}, ${x}, O${optimize}`)
    }
  }
})

test('bool: Boolean() surfaces as boolean', () => {
  is(fn('export let f = () => Boolean(5)')(), true)
  is(fn('export let f = () => Boolean(0)')(), false)
  is(fn('export let f = () => Boolean()')(), false)
})

// typeof observes a real boolean

test('bool: typeof of a runtime comparison is "boolean"', () => {
  is(fn('export let f = (x) => typeof (x > 0)')(5), 'boolean')
  is(fn('export let f = (a, b) => typeof (a === b)')(1, 1), 'boolean')
})

test('bool: typeof of a literal boolean is "boolean"', () => {
  is(fn('export let f = () => typeof true')(), 'boolean')
  is(fn('export let f = () => typeof false')(), 'boolean')
})

// String / JSON.stringify observe a real boolean

test('bool: String() of a comparison is "true"/"false"', () => {
  is(fn('export let f = (x) => String(x > 0)')(5), 'true')
  is(fn('export let f = (x) => String(x > 0)')(-5), 'false')
})

test('bool: JSON.stringify observes boolean', () => {
  is(fn('export let f = (x, y) => JSON.stringify(x < y)')(1, 2), 'true')
  is(fn('export let f = () => JSON.stringify([true])')(), '[true]')
})

// Cheap carrier — branch & arithmetic positions pay nothing

test('bool: comparison in branch position works without boxing', () => {
  is(fn('export let f = (a, b) => { if (a < b) return 1; return 0 }')(1, 2), 1)
  ok(!boxesResult('export let f = (a, b) => { if (a < b) return 1; return 0 }'),
    'branch-position comparison stays the cheap carrier — no boxed result')
})

test('bool: comparisons sum arithmetically as 0/1', () => {
  is(fn('export let f = (a, b, c, d) => (a < b) + (c < d)')(1, 2, 3, 2), 1)
  is(fn('export let f = (a, b, c, d) => (a < b) + (c < d)')(1, 2, 2, 3), 2)
  ok(!boxesResult('export let f = (a, b, c, d) => (a < b) + (c < d)'),
    'arithmetic over comparisons stays the cheap carrier — no boxed result')
})

test('bool: boolean-returning export is the only boxed-result footprint', () => {
  ok(boxesResult('export let f = (a, b) => a < b'), 'boolean export marks "r":1')
  ok(boxesResult('export let f = (x) => Boolean(x)'), 'Boolean() export marks "r":1')
  ok(!boxesResult('export let f = (a, b) => a + b'), 'number export has no i64 result')
})

test('bool: boolean export boxes the clean carrier without __is_truthy', () => {
  // The inner func's f64 result is a clean 0/1 carrier — never a NaN-atom — so the
  // export thunk extracts the bit with a single f64.ne and selects the atom directly.
  // The full __is_truthy NaN-discrimination would be dead weight on every boolean
  // export; pin its absence so the wrapper can't silently regrow it.
  ok(!/__is_truthy/.test(wat('export let f = (a, b) => a < b')),
    'relational export skips the __is_truthy truthy-derivation')
  ok(!/__is_truthy/.test(wat('export let f = (a, b) => a === b')),
    'equality export skips the __is_truthy truthy-derivation')
})

test('bool: a value && or || tests its left operand by the kind the summary proves', () => {
  // `(fn = tbl[i]) && fn(x)` yields its left operand where it is falsy: a
  // closure or nothing is truthy unless nullish, the question a condition
  // asks of it too (toBool), with no NaN discrimination.
  const src = `const tbl = []
    tbl[3] = (x) => x + 1
    tbl[5] = (x) => x * 2
    export function f(i, x) { let fn; return (fn = tbl[i | 0]) && fn(x) }
    export function g(i, x) { let fn; return ((fn = tbl[i | 0]) && fn(x)) || -1 }`
  // the generic test, inlined at the speed tier, compares with the empty string
  const text = compile(src, { wat: true, optimize: 'speed' })
  for (const name of ['f', 'g']) ok(!/0x7FFA400000000000|__is_truthy/i.test(funcWat(text, name)), `${name}: the closure-or-nothing operand skips the generic test`)
  const host = oracle(src)
  for (const optimize of levels(0, 2, 'speed', 'size')) {
    const m = run(src, { optimize })
    for (const i of [0, 3, 5, 9]) is([m.f(i, 4), m.g(i, 4)], [host.f(i, 4), host.g(i, 4)], `i ${i} at ${optimize}`)
  }
})

test('bool: a string or nothing, and a number or a string, test by kind', () => {
  // truthy: a string other than the empty one; beside it a number other than 0 and NaN
  const src = `const pick = (i) => i === 1 ? 'ab' : i === 2 ? '' : i === 3 ? 'x'.slice(1) : undefined
    const mix = (i) => i === 1 ? 'ab' : i === 2 ? '' : i === 3 ? 0 : i === 4 ? NaN : i === 5 ? -0 : i === 6 ? 7 : undefined
    export function f(i) { return pick(i | 0) ? 1 : 0 }
    export function g(i) { const v = mix(i | 0); return v ? 2 : 3 }
    export function h(i) { let op = i > 4 ? mix(i | 0) : pick(i | 0); for (let k = 0; k < 2; k++) if (op) return k; return -1 }
    // an array, an object or nothing: truthy unless nullish
    const box = (i) => i === 1 ? [0] : i === 2 ? { a: 0 } : i === 3 ? [] : i === 4 ? null : undefined
    export function k(i) { return box(i | 0) ? 4 : 5 }`
  const text = compile(src, { wat: true, optimize: { level: 'speed', sourceInline: false } })
  for (const name of ['f', 'g', 'k']) ok(!/0x7FFA400000000000[^]*0x7FF8000100000000|__is_truthy/i.test(funcWat(text, name)), `${name}: no generic test`)
  const host = oracle(src)
  for (const optimize of levels(0, 2, 'speed', 'size')) {
    const m = run(src, { optimize })
    for (let i = 0; i < 8; i++) is([m.f(i), m.g(i), m.h(i), m.k(i)], [host.f(i), host.g(i), host.h(i), host.k(i)], `i ${i} at ${optimize}`)
  }
})

test('bool: host boolean coerces to 0/1 in arithmetic', () => {
  is(fn('export let f = (b) => b + 0')(true), 1)
  is(fn('export let f = (b) => b + 0')(false), 0)
  is(fn('export let f = (b) => +b')(true), 1)
  is(fn('export let f = (b) => +b')(false), 0)
})

// Honest limitations — the carrier only appears where statically provable.
// Pinned so the README's stated boundaries can't drift silently.

test('bool: value-preserving &&/|| carry the boolean atom across the boundary (gap CLOSED)', () => {
  // Was a documented gap: `5 && true` crossed as raw 1 (the value-preserving
  // merge collapsed the BOOL arm to its numeric carrier). Closed by the
  // ambiguous-BOOL-merge identity work: a merge with a statically-BOOL arm and a
  // NUMBER sibling boxes the BOOL arm at identity/boundary escapes, so the atom
  // survives to JS exactly.
  is(fn('export let f = () => 5 && true')(), true)
  is(fn('export let f = () => 0 || true')(), true)
  is(fn('export let f = () => 5 && 3')(), 3)
  is(fn('export let f = () => true && 5')(), 5)
})

test('bool: identical ambiguous merge duplicated across return branches (quarantine CLOSED)', () => {
  // The carrier-invariant design's quarantined anomaly: { if(s){return M}
  // return M } with M = ((x>0)&&1) duplicated in both branches once returned
  // 0 for BOTH arguments.
  const src = 'export let f = (s, x) => { if (s) { return ((x>0)&&1) } return ((x>0)&&1) }'
  for (const optimize of levels(0, 2, 3)) {
    const f = jz(src, { optimize }).exports.f
    is(f(true, 5), 1, `O${optimize} taken branch, truthy merge`)
    is(f(true, -5), false, `O${optimize} taken branch, false atom survives`)
    is(f(false, 5), 1, `O${optimize} fallthrough branch, truthy merge`)
    is(f(false, -5), false, `O${optimize} fallthrough branch, false atom survives`)
  }
})

test('bool: bare boolean read from a container decodes as a real boolean', () => {
  // Was a documented gap (bare return crossed as the raw 1/0 carrier instead of
  // proving BOOL at the boundary) — closed as a side effect of the member-
  // compound-assign BigInt fix (2^62 boundary ledger entry): narrowValResults/
  // narrowBoolResults (src/compile/narrow.js), the function-return-kind
  // pre-pass, now installs the function's own analyzeBody(body).flatObjects
  // before resolving a `.`/`[]` return tail's kind — previously it ran before
  // ctx.func.flatObjects was populated for the function under examination, so
  // a proven-BOOL (or BIGINT — see statements.js) flat array/object element's
  // return tail read as unproven and kept the raw Number carrier.
  is(fn('export let f = () => { let a = [true, false]; return a[0] }')(), true)
  is(fn('export let f = () => { let a = [true, false]; return typeof a[0] }')(), 'boolean')
})

test('bool: throw/catch preserve boolean identity (audit-#12, was WRONG)', () => {
  // src/compile/emit.js 'throw' emitter used `asF64(emit(expr))` — a raw
  // numeric box, the 18th unnamed site of bridge.js storedValue's
  // "boxed-value slot" gap (see the emitter's own doc comment).
  const cases = [
    ['export let f = () => { let r; try { throw true } catch (e) { r = typeof e } return r }', 'boolean'],
    ['export let f = () => { let r; try { throw true } catch (e) { r = e === true } return r }', true],
    ['export let f = () => { let r; try { throw false } catch (e) { r = e === false } return r }', true],
    ['export let f = () => { let b = true; let r; try { throw b && false } catch (e) { r = e === false } return r }', true],
    ['export let f = () => { let b = true; let r; try { throw b || false } catch (e) { r = e === true } return r }', true],
  ]
  for (const [src, want] of cases) for (const optimize of levels(0, 1, 2, 3))
    is(jz(src, { optimize }).exports.f(), want, `O${optimize} ${src}`)
})

test('bool: RegExp flag getters preserve boolean identity (audit-#12, was WRONG)', () => {
  // module/regex.js's `.regex:global`/etc. getters emitted a raw `f64.const
  // 0/1` instead of the boxed TRUE/FALSE atom: `regexp.global === true`
  // bit-compared a plain NUMBER against the atom and always read false. The
  // flag is a compile-time-known constant, so this now emits TRUE_IR/
  // FALSE_IR directly (test262 literals/regexp/S7.8.5_A3.1_T1..T6).
  const src = `export let f = () => {
    let re = /(?:)/g
    return (re.global === true ? 1 : 0) * 100 + (re.ignoreCase === false ? 1 : 0) * 10 + (re.multiline === false ? 1 : 0)
  }`
  for (const optimize of levels(0, 1, 2, 3)) is(jz(src, { optimize }).exports.f(), 111, `O${optimize}`)
})

test('bool: strict-eq boxes a short-circuited BOOL arm even when the sibling arm is unresolved (audit-#12, was WRONG)', () => {
  // (test262 logical-or/S11.11.2_A4_T4: a side of no known kind never holds a
  // Boolean's raw bit, emit/logical.js choiceValue)
  const cases = [
    'export let f = () => (true || undefined) === true',
    'export let f = () => (true || null) === true',
  ]
  for (const src of cases) for (const optimize of levels(0, 1, 2, 3))
    is(jz(src, { optimize }).exports.f(), true, `O${optimize} ${src}`)
})

// Boolean identity across untyped carriers
//
// Strict equality against a bool literal on an unknown operand compares atom BITS
// (emitStrictEq) — `1 === true` is false, exactly ES; BOOL∪NUMBER merges
// deliberately stay raw (the 0/1 IS the ToNumber image — VT['?:'] carries NUMBER
// there).

const LEVELS = levels(false, 2)

test('bool identity: containers round-trip the atom', async () => {
  const SRC = `
  export const probe = () => {
    const fe = Object.fromEntries([['f', false], ['t', true]])
    const m1 = new Map([['k', false]])
    const m2 = new Map(); m2.set('k', true)
    const h = {}; const dk = 'dk'; h[dk] = false
    const pairs = [['k', false]]
    const a = [0]; a[0] = true
    const p = []; p.push(false)
    return [
      typeof fe.f, String(fe.f), typeof fe.t,
      typeof m1.get('k'), typeof m2.get('k'),
      typeof h[dk], typeof pairs[0][1], typeof a[0], typeof p[0],
    ].join('|')
  }`
  for (const optimize of LEVELS) {
    const { probe } = await run(SRC, { memory: 256, optimize })
    is(probe(), 'boolean|false|boolean|boolean|boolean|boolean|boolean|boolean|boolean', `optimize:${optimize}`)
  }
})

test('bool identity: strict-eq is identity, loose stays ToNumber', async () => {
  const SRC = `
  export const probe = () => {
    const fe = Object.fromEntries([['f', false]])
    const g = (x) => x === true          // mixed-site param: g(true) and g(1)
    return [
      1 === true ? 'X' : 'ok',           // ES: false
      0 === false ? 'X' : 'ok',
      fe.f === false ? 'ok' : 'X',       // boxed false IS false
      fe.f !== false ? 'X' : 'ok',       // the resolveOptimize gate shape
      fe.f == 0 ? 'ok' : 'X',            // loose: ToNumber(false) == 0
      g(true) ? 'ok' : 'X',
      g(1) ? 'X' : 'ok',
    ].join('|')
  }`
  for (const optimize of LEVELS) {
    const { probe } = await run(SRC, { memory: 256, optimize })
    is(probe(), 'ok|ok|ok|ok|ok|ok|ok', `optimize:${optimize}`)
  }
})

test('bool identity: mixed ?:/&&/||/?? merges box the bool arm, numeric mixes stay raw', async () => {
  const SRC = `
  export const probe = (n, s) => {
    const a = []
    for (let i = 0; i < n; i++) a.push(i ? true : [7, 8])   // watr's rec-type marker shape
    const v = s || false
    const w = s && true
    const u = s ?? false
    return [
      typeof a[1], a[1] === true ? 'ok' : 'X',
      typeof v, String(v), v === false ? 'eqF' : 'neF',
      typeof w,
      typeof u,
      String(1 + (n > 0 ? 1 : n > -1)),        // BOOL∪NUMBER: raw, arithmetic exact
      String((n > 0 ? true : 'x')),            // BOOL∪STRING: identity kept
    ].join('|')
  }`
  for (const optimize of LEVELS) {
    const { probe } = await run(SRC, { memory: 256, optimize })
    is(probe(2, ''), 'boolean|ok|boolean|false|eqF|string|string|2|true', `optimize:${optimize} falsy`)
    is(probe(2, 'x'), 'boolean|ok|string|x|neF|boolean|string|2|true', `optimize:${optimize} truthy`)
  }
})

test('bool identity: preset-table idiom (the kernel divergence chain)', async () => {
  // KERNEL DEBT (2026-07-21a, BindingId wave): the number-level row diverges
  // through the kernel (probe('1') hits the ALL_ON copy — dynamic numeric-key
  // table lookup on a string param's JSON.parse result; same string-param
  // inference class as feature-gating's JSON.parse skip). Native leg owns this
  // pin until the class is burned down; do not widen this skip.
  if (onKernel()) return
  // resolveOptimize's exact shape: fromEntries -> freeze -> spread -> number
  // level from JSON.parse -> `=== true` branch test -> `!== false` pass gates.
  const SRC = `
  const NAMES = ['cseScalarLoad', 'propagateLocals', 'treeshake', 'fusedRewrite']
  const ALL_ON = Object.freeze(Object.fromEntries(NAMES.map(n => [n, true])))
  const ALL_OFF = Object.freeze(Object.fromEntries(NAMES.map(n => [n, false])))
  const P1 = Object.freeze({ ...ALL_OFF, treeshake: true, fusedRewrite: true })
  const TABLE = Object.freeze({ 0: ALL_OFF, 1: P1, 2: ALL_ON })
  const resolve = (opt) => {
    if (opt === false || opt === 0) return { ...ALL_OFF }
    if (opt === true || opt == null) return { ...TABLE[2] }
    if (typeof opt === 'number' || typeof opt === 'string') return { ...(TABLE[String(opt)] || TABLE[2]) }
    return { ...ALL_OFF }
  }
  export const probe = (optJSON) => {
    const cfg = resolve(JSON.parse(optJSON))
    return [
      cfg.cseScalarLoad !== false ? 'ON' : 'off',
      cfg.treeshake ? 'on' : 'OFF',
      Object.keys(cfg).length,
    ].join('|')
  }`
  for (const optimize of LEVELS) {
    const { probe } = await run(SRC, { memory: 256, optimize })
    is(probe('1'), 'off|on|4', `optimize:${optimize} number level (JSON.parse('1') must NOT hit === true)`)
    is(probe('"1"'), 'off|on|4', `optimize:${optimize} string level`)
    is(probe('true'), 'ON|on|4', `optimize:${optimize} literal true takes the === true branch (frozen TABLE[2] literal read)`)
    is(probe('0'), 'off|OFF|4', `optimize:${optimize} zero level`)
  }
})

test('bool identity: dyn-spread literal bool props keep the atom (=== true survives)', async () => {
  // The rotateLoops loss: {...fromEntries(...), rotateLoops: true} lowers via
  // emitDynamicSpread (unknown spread source → HASH); its explicit `k: v` writes
  // stored `emit(v)` RAW — a literal true landed as 1.0 bits, not the TRUE atom —
  // so every `cfg.flag === true` gate read false and speed-tier passes silently
  // dropped in-kernel (sum|3 rotation, O3 preset flags).
  const SRC = `
  const AO = Object.fromEntries([['p', true]])
  const P = { ...AO, a: true, b: false, s: 'speed', n: 16 }
  export const probe = () => [
    P.a === true ? 'A' : 'x', P.b === false ? 'B' : 'x',
    P.p === true ? 'P' : 'x', P.s === 'speed' ? 'S' : 'x', P.n === 16 ? 'N' : 'x',
    P.a ? 't' : 'x', typeof P.a,
  ].join('|')`
  for (const optimize of LEVELS) {
    const { probe } = await run(SRC, { memory: 256, optimize })
    is(probe(), 'A|B|P|S|N|t|boolean', `optimize:${optimize}`)
  }
})

test('bool identity: typed-array element writes ToNumber the box', async () => {
  const SRC = `
  export const probe = () => {
    const f = new Float64Array(2), u = new Uint8Array(2)
    const k = 0
    f[k] = true; u[k] = true      // dyn index defeats the inline typed store
    f[1] = false; u[1] = false
    return [f[0], f[1], u[0], u[1]].join('|')
  }`
  for (const optimize of LEVELS) {
    const { probe } = await run(SRC, { memory: 256, optimize })
    is(probe(), '1|0|1|0', `optimize:${optimize}`)
  }
})

test('bool identity: JSON, truthiness, arithmetic on boxed bools', async () => {
  const SRC = `
  export const probe = () => {
    const fe = Object.fromEntries([['f', false], ['t', true]])
    return [
      JSON.stringify({ a: false, b: [true] }),
      fe.t ? 'T' : 'X', fe.f ? 'X' : 'F',    // truthiness of boxed atoms
      fe.t + 1, fe.f + 1,                    // ToNumber through the box
      [false, true].indexOf(true),
      [false].includes(false) ? 'inc' : 'X',
    ].join('|')
  }`
  for (const optimize of LEVELS) {
    const { probe } = await run(SRC, { memory: 256, optimize })
    is(probe(), '{"a":false,"b":[true]}|T|F|2|1|1|inc', `optimize:${optimize}`)
  }
})

// A boolean that may be nullish is not statically boolean.
test('bool identity: a boolean-or-null result keeps null apart from false and true', () => {
  const SRC = `
  const tri = n => n === 1 ? true : n === 0 ? false : null
  export let f = (n) => { const t = tri(n); return (t === true ? 1 : 0) + (t === false ? 2 : 0) + (t !== false ? 4 : 0) + (t === null ? 8 : 0) + (t == null ? 16 : 0) }
  export let g = (n) => { const t = tri(n); return (t == false ? 1 : 0) + (t == 0 ? 2 : 0) + (t == 1 ? 4 : 0) + (t != true ? 8 : 0) }
  export let fold = (idx) => { if (idx > 1) return idx * 8; return 7 }`
  const host = oracle(SRC)
  for (const optimize of levels(false, 1)) {
    const ex = run(SRC, { memory: 256, optimize })
    for (const n of [1, 0, 2]) { is(ex.f(n), host.f(n), `=== O${optimize || 0} tri(${n})`); is(ex.g(n), host.g(n), `== O${optimize || 0} tri(${n})`) }
    is(ex.fold(2), 16, `the guarded return survives (O${optimize || 0})`)
  }
})

// Strict equality of a certain number against a value the program cannot type
// statically converts nothing. The number-beside-unknown arm shared loose
// `==`'s ToNumber lowering, so `b[1] === 0` read a parsed WAT immediate '0'
// as equal: the kernel's peephole folded `(i32.or x (i32.const 0))` where
// native kept it (the string-equality template's byte divergence). Every
// carrier kind, both operand orders, negated, and a join whose boolean arm
// would collapse to a raw 0/1, against the JS oracle.
test('bool identity: strict equality of a number against an untyped operand converts nothing', () => {
  const SRC = `const box = (v) => [v][0]
  const node = (v) => ['i32.const', v]
  export const strict = () => {
    const vals = [box('0'), box(''), box(' '), box('1'), box(true), box(false), box(null), box(undefined), box(0), box(1), box(0n), box([0])]
    return vals.map(v => (v === 0 ? 1 : 0) + (0 === v ? 2 : 0) + (v !== 0 ? 4 : 0) + (v === 1 ? 8 : 0) + (1 !== v ? 16 : 0)).join(',')
  }
  const imm = ['0', 0, 1, '1']
  export const member = (i) => { const b = node(imm[i]); return (b[1] === 0 ? 1 : 0) + (b[1] !== 0 ? 2 : 0) + (b[1] === 1 ? 4 : 0) }
  export const join = (a, b) => {
    const o = { a: box(a), b: box(b) }
    return ((o.a > 0 || o.b) === 1 ? 1 : 0) + ((o.a > 0 || o.b) !== 1 ? 2 : 0) + ((o.a > 0 && o.b) === 0 ? 4 : 0) + ((o.a > 0 || o.b) === true ? 8 : 0)
  }`
  const host = oracle(SRC)
  for (const optimize of levels(false, 1, 2)) {
    const ex = run(SRC, { memory: 256, optimize })
    is(ex.strict(), host.strict(), `boxed carriers O${optimize || 0}`)
    for (const i of [0, 1, 2, 3]) is(ex.member(i), host.member(i), `member holding imm[${i}] O${optimize || 0}`)
    for (const [a, b] of [[1, 1], [0, 1], [1, 0], [0, 0], [1, 'x'], [0, 'x']]) is(ex.join(a, b), host.join(a, b), `join(${a}, ${JSON.stringify(b)}) O${optimize || 0}`)
  }
})

// A boolean the analysis marks nullable (a builtin's result, `la.has(a)`, fails
// closed) keeps its raw 0/1 carrier; strictly compared with a value the program
// cannot kind (`lb.has(b)`, lb a slot value: its result is an atom) it enters
// the dynamic compare as its atom, as it would enter any untyped carrier.
test('bool identity: a nullable boolean beside an unkinded boolean compares strictly as its atom', () => {
  const SRC = `const namesOf = (fn) => { const names = new Set(); for (const n of fn) if (typeof n === 'string') names.add(n); return names }
  const equalBodies = (fa, la, fb, lb) => {
    const eq = (a, b) => {
      const as = typeof a === 'string', bs = typeof b === 'string'
      if (as || bs) {
        if (!as || !bs) return false
        const al = la.has(a), bl = lb.has(b)
        if (al !== bl) return false
        if (al === bl) { if (!al) return a === b; return true }
        return false
      }
      return a === b
    }
    for (let i = 0; i < fa.length; i++) if (!eq(fa[i], fb[i])) return false
    return true
  }
  export const dedup = () => {
    const fns = [['$a', '$b'], ['$c', '$d'], ['x', 'y'], ['x', 'z']]
    const buckets = []
    let dup = 0
    for (const fn of fns) {
      const locals = namesOf(fn)
      let hit = false
      for (const cand of buckets) if (equalBodies(fn, locals, cand.fn, cand.locals)) { hit = true; break }
      if (hit) dup++; else buckets.push({ fn, locals })
    }
    return dup
  }
  export const pair = (k) => { const s = new Set([1]); const o = { t: new Set([1]) }; const al = s.has(k), bl = o.t.has(1); return (al === bl ? 1 : 0) + (al !== bl ? 2 : 0) + (bl === al ? 4 : 0) + (al == bl ? 8 : 0) }`
  const host = oracle(SRC)
  for (const optimize of levels(false, 1, 2)) {
    const ex = run(SRC, { memory: 256, optimize })
    is(ex.dedup(), host.dedup(), `dedup O${optimize || 0}`)
    for (const k of [1, 2]) is(ex.pair(k), host.pair(k), `pair(${k}) O${optimize || 0}`)
  }
})

// Loose `==` between values the program cannot type statically: a boolean
// beside a number converts (`true == 1`, `false == 0`), null and undefined
// are equal to each other alone, a boolean is not a string.
test('bool identity: dynamic loose equality converts a boolean beside a number', () => {
  const SRC = `const box = (v) => [v][0]
  export const probe = () => {
    const t = box(true), f = box(false), one = box(1), zero = box(0), s = box('x'), n = box(null), u = box(undefined)
    return [t == one, f == zero, t == zero, one == t, f == n, t == s, n == u, t == t, t != one, one != t, f != zero, u == zero].map(x => x ? 1 : 0).join('')
  }`
  for (const optimize of LEVELS) {
    const { probe } = run(SRC, { memory: 256, optimize })
    is(probe(), '110100110000', `optimize:${optimize}`)
  }
})

// Loose `==` of a value the program cannot kind against a number or a
// boolean it can (a literal, a proven local, a comparison result): the
// boolean atom converts on either side (`true == 1`, `x == true` with x
// holding true), a boxed BigInt compares mathematically, null and undefined
// equal no number; `!=` negates.
test('bool identity: loose equality of a number or boolean against any converts; strict stays identity', () => {
  const PARTNERS = ['1', '0', '2', '-0', 'NaN', 'true', 'false', 'k > 0', 'k === 0', 'null', 'undefined']
  const table = (X) => `[${PARTNERS.flatMap(p => [`${X} == ${p}`, `${p} == ${X}`, `${X} != ${p}`, `${X} === ${p}`, `${p} === ${X}`]).join(', ')}].map(v => v ? 1 : 0).join('')`
  const VALUES = ['true', 'false', '1', '0', '2', 'null', 'undefined', "'1'", '1n', '0n']
  const SRC = (V) => `const box = (v) => [v][0]
  export const f = (k) => { const x = box(${V}); return ${table('x')} }
  export const g = (k) => { const x = box(${V}), y = box(${V}); return [x == y, x === y, x != y, x !== y, box(true) === box(1), box(1) === box(true), box(false) === box(0), box(true) == box(1), box(0n) === box(0), box(0n) == box(0), box(0n) == box(false), box(0n) === box(false)].map(v => v ? 1 : 0).join('') }`
  for (const V of VALUES) {
    const src = SRC(V)
    const host = oracle(src)
    for (const optimize of LEVELS) {
      const ex = run(src, { memory: 256, optimize })
      for (const k of [0, 1]) {
        const got = ex.f(k), want = host.f(k)
        const at = got === want ? -1 : [...got].findIndex((c, i) => c !== want[i])
        const where = at < 0 ? '' : ` ${['==', '== (reversed)', '!=', '===', '=== (reversed)'][at % 5]} ${PARTNERS[Math.floor(at / 5)]}`
        is(got, want, `any ${V}${where} (k=${k}, optimize:${optimize})`)
        is(ex.g(k), host.g(k), `any ${V} against any (k=${k}, optimize:${optimize})`)
      }
    }
  }
})

// `Number` and `Boolean` as values convert (`.map(Number)` of strings and
// booleans, `.map(Boolean)`); the identity arrow they lowered to served
// `.filter(Boolean)` alone. (A boolean's identity through a closure result
// into an array is the carrier family's, pinned elsewhere: truthiness here.)
test('bool identity: Number and Boolean as values convert', () => {
  const SRC = `const box = (v) => [v][0]
  export const probe = () => [[true, false].map(Number).join(','), [box(true), box('2.5'), null].map(Number).join(','), [0, 1, '', 'a', null].filter(Boolean).length, [2, 0, 'a', ''].map(Boolean).map(x => x ? 'T' : 'F').join('')].join('|')`
  for (const optimize of LEVELS) {
    const { probe } = run(SRC, { memory: 256, optimize })
    is(probe(), '1,0|1,2.5,0|2|TFTF', `optimize:${optimize}`)
  }
})

// A boolean produced inside an array builtin's inline callback (`map`, the
// fused filter→map and map→filter, `Array.from`'s mapper) stored raw 0/1;
// a boolean lane of a multi-value return (`return [v, 1]`) converted to a
// number; a typed array's `map` stored a closure's boolean atom as NaN. The
// host decodes each result, so the check is what it reads back.
test('bool identity: a boolean result reaches an array as itself, through a callback, a lane and a typed store', () => {
  const SRC = `function receiver() { return new Float64Array([2, 3]) }
  export function lanes(x) { const v = x > 1; return [v, 1] }
  export function lanesSome() { let value = receiver().some(x => x === 3); return [value, 1] }
  export function mapped(x) { return [3, 0].map(y => y > x) }
  export function negated() { return [1, 0].map(y => !y) }
  export function mixed(x) { return [3, 0].map(y => y > x ? 1 : false) }
  export function filterMap(x) { return [3, 0, 5].filter(y => y > 1).map(y => y > x) }
  export function mapFilter(x) { return [3, 0, 5].map(y => y > x).filter(y => y === true) }
  export function from(x) { return Array.from([3, 0], y => y > x) }
  export function sorted(x) { return [3, 0].map(y => y > x).sort() }
  export function typedMap(x) { return new Float64Array([1, 0]).map(y => y > x) }
  export function kinds(x) { return [3, 0].map(y => y > x).map(v => typeof v).join(',') }`
  const host = oracle(SRC)
  for (const optimize of LEVELS) {
    const ex = jz(SRC, { memory: 256, optimize }).exports
    for (const name of Object.keys(host)) {
      const got = ex[name](2), want = host[name](2)
      is(Array.isArray(want) || ArrayBuffer.isView(want) ? Array.from(got) : got, Array.isArray(want) || ArrayBuffer.isView(want) ? Array.from(want) : want, `${name} optimize:${optimize}`)
    }
  }
})

// A read of an array of Booleans past its end, or at a hole of it, is undefined, and stays
// undefined in whatever takes it: a push, a literal's element, a field, a Map's value or key, a
// Set, an argument, a result, a store, `??`, JSON, and as the receiver of a method, where it
// throws (ECMA-262 10.4.2 an Array's own elements are its index keys: a key it lacks reads
// undefined, 10.1.8.1 OrdinaryGet; 13.3.2.1 a missing receiver is a TypeError). The elements'
// kind is a fact of the elements; the read took it for its own, and a Boolean's carrier is made
// by truthiness, where undefined is `false` (kind/val-type-of.js VT['[]']: a Boolean read that
// may miss has no kind). A BigInt and a Number beside it ride along.
const MISSING_BOOL = `
  const g = [true, false]
  const h = [true, , false]
  const o = { a: true }
  const id = (x) => x
  let k = 5
  export const push = () => { const a = []; a.push(g[k]); return String(a[0]) }
  export const pushH = () => { const a = []; for (let i = 0; i < h.length; i++) a.push(h[i]); return a.map(x => String(x)).join() }
  export const lit = () => { const a = [g[k], g[0]]; return String(a[0]) }
  export const obj = () => { const r = { v: g[k] }; return String(r.v) }
  export const objH = () => { let s = ''; for (let i = 0; i < h.length; i++) { const r = { v: h[i] }; s += String(r.v) } return s }
  export const map = () => { const m = new Map(); m.set('a', g[k]); return String(m.get('a')) }
  export const mapKey = () => { const m = new Map(); m.set(g[k], 1); return String(m.has(undefined)) + String(m.has(false)) }
  export const set = () => { const m = new Set(); m.add(g[k]); return String(m.has(undefined)) + String(m.has(false)) }
  export const arg = () => String(id(g[k]))
  export const ret = () => { const f = () => g[k]; return String(f()) }
  export const recv = () => { try { return g[k].toString() } catch (e) { return 'threw' } }
  export const recvV = () => { try { return String(g[k].valueOf()) } catch (e) { return 'threw' } }
  export const store = () => { const a = [true]; a[0] = g[k]; return String(a[0]) }
  export const field = () => { const r = { v: true }; r.v = g[k]; return String(r.v) }
  export const tern = () => String(k > 2 ? g[k] : true)
  export const nullish = () => String(g[k] ?? 'none')
  export const eq = () => g[k] === undefined
  export const eqF = () => g[k] === false
  export const str = () => \`\${g[k]}\`
  export const plus = () => '' + g[k]
  export const json = () => JSON.stringify([g[k]])
  export const spread = () => { const a = [...h]; return String(a[1]) }
  export const dyn = () => { const r = {}; r['x' + k] = g[k]; return String(r['x5']) }
  export const cb = () => h.map(x => x).length
  export const closure = () => { const v = g[k]; const f = () => v; return String(f()) }
  export const letv = () => { let v = true; v = g[k]; return String(v) }
  export const glob = () => { gv = g[k]; return String(gv) }
  let gv = true
  export const optF = () => { const f = (b = true) => b; return String(f(g[k])) }
  export const destr = () => { const [a, b, c] = g; return String(c) }
  export const fieldO = () => { const r = { v: o.b }; return String(r.v) }`

test('bool identity: a Boolean element\'s read that may miss is undefined wherever it lands', () => {
  for (const src of [MISSING_BOOL, MISSING_BOOL.replace('[true, false]', '[1n, 2n]').replace('[true, , false]', '[1n, , 2n]'), MISSING_BOOL.replace('[true, false]', '[1.5, 0]').replace('[true, , false]', '[1.5, , 0]')]) {
    const host = oracle(src)
    for (const optimize of levels(0, 1, 2, true, 3, 'size', 'speed')) {
      const wasm = run(src, { optimize })
      for (const name of Object.keys(host)) is(wasm[name](), host[name](), `${name}() at ${JSON.stringify(optimize)}`)
    }
  }
})

// A captured name's cell holds the raw 0 or 1 of its Boolean, a field or an element its atom: a copy declared of
// either, in a word of its own, is the truth of what it reads (ir/sentinels.js unboxBoolIR).
test('booleans: a copy of a captured truth value holds what it was, whatever is stored after it', () => {
  const at = (body) => `export let f = (a, b) => { let h = a > b, n = 0; const see = () => h, o = { k: a > b }, xs = [a > b, a < b]
    for (let i = 0; i < 4; i++) { h = a > i; ${body} } return [n, see(), o.k, xs[0]].join() }`
  for (const src of ['const q = h; h = a < i; if (q) n += 5', 'let q = h; h = a < i; if (q) n += 5; q = h; if (q) n += 7', 'const q = h && a > 1; h = a < i; if (q) n += 5',
    'const q = i & 1 ? h : a > 2; h = a < i; if (q) n += 5', 'o.k = h; h = a < i; const q = o.k; if (q) n += 5', 'const q = i & 1 ? h : o.k; h = o.k = a < i; if (q) n += 5', 'xs[0] = h; h = !h; const q = xs[0]; if (q) n += 5'].map(at))
    for (const optimize of levels(0, 2, 3)) for (const args of [[3, 4], [0, 9], [2, 1]]) is(jz(src, { optimize }).exports.f(...args), oracle(src).f(...args), `${src} at ${optimize}`)
})

// A name that holds a Boolean here and a number later keeps its Booleans as atoms; what is read of it here is a Boolean
// alone, held raw, in a word or a cell: it takes the atom's truth (emit/dispatch.js boolCarrier).
test('booleans: what is read of a name ahead of the numbers it takes is the Boolean it held', () => {
  const later = 'for (let i = 0; i < 4; i++) b = i'
  for (const body of [
    `let x = b; ${later}; return [x, typeof x, x + 1].join()`,
    `const x = b; ${later}; return x ? 'y' : 'n'`,
    `let x = c > 9; if (c < 99) x = b; ${later}; return x`,
    `const x = c < 99 ? b : false; ${later}; return x`,
    `const x = b || c > 50; ${later}; return x`,
    `let x = false; const g = () => { x = !x }; x = b; ${later}; g(); g(); return x + 1`,
    `let x = b; const g = () => { x = !x }; ${later}; g(); return [x, x + 1].join()`,
    `const x = b, g = () => x; ${later}; return g()`,
    `let x = b, y = x; ${later}; x = c > 5; return [x, y, x + y].join()`,
  ]) for (const b of ['let b = c > 3', 'let b = true', 'let b; b = !c']) {
    const src = `const h = (c) => { ${b}; ${body} }\nexport const f = () => [h(0), h(1), h(4), h(7)].join(';')`
    for (const optimize of levels(0, 2, 3)) is(run(src, { optimize }).f(), oracle(src).f(), `${b}; ${body} at ${optimize}`)
  }
})

// A literal is a word as a comparison is (type/expr-type.js): a flag set under tests, handed on or counted by, needs
// no double, and beside a Number, a null or a string the name keeps its atom.
test('booleans: a flag of literals is a word', () => {
  const src = `const crossed = (a, b, i) => { let hit = false; if (a > i) hit = true; if (b < i) { a = b; hit = true } return hit }
    export let f = (a, b) => { let n = 0; for (let i = 0; i < 9; i++) if (crossed(a, b, i)) n += 1; return n }`
  ok(/\(local \$hit i32\)/.test(compile(src, { wat: true, optimize: false })))
  for (const last of ['true', '5', 'null', '"x"', 'a > 2', 'undefined']) {
    const mixed = `export let f = (a) => { let h = false; const r = []; for (let i = 0; i < 4; i++) { r.push(typeof h, String(h), h ? 1 : 2); if (i > a) h = ${last}; else h = !h } return r.join() }`
    for (const optimize of levels(0, 2, 3)) for (const a of [0, 2, 9]) is(jz(mixed, { optimize }).exports.f(a), oracle(mixed).f(a), `${last} at ${optimize}`)
  }
})

const EVERY = levels(0, 1, 2, true, 3, 'size', 'speed')

// What a copy of a function hands back is told by the calls of the copy it was made of (compile/program-index.js
// resultContract), not by those of the function all of them came from, whose every call handed it a number.
test('booleans: a copy of a copied function answers by the contract of its own', () => alike([
  ['handed a number here and a truth value there', `const h2 = (a, b, c) => { c; return c }
    const h1 = (a) => 0 >= h2(0, 0, 0)
    const s = h2(0, 7, 0)
    export const f = (u, v) => [0, h1(2), h2(0, u, u > v) | 0, v, 0].join(0)`, 5, 2.5],
], EVERY))

// An assignment is the value assigned (ES2024 13.15.2), whatever its binding keeps of it: one every read of which is a
// number's keeps a truth value as 0 or 1, null as 0 and undefined as NaN (emit/assignment.js).
test('booleans: an assignment is the value assigned, not what its binding keeps of it', () => alike([
  ['to a parameter, returned', 'const M = [0, true, -1]\nconst h = (b) => { return (b = M[b & 15]) }\nexport const f = (u) => "" + h(u)', 1],
  ['to a local, into a constant', 'const M = [0, true, -1]\nexport const f = (u) => { let b = u; const c = (b = M[b & 15]); return "" + c }', 1],
  ['null to a name of the module', 'let g; const h = () => { g = (0 != 0); return (g = null) }; export const f = () => String(h()) + (g | 0)'],
  ['undefined to a name of the module', 'let g; const h = () => { g = (0 != 0); return (g = undefined) }; export const f = () => String(h()) + (g | 0)'],
], EVERY))

// A choice of a truth value and a number is the one it took (ES2024 13.13, 13.14), and only what reads a number converts
// it: a text joined to it, a search for it (strict equality, 23.1.3.17), a call handed it, `Number.isInteger` (21.1.2.3) and
// `new Array` (23.1.1.1) each tell `true` from 1.
test('booleans: a choice of a truth value and a number is the one it took, wherever it goes', () => alike([
  ['a comparison is never missing', 'export const f = (c) => { const r = (c > 5) ?? 9; return typeof r + String(r) }', 7],
  ['nor is a negation', 'export const f = (c) => { const r = !c ?? 9; return typeof r + String(r) }', 7],
  ['nor what a function answers', 'const g = (x) => x > 5\nexport const f = (c) => { const r = g(c) ?? 9; return typeof r + String(r) }', 7],
  ['handed on', 'const show = (v) => typeof v + String(v)\nexport const f = (c) => show((c > 5) ?? 9)', 7],
  ['joined to a text', 'export const f = (c) => ["" + (c > 9 && 5), "a" + (c > 2 ? c > 5 : 9) + "b", `<${c > 5 || c}>`, (c > 9 && c) + "s"].join()', 7],
  ['searched for', 'export const f = (c) => { const xs = [5, 1, 0, false, true]; return [xs.indexOf(c > 9 && 5), xs.lastIndexOf(c > 5 || 9), xs.includes(c > 9 && 5), [1, 0].includes(c > 5 || 9)].join() }', 7],
  ['a closure adds what && hands it', 'const h = (a, n) => { const q = (v) => 0 + v; return q(a && n) }; export const f = (c) => String(h(c > 5, c)) + String(h(c < 5, c))', 7],
  ['a closure adds what || hands it', 'const h = (a, n) => { const q = (v) => 0 + v; return q(n || a) }; export const f = (c) => String(h(c > 5, c)) + String(h(c > 5, 0)) + String(h(c < 5, 0))', 7],
  ['whether it is a whole number', 'export const f = (c) => [Number.isInteger(c > 9 && 5), Number.isSafeInteger(c > 5 || 9), Number.isFinite(c > 2 ? c > 5 : 9)].join()', 7],
  ['the length of a list, or its one element', 'export const f = (c) => [new Array(c > 9 && 5), Array(c > 5 || 9), new Array(c > 2 ? 4 : c > 5)].map((x) => x.length + String(x[0])).join()', 7],
], EVERY))

// A truth value read past the end of its list is undefined wherever it is handed on, not the false of its bits' truth
// (ir/sentinels.js boolIdentityIR): by a rest, by a default, beside another, out of a list; and NaN where it is counted.
test('booleans: a truth value that may be missing is handed on as undefined', () => alike([
  ...[['into a rest', '(...x) => show(x[0])', 'g(B[c & 3], 2)'], ['as a default', '(x = B[c & 3]) => show(x)', 'g()'], ['beside one that is there', '(...x) => show(x[0])', 'g(c > 5 && B[c & 3], 2)']].map(([name, g, call]) => [name, `const B = [true, false]
    const show = (v) => v === undefined ? 'U' : typeof v + v
    export const f = (c) => { const g = ${g}; return ${call} + show('a') }`, 7]),
  ['multiplied by a closure', `const B = [true, false]
    export const f = (c) => { const y = [B[c & 3]]; const u = y.pop(); const g = (x, y) => x * y; return String(g(3, u)) }`, 7],
  ['multiplied by a function of the module', `const B = [true, false]
    const g = (x, y) => x * y
    export const f = (c) => { const y = [B[c & 3], true]; const u = y.shift(); return String(g(3, u)) + String(g(3, y[0])) }`, 7],
  ['multiplied, as a default of a parameter', `const B = [true, false]
    const h = (c, u = B[c & 3]) => { const g = (x, y) => x * y; return String(g(3, u)) }
    export const f = (c) => h(c)`, 7],
], EVERY))

// A function that answers a truth value or nothing, its result counted: undefined is NaN, no `false`. (The inliner joins the
// returns in one name, which holds the number where every read of the result converts it: emit/statements.js emitResult.)
test('booleans: a truth value or nothing, counted out of a result, is NaN where it is missing', () => alike([
  ['returned where a test holds', `const h = (c) => { if (c > 50) return; return c > 3 }
    export const f = (c) => String(h(c) * 2)`, 70],
  ['with its sign turned', `const h = (c) => { if (c > 50) return; return c > 3 }
    export const f = (c) => String(-h(c))`, 70],
  ['past the end of a list', `const B = [true, false]
    const h = (c) => { if (c > 50) return; return B[c & 3] }
    export const f = (c) => String(h(c) * 2)`, 7],
  ['a key its Map has not', `const B = new Map([[0, true], [1, false]])
    const h = (c) => { if (c > 50) return; return B.get(c & 3) }
    export const f = (c) => String(h(c) * 2)`, 7],
], EVERY))

// A builtin runs its callback in place where it can (module/array/callback.js): a name the callback declares is then a local
// of the function around it, and what the summary knows of the one is asked of the other (summary/query.js bindingKey). What
// the callback answers, the builtin reads: a name given back holds the value, no number of it.
test('booleans: a name a callback declares, or its parameter, holds what it is given where a builtin runs it', () => alike([
  ['a local, given back', 'export const f = (c) => { const a = [3, 9].map((x) => { let u = x > c; if (x > 90) u = x; return u }); return typeof a[0] + a[1] }', 7],
  ['a local of a callback within another', 'export const f = (c) => { const a = [3, 9].map((x) => [1, 8].map((y) => { let u = y > c; if (x > 90) u = y; return u })); return typeof a[1][1] + a[1] }', 7],
  ['a local, asked what it is', "export const f = (c) => { let s = ''; new Map([[1, 2]]).forEach((v, k) => { let u = v > 1; if (v > 90) u = v; s += typeof u + u * 2; return u }); return s }", 7],
  ['a local that may be missing', 'export const f = (c) => { const a = [3, 9].map((x) => { let u; if (x > c) u = x; let z = u * 2; return z > 50 ? 1 : u }); return typeof a[0] + a[1] }', 7],
  ['out of Array.from', 'export const f = (c) => { const a = Array.from({ length: 2 }, (v, x) => { let u = x > 0; if (x > 90) u = x; let z = u * 2; return z > 50 ? 1 : u }); return typeof a[0] + a[1] }', 7],
  ['its parameter', 'export const f = (c) => { const a = [3, 9].map((x) => { if (x > 5) x = x > c; return x }); return typeof a[0] + typeof a[1] + a }', 7],
  ["its parameter, an integer list's", "export const f = (c) => { let s = ''; new Int32Array([3, 9]).forEach((x) => { if (x > 5) x = x > c; s += typeof x + x }); return s }", 7],
  ['its index', "export const f = (c) => { let t = ''; [3, 9].forEach((x, i) => { if (i > 0) i = x > c; t += typeof i + i }); return t }", 7],
  ["a fold's accumulator", "export const f = (c) => { let t = ''; const a = [3, 9, 4].reduce((s, x) => { t += typeof s + s; s = s + x; if (x > c) s = x > 5; return s }, 0); return t + typeof a + a }", 7],
], EVERY))

// Such a choice has no kind of its own (kind/val-type-of.js): a method of it is found by the value, and an assignment of it
// gives the value (ES2024 13.15.2), where its binding may keep the number of it.
test('booleans: a method of a choice, and an assignment of one, are of the value it took', () => alike([
  ['a method', 'export const f = (c) => [(c > 2 ? c > 5 : 9).toString(), (c > 9 && 5).toString(), (c > 5 || 9)?.toString(), String((c > 90 ? c : c > 5).valueOf())].join()', 7],
  ['an assignment a callback answers', `let u = true
    export const f = (c) => { let z = 0; const a = [1, 2].map(() => (u = c > 5 ? true : c))[1]; for (let i = 0; i < 2; i++) z += u * 1; return typeof a + a + z }`, 7],
  ['one a function answers', `let u = true
    const g = (c) => (u = c > 5 ? true : c)
    export const f = (c) => { let z = 0; const a = g(c); for (let i = 0; i < 2; i++) z += u * 1; return typeof a + a + z }`, 7],
  ['one a closure answers', `let u = true
    export const f = (c) => { let z = 0; const g = () => (u = c > 5 || c), a = g(); for (let i = 0; i < 2; i++) z += u * 1; return typeof a + a + z }`, 7],
], EVERY))

// What a name holds at a read is what the writes before it gave it, those earlier in the same expression among them: an
// operator asks the kinds of both sides before either is emitted, and was told what the name held ahead of the statement.
test('a name written in the middle of an expression is read as what it holds from there', () => {
  const src = `export let same = (n) => { let a = n; const q = () => { a = 0 }; q(); return (a = n > 2) === a }
    export let kind = (n) => { let a = n; a = n + 1; return (a = n > 2, typeof a) + typeof (a = 'x' + n) + typeof a }
    export let sum = (n) => { let a = n > 1; a = n > 2; return (a = 'v' + n) + a }
    export let arg = (n) => { let a = 'v'; a = n > 2; return [(a = n * 2), a, (a = n > 2), a].join() }
    export let arm = (n) => { let a = n; a = n * 2; if ((a = n > 2) === a) a = 'x'; return typeof a + (a === 'x' ? (a = 5) + a : a) }
    export let held = (n) => { let a = n; a = n * 2; const o = { p: (a = n > 2), q: a }; return o.p === o.q }
    const told = (v) => typeof v + ':' + v
    const filled = (a) => (a ||= '7') === a, lessened = (a) => (a -= 0) + a, lengthened = (a) => ((a += '7') === a) + (a === (a += '7')), numbered = (a, n) => typeof a === 'string' && (a = +n) === a
    export let given = (n) => told(filled(0)) + told(lessened('7')) + told(lengthened(0)) + told(numbered('x', n))
    export let filledAlone = (n) => told(filled(0))
    export let lessenedAlone = (n) => told(lessened('7'))
    export let numberedAlone = (n) => told(numbered('x', n))
    export let walked = (n) => [n, 1].map((v) => { let a = 0; return ((a ||= '7') === a) + ((a = v) + a) }).join()`
  const host = oracle(src)
  for (const optimize of levels(0, 2, 3, 'size')) {
    const own = run(src, { optimize })
    for (const f of Object.keys(host)) for (const n of [0, 2, 3]) is(own[f](n), host[f](n), `${f}(${n}) at ${optimize}`)
  }
})

// `list && n > 2` asked for its Number: the truth is the list's own. Its Number (0 for [], NaN for an object) was asked
// instead, and an object's `valueOf` ran for a test that converts nothing.
test('a choice asked for its Number tests what its left side holds', () => {
  const src = `let c = 0
    export let ready = (n) => { const o = n > 2 ? { ready: true } : null; return (o && o.ready) | 0 }
    export let count = (n) => { const o = n > 1 ? { ready: n > 2 } : null; let t = 5; t += (o && o.ready); return t }
    export let list = (n) => { const s = n > 2 ? [] : [0]; return [(s && n > 1) | 0, (s && n > 1) * 2, -(s && n > 1), +(s && n > 1), (s && n > 1) > 0, Math.max(s && n > 1, 0), Number(s && n > 1)].join() }
    export let text = (n) => { const s = n > 2 ? '0' : 'x'; return (s && n > 1) * 3 }
    export let fn = (n) => { const g = () => 1; return (g && n > 2) | 0 }
    export let missing = (n) => { const o = n > 2 ? { a: 1 } : undefined; return (o && n > 0) * 1 }
    export let once = (n) => { c = 0; const o = n > 9 ? null : { valueOf() { c++; return 0 } }; const r = (o && n > 2) | 0; return r * 10 + c }`
  const host = oracle(src)
  for (const optimize of levels(0, 2, 3, 'size')) {
    const own = run(src, { optimize })
    for (const f of ['ready', 'count', 'list', 'text', 'fn', 'missing', 'once']) for (const n of [0, 2, 3]) is(own[f](n), host[f](n), `${f}(${n}) at ${optimize}`)
  }
})
