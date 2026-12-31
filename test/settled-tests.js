// A test of what an earlier test settled is its answer (src/optimize/settled-tests.js, asked by
// src/optimize/numbering.js SETTLED): an equality with a constant gives the bits it reads, whatever
// part of the value a later test reads and however it spells it. What each arm and each comparison
// becomes is in test/minimal-output.js (`a settled test goes`, `an arm knows its test's answer`); here
// are the bits, and a differential of random functions with the walk and without it.
import test from 'tst'
import { is, ok } from 'tst/assert.js'
import encodeWat from 'watr/compile'
import { numberValues, SETTLED } from '../src/optimize/numbering.js'
import { onKernel, onWasi } from './_matrix.js'
import { ATOM, atomNanHex, TOMB_NAN } from '../layout.js'

const get = (name) => ['local.get', name], i32 = (v) => ['i32.const', v], i64 = (v) => ['i64.const', v]
const LOCALS = [['param', '$x', 'f64'], ['param', '$y', 'f64'], ['param', '$c', 'i32'], ['param', '$d', 'i32'], ['param', '$p', 'i32']]
const settle = (body) => { const fn = ['func', '$f', ...LOCALS, ...body]; numberValues(fn, SETTLED); return JSON.stringify(fn.slice(2 + LOCALS.length)) }
const ask = (t) => ['if', t, ['then', ['call', '$A']], ['else', ['call', '$B']]]
const under = (t, q) => { const s = settle([['if', t, ['then', ask(q)]]]); return (s.includes('"$A"') ? 'A' : '') + (s.includes('"$B"') ? 'B' : '') }

test('settled: a word read in any spelling', () => {
  const bits = () => ['i64.reinterpret_f64', get('$x')], at = (n) => ['i64.shr_u', bits(), i64(n)]
  const word = (k) => ['i32.eq', ['i32.and', ['i32.wrap_i64', at(32)], i32(0x7fff)], i32(k)]
  const wide = (k) => ['i32.eq', ['i32.wrap_i64', ['i64.and', at(32), i64('0x7fff')]], i32(k)]
  const tag = (k) => ['i32.eq', ['i32.and', ['i32.wrap_i64', at('47')], i32(15)], i32(k)]
  is([under(word(23), wide(23)), under(word(23), wide(28)), under(wide(23), word(23)), under(word(23), tag(1))], ['A', 'B', 'A', 'AB'], 'bits 32 to 46, masked in the word or before it')
  const atom = ['i64.eq', bits(), i64('0x7FF8000100000000')]
  is([under(atom, word(1)), under(atom, tag(1)), under(atom, tag(0)), under(atom, ['f64.eq', get('$x'), get('$x')])], ['A', 'B', 'A', 'B'], 'a box whole: its parts, and no Number')
  is(under(['f64.lt', get('$x'), ['f64.const', 3]], atom), 'B', 'a Number is no box')
  is([under(['f64.eq', get('$x'), ['f64.const', 0]], ['i64.eqz', bits()]), under(['f64.eq', get('$x'), ['f64.const', 0]], ['i32.wrap_i64', bits()])], ['AB', 'B'], 'a zero has two bit patterns')
  is([under(['f64.eq', get('$x'), ['f64.const', -1]], ['f64.eq', get('$x'), ['f64.const', 1]])], ['B'], 'and one that is not zero its sign')
  is([under(['i32.and', get('$c'), i32(4)], ['i32.and', get('$c'), i32(6)]), under(['i32.and', get('$c'), i32(6)], ['i32.and', get('$c'), i32(4)])], ['A', 'AB'], 'a mask of one bit gives the bit')
  is(under(['i32.eq', ['i32.shl', get('$c'), i32(3)], i32(24)], ['i32.eq', ['i32.and', get('$c'), i32(7)], i32(3)]), 'A', 'through a shift')
  is(under(['i32.lt_u', get('$c'), i32(16)], ['i32.shr_u', get('$c'), i32(4)]), 'B', 'a word under a bound has no bit past it')
  const from = (k) => ['i32.sub', ['i32.and', get('$c'), i32(255)], i32(k)]
  is([under(['i32.eqz', from(23)], ['i32.eq', ['i32.and', get('$c'), i32(15)], i32(7)]), under(['i32.eq', ['i32.and', get('$c'), i32(255)], i32(23)], ['i32.eq', from(20), i32(3)])], ['A', 'A'], 'through a difference')
  is(under(['i32.eq', ['i32.xor', get('$c'), i32(5)], i32(1)], ['i32.eq', get('$c'), i32(4)]), 'A', 'an xor undone')
  // (`a[undefined] = v`: the key names no element whatever the length, and finding the length may call)
  const past = () => ['i32.lt_u', i32(-1), ['i32.load', ['call', '$hop', get('$p')]]]
  is(settle([ask(past())]), JSON.stringify([['block', ['drop', past()], ['call', '$B']]]), 'what the test computes runs, and its arm alone')
})

