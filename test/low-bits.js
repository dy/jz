// A constant some of whose low bits alone are read is spelled by them (src/optimize/low-bits.js):
// under a mask, a shift left, a narrow store and a sign extension, through sums, products and
// bitwise operations. Trees against an evaluator of the words they compute, and programs
// against the host.
import test from 'tst'
import { is, ok } from 'tst/assert.js'
import { levels } from './_matrix.js'
import { agree, compile } from './util.js'
import { lowBits } from '../src/optimize/low-bits.js'

const x = ['local.get', '$x'], y = ['local.get', '$y'], k = (v) => ['i32.const', v]
const one = (n) => lowBits(['func', structuredClone(n)])[1]

test('lowBits: the constant under what reads its low bits', () => {
  is(one(['i32.and', ['i32.mul', x, k(-1640531535)], k(16383)]), ['i32.and', ['i32.mul', x, k(-1615)], k(16383)], 'a hash\'s multiplier under its table\'s mask')
  is(one(['i32.and', k(255), ['i32.add', k(77777), ['i32.mul', k(0x1234567), x]]]), ['i32.and', k(255), ['i32.add', k(-47), ['i32.mul', k(103), x]]], 'a sum of a product, constants on the left')
  is(one(['i32.store8', 'offset=4', y, ['i32.and', ['i32.xor', x, k(0x155)], k(0xffff)]]), ['i32.store8', 'offset=4', y, ['i32.xor', x, k(0x55)]], 'a byte stored: the mask that keeps it is idle')
  is(one(['i32.shl', ['i32.sub', x, k(0x40000001)], k(2)]), ['i32.shl', ['i32.sub', x, k(1)], k(2)], 'a shift left drops the top bits')
  is(one(['i32.extend8_s', ['i32.mul', x, k(257)]]), ['i32.extend8_s', ['i32.mul', x, k(1)]], 'a byte\'s sign')
  for (const same of [
    ['i32.and', ['i32.mul', x, k(-1640531535)], k(-1)], ['i32.and', ['i32.mul', x, k(-1640531535)], k(-16)],
    ['i32.and', ['i32.shr_u', ['i32.mul', x, k(-1640531535)], k(18)], k(16383)], ['i32.and', ['local.tee', '$y', ['i32.add', x, k(99999)]], k(255)],
    ['i32.shl', ['i32.add', x, k(-1)], k(3)], ['i32.store', y, ['i32.mul', x, k(99999)]],
  ]) is(one(same), same, `${same[0]} keeps ${JSON.stringify(same[1])}`)
})

test('lowBits: trees compute what they did', () => {
  let s = 0x2545f491
  const rnd = (n) => { s ^= s << 13; s ^= s >>> 17; s ^= s << 5; return (s >>> 0) % n }
  const word = () => [rnd(64) - 32, rnd(65536), (rnd(65536) << 16 | rnd(65536)) | 0, 1 << rnd(32), (1 << rnd(32)) - 1 | 0][rnd(5)]
  const OPS = ['add', 'sub', 'mul', 'xor', 'or', 'and', 'and', 'shl', 'shr_u', 'extend8_s', 'extend16_s']
  const tree = (d) => {
    if (!d || !rnd(4)) return rnd(3) ? k(word()) : rnd(2) ? x : y
    const op = OPS[rnd(OPS.length)]
    if (op.startsWith('extend')) return ['i32.' + op, tree(d - 1)]
    const c = op.startsWith('sh') ? k(rnd(34)) : rnd(2) ? k(word()) : tree(d - 1)
    return !op.startsWith('sh') && rnd(2) ? ['i32.' + op, c, tree(d - 1)] : ['i32.' + op, tree(d - 1), c]
  }
  const of = (n, a, b) => {
    if (n[0] === 'local.get') return n[1] === '$x' ? a : b
    if (n[0] === 'i32.const') return n[1]
    const p = of(n[1], a, b), q = n.length > 2 ? of(n[2], a, b) : 0
    switch (n[0].slice(4)) {
      case 'add': return p + q | 0
      case 'sub': return p - q | 0
      case 'mul': return Math.imul(p, q)
      case 'xor': return p ^ q
      case 'or': return p | q
      case 'and': return p & q
      case 'shl': return p << q
      case 'shr_u': return p >>> q | 0
      case 'extend8_s': return p << 24 >> 24
      default: return p << 16 >> 16
    }
  }
  let moved = 0, wrong = null
  for (let i = 0; i < 20000 && !wrong; i++) {
    const t = tree(4), before = JSON.stringify(t), out = one(t)
    if (JSON.stringify(out) !== before) moved++
    for (let j = 0; j < 6; j++) { const a = word(), b = word(); if (of(t, a, b) !== of(out, a, b)) { wrong = [before, JSON.stringify(out), a, b]; break } }
  }
  is(wrong, null, 'the same word on every input')
  ok(moved > 2000, `${moved} trees narrowed`)
})

test('lowBits: programs answer what the host does', () => {
  const src = `const t = new Uint8Array(64), w = new Int16Array(64)
export let f = (n, a) => {
  a = a | 0
  let h = a
  for (let i = 0; i < n; i++) {
    const at = Math.imul(i ^ a, 0x9e3779b1) & 63
    t[at] = Math.imul(h, 0x01000193) + 0x12345
    w[(i + 0x70000003) & 63] = (h ^ 0x5bd1e995) + Math.imul(at, 0x85ebca6b)
    h = (Math.imul(h, 1103515245) + 12345) & 0x7fff ^ t[at] ^ w[i & 63]
  }
  return h
}`
  for (const optimize of levels(0, 2, 3, 'size', 'speed')) for (const [n, a] of [[0, 1], [7, 3], [500, -77], [900, 0x7fffffff]]) agree(src, 'f', [n, a], { optimize })
  const hash = compile('const t = new Int32Array(16384); export let f = (k) => { k = k | 0; return t[Math.imul(k, 0x9e3779b1) & 16383] }', { wat: true, optimize: 'speed' })
  ok(hash.includes('(i32.const -1615)') && !hash.includes('1640531535'), 'the hash multiplies by the bits its mask keeps')
})
