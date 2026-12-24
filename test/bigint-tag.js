// A raw Number's bits spell any pointer tag: 12.0 is 0x4028000000000000, whose
// tag field reads PTR.BIGINT. Every "is this carrier a BigInt box" test goes
// through isBigIntBox (src/ir/bigint.js), which asks for a NaN-box first.
import test from 'tst'
import { is, throws } from 'tst/assert.js'
import { isBigIntBox } from '../src/ir.js'
import { levels } from './_matrix.js'
import { oracle, jz, compileInProcess } from './util.js'

const LEVELS = levels(false, 1, 2)

test('bigint tag: callbacks keep nested storage and join carrier plans', () => {
  const bodies = ['[name, 0x7ff8000200000000n + BigInt(i)]',
    '[name, -0x7ff8000200000000n]',
    '[name, i ? 0x7ff8000200000000n : 17n]',
    '[name, i ? 0x7ff8000200000000n : 3]',
    '({name, payload: {value: i ? 0x7ff8000200000000n : null}})']
  for (const body of bodies) {
    const src = `export function probe(n) {
      return ['a', 'b'].slice(0, n).map((name, i) => ${body})
    }`
    for (const optimize of levels(0, 1, 2, 3, 'size')) {
      const expected = oracle(src), actual = jz(src, { optimize }).exports
      for (const n of [0, 1, 1, 2, 0, 2])
        is(actual.probe(n), expected.probe(n), `nested callback n=${n}, O${optimize}: ${body}`)
    }
  }
})

test('bigint tag: callback ABI retains unknown inputs and recovers after coercion errors', () => {
  const src = `
    const values = [0x7ff8000200000000n, 3, null, undefined, '12', false]
    const bits = new Map(Object.values({a: 'a', b: 'b'}).map((name, i) =>
      [name, 0x7ff8000200000000n + BigInt(i)]))
    export function entries() { return [bits.get('a'), bits.get('b'), bits.get('missing')] }
    export function probe(k) { return [values[k]].map(value => [value, typeof value]) }
    export function numeric(k) { return [values[k]].map(value => +value) }
    export function keep(n) { return [0n, 1n, -1n].slice(0, n).filter(value => value) }
  `
  for (const optimize of levels(0, 1, 2, 3, 'size')) {
    const expected = oracle(src), actual = jz(src, { optimize }).exports
    for (const k of [1, 1, 0, 2, 3, 4, 5, 6, -1, 0, 1]) {
      is(actual.entries(), expected.entries(), `Map callback entry, O${optimize}`)
      is(actual.probe(k), expected.probe(k), `unknown callback k=${k}, O${optimize}`)
      if (k === 0) {
        throws(() => expected.numeric(k), TypeError)
        throws(() => actual.numeric(k), TypeError)
      } else is(actual.numeric(k), expected.numeric(k), `callback recovery k=${k}, O${optimize}`)
    }
    for (const n of [0, 1, 1, 3, 0, 3]) is(actual.keep(n), expected.keep(n), `filter n=${n}, O${optimize}`)
  }
})

// The bits of a negative BigInt spell a NaN: asked as a Number's they are false, unequal to themselves and
// missing, and a box's bits are an address. (Whole: bigint-carriers-population.js.)
test('bigint tag: a raw BigInt is asked as a BigInt, a box is opened before it is read as one', () => {
  const src = `
    const show = (v) => typeof v + ' ' + String(v)
    const run = (g) => g()
    class C { constructor(w) { this.w = w } get p() { return this.w } set p(v) { this.w = v } }
    const mk = (i) => new C(BigInt(i)), of = (i) => ({ p: BigInt(i), q: 1 })
    export const truth = (i) => { const v = BigInt(i); return [v ? 1 : 2, !v, v && 5, v || 5, Boolean(v), [v].filter((x) => x).length] }
    export const itself = (i) => { const v = BigInt(i); return [v === v, v == v, v !== v, [v].includes(v), v == null] }
    export const converted = (i) => { const v = BigInt(i), m = new Map([['a', v]]); return [show(BigInt(v)), parseInt(v), parseFloat(v), show(BigInt.asIntN(8, m.get('a'))), show(BigInt.asUintN(8, m.get('a')))] }
    export const handed = (i) => [String(run(() => BigInt(i))), show(run(() => i > 0 ? BigInt(i) : 's')), String(-run(() => BigInt(i)))]
    export const field = (i) => { const o = of(i); return [String(o.p), show(-o.p), o.p ? 1 : 2, show({ q: o.p + 4n }.q)] }
    export const accessor = (i) => { const o = mk(i), a = show(-o.p), b = show(o.p += 4n), c = show((o.p += 4n) + 1n), d = show(o.p++); return [a, b, c, d, show(++o.p), show(o.w), show({ q: o.p * 2n }.q)] }
    export const missing = (i) => { const m = new Map([[1, 5n]]), v = m.get(i); return [show(-v), show(-m.get(i)), show(-[7n, 8n][i])] }
  `
  for (const optimize of levels(0, 1, 2, 3, 'size', true)) {
    const want = oracle(src), got = jz(src, { optimize }).exports
    for (const name of Object.keys(want)) for (const i of [3, 0, -3, 1]) is(got[name](i), want[name](i), `${name}(${i}), O${optimize}`)
  }
})

test('bigint tag: literal destructuring uses tagged storage and planned arithmetic results', () => {
  const src = `
    export function literal() {
      const [a, b] = [0x7ff8000200000000n, 17n]
      return [a, b, ~~a, ~~b, -a, -b, a + 1n, b * 2n]
    }
    export function joins(flag) {
      const [a, b, c] = [flag ? 0x7ff8000500000000n : null,
        flag ? 17n : 3, flag && -1n]
      return [a, b, c, a ?? 7n, ~~b, -b, ~~c, -c]
    }
    export function assignment(flag) {
      let a, b; [a, b] = [flag ? 0x7ff8000200000000n : undefined, 17n]
      return [a, b, a ?? b, -b]
    }
  `
  for (const optimize of levels(0, 1, 2, 3, 'size')) {
    const expected = oracle(src), actual = jz(src, { optimize }).exports
    for (const flag of [0, 0, 1, 0, 1]) {
      is(actual.literal(), expected.literal(), `literal O${optimize}`)
      is(actual.joins(flag), expected.joins(flag), `join ${flag}, O${optimize}`)
      is(actual.assignment(flag), expected.assignment(flag), `assignment ${flag}, O${optimize}`)
    }
  }
})