// (an array's cell read as a value: undefined for a hole, else the cell; an address asks its low word)
test('settled: a low word that is not zero went the way that has one', () => {
  const undef = ['f64.const', 'nan:' + atomNanHex(ATOM.UNDEF)], hole = (x) => ['i64.eq', ['i64.reinterpret_f64', get(x)], i64(TOMB_NAN)]
  const cell = (x) => ['select', undef, get(x), hole(x)], low = (n) => ['i32.wrap_i64', ['i64.reinterpret_f64', n]]
  is([under(low(cell('$x')), hole('$x')), under(['i32.eqz', low(cell('$x'))], hole('$x')), under(low(cell('$x')), hole('$y'))], ['B', 'AB', 'AB'], 'no hole where the word is one, either where it is not, another cell unknown')
  is([under(low(['select', get('$x'), undef, get('$c')]), get('$c')), under(low(['select', get('$x'), get('$y'), get('$c')]), get('$c'))], ['A', 'AB'], 'whichever arm is the one with none')
  is(under(low(['select', ['f64.const', 'nan:0x7FF8000100000004'], get('$x'), hole('$x')]), hole('$x')), 'AB', 'an arm with a low word of its own')
  const guard = (then) => settle([['if', ['i32.eqz', low(['if', ['result', 'f64'], get('$c'), ['then', ...then], ['else', cell('$x')]])], ['then', ['return']]], ['local.set', '$y', cell('$x')]])
  is([guard([['call', '$T'], ['unreachable']]).endsWith('["local.set","$y",["local.get","$x"]]]'), guard([get('$y')]).endsWith('["local.set","$y",["local.get","$x"]]]')], [true, false], 'past an arm that never ends the value is the other arm\'s')
})

test('settled: a choice that went one way, a branch passed, a load read again', () => {
  const and = ['if', ['result', 'i32'], get('$c'), ['then', get('$d')], ['else', i32(0)]]
  is([under(and, get('$c')), under(and, get('$d'))], ['A', 'A'], '`c && d` held')
  const load = () => ['i32.load', get('$p')], kind = (k) => ['i32.eq', load(), i32(k)]
  is([under(kind(3), kind(3)), under(kind(3), kind(4))], ['A', 'B'], 'of the bytes no store came between')
  is(settle([['if', kind(3), ['then', ['i32.store', get('$p'), i32(4)], ask(kind(3))]]]).includes('"$B"'), true, 'a store of another value answers')
  is(settle([['if', kind(3), ['then', ['i32.store', get('$d'), get('$c')], ask(kind(3))]]]).match(/"\$[AB]"/g).length, 2, 'one that may reach them asks again')
  const pass = settle([['block', '$b', ['br_if', '$b', get('$c')], ask(get('$c')), ['br_if', '$b', ['i32.eqz', get('$c')]], ['call', '$D']], ask(get('$c'))])
  is([pass.match(/"\$[AB]"/g).join(''), pass.includes('["br","$b"]')], ['"$B""$A""$B"', true], 'past a branch not taken, to the block it leaves')
  const choice = ['select', get('$x'), get('$y'), get('$c')]
  is(settle([['if', get('$c'), ['then', ['local.set', '$y', choice]]]]), settle([['if', get('$c'), ['then', ['local.set', '$y', get('$x')]]]]), 'a select is its arm')
  const table = ['block', '$b', ['block', '$a', ['br_table', '$a', '$b', '$b', ['i32.sub', get('$c'), i32(0)]], ['nop']], ['call', '$A']]
  ok(settle([['if', ['i32.eq', ['i32.sub', get('$c'), i32(0)], i32(1)], ['then', table]]]).includes('["br","$b"]'), 'a table of a known index')
  const cond = ['i32.or', ['if', ['result', 'i32'], get('$d'), ['then', ['local.tee', '$c', i32(3)]], ['else', i32(1)]], i32(1)]
  ok(settle([['if', get('$p'), ['then', ['if', ['i32.or', cond, get('$p')], ['then', ['call', '$A']]]]]]).includes('["drop"'), 'a write under a condition of a test that goes stays under it')
})

