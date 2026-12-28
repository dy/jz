// A loop that stores to several arrays, wherever the arrays lie.
//
// At speed such a loop runs in rounds whose stores stand an array at a time, each store waiting
// in a local for its round's last trip (optimize/unroll-rounds.js `storesOf`), and a strip of
// lanes is a loop of those rounds too. A store that waits is passed by the reads of the trips
// after it, so the rounds are entered behind tests of the arrays' distances. Here every level
// answers what JS answers for views of one buffer at every small distance from each other: the
// same array as input and output, an output a few elements ahead of an input or behind it, two
// outputs over each other.
import test from 'tst'
import { is, ok } from 'tst/assert.js'
import { onKernel, levels } from './_matrix.js'
import { jz, oracle } from './util.js'
import { parse, walk } from '../scripts/wat-probe.mjs'

// name → [the program, the kinds of its four views]; each exports run(da, db, dp, dq, n): the views a, b
// (read) and p, q (stored) start da, db, dp, dq elements into the buffer, the kernel runs n trips, and the
// answer is a sum over the whole buffer that tells every element's place.
const program = (kind, kernel, fill = '(i * 7 % 23) - 9.5', loop = 'let i = 0; i < n; i++') => `const buf = new ${kind}(96)
const kernel = (a, b, p, q, n, r) => { for (${loop}) { ${kernel} } }
export let run = (da, db, dp, dq, n) => {
  for (let i = 0; i < 96; i++) buf[i] = ${fill}
  kernel(buf.subarray(8 + da), buf.subarray(8 + db), buf.subarray(8 + dp), buf.subarray(8 + dq), n, 3)
  let h = 0
  for (let i = 0; i < 96; i++) h = h * 1.0000001 + buf[i] * (i + 1)
  return h
}`
const KERNELS = {
  'two arrays from two': program('Float64Array', 'p[i] = a[i] * 0.5 + r; q[i] = b[i] - a[i]'),
  'the second reads the first array': program('Float64Array', 'p[i] = a[i] * 0.5 + r; q[i] = p[i] + b[i]'),
  'two arrays in place': program('Float64Array', 'a[i] = a[i] * 0.5 + r; b[i] = b[i] - q[i]; p[i] = a[i]'),
  'single floats': program('Float32Array', 'p[i] = a[i] * 0.5 + r; q[i] = b[i] - a[i]'),
  'words': program('Int32Array', 'p[i] = (a[i] * 3 + r) | 0; q[i] = b[i] ^ a[i]', '(i * 7 % 23) - 9'),
  'bytes': program('Uint8Array', 'p[i] = a[i] + r; q[i] = b[i] ^ a[i]', '(i * 7 % 23) + 9'),
  'a read a neighbour ahead': program('Float64Array', 'p[i] = a[i] + a[i + 1]; q[i] = b[i] - r'),
  // walked downward: the stores of a round wait while the trips below them read
  'two arrays from two, downward': program('Float64Array', 'p[i] = a[i] * 0.5 + r; q[i] = b[i] - a[i]', undefined, 'let i = n - 1; i >= 0; i--'),
  'the second reads the first array, downward': program('Float64Array', 'p[i] = a[i] * 0.5 + r; q[i] = p[i] + b[i]', undefined, 'let i = n - 1; i >= 0; i--'),
  'words, downward to above zero': program('Int32Array', 'p[i] = (a[i] * 3 + r) | 0; q[i] = b[i] ^ a[i]', '(i * 7 % 23) - 9', 'let i = n; i > 0; i--'),
}
const D = [0, 1, 2, 3, 4, 8, 16], N = [0, 1, 3, 4, 5, 8, 9, 17, 40]

test('store streams: a loop that stores to two arrays answers as JS wherever its arrays lie', () => {
  for (const [name, src] of Object.entries(KERNELS)) {
    const want = oracle(src).run, wants = new Map()
    for (const da of D) for (const db of D) for (const dp of D) for (const dq of D) for (const n of N) wants.set(`${da} ${db} ${dp} ${dq} ${n}`, want(da, db, dp, dq, n))
    for (const optimize of new Set([...levels(0, 2, 3), 'speed', ...levels({ level: 'speed', vectorizeLaneLocal: false })])) {
      const got = jz(src, { optimize }).exports.run
      let wrong = 0
      for (const [key, w] of wants) {
        const g = got(...key.split(' ').map(Number))
        if (g !== w && wrong++ < 3) is(g, w, `${name} at ${JSON.stringify(optimize)}: a, b, p, q at ${key.split(' ').slice(0, 4)} for ${key.split(' ')[4]} trips`)
      }
      is(wrong, 0, `${name} at ${JSON.stringify(optimize)}: ${wants.size} placements`)
    }
  }
})

// What stands in the text at speed: the rounds of a map into two arrays hold each array's stores together,
// in the lanes' strip and in the scalar loop alike.
test('store streams: a round writes each array\'s stores together, a strip of lanes among them', { skip: onKernel() }, () => {
  const src = `const two = (a, b, p, q, n, r) => { for (let i = 0; i < n; i++) { p[i] = a[i] * 0.5 + r; q[i] = b[i] - a[i] } }
export let run = (n) => { const a = new Float64Array(64), b = new Float64Array(64), p = new Float64Array(64), q = new Float64Array(64)
  for (let i = 0; i < 64; i++) { a[i] = i * 0.5; b[i] = 64 - i }
  two(a, b, p, q, n, 0.25); let h = 0; for (let i = 0; i < 64; i++) h = h * 1.01 + p[i] - q[i]; return h }`
  const rounds = (optimize) => {
    const found = []
    walk(parse(src, optimize), (n) => {
      if (n[0] !== 'loop' || !String(n[1]).startsWith('$__round')) return
      const stores = n.filter(c => Array.isArray(c) && /^(v128|f64)\.store$/.test(c[0]))
      if (stores.length) found.push([stores[0][0], stores.map(c => c.find(x => Array.isArray(x) && x[0] === 'local.get')[1])])
    })
    return found
  }
  // (what a strip leaves is no loop to write in rounds: the scalar round is the loop's without lanes)
  for (const [op, optimize] of [['v128.store', 'speed'], ['f64.store', { level: 'speed', noSimd: true }]]) {
    // (the last such round is the map's: the fill of `a` and `b` stands before it, its words made doubles four at a time)
    const [, ptrs] = rounds(optimize).filter(r => r[0] === op).at(-1) || []
    ok(ptrs, `a round of ${op}`)
    if (ptrs) is(ptrs.map(p => p === ptrs[0] ? 'p' : 'q').join(''), 'ppppqqqq', `${op}: four to one array, then four to the other`)
  }
  is(rounds({ level: 'speed', unrollRounds: false }).length, 0, 'none with the pass off')
  is(rounds(2).length, 0, 'none at the default level')
  const want = oracle(src).run
  for (const optimize of new Set([...levels(0, 2, 3), 'speed'])) {
    const got = jz(src, { optimize }).exports.run
    for (let n = 0; n <= 64; n++) is(got(n), want(n), `at ${JSON.stringify(optimize)}: run(${n})`)
  }
})
