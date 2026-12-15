// A float chosen by a condition the data decides (`c ? a : b` on a hash's bit, on an order
// of two computed floats): what each way of lowering it costs on this machine. V8 lowers
// a float `select` to `fcsel` on arm64 and to a branch around a move on x64, which the data
// mispredicts; the same choice over the operands' bits is a conditional move between integer
// registers, two transfers between register files away (`its bits`); over lanes (`v128.bitselect`
// of two splats) it stays in the vector file, the mask a splat of the word or the lanes' own order.
// Each kernel says where the choice sits: on the chain one step hands the next (a sign a bit
// flips, a peak follower), feeding a sum, or stored. The floats and the bits are drawn from
// the counter by a mixer, with no period a predictor could learn. The examples-perf workflow
// prints this on each target (optimize/select-bits.js).
//
// Measured 2026-12-14 (run 49393772614 and an M4 Max), ns an element, select / its bits / lanes (the mask
// their order where the condition is one, a splat of the word elsewhere):
//                                    Xeon 6975P-C       Neoverse (arm64)   Apple M1           Apple M4
//   a sign a bit flips, carried      4.57  1.94  1.38   1.52  2.52  2.88   1.76  5.61  4.34   1.29  4.09  2.62
//     held as its bits               0.84               0.86               1.98               0.79
//   a peak follower, carried         4.08  2.22  3.99   2.11  2.88  3.38   3.30  6.70  4.12   2.04  4.72  3.13
//   one of two literals, summed      4.58  0.82  1.01   0.79  0.97  0.90   1.29  1.05  1.34   0.83  0.74  0.86
//   by an order, summed              6.63  2.03  4.46   1.67  1.88  2.58   1.25  1.42  1.36   0.86  0.93  1.16
//   one of two floats, stored        5.07  1.77  2.83   1.99  2.35  2.28   1.26  2.53  1.77   0.89  1.20  1.26
//   by an order, stored              6.65  2.05  4.40   1.69  1.97  2.48   1.26  1.42  1.49   0.92  1.03  1.12
// On x64 the select is the branch (the two columns agree to a few per cent) and the bits win everywhere
// but the flipped sign; on arm64 the select wins everywhere, by little where the choice feeds a sum or a
// store and by 1.4 to 3.2 times where the next round reads it, the two transfers standing on that path.
// No form of the three is the best on both; a carried float the loop only chooses and re-signs, held as
// its bits, is the best on three and within 13% of the select on the M1.
//
// The carried rows by how often the test holds, measured 2026-12-15 (run 49470593895 and an M4 Max), ns a
// round, select / its bits / branch:
//                                    EPYC 9V45          Neoverse (arm64)   Apple M1           Apple M4
//   a peak follower (decay 0.9)      4.12  2.99  4.38   2.20  3.59  3.93   2.52  5.43  6.34   1.53  3.76  3.77
//   a peak hold of slow decay        1.06  2.98  1.18   2.20  3.59  1.86   2.39  6.10  2.50   1.52  3.75  1.38
//   an envelope follower             3.37  4.08  3.42   3.24  3.81  3.72   4.55  6.87  6.01   2.54  4.47  3.23
//   a delta modulator                6.49  3.48  6.50   2.36  3.14  5.24   3.06  5.31 11.26   1.76  3.77  6.00
// The bits cost the same whatever the data. On x64 the select, being the branch, is 2.8 times faster than
// they are where the test rarely holds (a hold) and 1.4 to 1.9 times slower where the data decides it afresh
// each round (a follower of fast decay, a modulator); on arm64 it is faster than the bits on every row, by
// 1.2 to 2.6 times (the branch alone is faster still on the hold). The lanes ordered by their own compare
// stand beside the bits on the EPYC (2.88 to 3.55) and on the Neoverse (3.51 to 4.87), and between the two
// forms on Apple's cores.
//
//   node bench/choice.mjs
import { compile } from 'watr'

const module = wat => new WebAssembly.Instance(new WebAssembly.Module(compile(wat))).exports.f
const lane = (a, b, mask) => `(f64x2.extract_lane 0 (v128.bitselect (f64x2.splat ${a}) (f64x2.splat ${b}) ${mask}))`
const splat = c => `(i64x2.splat (i64.sub (i64.const 0) (i64.extend_i32_u ${c})))`
// a, b: the operands; c: the condition, a word 0 or 1; p, q: the floats it orders (`p > q`), where it is an order
const FORMS = {
  'select': (a, b, c) => `(select ${a} ${b} ${c})`,
  'its bits': (a, b, c) => `(f64.reinterpret_i64 (select (i64.reinterpret_f64 ${a}) (i64.reinterpret_f64 ${b}) ${c}))`,
  'branch': (a, b, c) => `(if (result f64) ${c} (then ${a}) (else ${b}))`,
  'lanes (word)': (a, b, c) => lane(a, b, splat(c)),
  'lanes (order)': (a, b, c, p, q) => p ? lane(a, b, `(f64x2.gt (f64x2.splat ${p}) (f64x2.splat ${q}))`) : null,
}

