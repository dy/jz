// A boxed value whose word is asked is chosen as a word, and a hole is told with the nullish values
// it is thrown for (src/optimize/word-reads.js): the forms it takes and what it leaves alone, a
// population of random choices run before and after it over words of every sort, and programs that
// read arrays with holes against Node.
import test from 'tst'
import { is, ok } from 'tst/assert.js'
import encodeWat from 'watr/compile'
import { compile, jz, oracle } from './util.js'
import { wordReads } from '../src/optimize/word-reads.js'
import { ATOM, atomNanHex, TOMB_NAN as HOLE } from '../layout.js'

const UNDEF = atomNanHex(ATOM.UNDEF), NULL = atomNanHex(ATOM.NULL)
const g = (n) => ['local.get', n], k = (v) => ['i32.const', v], w = (v) => ['i64.const', v]
const cell = (at = g('$p'), v = '$w') => ['select', ['f64.const', 'nan:' + UNDEF], ['f64.reinterpret_i64', ['local.tee', v, ['i64.load', at]]], ['i64.eq', g(v), w(HOLE)]]
const word = (at = g('$p'), v = '$w') => ['select', w(UNDEF.toLowerCase()), ['local.tee', v, ['i64.load', at]], ['i64.eq', g(v), w(HOLE)]]
const bits = (n) => ['i64.reinterpret_f64', n]
const num = (...n) => ['if', ['result', 'f64'], ...n], int = (...n) => ['if', ['result', 'i64'], ...n]
const THROW = [['call', '$__throw_property_nullish'], ['unreachable']]
const guard = (x, arm = THROW) => ['if', ['i32.eqz', ['i32.wrap_i64', x]], ['then', ...arm]]
const told = (x, arm = THROW) => ['if', ['i32.lt_u', ['i32.add', ['i32.wrap_i64', x], k(1)], k(2)], ['then', ...arm]]
const pass = (...body) => wordReads(['module', ['func', '$f', ...body]])[1].slice(2)

test('wordReads: the bits of a choice are the choice of the bits', () => {
  is(pass(['drop', bits(cell())]), [['drop', word()]], 'a cell')
  is(pass(['drop', bits(num(g('$c'), ['then', cell()], ['else', ['f64.const', 'nan:' + UNDEF]]))]), [['drop', int(g('$c'), ['then', word()], ['else', w(UNDEF.toLowerCase())])]], 'a checked read')
  is(pass(['drop', bits(num(g('$c'), ['then', ['nop'], ['f64.load', 'offset=8', g('$p')]], ['else', ...THROW]))]),
    [['drop', int(g('$c'), ['then', ['nop'], ['i64.load', 'offset=8', g('$p')]], ['else', ...THROW])]], 'a load, and an arm that never ends')
  is(pass(['drop', bits(num(g('$c'), ['then', cell()], ['else', ['f64.add', g('$x'), g('$x')]]))]), [['drop', int(g('$c'), ['then', word()], ['else', bits(['f64.add', g('$x'), g('$x')])])]], 'an arm computed as a Number keeps the cast')
  is(pass(['drop', bits(['block', ['result', 'f64'], ['nop'], cell()])]), [['drop', ['block', ['result', 'i64'], ['nop'], word()]]], 'a block\'s value')
  is(['nan:' + UNDEF, 'nan:0x' + UNDEF.slice(-13).replace(/^0*/, ''), -1.5].map(v => pass(['drop', bits(['select', ['f64.const', v], ['f64.load', g('$p')], g('$c')])])[0][1][1][1]),
    [UNDEF.toLowerCase(), UNDEF.toLowerCase(), '0xbff8000000000000'], 'a literal: a NaN spelled whole or by its payload, a Number')
  is(pass(['f64.store', g('$p'), cell()]), [['i64.store', g('$p'), word()]], 'a cell stored in another')
})