// ---- random functions, their tests drawn from a few shapes over the same values so that one settles another ----
const program = (seed) => {
  let st = seed, marks = 0, pool = []
  const rnd = () => { st ^= st << 13; st >>>= 0; st ^= st >>> 17; st ^= st << 5; st >>>= 0; return st / 2 ** 32 }
  const int = (n) => Math.floor(rnd() * n), pick = (a) => a[int(a.length)], w = () => '$w' + int(3), copy = (n) => Array.isArray(n) ? n.map(copy) : n
  const word = (d) => {
    const r = d > 0 ? rnd() * 100 : 0
    if (r < 15) return rnd() < 0.6 ? get(w()) : i32(pick([0, 1, 2, 3, 4, 7, 15, 16, 23, 28, 255, 0x7fff, -1, 0x7ff8, 32, 47]))
    if (r < 32) return [pick(['i32.eq', 'i32.ne', 'i32.lt_u', 'i32.ge_u', 'i32.lt_s', 'i32.gt_u', 'i32.le_s', 'i32.le_u']), word(d - 1), word(d - 1)]
    if (r < 42) return [pick(['i64.eq', 'i64.ne', 'i64.lt_u', 'i64.gt_s', 'i64.ge_u']), long(d - 1), long(d - 1)]
    if (r < 52) return [pick(['f64.eq', 'f64.ne', 'f64.lt', 'f64.ge', 'f64.gt', 'f64.le']), float(d - 1), float(d - 1)]
    if (r < 60) return ['i32.eqz', word(d - 1)]
    if (r < 80) return [pick(['i32.and', 'i32.or', 'i32.xor', 'i32.and', 'i32.or', 'i32.add']), word(d - 1), word(d - 1)]
    if (r < 85) return [pick(['i32.shl', 'i32.shr_u', 'i32.shr_s']), word(d - 1), i32(int(34))]
    if (r < 91) return ['i32.wrap_i64', long(d - 1)]
    if (r < 94) return ['select', word(d - 1), word(d - 1), word(d - 1)]
    if (r < 97) return ['if', ['result', 'i32'], word(d - 1), ['then', word(d - 1)], ['else', word(d - 1)]]
    return r < 99 ? ['local.tee', w(), word(d - 1)] : ['call', '$ask', word(d - 1)]
  }
  const long = (d) => {
    const r = d > 0 ? rnd() : 0
    if (r < 0.15) return rnd() < 0.6 ? ['i64.reinterpret_f64', get('$x' + int(3))] : i64(pick(['0', '1', '23', '0x7fff', '0x7FF8000000000000', '0x7FFA001700000040', '-1', '0x7FF8000100000000', '47']))
    if (r < 0.45) return [pick(['i64.and', 'i64.or', 'i64.xor', 'i64.and']), long(d - 1), long(d - 1)]
    if (r < 0.75) return [pick(['i64.shr_u', 'i64.shr_u', 'i64.shl', 'i64.shr_s']), long(d - 1), i64(pick([0, 1, 16, 31, 32, 33, 47, 48, 63, 64]))]
    return r < 0.87 ? [pick(['i64.extend_i32_u', 'i64.extend_i32_s']), word(d - 1)] : ['i64.reinterpret_f64', float(d - 1)]
  }
  const float = (d) => {
    const r = d > 0 ? rnd() : 0
    if (r < 0.5) return rnd() < 0.75 ? get('$x' + int(3)) : ['f64.const', pick([0, 1, 3, -1, 0.5, '-0', 'nan:0x7ff8000000000000', 'nan:0x7ffa001700000040', 'inf', 23])]
    if (r < 0.7) return ['f64.reinterpret_i64', long(d - 1)]
    return r < 0.8 ? ['select', float(d - 1), float(d - 1), word(d - 1)] : r < 0.9 ? ['local.tee', '$x' + int(3), float(d - 1)] : ['f64.convert_i32_s', word(d - 1)]
  }
  const box = () => ['i64.reinterpret_f64', get('$x' + int(2))], at = (n) => ['i64.shr_u', box(), i64(n)]
  const shapes = [
    () => ['i32.eq', ['i32.and', ['i32.wrap_i64', at(32)], i32(0x7fff)], i32(pick([0, 1, 23, 28]))],
    () => ['i32.eq', ['i32.wrap_i64', ['i64.and', at(32), i64('0x7fff')]], i32(pick([0, 1, 23, 28]))],
    () => ['i64.eq', at(48), i64(pick(['0x7ff8', '0x7ffa']))],
    () => ['i32.eq', ['i32.and', ['i32.wrap_i64', at(47)], i32(15)], i32(pick([0, 1, 4]))],
    () => [pick(['f64.eq', 'f64.ne']), get('$x0'), get('$x0')],
    () => ['i64.eq', box(), i64(pick(['0x7FF8000100000000', '0x7FF8000000000000']))],
    () => ['i32.and', get(w()), i32(pick([1, 2, 4, 6, 15]))],
    () => [pick(['i32.eq', 'i32.lt_u']), get(w()), i32(pick([1, 2, 3, 16, 23]))],
    () => ['i32.lt_u', i32(pick([-1, -1, 15])), ['i32.load', ['i32.and', ['call', '$ask', word(1)], i32(12)]]],
    () => word(3),
  ]
  const test = (d = 2) => {
    const r = rnd()
    if (r < 0.35 && pool.length) return copy(pick(pool))
    if (r < 0.5 && d > 0) return ['i32.eqz', test(d - 1)]
    if (r < 0.68 && d > 0) return [pick(['i32.and', 'i32.or']), test(d - 1), test(d - 1)]
    if (r < 0.74 && d > 0) return ['if', ['result', 'i32'], test(d - 1), ['then', test(d - 1)], ['else', rnd() < 0.5 ? i32(int(2)) : test(d - 1)]]
    const t = pick(shapes)(); pool.push(copy(t)); return t
  }
  let labels = 0
  const stmt = (d, outs) => {
    const r = rnd()
    if (d <= 0 || r < 0.22) return ['call', '$mark', i32(++marks)]
    if (r < 0.62) return ['if', test(), ['then', ...body(d - 1, outs)], ...(rnd() < 0.6 ? [['else', ...body(d - 1, outs)]] : [])]
    if (r < 0.7) { const l = '$b' + labels++; return ['block', l, ...body(d - 1, [...outs, l])] }
    if (r < 0.83 && outs.length) return r < 0.8 ? ['br_if', pick(outs), test()] : ['br', pick(outs)]
    if (r < 0.94) return r < 0.88 ? ['local.set', '$x' + int(3), float(2)] : ['local.set', w(), rnd() < 0.5 ? test() : word(3)]
    if (r > 0.97) return ['return']
    const l = '$l' + labels++
    return ['loop', l, ...body(d - 1, outs), ['local.set', '$n', ['i32.add', get('$n'), i32(1)]], ['br_if', l, ['i32.lt_u', get('$n'), i32(6)]], ...(rnd() < 0.5 ? body(d - 1, outs) : [])]
  }
  const body = (d, outs) => Array.from({ length: 1 + int(3) }, () => stmt(d, outs))
  return [...body(4, []), ['call', '$end', get('$w0'), get('$w1'), get('$w2'), get('$x0')]]
}
const F64 = new Float64Array(1), BITS = new BigUint64Array(F64.buffer)
const box = (b) => { BITS[0] = b; return F64[0] }
const VALUES = [0, -0, 1, 3, 23, NaN, 0.5, -1, box(0x7FF8000100000000n), box(0x7FFA001700000040n), box(0x7FFA001C00000040n), box(0x7ffa000100000008n), box(0xfff8000000000001n)]
const WORDS = [0, 1, 2, 3, 4, 7, 15, 16, 23, 28, -1, 32, 0x7fffffff, -2147483648]