test('bigint tag: destructuring defaults retain absence, evaluation order and error recovery', () => {
  const src = `
    let reads = 0
    function value() { reads++; return 0x7ff8000200000000n }
    export function probe(flag) {
      const [a = value(), , b = -1n] = [flag ? 17n : undefined]
      const [empty = 0n] = []
      return [a, b, empty, ~~a, -b, reads]
    }
    export function invalid(flag) {
      const [a] = [flag ? 17n : 3]
      return +a
    }
  `
  for (const optimize of levels(0, 1, 2, 3, 'size')) {
    const expected = oracle(src), actual = jz(src, { optimize }).exports
    for (const flag of [0, 0, 1, 0, 1]) {
      is(actual.probe(flag), expected.probe(flag), `defaults ${flag}, O${optimize}`)
      if (flag) {
        throws(() => expected.invalid(flag), TypeError)
        throws(() => actual.invalid(flag), TypeError)
      } else is(actual.invalid(flag), expected.invalid(flag), `valid after error, O${optimize}`)
    }
  }
})

test('bigint tag: nested unary operations preserve mixed and missing values with one read', () => {
  for (const expression of ['~~VALUE', '-~VALUE', '~(-VALUE)', '-(-VALUE)']) {
    const src = `
      const values = [300n, 300, -1n, 0n, 0x7ff8000200000000n, 3.75,
        -0, 4294967295, NaN, Infinity, null, undefined, '12', true]
      let reads = 0
      function read(k) { reads++; return values[k] }
      export function probe(k) { return ${expression.replace('VALUE', 'read(k)')} }
      export function count() { return reads }
      export function absent(k) { const a = [17n]; return ${expression.replace('VALUE', 'a[k]')} }
    `
    for (const optimize of levels(0, 1, 2, 3, 'size')) {
      const expected = oracle(src), actual = jz(src, { optimize }).exports
      for (const k of [0, 0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, -1, 0]) {
        is(actual.probe(k), expected.probe(k), `${expression}: mixed value ${k}, O${optimize}`)
        is(actual.count(), expected.count(), 'one operand evaluation')
      }
      for (const k of [0, 1, 1, -1, 0])
        is(actual.absent(k), expected.absent(k), `${expression}: nullable BigInt ${k}, O${optimize}`)
    }
  }
})

test('bigint tag: opaque array keys keep unary numeric domains and their errors', () => {
  const src = `
    function values() {
      const a = [17n, 0x7ff8000200000000n]
      a[-1] = -1n; a[0.5] = '12'; a.extra = 0x7ff8000500000000n
      return a
    }
    export function probe(k) {
      k = String(k); const a = values()
      return [~~a[k], -~a[k], ~(-a[k]), -(-a[k])]
    }
    export function number(k) { k = String(k); const a = values(); return +a[k] }
    export function shift(k) { k = String(k); const a = values(); return a[k] >>> 0 }
    export function empty(k) { k = String(k); const a = []; a.extra = 17n; return ~~a[k] }
  `
  for (const optimize of levels(0, 1, 2, 3, 'size')) {
    const expected = oracle(src), actual = jz(src, { optimize }).exports
    for (const key of ['0', '0', '1', '-1', '0.5', 'length', 'extra', '2', '01', '0'])
      is(actual.probe(key), expected.probe(key), `unary key=${key}, O${optimize}`)
    for (const key of ['0', 'length', 'extra', '2', '0.5', 'length']) {
      for (const name of ['number', 'shift']) {
        if (key === '0' || key === 'extra') {
          throws(() => expected[name](key), TypeError)
          throws(() => actual[name](key), TypeError)
        } else is(actual[name](key), expected[name](key), `${name} recovers, key=${key}, O${optimize}`)
      }
    }
    for (const key of ['length', '0', 'extra', 'extra', 'missing', 'length'])
      is(actual.empty(key), expected.empty(key), `empty array key=${key}, O${optimize}`)
  }
})

test('bigint tag: nested property reads keep settled shape unions and join carriers', () => {
  const tails = ['a[k].x', '(0, a[k].x)', 'flag ? a[k].x : 0x7ff8000500000000n',
    'flag ? 0x7ff8000500000000n : a[k].x', 'a[k].x || 0x7ff8000500000000n',
    'a[k].x && 0x7ff8000500000000n', 'a[k].x ?? 11n']
  for (const tail of tails) {
    const src = `
      function get(a, k, flag) { return ${tail} }
      export function probe(flag) {
        const a = [{ x: 0n }, { x: -1n }, { x: 0x7fffffffffffffffn }]
        a[0.5] = { y: 1, x: 0x7ff8000200000000n }
        a[-1] = { z: 2, x: -0x8000000000000000n }
        return [get(a, 0, flag), get(a, 0.5, flag), get(a, 1, flag),
          get(a, 2, flag), get(a, -1, flag)]
      }
    `
    for (const optimize of levels(0, 1, 2, 3, 'size', { level: 2, sourceInline: false })) {
      const expected = oracle(src), actual = jz(src, { optimize }).exports
      for (const flag of [0, 0, 1, 0, 1])
        is(actual.probe(flag), expected.probe(flag), `${tail}, ${JSON.stringify(optimize)}, flag=${flag}`)
    }
  }
})

test('bigint tag: nested nullable property joins retain absence and recover after throws', () => {
  const src = `
    let reads = 0
    function get(a, k, flag) { reads++; return flag ? a[k].x : 0x7ff8000500000000n }
    export function probe(k, flag) {
      const a = [{ x: 2n }, { x: undefined }]
      a[0.5] = { y: 1, x: 0x7ff8000200000000n }
      return get(a, k, flag)
    }
    export function count() { return reads }
  `
  for (const optimize of levels(0, 1, 2, 3, 'size', { level: 2, sourceInline: false })) {
    const expected = oracle(src), actual = jz(src, { optimize }).exports
    for (const [k, flag] of [[0, 1], [0, 1], [1, 1], [0.5, 1], [3, 0], [3, 1], [0, 1]]) {
      if (k === 3 && flag) {
        throws(() => expected.probe(k, flag), TypeError)
        throws(() => actual.probe(k, flag), TypeError)
      } else is(actual.probe(k, flag), expected.probe(k, flag), `nullable k=${k}, flag=${flag}, ${JSON.stringify(optimize)}`)
      is(actual.count(), expected.count(), 'one selected property read; same instance after an error')
    }
  }
})

