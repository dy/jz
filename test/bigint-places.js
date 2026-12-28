// Where a BigInt stands, and who says how. A place holds its 64 bits (an f64 that reinterprets the i64) where a BigInt
// is all the place may hold and it is never missing; everywhere else it holds a box. An emitted value says of itself
// which of the two it is: whoever emits bits marks them, a value without a mark holds a box (src/ir/bigint.js). The bits
// may spell a box of any kind (one 64-bit value in 131,072 does), so neither is ever told from the other by asking them.
// References: ECMA-262 2024, 6.1.6.2 the type, 7.1.4 ToNumber, 7.2.13 IsLessThan, 13.5.3 typeof, 13.10.1 and 13.15.3 the
// operators. The expected values are Node's (util.js oracle).
import test from 'tst'
import { is, ok, throws } from 'tst/assert.js'
import { levels, onKernel, onWasi } from './_matrix.js'
import { compileInProcess, jz, oracle } from './util.js'
import { ctx } from '../src/ctx.js'
import { returnsBits, rawBigInt, boxBigInt } from '../src/ir.js'
import { assertUnmarked } from '../src/debug.js'

const show = 'const show = (v) => typeof v + String(v) + ";"\n'
const answer = (f, args) => { try { return f(...args) } catch (e) { return `throws ${e.name}` } }
// Each program `[label, source, argument lists]` beside Node, compiled alone: what a program holds anywhere is a fact of
// all of it.
const beside = (rows, optimizes) => {
  for (const [label, src, argLists] of rows) for (const optimize of optimizes) {
    const got = jz(src, { optimize }).exports.f, want = oracle(src).f
    for (const args of argLists) is(answer(got, args), answer(want, args), `${label}: f(${args.map(String)}) at ${optimize}`)
  }
}

test('bigint places: a parameter, an answer and a field hold the bits where a BigInt is all they may be', () => {
  if (onKernel()) return
  const src = `const mix = (h, v) => (h ^ v) * 3n
    const maybe = (n) => n > 2 ? 5n : null
    const kind = (v) => typeof v
    const step = (v) => { v += 1n; return v }
    const pair = (n) => ({ x: BigInt(n), y: n, z: n > 2 ? 5n : 1, w: n > 2 ? 5n : undefined })
    export let g = (n) => mix(BigInt(n), 1n)
    export let f = (n) => { const o = pair(n); o.x += 1n; return kind(n) + kind(5n) + String(mix(o.x, 7n)) + String(step(5n)) + String(maybe(n)) + typeof o.z + typeof o.w + o.y }`
  for (const optimize of levels(0, 2)) {
    is(jz(src, { optimize }).exports.f(4), oracle(src).f(4))
    compileInProcess(src, { optimize: { level: optimize, sourceInline: false, inlineFns: false } })
    const place = (name) => { const f = ctx.funcs.map.get(name); return f.sig.params.map(p => !!p.bits).concat(returnsBits(f)).join() }
    is(place('mix'), 'true,true,true')
    is(place('step'), 'true,true')
    is(place('maybe'), 'false,false', 'a BigInt that may be missing')
    is(place('kind'), 'false,false', 'a parameter some calls hand a Number')
    is(place('g'), 'false,false', 'what an export answers')
    const sid = ctx.schema.list.findIndex(props => props.join() === 'x,y,z,w')
    is(['x', 'y', 'z', 'w'].map(p => ctx.schema.slotBits(sid, p)).join(), 'true,false,false,false')
  }
})

test('bigint places: a program carries an arm for a BigInt where it makes one, or asks what the host hands it', () => {
  if (onKernel()) return
  const log = "import { log } from 'env'; "
  for (const [src, own, any] of [
    ['export let f = (n) => n + 1n', true, true],
    ['export let f = (n) => BigInt(n)', true, true],
    ['const b = new BigInt64Array(2); export let f = (n) => Number(b[n])', true, true],
    ['const d = new DataView(new ArrayBuffer(8)); export let f = (n) => Number(d.getBigInt64(0))', true, true],
    ['const spare = () => 5n; export let f = (n) => n', false, false],
    ['export let f = (n) => n + 1', false, false],
    ['export let f = (n) => typeof n', false, true],
    ['export let f = (...xs) => typeof xs[0]', false, true],
    ['export let f = () => (x) => typeof x', false, true],
    ['const o = { x: 1 }; export let get = () => o; export let f = () => typeof o.x', false, false],
    [log + 'export let f = (n) => { try { log(n) } catch (e) { return String(e) } return 1 }', false, true],
    [log + 'export let f = (n) => { try { log(n) } catch (e) { return 2 } return 1 }', false, false],
  ]) {
    compileInProcess(src, { optimize: 2, imports: { env: { log: () => {} } } })
    is([ctx.plans.ownBigint, ctx.plans.bigint], [own, any], src)
  }
})