test('wordReads: a hole goes where the nullish values do', () => {
  const load = ['i64.load', g('$p')], held = ['local.tee', '$t', ['local.tee', '$w', load]]
  is(pass(guard(['local.tee', '$t', bits(cell())])), [told(held)], 'one test of the word')
  const checked = (x, of) => ['local.tee', '$t', of(g('$c'), ['then', ...THROW], ['else', x])]
  is(pass(guard(checked(cell(), (...n) => bits(num(...n))))), [told(checked(['local.tee', '$w', load], int))], 'past an index past the end, which threw')
})

test('wordReads: what it leaves', () => {
  const kept = (why, ...body) => is(pass(...body), body, why)
  kept('a choice of two Numbers', ['drop', bits(['select', g('$x'), g('$y'), g('$c')])])
  kept('one that would cast twice', ['drop', bits(['select', num(g('$c'), ['then', ['f64.load', g('$p')]], ['else', g('$x')]), g('$y'), g('$c')])])
  kept('a Number stored', ['f64.store', g('$p'), ['select', ['f64.load', g('$q')], g('$x'), g('$c')]], ['f64.store', g('$p'), ['select', ['f64.load', g('$q')], ['f64.const', 1], g('$c')]])
  const x = ['local.tee', '$t', word()]
  kept('a guard whose arm goes on', guard(x, [['call', '$say']]))
  kept('one that raises another error', guard(x, [['call', '$other'], ['unreachable']]))
  kept('one whose arm reads the value', guard(x, [['call', '$say', g('$t')], ...THROW]))
  kept('one with another value for an arm', guard(['local.tee', '$t', int(g('$c'), ['then', word()], ['else', g('$w')])]))
  kept('one inside a handler, which may read it', ['block', '$h', ['try_table', ['catch_all', '$h'], guard(x)]])
})

test('wordReads: a local is a word where that takes fewer transfers', () => {
  const load = ['f64.reinterpret_i64', ['call', '$box']], at = (x) => ['i32.load', ['i32.wrap_i64', bits(x)]]
  const of = (...body) => { const fn = wordReads(['module', ['func', '$f', ['local', '$a', 'f64'], ['local', '$b', 'f64'], ...body]])[1]; return [fn[2][2] + ' ' + fn[3][2], fn.slice(4)] }
  is(of(['local.set', '$a', load], ['drop', at(g('$a'))]), ['i64 f64', [['local.set', '$a', ['call', '$box']], ['drop', ['i32.load', ['i32.wrap_i64', g('$a')]]]]], 'written a box and read as an address')
  is(of(['local.set', '$a', load], ['local.set', '$b', g('$a')], ['f64.store', g('$p'), g('$b')])[0], 'i64 i64', 'a copy goes with what it copies')
  is(of(['local.set', '$a', ['f64.load', g('$p')]], ['drop', ['f64.add', g('$a'), g('$a')]])[0], 'f64 f64', 'a Number is none')
  is(of(['local.set', '$a', load], ['loop', '$l', ['drop', ['f64.eq', g('$a'), ['f64.const', 1]]]])[0], 'f64 f64', 'nor one a loop reads as a Number')
  is(of(['local.set', '$a', ['f64.load', g('$p')]], ['loop', '$l', ['drop', at(g('$a'))]], ['call', '$n', g('$a')])[0], 'i64 f64', 'an address in a loop, an argument past it')
  is(of(['local.set', '$a', load], ['drop', at(g('$a'))], ['if', g('$c'), ['then', ['call', '$n', g('$a')], ['call', '$n', g('$a')], ['call', '$n', g('$a')], ['unreachable']]])[0], 'i64 f64', 'what an arm that throws reads counts for nothing')
})