test('bigint tag: copy cycles preserve parameter and local carriers', () => {
  const copies = [
    'let m = n; n = m',
    'let m = n; let k = m; n = k',
    'let m = n; n = m; n += 1n',
    'let m = n; for (let i = 0; i < 3; i++) { n = m; m = n }',
    'let m = n; const write = () => { n = m }; write()',
    'let m = n; const write = () => { const inner = () => { n = m }; inner() }; write()',
    'const write = () => { n += 1n }; write()',
  ]
  for (const copy of copies) {
    const src = `const f = n => {
        if (typeof n === 'bigint') { ${copy}; return Number(n & 127n) }
        return n & 127
      }
      const values = [300n, 300, 0n, -1n, 0x7ff8000200000000n,
        0x7fffffffffffffffn, -0x8000000000000000n, NaN, null, true, undefined]
      export const run = k => f(values[k])
      export const literals = () => [f(300n), f(300), f(-1n)]`
    const want = oracle(src)
    for (const optimize of levels(0, 1, 2, 3, 'size')) {
      const got = jz(src, { optimize }).exports
      is(got.literals(), want.literals(), `literal callers, O${optimize}: ${copy}`)
      for (const k of [0, 0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, -1, 0])
        is(got.run(k), want.run(k), `reused dynamic caller ${k}, O${optimize}: ${copy}`)
    }
  }
})

test('bigint tag: shared captured cells retain their carrier through writes and throws', () => {
  const src = `const make = n => {
    const write = (v, bad) => { n = v; if (bad) throw new TypeError('stop') }
    const read = () => typeof n === 'bigint' ? Number(n & 127n) : String(n)
    return { write, read }
  }
  const cell = make(300n)
  const values = [300n, 300, 0n, -1n, 0x7ff8000500000000n, null, true, undefined]
  export const read = () => cell.read()
  export const run = (k, bad) => { cell.write(values[k], bad); return cell.read() }
  export const raw = () => {
    let n = 0x7ff8000500000000n
    const read = () => n
    const write = () => { n = -1n }
    const before = read(); write(); return [before, read()]
  }`
  for (const optimize of levels(0, 1, 2, 3, 'size')) {
    const want = oracle(src), got = jz(src, { optimize }).exports
    is(got.read(), want.read(), `initial captured parameter, O${optimize}`)
    is(got.raw(), want.raw(), `raw payload matching a box tag, O${optimize}`)
    for (const k of [0, 0, 1, 2, 3, 4, 5, 6, 7, 8, -1, 0]) {
      is(got.run(k, false), want.run(k, false), `shared write ${k}, O${optimize}`)
      throws(() => got.run(k, true), TypeError, `throw after write ${k}, O${optimize}`)
      throws(() => want.run(k, true), TypeError)
      is(got.read(), want.read(), `read after throw ${k}, O${optimize}`)
    }
  }
})

test('bigint tag: tagged copies retain kind changes and recovery after a throw', () => {
  const src = `export const run = (k, bad) => {
    let n = [300n, 300, null, true, undefined, '300'][k]
    let m = n; n = m
    if (bad) throw new TypeError('stop')
    if (typeof n === 'bigint') return Number(n & 127n)
    if (typeof n === 'string') return n + ':text'
    return String(n)
  }`
  const want = oracle(src)
  for (const optimize of levels(0, 1, 2, 3, 'size')) {
    const got = jz(src, { optimize }).exports
    for (const k of [0, 0, 1, 2, 3, 4, 5, 6, -1, 0]) {
      is(got.run(k, false), want.run(k, false), `value ${k}, O${optimize}`)
      throws(() => got.run(k, true), TypeError, `throw ${k}, O${optimize}`)
      is(got.run(k, false), want.run(k, false), `after throw ${k}, O${optimize}`)
    }
  }
})

// A Map that holds a BigInt somewhere gives its reads the tagged domain.
const SRC = `const m = new Map()
export let seed = () => { m.set('big', 5n); return 0 }
export let count = (k, n) => { let r = 0; for (let i = 0; i < n; i++) { m.set(k, (m.get(k) || 0) + 1); r = m.get(k) } return r }
export let plus = (k) => (m.get(k) || 0) + 1
export let unary = (k) => +m.get(k)
export let str = (k) => String(m.get(k))
export let tpl = (k) => \`v=\${m.get(k)}\` + '|' + ('' + m.get(k))
export let store = (k) => { const a = new BigInt64Array(1); const v = m.get(k); a[0] = v; return a[0] }`

test('bigint tag: a Number whose bits spell the BigInt tag stays a Number in a tagged Map', () => {
  for (const optimize of LEVELS) {
    const ex = jz(SRC, { optimize }).exports
    ex.seed()
    for (const n of [1, 3, 5, 12, 13, 20]) is(ex.count('c' + n, n), n, `count ${n} (O${optimize || 0})`)
    is(ex.plus('c12'), 13, `12 + 1 (O${optimize || 0})`)
    is(ex.unary('c12'), 12, `+12 (O${optimize || 0})`)
    is(ex.str('c12'), '12', `String(12) (O${optimize || 0})`)
    // The runtime's ToString formats a boxed BigInt's payload (it passed the box through unformatted).
    is(ex.tpl('big'), 'v=5|5', `a template and a concat of a boxed BigInt (O${optimize || 0})`)
    is(ex.tpl('c12'), 'v=12|12', `of a Number beside it (O${optimize || 0})`)
    is(ex.store('big'), 5n, `a BigInt stores its payload (O${optimize || 0})`)
    throws(() => ex.store('c12'), TypeError, `a Number in a BigInt64Array is a TypeError (O${optimize || 0})`)
    throws(() => ex.plus('big'), TypeError, `5n + 1 mixes (O${optimize || 0})`)
  }
})

// The predicate itself: the NaN test precedes the tag test.
test('bigint tag: isBigIntBox asks for a NaN-box before reading the tag', () => {
  compileInProcess('export let f = () => 0')   // the predicate records an include on the host's live compile session
  const ir = isBigIntBox(['local.get', '$v'], 'v')
  is(ir[0], 'i32.and')
  is(ir[1][0], 'f64.ne', 'a raw Number never reaches the tag test')
  is(JSON.stringify(ir[2]), JSON.stringify(['i32.eq', ['call', '$__ptr_type', ['i64.reinterpret_f64', ['local.get', '$v']]], ['i32.const', 5]]))
})