const B = show + 'const b = new BigInt64Array([5n, -9007199254740993n, 0n]), xs = [5n, 7n]\n'
const LAID = 'const o = n > 2 ? { k: "a", x: 5n } : { k: "b", x: 2.5, y: 1 };'
const A = show + 'const a = new BigInt64Array([2n, 7n]); let c = 0; const get = () => { c++; return a }; const key = () => { c += 10; return 0 }\n'
const ALL = [[0], [1], [4], [9]]
test('bigint places: an element that may be missing', () => beside([
  ['compared', B + 'export let f = (n) => show(b[n] >= -5n) + show(b[n] < 6) + show(b[n] === 5n) + show(b[n] == null)', ALL],
  ['in a choice', B + 'export let f = (n) => show((b[n] ?? 3n) + 1n) + show(b[n] && 3n) + show(b[n] || 3n)', ALL],
  ['stepped', B + 'export let f = (n) => { let v = n > 2 ? b[n] : 5n; const w = v++; return show(v) + show(w) }', ALL],
  ['combined', B + 'export let f = (n) => show(b[n] + 1n)', ALL],
  ['negated', B + 'export let f = (n) => show(-b[n]) + show(~b[n]) + show(!b[n])', ALL],
  ['stored in an array of them', B + 'const o = new BigInt64Array(1); export let f = (n) => { o[0] = 1n; o[0] = b[n]; return show(o[0]) }', ALL],
  ['tested in a loop', 'export let f = (n) => { let v = (n > 2 ? 5n : null), k = 0; while (v) { k++; v = k > 3 ? null : v } return k }', ALL],
  ['of an array only the run knows', show + `const a = new BigInt64Array(2), q = new Float64Array(2)
    const fill = () => { const d = new DataView(new ArrayBuffer(8)); d.setInt32(0, 5); a[0] = d.getBigInt64(0); q[0] = 2.5 }
    export let f = (n) => { fill(); const t = n > 2 ? a : q; const v = t[0]; return show(v) + show(-t[0]) + show(t[0] + t[0]) }`, ALL],
], levels(0, 2, true, 'size', 3)))

test('bigint places: a field of one layout beside another\'s of the same name', () => beside([
  ['stored', show + `export let f = (n) => { ${LAID} const w = (o.x = 9n); return show(w) + show(o.x) }`, ALL],
  ['stepped', show + `export let f = (n) => { ${LAID} if (o.k === "a") { const p = o.x++; return show(p) + show(o.x) } return show(o.x) }`, ALL],
  ['summed', show + `export let f = (n) => { ${LAID} if (o.k === "a") return show(o.x + 1n) + show(o.x); return show(o.x) }`, ALL],
  ['of an element', show + 'export let f = (n) => { const xs = [{ x: 7n }, { x: 9n, y: 1 }]; const w = (xs[n > 2 ? 0 : 1].x = 8n); return show(w) + show(xs[0].x) + show(xs[1].x) }', ALL],
  ['of what an array holds inline', show + 'export let f = (n) => { const xs = []; for (let i = 0; i < 4; i++) xs.push({ a: 5n + BigInt(i), b: i }); let s = 0n; for (let i = 0; i < xs.length; i++) s += xs[i].a; return show(s) + show(xs[n & 3].a) }', ALL],
  ['under a key only the run knows', show + 'export let f = (n) => { const o = { x: 1n, y: 2n }; o[n > 2 ? "x" : "y"] = 5n; return show(o.x) + show(o.y) + show(o[n > 2 ? "y" : "x"] + 1n) }', ALL],
  ['listed and copied', show + 'export let f = (n) => { const o = { x: 1n, y: 2n }; o.x += 4n; const p = { ...o, z: 3 }, q = structuredClone(o); p.x += 1n; let r = ""; for (const k in o) r += k + show(o[k]); return r + Object.values(p).map(show).join("") + show(q.x) }', [[1]]],
  ['a class\'s, its method another\'s', show + `class A { constructor() { this.v = 5n } get() { return this.v } } class B extends A { get() { return this.v + 1n } }
    export let f = (n) => { const o = n > 2 ? new A() : new B(); return show(o.get()) + show(o.get() + 1n) }`, ALL],
], levels(0, 2, true, 'size', 3)))