const mixed = k => `(i32.mul (i32.xor (local.tee $t (i32.mul (i32.add (local.get $i) (local.get $b)) (i32.const ${k}))) (i32.shr_u (local.get $t) (i32.const 15))) (i32.const 0x2c1b3c6d))`
const BIT = `(i32.shr_u ${mixed('0x9E3779B1')} (i32.const 31))`
const draw = k => `(f64.mul (f64.convert_i32_u (i32.shr_u ${mixed(k)} (i32.const 8))) (f64.const 0x1p-24))`
const P = '(local.get $p)', Q = '(local.get $q)', X = '(local.get $x)'
const DRAWN = `(local.set $p ${draw('0x9E3779B1')}) (local.set $q ${draw('0x85EBCA6B')})`
const ORDER = `(f64.gt ${P} ${Q})`
const kernel = (init, body) => `(module (memory 1)
  (func (export "f") (param $n i32) (param $b i32) (result f64)
    (local $i i32) (local $t i32) (local $c i32) (local $x f64) (local $s f64) (local $p f64) (local $q f64) (local $w i64)
    ${init}
    (loop $l ${body}
      (br_if $l (i32.lt_s (local.tee $i (i32.add (local.get $i) (i32.const 1))) (local.get $n))))
    (local.get $s)))`
const sum = v => `(local.set $s (f64.add (local.get $s) ${v}))`
const store = v => `(f64.store (i32.shl (i32.and (local.get $i) (i32.const 8191)) (i32.const 3)) ${v}) (local.set $s (f64.load (i32.const 800)))`
const HALF = '(local.set $x (f64.const 0.5))'
const KERNELS = {
  // if (bit) x = -x; s += x
  'a sign a bit flips, carried': sel => kernel(HALF, `(local.set $c ${BIT}) (local.set $x ${sel(`(f64.neg ${X})`, X, '(local.get $c)')}) ${sum(X)}`),
  // x = p > x ? p : x * 0.9; s += x
  'a peak follower, carried': sel => kernel('', `(local.set $p ${draw('0x9E3779B1')}) (local.set $x ${sel(P, `(f64.mul ${X} (f64.const 0.9))`, `(f64.gt ${P} ${X})`, P, X)}) ${sum(X)}`),
  // x = p > x ? p : x * 0.9995; s += x   (a hold of slow decay: the test rarely holds)
  'a peak hold of slow decay, carried': sel => kernel('', `(local.set $p ${draw('0x9E3779B1')}) (local.set $x ${sel(P, `(f64.mul ${X} (f64.const 0.9995))`, `(f64.gt ${P} ${X})`, P, X)}) ${sum(X)}`),
  // x += (p > x ? 0.1 : 0.001) * (p - x); s += x   (the test holds one round in eleven)
  'an envelope follower, carried': sel => kernel('', `(local.set $p ${draw('0x9E3779B1')}) (local.set $x (f64.add ${X} (f64.mul ${sel('(f64.const 0.1)', '(f64.const 0.001)', `(f64.gt ${P} ${X})`, P, X)} (f64.sub ${P} ${X})))) ${sum(X)}`),
  // x += p > x ? 0.01 : -0.01; s += x   (a delta modulator: the test holds half the time)
  'a delta modulator, carried': sel => kernel('', `(local.set $p ${draw('0x9E3779B1')}) (local.set $x (f64.add ${X} ${sel('(f64.const 0.01)', '(f64.const -0.01)', `(f64.gt ${P} ${X})`, P, X)})) ${sum(X)}`),
  // s += bit ? 0.5 : 1.25
  'one of two literals by a bit, summed': sel => kernel('', `(local.set $c ${BIT}) ${sum(sel('(f64.const 0.5)', '(f64.const 1.25)', '(local.get $c)'))}`),
  // s += p > q ? p - q : q * 0.5
  'by an order of two floats, summed': sel => kernel('', `${DRAWN} ${sum(sel(`(f64.sub ${P} ${Q})`, `(f64.mul ${Q} (f64.const 0.5))`, ORDER, P, Q))}`),
  // y[i] = bit ? p : q
  'one of two floats by a bit, stored': sel => kernel('', `${DRAWN} (local.set $c ${BIT}) ${store(sel(P, Q, '(local.get $c)'))}`),
  // y[i] = p > q ? p - q : q * 0.5
  'by an order of two floats, stored': sel => kernel('', `${DRAWN} ${store(sel(`(f64.sub ${P} ${Q})`, `(f64.mul ${Q} (f64.const 0.5))`, ORDER, P, Q))}`),
}
// the flipped sign with the carried float held as its bits: the flip is an xor of the top bit
const HELD = kernel('(local.set $w (i64.reinterpret_f64 (f64.const 0.5)))',
  `(local.set $w (i64.xor (local.get $w) (i64.shl (i64.extend_i32_u ${BIT}) (i64.const 63)))) ${sum('(f64.reinterpret_i64 (local.get $w))')}`)

const N = 1e7
const ns = (f, seen) => {
  seen.add(f(1 << 20, 7)); f(N, 7)
  const t = []
  for (let r = 0; r < 9; r++) { const a = performance.now(); f(N, 7); t.push(performance.now() - a) }
  return (t.sort((a, b) => a - b)[4] * 1e6 / N).toFixed(2).padStart(6)
}
const names = Object.keys(FORMS)
console.log(`${''.padEnd(38)}${names.map(n => n.padStart(n.length + 3)).join('')}   ns`)
let agree = true
for (const [name, k] of Object.entries(KERNELS)) {
  const seen = new Set()
  const row = names.map(n => { const wat = k((...a) => FORMS[n](...a) ?? '!'); return (wat.includes('!') ? '-'.padStart(6) : ns(module(wat), seen)).padStart(n.length + 3) })
  console.log(`${name.padEnd(38)}${row.join('')}`)
  if (name === 'a sign a bit flips, carried') console.log(`${'  held as its bits, the flip an xor'.padEnd(38)}${ns(module(HELD), seen).padStart(names[0].length + 3)}`)
  if (seen.size !== 1) agree = false
}
if (!agree) { console.error('✗ the forms disagree'); process.exit(1) }