// watr's f64 encoder: `value` is a reassigned parameter whose kinds include
// a boolean, so the plan never materializes it and its reads are raw; the
// ternary that initializes it joins a raw literal with a boxed call result.
test('bigint tag: a join written to a raw binding unboxes its call arm', () => {
  const SRC = `const _buf = new ArrayBuffer(8), _u8 = new Uint8Array(_buf), _i64 = new BigInt64Array(_buf)
  const F64_NAN = 0x7ff0000000000000n, F64_QUIET = 0x8000000000000n
  export function i64(n, out) { return [] }
  i64.parse = (n) => { let bi = BigInt(n); _i64[0] = bi; return _i64[0] }
  const hex = () => { let s = ''; for (let i = 7; i >= 0; i--) s += (_u8[i] < 16 ? '0' : '') + _u8[i].toString(16); return s }
  export function f64(input, out, value, idx) {
    if (typeof input === 'string' && (idx = input.indexOf('nan')) >= 0) {
      if (input[idx + 3] === ':') { const tail = input.slice(idx + 4); value = (tail === 'canonical' || tail === 'arithmetic') ? F64_QUIET : i64.parse(tail) }
      else value = F64_QUIET
      value |= F64_NAN
      if (input[0] === '-') value |= 0x8000000000000000n
      _i64[0] = value
    } else { value = typeof input === 'string' ? parseFloat(input) : input; new Float64Array(_buf)[0] = value }
    return hex()
  }`
  const host = oracle(SRC)
  for (const optimize of LEVELS) {
    const { f64 } = jz(SRC, { optimize }).exports
    for (const input of ['nan:0x7FF8000200000000', '-nan:0x1234', 'nan:canonical', 'nan', 1.5, '2.5'])
      is(f64(input), host.f64(input), `${input} (O${optimize || 0})`)
  }
})

// No body materializes a module binding: it holds what each write stored, a
// tagged carrier's box included.
test('bigint tag: a tagged value written to a module binding reads back as the BigInt', () => {
  const SRC = `let h = 0, g = 0
  const put = (k) => { const m = k ? 5n : 'a'; g = m }
  export let same = (k) => { let m = k ? 5n : 'a'; h = m; if (!k) return h + '!'; const r = h * 2n; return r }
  export let across = (k) => { put(k); if (!k) return g + '?'; const r = g * 3n; return r }
  export let held = (k) => { put(k); return [typeof g, g, '' + g, g === 5n] }`
  const host = oracle(SRC)
  for (const optimize of LEVELS) {
    const { same, across, held } = jz(SRC, { optimize }).exports
    for (const k of [1, 0]) {
      is(same(k), host.same(k), `same(${k}) (O${optimize || 0})`)
      is(across(k), host.across(k), `across(${k}) (O${optimize || 0})`)
      is(held(k), host.held(k), `held(${k}) (O${optimize || 0})`)
    }
  }
})

// `typeof x` is a string (kind/val-type-of.js VT.typeof): beside a BigInt the
// sum concatenates, where the untyped operand sent it down the BigInt add.
test('bigint tag: typeof beside a BigInt concatenates', () => {
  const SRC = `let g = 4n
  export let pre = (k) => { const s = k ? 4n : 5n; return typeof s + s }
  export let post = (k) => { const s = k ? 4n : 5n; return s + typeof s }
  export let mod = () => typeof g + g`
  const host = oracle(SRC)
  for (const optimize of LEVELS) {
    const ex = jz(SRC, { optimize }).exports
    is([ex.pre(1), ex.post(0), ex.mod()], [host.pre(1), host.post(0), host.mod()], `O${optimize || 0}`)
  }
})

// A module binding's carrier is one program-wide fact (representation-plan
// representationGlobalCarrier, from the summary's kind of it): a raw BigInt
// where the binding holds a BigInt alone, a box where it may hold one beside
// another value.
test('bigint tag: a module binding holds its BigInt in one carrier for every write and read', () => {
  const SRC = `let h = 0, m = 5n, c = null, s = 1n, e = 0
  const put = (n) => { h = n }
  const lit = () => { h = 7n }
  const flip = (k) => { if (k) m = 'x' }
  const set = () => { c = 7n }
  const step = () => { s = s * 3n + 1n }
  export let raw = (k) => { if (k) put(3n); else lit(); return [typeof h, h, h === 7n, '' + h, [h][0]] }
  export let mixed = (k) => { flip(k); return [typeof m, typeof m === 'bigint' ? m * 2n : m] }
  export let joined = (k) => { flip(k); return k ? m + '!' : m * 2n }
  export let nullable = (k) => { if (k) set(); return c == null ? -1n : c + 1n }
  export let lcg = () => { step(); step(); return [typeof s, s] }
  export let stored = (n) => { e = n; return typeof e === 'bigint' ? e * 2n : e }
  let q = null
  const bump = () => { q += 2n }
  export let compound = () => { q = 1n; bump(); return [typeof q, q, q === 3n] }`
  for (const optimize of LEVELS) {
    // the bindings keep state across calls: a fresh module beside a fresh oracle
    const ex = jz(SRC, { optimize }).exports, host = oracle(SRC)
    for (const k of [0, 1]) for (const f of ['raw', 'mixed', 'joined', 'nullable'])
      is(ex[f](k), host[f](k), `${f}(${k}) (O${optimize || 0})`)
    is(ex.lcg(), host.lcg(), `lcg (O${optimize || 0})`)
    is(ex.compound(), host.compound(), `compound (O${optimize || 0})`)
    for (const v of [5n, 5, 'q']) is(ex.stored(v), host.stored(v), `stored(${typeof v}) (O${optimize || 0})`)
  }
})

// A tagged local beside an operand with no evidence: `at` copies the `length`
// of an untyped parameter (a builder from a closure table), and the program
// holds a BigInt elsewhere, so the plan tags `at`.
test('bigint tag: a tagged carrier beside an unresolved operand dispatches on the tag', () => {
  const SRC = `const makeBuf = (cap) => {
    const b = { buf: new Uint8Array(cap), length: 0 }
    b.push = (...xs) => { for (let i = 0; i < xs.length; i++) b.buf[b.length++] = xs[i]; return b.length }
    return b
  }
  const table = new Map()
  table.set(0, (node, ctx) => [node, ctx])
  table.set(1, (node, ctx, out) => {
    const at = out.length
    out.push(node, node + 1)
    return [out.length - at, at + out.length, at * out.length, out.length / at, at + '' + out.length]
  })
  export let f = (i) => {
    const out = makeBuf(64)
    out.push(9, 9, 9)
    const big = BigInt(i) & 0x7Fn
    const a = table.get(0)(i, {})
    const r = table.get(1)(i, {}, out)
    return r.join('|') + '|' + Number(big) + a.length
  }`
  const host = oracle(SRC)
  for (const optimize of LEVELS) {
    const { f } = jz(SRC, { optimize }).exports
    for (const i of [0, 1, 2, 3]) is(f(i), host.f(i), `f(${i}) (O${optimize || 0})`)
  }
})

test('bigint tag: unresolved addition keeps every non-BigInt kind and string precedence', () => {
  const source = `export function add(i, j) {
    const a = [2, 's', null, {}, 7n][i]
    const b = [1n, true, false, null, 3, undefined, 'q'][j]
    return a + b
  }`
  const host = oracle(source)
  for (const optimize of levels(0, 1, 2, 3)) {
    const { add } = jz(source, { optimize }).exports
    // Reuse each instance through numbers, strings, atoms, objects and BigInts.
    for (let i = 0; i < 5; i++) for (let j = 0; j < 7; j++) {
      let expected, error
      try { expected = host.add(i, j) } catch (e) { error = e }
      if (error) throws(() => add(i, j), TypeError, `${i},${j} O${optimize}`)
      else is(add(i, j), expected, `${i},${j} O${optimize}`)
    }
  }
})

