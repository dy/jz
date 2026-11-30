// A counted loop's accesses, however its arrays are held and its addresses spelled.
//
// Every level reads and stores what JS does: neighbours, a loop left early, reads only an arm
// makes, an index in a temporary, records, a call in the body, counters that run below zero
// under a constant or down, a base or a counter the loop itself changes.
// At speed a straight-line loop runs in rounds (optimize/unroll-rounds.js), and a round reads each
// array off a pointer at the trip's offset, whatever the address was: a typed array's pointer the
// loop came with, or an array's data pointer and a scaled counter the optimizer shared through a
// tee. An array of numbers is then walked as a typed array is.
import test from 'tst'
import { is, ok } from 'tst/assert.js'
import { onKernel, levels } from './_matrix.js'
import { jz, oracle, compile, funcWat } from './util.js'

// (fractions: an array of numbers that holds integers alone computes in words, another loop)
const FILL = (...names) => `for (let i = 0; i < 256; i++) { ${names.map((n, k) => `${n}[i] = (i * ${7 + 4 * k} + ${3 + k}) % 101 + 0.25`).join('; ')} }`
const TYPED = `const a = new Float64Array(256), b = new Float64Array(256), c = new Float64Array(256); ${FILL('a', 'b')}`
const PLAIN = `const a = [], b = [], c = []; for (let i = 0; i < 256; i++) { a.push((i * 7 + 3) % 101 + 0.25); b.push((i * 11 + 4) % 101 + 0.25); c.push(0.5) }`
// name → the program; each exports run(n) for n up to 256
const LOOPS = {
  'a stencil of three neighbours': `${TYPED}
export let run = (n) => { for (let i = 1; i < n - 1; i++) c[i] = a[i - 1] + 2 * a[i] - a[i + 1]; return n > 2 ? c[1] + c[n - 2] : 0 }`,
  'the stencil over arrays of numbers': `${PLAIN}
export let run = (n) => { for (let i = 1; i < n - 1; i++) c[i] = a[i - 1] + 2 * a[i] - a[i + 1]; return n > 2 ? c[1] + c[n - 2] : 0 }`,
  'a running sum stored': `${TYPED}
export let run = (n) => { let s = 0; for (let i = 0; i < n; i++) { s += a[i]; c[i] = s } return n ? c[n - 1] : 0 }`,
  'the running sum over arrays of numbers': `${PLAIN}
export let run = (n) => { let s = 0; for (let i = 0; i < n; i++) { s += a[i]; c[i] = s } return n ? c[n - 1] : 0 }`,
  'a loop left early': `${TYPED}
export let run = (n) => { let s = 0; for (let i = 0; i < n; i++) { if (a[i] > 97) break; s += b[i] - a[i + 1 < n ? i + 1 : i] } return s }`,
  'a read under a test, below one every pass makes': `${TYPED}
export let run = (n) => { let s = 0; for (let i = -1000; i < n - 1000; i++) { if (i >= -990) s += a[i + 990]; s -= a[i + 1000]; c[i + 1000] = s } return s }`,
  'a read under a test, above one every pass makes': `${TYPED}
export let run = (n) => { let s = 0; for (let i = 0; i < n; i++) { s += a[i]; if (i + 9 < n) s -= a[i + 9]; c[i] = s } return s }`,
  'reads only arms make': `${TYPED}
export let run = (n) => { let s = 0; for (let i = -20; i < n - 20; i++) { if (i & 1) s += a[i + 20]; else if (i >= -18) s -= a[i + 18]; c[i + 20] = s } return s }`,
  'an index held in a temporary': `${TYPED}
export let run = (n) => { let s = 0; for (let i = 0; i < n - 2; i++) { const j = i + 2; s += a[j] * b[j] - a[i] } return s }`,
  'a record of four fields': `${TYPED}
export let run = (n) => { let s = 0; for (let i = 0; i < (n >> 2); i++) { const o = i * 4; s += a[o] * a[o + 1] - a[o + 2] + a[o + 3]; c[o + 1] = s } return s + c[1] }`,
  'a call in the body': `${TYPED}
const g = (x, k) => k & 1 ? x + 1 : x * 0.5
export let run = (n) => { let s = 0; for (let i = 0; i < n; i++) { s += g(a[i], i) + Math.sqrt(b[i]); c[i] = s } return s }`,
  'the index read after the store': `${TYPED}
export let run = (n) => { let last = -1; for (let i = 0; i < n; i++) { c[i] = a[i] + b[i]; if (c[i] > 150) last = i } return last }`,
  'a counter the body steps': `${TYPED}
export let run = (n) => { let s = 0; for (let i = 0; i < n; i++) { if (a[i] > 50 && i + 1 < n) i++; s += a[i] } return s }`,
  'a base the loop changes': `${TYPED}
export let run = (n) => { let s = 0, p = a; for (let i = 0; i < n; i++) { s += p[i]; if (i === 3) p = b } return s }`,
  'a module array rebound in the loop': `${TYPED}
let g = a
export let run = (n) => { let s = 0; g = a; for (let i = 0; i < n; i++) { s += g[i]; if (i === 5) g = b } return s }`,
  'the outer counter inside an inner loop': `${TYPED}
export let run = (n) => { let s = 0; const w = n >> 4; for (let i = 0; i < w; i++) { for (let j = 0; j < 16; j++) s += a[i * 16 + j] * b[i]; c[i] = s } return s }`,
  // (bounds the compiler knows: every access proven inside its array, nothing tests an index)
  'a running sum, 256 long': `${TYPED}
export let run = (n) => { let s = 0; for (let i = 0; i < 256; i++) { s += a[i]; c[i] = s } return c[255] + n }`,
  'a running sum over arrays of numbers, 256 long': `${PLAIN}
export let run = (n) => { let s = 0; for (let i = 0; i < 256; i++) { s += a[i]; c[i] = s } return c[255] + n }`,
  'a recurrence of three neighbours, 256 long': `${TYPED}
export let run = (n) => { let s = 0; for (let i = 1; i < 255; i++) { s = s * 0.5 + a[i - 1] + 2 * a[i] - b[i + 1]; c[i] = s } return c[254] + n }`,
  'a recurrence over arrays of numbers, 256 long': `${PLAIN}
export let run = (n) => { let s = 0; for (let i = 1; i < 255; i++) { s = s * 0.5 + a[i - 1] + 2 * a[i] - b[i + 1]; c[i] = s } return c[254] + n }`,
  'a read under a test below the sure one, 256 long': `${TYPED}
export let run = (n) => { let s = 0; for (let i = -1000; i < -744; i++) { if (i >= -990) s += a[i + 990]; s -= a[i + 1000]; c[i + 1000] = s } return c[255] + n }`,
  'a read under a test above the sure one, 256 long': `${TYPED}
export let run = (n) => { let s = 0; for (let i = 0; i < 256; i++) { s += a[i]; if (i < 247) s -= a[i + 9]; c[i] = s } return c[255] + n }`,
  'reads only arms make, 256 long': `${TYPED}
export let run = (n) => { let s = 0; for (let i = -20; i < 236; i++) { if (i & 1) s += a[i + 20]; else if (i >= -18) s -= a[i + 18]; c[i + 20] = s } return c[255] + n }`,
  'a pass that skips its lower read': `${TYPED}
export let run = (n) => { let s = 0; for (let i = -1000; i < -744; i++) { s -= a[i + 1000]; c[i + 1000] = s; if (i < -990) continue; s += a[i + 990] } return c[255] + n }`,
  'two strides of one array': `${TYPED}
export let run = (n) => { let s = 0; for (let i = 0; i < 128; i++) { s += a[i] - a[2 * i] + a[2 * i + 1]; c[i] = s } return c[127] + n }`,
  'an index temporary read as a number too': `${TYPED}
export let run = (n) => { let s = 0; for (let i = 0; i < 254; i++) { const j = i + 2; s += a[j] * b[j] - a[i] + j; c[j] = s } return c[255] + n }`,
  'bytes three in a row': `const u = new Uint8Array(256); for (let i = 0; i < 256; i++) u[i] = (i * 7 + 3) % 101
export let run = (n) => { let s = 0; for (let i = 0; i < n - 2; i++) s += u[i] + (u[i + 1] << 1) - u[i + 2]; return s }`,
  'a counter from below zero under a constant': `${TYPED}
export let run = (n) => { let s = 0; for (let i = -3; i < n - 3; i++) { s += a[i + 3]; c[i + 3] = s } return n ? c[n - 1] : 0 }`,
  'a counter down': `${TYPED}
export let run = (n) => { let s = 0; for (let i = n - 1; i >= 0; i--) { s += a[i]; c[i] = s } return n ? c[0] : 0 }`,
}