// -- A population: choices of every node the pass reads, their words asked, stored, or asked for an address.
const WORDS = [UNDEF, NULL, HOLE, '0x7FFC000000000400', '0x7FFA800100000008', '0x7FF8000000000000', '0x7FF8000200000000', '0x0', '0x8000000000000000', '0x3FF0000000000000', '0xFFF8123456789ABC', '0x7FF0000000000001', '0x3FB999999999999A']
const ADDRESSES = WORDS.slice(0, 5)
const population = (seed, count) => {
  const rnd = (n) => { seed = (Math.imul(seed, 1103515245) + 12345) >>> 0; return (seed >>> 8) % n }
  const at = () => ['i32.add', g('$p'), k(8 * rnd(3))], cond = () => ['i32.and', g('$c'), k(1 << rnd(4))]
  let v = 0
  const leaf = () => { const r = rnd(10), l = '$w' + (v++ % 4); return r < 5 ? cell(at(), l) : r < 6 ? ['f64.load', at()] : r < 7 ? ['f64.reinterpret_i64', ['i64.load', at()]] : r < 8 ? ['f64.const', ['nan:' + UNDEF, 'nan', 'nan:0x' + UNDEF.slice(-13)][rnd(3)]] : r < 9 ? ['f64.const', 1.5] : g('$x') }
  const value = (d) => {
    const r = d > 0 ? rnd(10) : 0
    return r < 4 ? leaf() : r < 5 ? ['select', value(d - 1), value(d - 1), cond()] : r < 6 ? ['block', ['result', 'f64'], ['local.set', '$n', ['i32.add', g('$n'), k(1)]], value(d - 1)]
      : num(cond(), ['then', ...(rnd(5) ? [value(d - 1)] : [['call', '$stop'], ['unreachable']])], ['else', value(d - 1)])
  }
  // (an address asked: every way through is a cell or a throw)
  const address = (d) => d <= 0 || rnd(3) === 0 ? cell(at(), '$w' + (v++ % 4)) : num(cond(), ['then', ...(rnd(2) ? THROW : [address(d - 1)])], ['else', address(d - 1)])
  const func = (i) => {
    const r = i % 4, body = r === 0 ? [bits(value(3))] : r === 1 ? [['f64.store', ['i32.const', 512], value(3)], ['i64.load', ['i32.const', 512]]]
      : [guard(['local.tee', '$t', bits(address(2))]), g('$t')]
    return ['func', '$f' + i, ['export', `"f${i}"`], ['param', '$p', 'i32'], ['param', '$c', 'i32'], ['param', '$x', 'f64'], ['result', 'i64'], ['local', '$n', 'i32'], ['local', '$t', 'i64'], ...[0, 1, 2, 3].map(j => ['local', '$w' + j, 'i64']), ...body]
  }
  return ['module', ['memory', ['export', '"memory"'], 1], ['tag', '$e'], ['tag', '$s'], ['func', '$__throw_property_nullish', ['throw', '$e']], ['func', '$stop', ['throw', '$s']], ...Array.from({ length: count }, (_, i) => func(i))]
}

test('wordReads: a population of choices gives the words it gave', () => {
  const link = (m) => new WebAssembly.Instance(new WebAssembly.Module(encodeWat(m))).exports
  const ask = (f, ...a) => { try { return f(...a) } catch { return 'threw' } }
  let taken = 0
  for (const seed of [1, 2, 3]) {
    const was = population(seed, 80), now = wordReads(structuredClone(was)), wrong = []
    for (let i = 0; i < was.length; i++) if (JSON.stringify(was[i]) !== JSON.stringify(now[i])) taken++
    const a = link(was), b = link(now)
    for (const [e, list] of [[a, WORDS], [b, WORDS]]) new BigUint64Array(e.memory.buffer).set(list.map(BigInt))
    for (let i = 0; i < 80; i++) for (let at = 0; at + 2 < (i % 4 > 1 ? ADDRESSES : WORDS).length; at++) for (let c = 0; c < 16; c++) {
      const x = ask(a['f' + i], 8 * at, c, -2.5), y = ask(b['f' + i], 8 * at, c, -2.5)
      if (x !== y) wrong.push(`f${i}(${at}, ${c}): ${x} ${y}`)
    }
    is(wrong.slice(0, 5), [], `seed ${seed}`)
  }
  ok(taken > 150, `${taken} of 240 functions rewritten`)
})