test('bigint tag: a literal field a computed key reads is a tagged slot', () => {
  // A field only its declaration writes may hold raw bits for readers that
  // know the schema; a computed-key read or a for-in does not, so it gets a
  // tagged value (watr's narrowing-store mask table, read by opcode name, threw
  // "Cannot mix BigInt and other types" in the self-compiled compiler).
  const SRCS = [
    `const K = { s8: 0xffn, s16: 0xffffn }; export let f = (k, v) => { const w = K[k]; return w === undefined ? -1 : (BigInt(v) & w) === w ? 1 : 0 }`,
    `const K = { s8: 0xffn }; export let f = (k, v) => String(K[k])`,
    `export let f = (k, v) => { const K = { s8: 0xffn, n: v }; return String(K[k]) }`,
    `const K = { s8: 0xffn }; export let f = (k, v) => { let s = ''; for (const q in K) s += String(K[q]) + q; return s }`,
    `const K = { s8: 0xffn }; export let f = (k, v) => String(K.s8 + BigInt(v))`,
  ]
  for (const src of SRCS) {
    const host = oracle(src).f
    for (const optimize of LEVELS) {
      const { f } = jz(src, { optimize }).exports
      for (const [k, v] of [['s8', 255], ['s8', 1], ['s16', 65535], ['n', 3], ['x', 0]])
        is(f(k, v), host(k, v), `${src.slice(0, 60)} f(${k}, ${v}) (O${optimize || 0})`)
    }
  }
})

test('bigint tag: an array element is a tagged slot, whatever wrote it and whoever reads it', () => {
  // A literal, an index write, push/unshift, a compound update and a mapped
  // result all store one carrier; a bare read, an update's own value, an
  // inline callback parameter and a host-bound mixed result read it back.
  const HI = 4611686018427387903n
  const SRCS = [
    `export let f = (i) => { let a = [${HI}n]; a[0]++; return a[0] }`,
    `export let f = (i) => { let a = [${HI}n]; ++a[0]; return a[0] }`,
    `export let f = (i) => { let a = [${HI}n]; a[0]--; return a[0] }`,
    `export let f = (i) => { let a = [${HI}n]; return a[0]++ }`,
    `export let f = (i) => { let a = [${HI}n]; return a[0]++ + 0n }`,
    `export let f = (i) => { let a = [${HI}n]; a[0] += 1n; return a[0] }`,
    `export let f = (i) => { let a = [${HI}n]; a[0] = a[0] + 1n; return a[0] }`,
    `export let f = (i) => { let a = [${HI}n]; a.unshift(2n); return a[0] + a[1] }`,
    `export let f = (i) => { let a = []; a.push(${HI}n); a[0]++; return a[0] }`,
    `export let f = (i) => { let a = [1n]; a.push(${HI}n); return a[1] }`,
    `export let f = (i) => { let a = [${HI}n, 2n]; return a[i] }`,
    `export let f = (i) => { let a = [${HI}n, 2n]; a[i]++; return a[i] }`,
    `export let f = (i) => { let a = [${HI}n, 2n]; return a[i]++ }`,
    `export let f = (i) => { let a = [${HI}n, 2n]; return a.map(x => x + 1n)[i] }`,
    `export let f = (i) => { let a = [${HI}n, 2n]; let s = 0n; for (const x of a) s += x; return s }`,
    `export let f = (i) => { let a = [${HI}n, 2n]; let n = a[i]; n >>= 7n; return n }`,
  ]
  for (const src of SRCS) {
    const host = oracle(src).f
    for (const optimize of LEVELS) {
      const { f } = jz(src, { optimize }).exports
      for (const i of [0, 1]) is(f(i), host(i), `${src.slice(22, 70)} f(${i}) (O${optimize || 0})`)
    }
  }
})

test('bigint tag: a closure result crosses its ABI tagged; a caller chosen at runtime reads it as a box', () => {
  // `parse` is one of two closures; the result is read under a typeof
  // guard, through a mixed parameter, and past an unsigned shift on the
  // Number path (watr's memory64 limits).
  const HI = 4611686018427387903n
  const SRCS = [
    `export let f = (k) => { const p = k ? v => BigInt(v) : v => +v; const v = p('300'); return typeof v === 'bigint' ? Number(v) + 1000 : v }`,
    `export let f = (k) => { const p = k ? v => BigInt(v) : v => +v; const v = p('300'); return typeof v }`,
    `export let f = (k) => { const p = k ? v => +v : v => v * 2; const r = p('300'); return typeof r + r }`,
    `const uleb = (n) => { if (typeof n === 'bigint') { let s = 0; while (true) { const byte = Number(n & 0x7Fn); n >>= 7n; s = s * 1000 + byte; if (n === 0n) return s } } let byte = n & 0x7f; n >>>= 7; return byte * 1000 + n }
     export let f = (k) => { const p = k ? v => BigInt(v) : v => +v; return uleb(p('300')) }`,
    `export let f = (k) => { const p = v => k ? BigInt(v) + ${HI}n : v; const v = p(1); return typeof v === 'bigint' ? v - ${HI}n : v }`,
  ]
  for (const src of SRCS) {
    const host = oracle(src).f
    for (const optimize of LEVELS) {
      const { f } = jz(src, { optimize }).exports
      for (const k of [0, 1]) is(f(k), host(k), `${src.slice(src.indexOf('export') + 18, src.indexOf('export') + 70)} f(${k}) (O${optimize || 0})`)
    }
  }
})

// A closure reads a BigInt parameter tagged: the closure ABI's slots carry a
// BigInt boxed (representation-plan body-data.js closureBoxParams).
test('bigint tag: a closure receives its BigInt arguments tagged, called directly or through the table', () => {
  const src = `
    export let self = (n) => { const g = (i) => i < 1n ? 0n : g(i - 1n); return String(g(BigInt(n))) }
    export let decl = (n) => { function g(i) { return i < 1n ? 0n : g(i - 1n) } return String(g(BigInt(n))) }
    export let sum = (n) => { const g = (i) => i < 1n ? 0n : 1n + g(i - 1n); return String(g(BigInt(n))) }
    export let pair = (n) => { const g = (i, j) => i < 1n ? j : g(i - 1n, j * 2n); return String(g(BigInt(n), 1n)) }
    export let once = (n) => { const g = (i) => i - 1n; return String(g(BigInt(n))) }
    export let chain = (n) => { const g = (i) => i * 2n; const h = (k) => g(k + 1n); return String(h(BigInt(n))) }
    export let table = (n) => { const fs = [(i) => i - 1n]; const h = fs[0]; return String(h(BigInt(n) + 1n)) }
    export let param = (n) => { const ap = (cb, x) => cb(x * 2n); return String(ap((i) => i - 1n, BigInt(n))) }`
  const host = oracle(src)
  for (const optimize of levels(0, 1, 2, 3, 'size')) {
    const m = jz(src, { optimize }).exports
    for (const name of Object.keys(host)) for (const n of [0, 2, 5]) is(m[name](n), host[name](n), `${name}(${n}) at ${optimize}`)
  }
})