test('a counted loop reads its arrays the same through pointers', () => {
  const NS = [0, 1, 2, 3, 4, 5, 7, 8, 9, 16, 17, 64, 255, 256, 3, 0]
  for (const [name, src] of Object.entries(LOOPS)) {
    // (the calls in one order on a module of its own: the arrays hold what the calls before left)
    const want = oracle(src).run, wants = NS.map(n => want(n))
    for (const optimize of new Set([...levels(0, 2, 3), 'speed'])) {
      const got = jz(src, { optimize }).exports.run
      NS.forEach((n, k) => is(got(n), wants[k], `${name} at ${JSON.stringify(optimize)}: run(${n}), call ${k}`))
    }
  }
})

// The innermost loops of `text`, each as its text.
const loopsOf = (text) => {
  const out = []
  for (let i = text.indexOf('(loop'); i >= 0; i = text.indexOf('(loop', i + 5)) {
    let depth = 0, j = i
    for (; j < text.length; j++) { if (text[j] === '(') depth++; else if (text[j] === ')' && --depth === 0) break }
    const loop = text.slice(i, j + 1)
    if (loop.indexOf('(loop', 5) < 0) out.push(loop)
  }
  return out
}
const n = (text, re) => (text.match(re) || []).length

// what a loop holds of its arrays: scalings, products, loads and stores; and the locals it steps by a multiple of eight
const shape = (l) => [n(l, /\(i32\.shl/g), n(l, /\(i32\.mul/g), n(l, /\(f64\.load/g), n(l, /\(f64\.store/g)].join()
const steps = (l) => [...l.matchAll(/\(local\.set (\$[^\s()]+)\s*\(i32\.add\s*\(local\.get (\$[^\s()]+)\)\s*\(i32\.const (\d+)\)/g)].filter(m => m[1] === m[2] && m[3] % 8 === 0).length
const rounds = (src) => loopsOf(funcWat(compile(src, { optimize: 'speed', wat: true }), 'run')).filter(l => l.startsWith('(loop $__round'))

test('a round reads an array of numbers as it reads a typed array: off a pointer', () => {
  if (onKernel()) return
  for (const [typed, plain, arrays] of [['a running sum, 256 long', 'a running sum over arrays of numbers, 256 long', 2], ['a recurrence of three neighbours, 256 long', 'a recurrence over arrays of numbers, 256 long', 3]]) {
    const t = rounds(LOOPS[typed]), p = rounds(LOOPS[plain])
    is(t.length, 1, `${typed}: one round loop`)
    is(p.length, 1, `${plain}: one round loop`)
    ok(shape(t[0]).startsWith('0,0,'), `${typed}: no address is scaled in the round (${shape(t[0])})`)
    is(shape(p[0]), shape(t[0]), `${typed}: the round over arrays of numbers holds what the typed round holds`)
    is(steps(p[0]), arrays, `${plain}: a pointer an array, stepped once a round`)
    // (the typed loop came with a pointer an array: where one stands above its array's lowest read, `a[i - 1]`,
    // the round takes its own at the lowest and steps the loop's beside it)
    ok(steps(t[0]) >= arrays && steps(t[0]) <= arrays + 1, `${typed}: a pointer an array, stepped once a round (${steps(t[0])})`)
  }
  // neighbours at offsets of the lowest address of their array
  const r = rounds(LOOPS['a recurrence over arrays of numbers, 256 long'])[0]
  for (const off of [8, 16, 24, 32]) ok(new RegExp(`f64\\.load offset=${off} `).test(r), `a neighbour ${off} bytes past the pointer`)
})