// -- And of locals: written by every sort of value, copied, teed, stored, handed on, read as bits and as Numbers, in loops and arms.
const locals = (seed, count) => {
  const rnd = (n) => { seed = (Math.imul(seed, 1103515245) + 12345) >>> 0; return (seed >>> 8) % n }
  const name = () => '$' + 'abdef'[rnd(5)], at = () => ['i32.add', ['i32.and', g('$n'), k(56)], k(8 * rnd(4))], cond = () => ['i32.and', g('$c'), k(1 << rnd(4))]
  const value = (d) => {
    const r = rnd(d > 0 ? 14 : 9)
    return r < 2 ? g(name()) : r < 4 ? ['f64.reinterpret_i64', ['i64.load', at()]] : r < 5 ? ['f64.load', at()] : r < 6 ? ['f64.const', ['nan:' + UNDEF, 2.5, -0, 'nan:0x' + UNDEF.slice(-13)][rnd(4)]]
      : r < 7 ? ['f64.neg', g(name())] : r < 8 ? ['call', '$same', g(name())] : r < 9 ? ['f64.reinterpret_i64', ['i64.or', bits(g(name())), w(1)]]
        : r < 11 ? ['local.tee', name(), value(d - 1)] : r < 12 ? ['select', value(d - 1), value(d - 1), cond()] : r < 13 ? ['block', ['result', 'f64'], step(0), value(d - 1)]
          : num(cond(), ['then', value(d - 1)], ['else', value(d - 1)])
  }
  const mix = (x) => ['local.set', '$h', ['i64.add', ['i64.mul', g('$h'), w(31)], x]]
  const step = (d) => {
    const r = rnd(d > 0 ? 15 : 9)
    return r < 4 ? ['local.set', name(), value(1)] : r < 6 ? mix(bits(value(1))) : r < 7 ? ['f64.store', at(), value(1)] : r < 8 ? mix(['i64.extend_i32_u', ['f64.lt', value(0), g(name())]]) : r < 9 ? ['drop', ['call', '$same', value(1)]]
      : r < 12 ? ['if', cond(), ['then', step(d - 1), step(d - 1)], ...(rnd(2) ? [['else', step(d - 1)]] : [])]
        : r < 13 ? ['if', ['i32.eq', g('$c'), k(rnd(16))], ['then', step(0), ['unreachable']]] : ['block', '$q' + d, ['br_if', '$q' + d, cond()], step(d - 1), step(d - 1)]
  }
  const list = (n) => Array.from({ length: n }, () => step(2))
  const func = (i) => ['func', '$f' + i, ['export', `"f${i}"`], ['param', '$c', 'i32'], ['param', '$x', 'f64'], ['result', 'i64'], ['local', '$n', 'i32'], ['local', '$h', 'i64'], ...[...'abdef'].map(l => ['local', '$' + l, 'f64']),
    ['local.set', '$a', g('$x')], ...list(2), ['loop', '$l', ...list(4), ['br_if', '$l', ['i32.lt_u', ['local.tee', '$n', ['i32.add', g('$n'), k(1)]], k(5)]]], ...list(1),
    ...[...'abdef'].map(l => mix(bits(g('$' + l)))), g('$h')]
  return ['module', ['memory', ['export', '"memory"'], 1], ['func', '$same', ['param', '$v', 'f64'], ['result', 'f64'], ['local.get', '$v']], ...Array.from({ length: count }, (_, i) => func(i))]
}

test('wordReads: a population of locals gives the bits it gave', () => {
  const link = (m) => new WebAssembly.Instance(new WebAssembly.Module(encodeWat(m))).exports
  const ask = (f, ...a) => { try { return f(...a) } catch { return 'threw' } }
  const words = (m) => [...new BigUint64Array(m.memory.buffer, 0, 12)].join(), fill = (m) => new BigUint64Array(m.memory.buffer).set(WORDS.slice(0, 12).map(BigInt))
  let taken = 0
  for (const seed of [1, 2, 3, 4]) {
    const was = locals(seed, 60), now = wordReads(structuredClone(was)), a = link(was), b = link(now), wrong = []
    for (const f of now) if (f[0] === 'func') taken += f.filter(d => d[0] === 'local' && d[2] === 'i64').length - (f[1] === '$same' ? 0 : 1)
    for (let i = 0; i < 60; i++) for (let c = 0; c < 16; c++) {
      fill(a); fill(b)
      const x = ask(a['f' + i], c, 0.5), y = ask(b['f' + i], c, 0.5)
      if (x !== y || words(a) !== words(b)) wrong.push(`f${i}(${c}): ${x} ${y}`)
    }
    is(wrong.slice(0, 5), [], `seed ${seed}`)
  }
  ok(taken > 200, `${taken} locals of 1200 are words`)
})