test('bigint tag: a parameter of every kind materializes; the joins it feeds keep every arm\'s identity', () => {
  // The join `typeof v === 'bigint' ? v : BigInt(v)` has no kind of its own,
  // so the edge into its RAW binding was dropped and the reads took the box's
  // pointer bits (watr's slebSize answered 10 for 300n).
  const SRCS = [
    `const size = (v) => { let x = typeof v === 'bigint' ? v : typeof v === 'string' ? BigInt(v) : BigInt(Math.trunc(Number(v) || 0)); let n = 1; while (true) { const b = x & 0x7fn; x >>= 7n; if ((x === 0n && (b & 0x40n) === 0n) || (x === -1n && (b & 0x40n) !== 0n)) return n; n++ } }
     const parse = (s) => { const w = s.split(' '); return [w[0], w[1].endsWith('n') ? BigInt(w[1].slice(0, -1)) : w[1].startsWith('#') ? Number(w[1].slice(1)) : w[1]] }
     export let f = (k) => size(parse(k ? 'i64.const 300n' : 'i32.const #1000')[1]) * 10 + size(k === 1 ? '-5' : k + 100)`,
    `export let f = (k) => { let x = k ? 3n : true; return typeof x + ':' + String(x) }`,
    `export let f = (k) => { let x = k ? 7n : k === 0; return x === true ? 1 : x === 7n ? 2 : 0 }`,
    `export let f = (k) => { const a = [3n, null, true]; const y = a[k] ?? (k === 1); return typeof y + ':' + String(y) }`,
    `export let f = (k) => { const ok = k > 0; let x = ok && 5n; return typeof x }`,
    `export let f = (k) => { const ok = k > 0; let x = ok || 5n; return typeof x === 'bigint' ? Number(x) : x ? 'T' : 'F' }`,
    `export let f = (k) => (k ? 3n : true)`,
    `export let f = (k) => { let x = k ? BigInt(3) : k === 0; x = k ? x + 1n : x; return k ? Number(x - 3n) : String(x) }`,
  ]
  for (const src of SRCS) {
    const host = oracle(src).f
    for (const optimize of LEVELS) {
      const { f } = jz(src, { optimize }).exports
      for (const k of [0, 1, 2]) is(f(k), host(k), `${src.slice(src.indexOf('export') + 18, src.indexOf('export') + 70)} f(${k}) (O${optimize || 0})`)
    }
  }
})


// `typeof x === 'bigint'` on an operand the plan could not resolve read a
// finite, nonzero, subnormal magnitude as a raw BigInt carrier: a genuine
// 5e-324 was both a bigint and a number, and the kernel, reading its own
// AST's literal that way, spelled `5e-324` by its bits (`f64.reinterpret_i64
// (i64.const 1)`) where native wrote `f64.const 5e-324`.
test('bigint tag: typeof reads a subnormal Number as a number; a boxed BigInt by its tag', () => {
  const SRC = `const box = (v) => [v][0]
  export let sub = () => { const n = box(5e-324); return (typeof n === 'bigint' ? 1 : 0) + (typeof n === 'number' ? 2 : 0) + (typeof n !== 'bigint' ? 4 : 0) }
  export let big = () => { const b = box(3n); return (typeof b === 'bigint' ? 1 : 0) + (typeof b === 'number' ? 2 : 0) }
  export let join = (c) => { const j = c ? 5e-324 : 'x'; return (typeof j === 'bigint' ? 1 : 0) + (typeof j === 'number' ? 2 : 0) }
  export let arr = (i) => { const a = [1n, 5e-324, 'x', null]; return (typeof a[i] === 'bigint' ? 1 : 0) + (typeof a[i] !== 'bigint' ? 2 : 0) }
  export let spell = () => box(5e-324) * 2 === 1e-323 ? 1 : 0`
  const NOBIG = `const box = (v) => [v][0]
  export let sub = () => { const n = box(5e-324); return (typeof n === 'bigint' ? 1 : 0) + (typeof n !== 'bigint' ? 2 : 0) }
  export let once = () => { let k = 0; const f = () => { k++; return 5e-324 }; return (typeof f() === 'bigint' ? 10 : 0) + (typeof f() !== 'bigint' ? 20 : 0) + k }`
  const host = oracle(SRC)
  const oracle2 = oracle(NOBIG)
  for (const optimize of LEVELS) {
    const ex = jz(SRC, { optimize }).exports
    for (const [fn, args] of [['sub', []], ['big', []], ['join', [1]], ['join', [0]], ['arr', [0]], ['arr', [1]], ['arr', [2]], ['arr', [3]], ['spell', []]])
      is(ex[fn](...args), host[fn](...args), `${fn}(${args.join(', ')}) (O${optimize || 0})`)
    const ex2 = jz(NOBIG, { optimize }).exports
    for (const fn of ['sub', 'once']) is(ex2[fn](), oracle2[fn](), `no bigint syntax: ${fn}() (O${optimize || 0})`)
  }
})

// IsLooselyEqual (ES2024 7.2.14) with a BigInt on one side, through every
// carrier a BigInt takes: a Number compares mathematically (NaN and the
// infinities equal nothing, a payload past 2^53 is exact), a string through
// StringToBigInt (whitespace, a sign, a radix prefix; no parse is no
// equality), a boolean as 0 or 1, null and undefined equal nothing; `!=`
// negates and `===` stays identity. The host is the oracle.
const EQ_PARTNERS = ['300', '301', '300.5', '0', '-0', '1', '-5', 'NaN', 'Infinity', '-Infinity', '9007199254740992', '9007199254740993', '1e300',
  "'300'", "' 300 '", "'+300'", "'0x12c'", "'0b1'", "'300.0'", "'3e2'", "'abc'", "''", "' '", "'-5'", "'-0x5'", "'1n'", "'9007199254740993'",
  'true', 'false', 'null', 'undefined', '300n', '301n', '1n', '0n', '-5n', '9007199254740993n']
