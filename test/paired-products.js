// Two products of half words one sum takes in turn are one multiply that adds (optimize/vectorize/paired-products.js):
// statement lists run against themselves as written, then convolutions through the compiler against the host.
import test from 'tst'
import { is, ok } from 'tst/assert.js'
import encodeWat from 'watr/compile'
import { pairedProducts } from '../src/optimize/vectorize/paired-products.js'
import { levels, onKernel } from './_matrix.js'
import { compile, jz, oracle } from './util.js'

const g = (n) => ['local.get', n], set = (n, v) => ['local.set', n, v], at = (k) => ['v128.load', `offset=${k}`, ['i32.const', '0']]
const by = (k) => ['i16x8.splat', ['i32.load16_s', `offset=${k}`, ['i32.const', '0']]]
const plus = (s, half, a, b, from = g(s)) => set(s, ['i32x4.add', from, [`i32x4.extmul_${half}_i16x8_s`, g(a), g(b)]])
const LOCALS = ['$s', '$t', '$a', '$b', '$c', '$d']
const run = (body) => {
  const m = ['module', ['memory', ['export', '"m"'], '1'], ['func', ['export', '"f"'], ...LOCALS.map(n => ['local', n, 'v128']), ['block', '$out', ...body], ...LOCALS.map((n, i) => ['v128.store', `offset=${256 + 16 * i}`, ['i32.const', '0'], g(n)])]]
  const e = new WebAssembly.Instance(new WebAssembly.Module(encodeWat(m))).exports, cells = new Int16Array(e.m.buffer)
  for (let i = 0; i < 128; i++) cells[i] = i % 5 === 0 ? -32768 : i % 7 === 0 ? 32767 : Math.imul(i, 40503)
  e.f()
  return [...new Int32Array(e.m.buffer, 0, 128)].join()
}
const dots = (body) => JSON.stringify(body).split('i32x4.dot_i16x8_s').length - 1
const START = [set('$a', at(0)), set('$b', at(16)), set('$c', by(32)), set('$d', by(48))]

test('paired products: a sum that takes two in turn takes them as one', () => {
  const FORMS = {
    'two by weights': [2, [plus('$s', 'low', '$a', '$c', at(64)), plus('$t', 'high', '$a', '$c', at(64)), plus('$s', 'low', '$b', '$d'), plus('$t', 'high', '$b', '$d')]],
    'two of rows': [2, [plus('$s', 'low', '$a', '$b'), plus('$t', 'high', '$a', '$b'), plus('$s', 'low', '$b', '$b'), plus('$t', 'high', '$b', '$b')]],
    'three': [1, [plus('$s', 'low', '$a', '$c'), plus('$s', 'low', '$b', '$d'), plus('$s', 'low', '$a', '$d')]],
    'five, the loads between': [2, [plus('$s', 'low', '$a', '$c'), set('$b', at(80)), plus('$s', 'low', '$b', '$d'), plus('$s', 'low', '$b', '$c'), plus('$s', 'low', '$a', '$b'), plus('$s', 'low', '$a', '$d')]],
    'the halves apart': [0, [plus('$s', 'low', '$a', '$c'), plus('$s', 'high', '$b', '$d')]],
    'a factor set again between': [0, [plus('$s', 'low', '$a', '$c'), set('$a', at(80)), plus('$s', 'low', '$b', '$d')]],
    'the sum read between': [0, [plus('$s', 'low', '$a', '$c'), set('$t', g('$s')), plus('$s', 'low', '$b', '$d')]],
    'the sum started again': [0, [plus('$s', 'low', '$a', '$c'), plus('$s', 'low', '$b', '$d', at(96))]],
    'a way out between': [0, [plus('$s', 'low', '$a', '$c'), ['br_if', '$out', ['i32.load', 'offset=4', ['i32.const', '0']]], plus('$s', 'low', '$b', '$d')]],
    'the weights\' memory stored to': [1, [['v128.store', 'offset=32', ['i32.const', '0'], g('$a')], plus('$s', 'low', '$a', '$c'), plus('$s', 'low', '$b', '$d')]],
  }
  for (const [name, [pairs, sums]] of Object.entries(FORMS)) {
    const body = [...START, ...sums], paired = pairedProducts(structuredClone(body))
    is(dots(paired), pairs, name)
    is(run(paired), run(body), `${name}: what it leaves`)
  }
})

test('paired products: a convolution of any field answers what the host answers', () => {
  for (const [ctor, K] of [['Int8Array', 1], ['Int8Array', 2], ['Int8Array', 3], ['Int16Array', 2], ['Int16Array', 3], ['Uint8Array', 3]]) {
    const src = `const W = 41, K = ${K}, a = new ${ctor}(W * W), w = new Int16Array(K * K), o = new Int32Array(W * W)
const conv = () => { for (let y = 0; y + K <= W; y++) for (let x = 0; x + K <= W; x++) {
  let s = 7
  for (let j = 0; j < K; j++) for (let i = 0; i < K; i++) s += a[(y + j) * W + x + i] * w[j * K + i]
  o[y * W + x] = s } }
export let f = (seed) => { let r = seed | 0
  for (let i = 0; i < a.length; i++) { r = (Math.imul(r, 1103515245) + 12345) | 0; a[i] = i % 11 === 0 ? -32768 : r >> 16 }
  for (let i = 0; i < K * K; i++) { r = (Math.imul(r, 1103515245) + 12345) | 0; w[i] = i % 2 === 0 ? -32768 : r >> 16 }
  conv()
  let h = 0; for (let i = 0; i < o.length; i++) h = (h * 31 + o[i]) | 0; return h }`
    for (const optimize of levels(0, 2, true, 3, 'size')) {
      const e = jz(src, { optimize }).exports, host = oracle(src)
      for (const seed of [1, 12345, -9]) is(e.f(seed), host.f(seed), `${ctor}, ${K} by ${K}, ${optimize}, ${seed}`)
    }
    if (!onKernel() && ctor === 'Int8Array' && K === 3) ok(/i32x4\.dot_i16x8_s/.test(compile(src, { optimize: 'speed', wat: true })), 'its products two by two')
  }
})