test('bigint places: an assignment\'s own value, and a compound through calls', () => beside([
  ...['+=', '*=', '^=', '<<='].map(op => [op, A + `export let f = (n) => { a[0] = 2n; c = 0; const r = (get()[key()] ${op} 4n); return show(r) + a[0] + c }`, [[1]]]),
  ['answered to the host', A + 'export let f = () => { a[0] = 2n; return get()[key()] += 4n }', [[]]],
  ['a tuple\'s', show + 'const step = (a, b) => [b, a + b]; export let f = (n) => { let a = 0n, b = 1n; for (let i = 0; i < n; i++) [a, b] = step(a, b); const [x, y] = step(a, b); return show(a) + show(b) + show(x * y) }', ALL],
  ['handed to Atomics', show + 'const b = new BigInt64Array(2), m = new Map([[1, 5n], [4, 9n]]); export let f = (n) => { const g = m.get(n); if (g === undefined) return "none"; const s = Atomics.store(b, 0, g); return show(s) + show(Atomics.add(b, 0, 1n)) + show(b[0]) }', ALL],
], levels(0, 2, true, 'size', 3)))

// (a bitwise operator makes a 32-bit word of Numbers alone, 13.15.3: the parameter it fed was held as one)
test('bigint places: an argument a bitwise operator makes', () => beside(
  ['BigInt(n) | w', 'w & (BigInt(n) << 45n)', 'BigInt(n) ^ w', '~(w ^ BigInt(n))', 'BigInt(n) << 40n', 'w >> 3n'].map(arg => [arg,
    `const go = (h, m) => { let s = 0; for (let i = 0; i < m; i++) s += i; return String(h ^ 1n) + Number(h & 0xffffffffn) + s }
     const rec = (h, m) => m > 0 ? rec(h, m - 1) : String(h)
     export let f = (n, m) => { const w = BigInt(n + 7) * 0x1234567890n; return go(${arg}, m) + rec(${arg}, m) }`,
    [[1, 0], [3, 2], [70000, 5]]]), levels(0, 2, 'size', 3)))

test('bigint places: what a callback is handed, declares and answers', () => beside([
  ['walked', show + 'let g = 3n; export let f = (n) => { g = 3n; let w = 1n, r = ""; const xs = [5n, 7n, BigInt(n)]; xs.forEach((v) => { const u = v * 2n; w += u; g = g * 2n + v }); for (const y of xs.map((v) => v > 5n ? v : "t")) r += show(y); return r + show(w) + show(g) + show(xs.reduce((a, v) => a * (v + 1n), 1n)) }', ALL],
  ['of a typed array', show + 'export let f = (n) => { const xs = new BigInt64Array([5n, -7n, BigInt(n)]); let r = ""; xs.forEach((v, i) => { r += show(v * BigInt(i)) }); return r + show(xs.find((v) => v > 5n)) + show(xs.some((v) => !v)) + show(xs.reduce((a, v) => a + v)) }', ALL],
], levels(0, 2, true, 'size', 3)))

test('bigint places: what the host hands over keeps its kind', () => {
  // (some whose bits have a box's prefix, and name nothing of the module's)
  const values = [5n, -7n, 0n, 0x7ff8000000000000n, 0x7ffa8000ffff1000n, 0x7ff9ffffffffffffn, 5, null, 'x', true]
  const typed = 'export let f = (v) => typeof v + String(v)', held = 'export let f = () => (v) => typeof v + String(v)'
  for (const optimize of levels(0, 2, 'size', 3)) {
    // (asked of a parameter, handed on, kept, of a rest element, of a function the host holds; beside a BigInt of the
    // program's own and without one)
    for (const more of ['', '; export let g = () => 1n']) {
      for (const src of [typed, 'const k = (v) => { const o = [v, 1]; return typeof o[0] + String(o[0]) }; export let f = (v) => k(v)'])
        for (const v of values) is(jz(src + more, { optimize }).exports.f(v), typeof v + String(v), `${src}${more} at ${optimize}`)
      const { f } = jz(held + more, { optimize }).exports
      for (const v of values) is(f()(v), typeof v + String(v), `${held}${more} at ${optimize}`)
    }
    // (a program that makes none itself refuses one where it computes with a value it knows nothing of, and says so)
    if (!onWasi()) throws(() => jz('const id = (v) => v; export let k = (v) => typeof v; export let f = (v) => { const o = [v, "a"]; return o[0] * 2 }', { optimize }).exports.f(5n), TypeError)
  }
})