const EQ_VALUES = ['300n', '1n', '0n', '-5n', '9007199254740993n']
const EQ_OPS = [(X, P) => `${X} == ${P}`, (X, P) => `${P} == ${X}`, (X, P) => `${X} != ${P}`, (X, P) => `${X} === ${P}`]
const eqTable = (X, wrap = p => p, ops = EQ_OPS) =>
  `[${EQ_PARTNERS.flatMap(p => ops.map(op => op(X, wrap(p)))).join(', ')}].map(v => v ? 1 : 0).join('')`
// Each shape names its export and helpers with a suffix `s`, so every (shape, value)
// program of a table compiles as one module — one compile per level, not one per program.
const EQ_SHAPES = {
  literal: (V, s) => `export let f${s} = (k) => ${eqTable(V)}`,
  local: (V, s) => `export let f${s} = (k) => { const b = ${V}; return ${eqTable('b')} }`,
  param: (V, s) => `const h${s} = (v, k) => ${eqTable('v')}; export let f${s} = (k) => h${s}(${V}, k)`,
  mixedParam: (V, s) => `const h${s} = (v, k) => ${eqTable('v')}; export let f${s} = (k) => h${s}(k ? ${V} : 'z', k)`,
  element: (V, s) => `export let f${s} = (k) => { const a = [${V}, 'x', 7]; return ${eqTable('a[k - 1]')} }`,
  bigintElement: (V, s) => `export let f${s} = (k) => { const a = [${V}, 1n]; return ${eqTable('a[k - 1]')} }`,
  mapValue: (V, s) => `const m${s} = new Map(); export let f${s} = (k) => { m${s}.set('k', ${V}); return ${eqTable(`m${s}.get('k')`)} }`,
  closureResult: (V, s) => `const mk${s} = (k) => () => k ? ${V} : 'z'; export let f${s} = (k) => { const g = mk${s}(k); return ${eqTable('g()')} }`,
  hostValue: (V, s) => `export let f${s} = (x, k) => { const y = typeof x === 'bigint' ? x : 0n; return ${eqTable('x')} }`,
  anyPartner: (V, s) => `const box${s} = (v) => [v][0]; export let f${s} = (k) => { const b = ${V}; return ${eqTable('b', p => `box${s}(${p})`, EQ_OPS.slice(0, 3))} }`,
}
// One program per (shape, value) of a table, all in one module: [{ shape, V, name }, src].
const tableModule = (shapes, values) => {
  const rows = Object.keys(shapes).flatMap(shape => values.map(V => ({ shape, V })))
  rows.forEach((r, i) => { r.name = `f${i}`; r.src = shapes[r.shape](r.V, `${i}`) })
  return [rows, rows.map(r => r.src).join('\n')]
}
// ToString (ES2024 7.1.17) of a BigInt through every carrier: its decimal
// digits, whatever box it rides in.
const strTable = (X) => `[String(${X}), \`\${${X}}\`, ${X} + '', '' + ${X}, [${X}].join('/'), ${X}.toString(), ${X}.toString(16)].join('|')`
const STR_SHAPES = {
  literal: (V, s) => `export let f${s} = (k) => ${strTable(V)}`,
  local: (V, s) => `export let f${s} = (k) => { const b = ${V}; return ${strTable('b')} }`,
  param: (V, s) => `const h${s} = (v, k) => ${strTable('v')}; export let f${s} = (k) => h${s}(${V}, k)`,
  mixedParam: (V, s) => `const h${s} = (v, k) => ${strTable('v')}; export let f${s} = (k) => h${s}(k ? ${V} : 'z', k)`,
  tagged: (V, s) => `export let f${s} = (k) => { const v = k ? ${V} : k; return ${strTable('v')} }`,
  element: (V, s) => `export let f${s} = (k) => { const a = [${V}, 'x', 7]; return ${strTable('a[k - 1]')} }`,
  bigintElement: (V, s) => `export let f${s} = (k) => { const a = [${V}, 1n]; return ${strTable('a[k - 1]')} }`,
  mapValue: (V, s) => `const m${s} = new Map(); export let f${s} = (k) => { m${s}.set('k', ${V}); return ${strTable(`m${s}.get('k')`)} }`,
  closureResult: (V, s) => `const mk${s} = (k) => () => k ? ${V} : 'z'; export let f${s} = (k) => { const g = mk${s}(k); return ${strTable('g()')} }`,
  hostValue: (V, s) => `export let f${s} = (x, k) => { const y = typeof x === 'bigint' ? x : 0n; return ${strTable('x')} }`,
}
const argsOf = (shape, V) => shape === 'hostValue' ? [Function(`return ${V}`)(), 1] : [1]

test('bigint tag: ToString across every carrier formats the digits', () => {
  const [rows, src] = tableModule(STR_SHAPES, ['300n', '-5n', '0n', '9007199254740993n'])
  const host = oracle(src)
  for (const optimize of LEVELS) {
    const ex = jz(src, { optimize }).exports
    for (const { shape, V, name } of rows) is(ex[name](...argsOf(shape, V)), host[name](...argsOf(shape, V)), `${shape} ${V} (O${optimize || 0})`)
  }
})

test('bigint tag: loose equality across domains, through every carrier', () => {
  const [rows, src] = tableModule(EQ_SHAPES, EQ_VALUES)
  const host = oracle(src)
  for (const optimize of LEVELS) {
    const ex = jz(src, { optimize }).exports
    for (const { shape, V, name } of rows) {
      const args = argsOf(shape, V), want = host[name](...args), got = ex[name](...args)
      const at = got === want ? -1 : [...got].findIndex((c, i) => c !== want[i])
      const ops = shape === 'anyPartner' ? 3 : 4
      const where = at < 0 ? '' : ` ${['==', '== (reversed)', '!=', '==='][at % ops]} ${EQ_PARTNERS[Math.floor(at / ops)]}`
      is(got, want, `${shape} ${V}${where} (O${optimize || 0})`)
    }
  }
})