test('settled: random functions of nested tests answer as they did', () => {
  if (onWasi() || onKernel()) return
  let log
  const env = { e: { m: (k) => { log.push(k) }, a: (v) => { log.push('asked ' + v); return v }, d: (a, b, c, x) => { log.push(a, b, c, Object.is(x, -0) ? '-0' : x) } } }
  const run = (body) => new WebAssembly.Instance(new WebAssembly.Module(encodeWat(['module', ['import', '"e"', '"m"', ['func', '$mark', ['param', 'i32']]], ['import', '"e"', '"a"', ['func', '$ask', ['param', 'i32'], ['result', 'i32']]], ['memory', 1], ['data', i32(0), '"\\ff\\ff\\ff\\ff\\01\\00\\00\\00\\10"'], ['import', '"e"', '"d"', ['func', '$end', ['param', 'i32', 'i32', 'i32', 'f64']]],
    ['func', '$f', ['export', '"f"'], ['param', '$x0', 'f64'], ['param', '$x1', 'f64'], ['param', '$x2', 'f64'], ['param', '$w0', 'i32'], ['param', '$w1', 'i32'], ['param', '$w2', 'i32'], ['local', '$n', 'i32'], ...body]])), env).exports.f
  let changed = 0
  for (let p = 1; p <= 500; p++) {
    const fn = ['func', '$f', ...program(p * 2654435761 >>> 0)]
    const plain = run(program(p * 2654435761 >>> 0))
    if (numberValues(fn, SETTLED)) changed++
    const f = run(fn.slice(2))
    for (let k = 0; k < 26; k++) {
      const v = (i) => VALUES[(k * 7 + i * 5 + p) % VALUES.length], w = (i) => WORDS[(k * 5 + i * 3 + p) % WORDS.length]
      log = []; plain(v(0), v(1), v(2), w(0), w(1), w(2))
      const want = log.join()
      log = []; f(v(0), v(1), v(2), w(0), w(1), w(2))
      if (log.join() !== want) { is(log.join(), want, `program ${p}, arguments ${k}`); return }
    }
  }
  ok(changed > 200, `${changed} of 500 functions have a settled test`)
})