// -- Arrays with holes in JavaScript.
const HOLES = `class Row { constructor(k, w) { this.k = k; this.w = w } }
  const rows = (n, gap) => { const a = []; for (let i = 0; i < n; i++) if (i % gap !== 2) a[i] = new Row(i * 7 % 13, i); return a }
  const merge = (from, to, mid, hi) => { let i = 0, j = mid, k = 0; while (i < mid && j < hi) { if (from[i].k <= from[j].k) { to[k] = from[i]; i++ } else { to[k] = from[j]; j++ } k++ } return k }
  const sum = (a, n) => { let s = 0; for (let i = 0; i < n; i++) s = s * 3 % 1000003 + a[i].k; return s }
  export const swaps = (n) => { let a = rows(n, 0), b = a.slice(), s = 0; for (let w = 0; w < 5; w++) { s += merge(a, b, n >> 1, n); const t = a; a = b; b = t } return s * 1000 + sum(a, n >> 1) }
  export const missing = (n, gap) => { const a = rows(n, gap); try { return sum(a, n) } catch (e) { return e instanceof TypeError ? -1 : -2 } }
  export const held = (n, gap) => { const a = rows(n, gap); let x = 5, s = 0; for (let i = 0; i < n; i++) { try { x = a[i]; s += x.k } catch { s += x === undefined ? 1000 : x === null ? 5000 : 9000 } } return s }
  export const nulled = (n) => { const a = rows(n, n + 9); a[1] = null; let s = 0; for (let i = 0; i < n; i++) { try { s += a[i].w } catch { s += a[i] === null ? 100 : 7000 } } return s }
  export const copied = (n, gap) => { const a = rows(n, gap), b = []; for (let i = 0; i < n + 2; i++) b[i] = a[i]; let s = 0; for (let i = 0; i < n + 2; i++) s = s * 2 + (b[i] === undefined ? 1 : 0) + (i in b ? 0 : 3); return s % 1000003 }
  export const optional = (n, gap) => { const a = rows(n, gap); let s = 0; for (let i = 0; i < n + 2; i++) s = s * 3 % 1000003 + (a[i]?.k ?? 17); return s }`

test('wordReads: a hole read, thrown for, caught and copied answers as in Node', () => {
  const calls = [['swaps', [12]], ['swaps', [40]], ['missing', [9, 20]], ['missing', [9, 4]], ['held', [9, 4]], ['held', [9, 20]], ['nulled', [6]], ['copied', [9, 4]], ['copied', [9, 20]], ['optional', [9, 4]], ['optional', [9, 20]]]
  const js = oracle(HOLES)
  for (const optimize of [false, true, 'speed', { level: 'speed', wordReads: false }]) {
    const { exports } = jz(HOLES, { optimize })
    for (const [f, a] of calls) is(exports[f](...a), js[f](...a), `${f}(${a}) ${JSON.stringify(optimize)}`)
  }
})

test('wordReads: a merge of two arrays that change places asks each cell for a hole once at the most', () => {
  const wat = (on) => compile(HOLES.replace(/export const (?!swaps)/g, 'const '), { optimize: { level: 'speed', wordReads: on, unrollRounds: false }, wat: true })
  const choices = (s) => (s.replace(/\s+/g, ' ').match(/\(select \((?:f64\.const nan|global\.get)[^]{0,300}?0x7FF87FFFFFFFFFFF/g) ?? []).length
  ok(choices(wat(false)) > 0 && choices(wat(true)) === 0, `${choices(wat(false))} choices of a Number, then ${choices(wat(true))}`)
})