// The result contract's carrier edges (src/summary/contract.js, slice 2): a
// direct-only BigInt function's raw i64 result enters every boxed consumer
// through one conversion at the consumer's edge, and a boxed producer's
// result enters a raw direct result through one tag unbox at the return
// edge. Each shape is a JS oracle differential over payloads shaped like the
// runtime's own carriers (a small value, the sign bit, all ones, a NaN-box
// prefix collision, the largest positive i64).
test('bigint tag: a raw direct result into every boxed consumer, and a boxed producer into a raw direct result', () => {
  const PAYLOADS = ['7n', '0n', '-1n', '0x8000000000000000n', '0x7FF8000200000000n', '0x7FFFFFFFFFFFFFFFn']
  const SHAPES = {
    // raw → boxed
    name: v => `function raw() { return ${v} }\nexport let f = (k) => { let x = k ? raw() : 'no'; return typeof x === 'bigint' ? x : 0n }`,
    arraySlot: v => `function raw() { return ${v} }\nexport let f = (k) => { const a = [raw(), 'x']; return a[k] }`,
    mapValue: v => `function raw() { return ${v} }\nexport let f = (k) => { const m = new Map(); m.set('a', raw()); return k ? m.get('a') : 0n }`,
    closure: v => `function raw() { return ${v} }\nexport let f = (k) => { const g = k ? () => raw() : () => 'no'; const r = g(); return typeof r === 'bigint' ? r : 0n }`,
    dispatcher: v => `function raw() { return ${v} }\nconst T = { a: () => raw(), b: () => 'no' }\nexport let f = (k) => { const r = T[k ? 'a' : 'b'](); return typeof r === 'bigint' ? r : 0n }`,
    exportResult: v => `function raw() { return ${v} }\nexport let f = (k) => raw()`,
    valueUsed: v => `function raw() { return ${v} }\nexport let f = (k) => { const g = k ? raw : () => 'no'; const r = g(); return typeof r === 'bigint' ? r : 0n }`,
    // boxed → raw
    fromName: v => `function direct(k) { let x = k ? ${v} : 'no'; if (typeof x !== 'bigint') return 0n; return x }\nexport let f = (k) => direct(k) + 1n`,
    fromArraySlot: v => `function direct(k) { const a = [${v}, 2n]; return a[k] }\nexport let f = (k) => direct(k) + 1n`,
    fromMapValue: v => `function direct(k) { const m = new Map(); m.set(k, ${v}); return m.get(k) ?? 0n }\nexport let f = (k) => direct(k) + 1n`,
    fromClosure: v => `function direct(k) { const g = () => ${v}; return g() }\nexport let f = (k) => direct(k) + 1n`,
    fromDispatcher: v => `const T = { a: () => ${v}, b: () => 2n }\nfunction direct(k) { return T[k ? 'a' : 'b']() }\nexport let f = (k) => direct(k) + 1n`,
    fromValueUsed: v => `function big() { return ${v} }\nfunction direct(k) { const g = k ? big : big; return g() }\nexport let f = (k) => direct(k) + 1n`,
  }
  for (const [shape, src] of Object.entries(SHAPES)) for (const v of PAYLOADS) {
    const source = src(v)
    const host = oracle(source).f
    for (const optimize of LEVELS) {
      const { f } = jz(source, { optimize }).exports
      for (const k of [0, 1]) { const want = host(k); is(f(k), typeof want === 'bigint' ? BigInt.asIntN(64, want) : want, `${shape} ${v} f(${k}) (O${optimize || 0})`) }
    }
  }
})

// A relational comparison that reaches the generic path with a BigInt compares it
// as one (ES2024 7.2.13): BigInt against BigInt by value, against a number
// exactly (fraction and range included), against a string as a BigInt literal.
test('bigint compare: <, >, <=, >= through values of several kinds agree with JS', () => {
  const src = `export let f = (i, j) => { const v = [5n, -3n, 7, 5, 5.5, 4.5, NaN, 'x', '5', '5.5', 10n, 4611686018427387904n, 9.3e18, -9.3e18, -Infinity, Infinity]; const a = v[i], b = v[j]; return (a < b ? 1 : 0) + (a > b ? 2 : 0) + (a <= b ? 4 : 0) + (a >= b ? 8 : 0) }`
  const want = oracle(src).f
  for (const optimize of levels(0, 2)) {
    const { f } = jz(src, { optimize }).exports
    for (let i = 0; i < 16; i++) for (let j = 0; j < 16; j++) is(f(i, j), want(i, j), `v[${i}] against v[${j}] at ${optimize}`)
  }
})

test('bigint tag: a BigInt into a generic slot is boxed once', () => {
  const mk = 'const b = new BigInt64Array(2); b[0] = 2n; b[1] = 7n'
  const rows = {
    store: `export function p(b, n) { for (let i = 0; i < n; i++) b[i] = b[i] + 1n; return b[0] + b[1] }\nexport let f = () => { ${mk}; return p(b, 2) }`,
    storeAt: `export function p(b, i) { b[i] = b[i] + 1n }\nexport let f = () => { ${mk}; p(b, 0); p(b, 1); return b[0] * 10n + b[1] }`,
    sum: `export function p(b, n) { let s = 0n; for (let i = 0; i < n; i++) s = s + b[i]; return s }\nexport let f = () => { ${mk}; return p(b, 2) }`,
    counted: `export function p(b) { for (let i = 0; i < 2; i++) b[i] = b[i] * 3n; return b[0] + b[1] }\nexport let f = () => p(new BigInt64Array([2n, 7n]))`,
    // (a pair of entries() is a generic slot: the element in it is a BigInt, not its bits)
    entries: `export let f = () => { ${mk}; let s = ''; for (const [i, x] of b.entries()) s += typeof x + x; return s }`,
  }
  for (const [name, src] of Object.entries(rows)) {
    const want = oracle(src).f()
    for (const optimize of levels(0, 1, 2, 3, 'size')) is(jz(src, { optimize }).exports.f(), want, `${name} at ${optimize}`)
  }
})

// A parameter every caller hands one kind and the body a BigInt holds either: what the callers read off storage is one of
// the kinds it holds, a field's boolean as an element's string.
test('bigint tag: a parameter its callers read off storage and its body makes a BigInt is tagged', () => {
  const HANDED = { boolean: ['o.p = i > 1', 'o.p', 'true'], string: ["o.p = 'b'", 'o.p', "'b'"], number: ['o.p = i', 'o.p', '3'], element: ['a[1] = i > 1', 'a[1]', 'true'], popped: ['a.push(i > 1)', 'a.pop()', 'true'], mapped: ['m.set(1, i > 1)', 'm.get(1)', 'true'] }
  const READ = { typeof: 'typeof t', text: 'String(t)', equal: 't === s', itself: 't', truth: 't ? 1 : 2', loose: 't == s' }
  for (const [handed, [store, read, first]] of Object.entries(HANDED)) for (const [how, R] of Object.entries(READ)) {
    const src = `const g = (t, i, s) => { if (i > 5) t = 7n; return ${R} }
const o = { p: ${first}, q: 1 }, a = [${first}, ${first}], m = new Map([[1, ${first}]])
export let f = (i, s) => { ${store}; return g(${read}, i, s ?? true) }`
    const want = oracle(src).f
    for (const optimize of LEVELS) {
      const { f } = jz(src, { optimize }).exports
      for (const [i, s] of [[0], [3], [3, 1], [7], [7, 'b']]) is(f(i, s), want(i, s), `${how} of a ${handed}, (${i}, ${s}) at ${optimize}`)
    }
  }
})