test('bigint places: a handle of the module\'s passes a slot of any kind as what it names, beside BigInts', () => {
  if (onKernel() || onWasi()) return
  const src = `const o = [0, 1n], q = new Float64Array(2); export let f = (v) => { o[0] = v; return typeof o[0] + String(o[0]) }; export let cat = (v) => v + '-'
    export let put = (n) => { q[1] = n; return q[1] }
    export let raw = (n) => n > 2 ? { x: 1 } : 'ab'; export let mk = () => (x) => x`
  for (const optimize of levels(0, 2, 'size', 3)) {
    const { memory, exports: { f, cat }, instance: { exports: { raw, mk } } } = jz(src, { optimize })
    for (const [handle, want] of [[memory.String('abc'), 'stringabc'], [memory.String('longer than a box'), 'stringlonger than a box'], [memory.Array([1, 2]), 'object1,2'], [memory.Float64Array([1, 2]), 'object1,2'],
      [memory.BigInt(5n), 'bigint5'], [memory.BigInt(0x7ff8000200000000n), 'bigint9221120245631025152'], [raw(1), 'stringab'], [raw(5), 'object[object Object]'], [mk(), 'functionfunction () { [native code] }']]) {
      is(f(handle), want, `${want} at ${optimize}`)
      is(cat(handle), want.replace(/^(string|object|bigint|function)/, '') + '-', `${want} joined at ${optimize}`)
    }
  }
})

// ECMA-262 2024, 7.1.1 ToPrimitive, 7.1.3 ToNumeric, 13.15.3: both sides are evaluated, then each is converted, the left first.
test('bigint places: an object a method converts is the BigInt, the Number or the text it answers', () => {
  if (onKernel()) return
  const made = { 'a literal': (v) => `{ valueOf() { calls++; return ${v} } }`, 'text of it': (v) => `{ toString() { calls++; return ${v} } }`, 'an instance': (v) => `new C(${v})` }
  const held = { 'a local': (v) => [`let a = ${v}`, 'a'], 'a field': (v) => [`let o = { x: ${v} }`, 'o.x'], 'an element': (v) => [`let o = [${v}, 5, 6n, '7', null]`, 'o[k]'] }
  const ops = { '-': (x) => `-${x}`, '~': (x) => `~${x}`, '++': (x) => `++${x}`, 'x--': (x) => `${x}--`, '+ 1n': (x) => `${x} + 1n`, '3n -': (x) => `3n - ${x}`, '* itself': (x) => `${x} * ${x}`, '% 5': (x) => `${x} % 5`,
    '<< 2n': (x) => `${x} << 2n`, '7n &': (x) => `7n & ${x}`, '> 3': (x) => `${x} > 3`, '50n >=': (x) => `50n >= ${x}`, '== 41': (x) => `${x} == 41`, 'beside a call': (x) => `${x} * (calls += 10, 2n)` }
  const rows = []
  for (const [m, make] of Object.entries(made)) for (const [v, value] of Object.entries({ 'a BigInt': '41n', 'a Number': '41', 'text': '"41"' })) for (const [h, hold] of Object.entries(held)) {
    const [decl, ref] = hold(make(value))
    const each = Object.values(ops).map(op => `try { calls = 0; ${decl}; const r = ${op(ref)}; out += show(r) + calls } catch (e) { out += 'E' + calls }`)
    rows.push([`${m} answers ${v}, held by ${h}`, `${show}let calls = 0; class C { constructor(v) { this.v = v } valueOf() { calls++; return this.v } }
      export let f = (k) => { let out = ''; ${each.join('\n')}; return out }`, h === 'an element' ? [[0], [1], [2], [3], [4], [5]] : [[0]]])
  }
  beside(rows, levels(0, 2, 'size', 'speed'))
})

test('bigint places: a value whose bits stand without their mark is refused where invariants are armed', () => {
  if (onKernel()) return
  const typed = (type, ir) => { ir.type = type; return ir }
  const bits = () => rawBigInt(typed('f64', ['f64.reinterpret_i64', ['i64.const', 5]])), num = () => typed('f64', ['f64.const', 1])
  // (the mark lost by whoever wrapped the value: a block, an arm of an `if`, a select, a tee)
  for (const [label, ir] of [
    ['a block', typed('f64', ['block', ['result', 'f64'], bits()])], ['an arm', typed('f64', ['if', ['result', 'f64'], ['i32.const', 1], ['then', num()], ['else', bits()]])],
    ['a select', typed('f64', ['select', bits(), num(), ['i32.const', 1]])], ['a tee', typed('f64', ['local.tee', '$t', bits()])],
    ['an operator\'s word', typed('f64', ['f64.reinterpret_i64', ['i64.mul', ['i64.const', 5], ['i64.const', 7]]])],
  ]) throws(() => assertUnmarked(ir), /without their mark/, label)
  for (const [label, ir] of [['a Number', num()], ['a box', boxBigInt(typed('i64', ['i64.const', 5]))], ['a block that ends in a Number', typed('f64', ['block', ['result', 'f64'], ['drop', bits()], num()])]])
    ok(!answer(assertUnmarked, [ir]), label)
})
