// What a loop, a guard and a recurrence take of a name holds where a call, an accessor or a closure writes it, and a
// step counts wherever it stands. Each program answers what Node answers; every loop is bounded, so a wrong one ends.
import test from 'tst'
import { is } from 'tst/assert.js'
import { levels, onWasi } from './_matrix.js'
import { jz, oracle, run } from './util.js'

/** Rows `[name, source of f, …calls]`, each call its arguments. */
const check = (rows) => {
  for (const [name, src, ...calls] of rows) for (const optimize of levels(0, 2, true, 'size', 3)) {
    const want = oracle(src), got = run(src, { optimize })
    for (const args of calls) is(got.f(...args), want.f(...args), `${name} at ${optimize}: f(${args})`)
  }
}

const BYTES = 'const a = new Uint8Array(8), z = new Uint8Array(200)', ROOM = 'let t = 0; for (let q = 0; q < 200; q++) t += z[q]'

test('loop writes: a while\'s counter steps under a test, inside an expression, before it is read again', () => check([
  ['under a test', `export let f = (n) => { let i = 0, k = 0, s = 0; while (i < n) { if (++k > 90) break; (k & 1) && (i++); s += i } return s * 100 + k }`, [7], [0], [12]],
  ['read again in the statement', `export let f = (n) => { let i = 0, k = 0, s = 0; while (i < n) { if (++k > 90) break; s += i++ * 3 + i } return s * 100 + k }`, [7], [1]],
  ['in the index of a store of it', `export let f = (n) => { const x = new Uint8Array(64); let i = 0; while (i < n) x[i++ & 63] = i; let s = 0; for (let q = 0; q < 64; q++) s += x[q] * (q + 1); return s }`, [7], [64]],
  ['past the end of the word', `const a = new Float64Array(2), z = new Float64Array(64)
    export let f = () => { let i = 2147483000, s = 0; while (i < 2147483647) { i = (i + 1000) | 0; a[s] = 5; s++; if (s > 40) break } let t = 0; for (let k = 0; k < 64; k++) t += z[k]; return t }`, []],
]))

test('loop writes: a cursor beside a counter some rounds pass by stays inside its array', () => check([
  ['a continue', `${BYTES}
    export let f = (n) => { let p = 0, k = 0, i = 0; while (i < n) { if (++k > 60) break; a[p] = 7; p += 1; if (k % 20) continue; i++ } ${ROOM}; return t }`, [3], [1]],
  ['a counter of every second round', `const a = new Float64Array(6), z = new Float64Array(12)
    export let f = (n) => { z.fill(0); let j = 0, i = 0; while (i < n) { a[j] = 1; j++; if (j % 2 === 0) i++ } return z.join() }`, [3], [6]],
]))

test('loop writes: what runs in the body moves the loop\'s module counter', () => check([
  ['a call', `let i = 0; const kick = (d) => { if (d > 0) return kick(d - 1); i += 40; return 0 }; ${BYTES}
    export let f = (n) => { i = 0; while (i < n) { if (i === 2) kick(3); a[i] = 7; i++ } ${ROOM}; return t + i }`, [6], [2]],
  ['a getter', `let i = 0; const o = { get x() { i += 40; return 0 } }; ${BYTES}
    export let f = (n) => { let s = 0; i = 0; while (i < n) { if (i === 2) s += o.x; a[i] = 7; i++ } ${ROOM}; return t + s + i }`, [6], [2]],
]))

test('loop writes: a host function that calls an export back moves the bound', () => {
  if (onWasi()) return
  const src = `import { back } from 'env'
    const a = new Float64Array(8), z = new Float64Array(8)
    let i = 0
    export let poke = () => { i = 20 }
    export let f = (n) => { i = n; for (let j = 0; j < i; j++) { back(); a[j] = j + 2; if (j > 40) break } let s = 0; for (let q = 0; q < 8; q++) s += z[q]; return s * 100 + i }`
  for (const optimize of levels(0, 2, true, 'size', 3)) {
    const { exports } = jz(src, { optimize, imports: { env: { back: () => { exports.poke(); return 0 } } } })
    is(exports.f(6), 20, `at ${optimize}`)
  }
})

test('loop writes: a guard bounds an index until something moves it', () => check([
  ['a later part of the test', `const a = new Float64Array(8), z = new Float64Array(200).fill(5); let i = 0
    const go = (d) => { if (d > 0) return go(d - 1); i = 100; return 1 }
    export let f = (n) => { i = n | 0; return i >= 0 && i < 8 && go(2) > 0 ? a[i] ?? -1 : -2 }`, [3], [9]],
  ['a getter ahead of the read', `const a = new Float64Array(8), z = new Float64Array(200).fill(5); let i = 0
    const o = { get x() { i = 100; return 0 } }
    export let f = (n) => { i = n | 0; let s = 0; if (i >= 0 && i < 8) { s += o.x; s += a[i] ?? -1 } return s }`, [3], [9]],
]))

test('loop writes: a value a closure gives a local is no integer of the local\'s own writes', () => check([
  ['a fraction', `let keep = null
    export let f = (n) => { const x = new Int32Array(8), o = new Float64Array(8); for (let i = 0; i < 8; i++) x[i] = i * 3 + 2
      let d = x[0]; const h = () => { d = 0.5; return 1 }; keep = h
      for (let i = 1; i < n; i++) { const v = x[i]; const s = d + 1; const m = v + 1; o[i] = s + m; keep() }
      let t = 0; for (let i = 0; i < 8; i++) t = t * 3 + o[i]; return t }`, [8], [3]],
]))

test('loop writes: a recurrence carries its cell where nothing else reads or writes it', () => check([
  ['the cell folded back in the round', `export let f = (n) => { const a = new Float64Array(16); for (let i = 1; i < n; i++) { a[i] = a[i - 1] * 2 + 1; if (a[i] > 50) a[i] -= 50 } return a[n - 1] }`, [12], [2]],
  ['the array under another name', `const run = (x, b, n, d) => { if (d > 0) return run(x, b, n, d - 1); for (let i = 1; i < n; i++) { b[3] = 5; x[i] = x[i - 1] * 2 + 1 } return x[n - 1] }
    export let f = (n) => { const a = new Float64Array(16); return run(a, a, n, 2) }`, [8], [3]],
  ['past the end of a typed array', `export let f = (n) => { const x = new Float64Array(4); let s = 0; for (let i = 1; i < n; i++) { const v = x[i - 1] + 1; x[i] = v; s += v } return s }`, [9], [4]],
  ['a getter writes the cell', `const a = new Float64Array(16); const o = { get x() { a[3] = 50; return 1 } }
    export let f = (n) => { let s = 0; a.fill(0); for (let i = 1; i < n; i++) { a[i] = a[i - 1] * 2 + 1; s += o.x } return a[n - 1] + s }`, [8], [3]],
  ['a getter reads a carried key', `const t = new Int32Array(256), b = new Uint8Array(64)
    for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; t[n] = c }
    for (let i = 0; i < 64; i++) b[i] = i * 37 + 11
    export let f = (n) => { let c = -1, seen = 0; const o = { get n() { seen = (seen * 31 + c) >>> 0; return n } }; for (let i = 0; i < o.n; i++) c = t[(c ^ b[i]) & 0xff] ^ (c >>> 8); return (c >>> 0) * 7 + seen }`, [9], [0]],
]))

// (watr 5.13.2 made the copy of `a` where its source is computed, ahead of the exit)
test('loop writes: a name read past the loop\'s exit holds what the last whole round gave it', () => check([
  ['a mixing round', `export let f = (n, x) => { n = n | 0; let a = x | 0, j = Math.imul(a, 3), d = j ^ 7, i = 0; while (true) { const b = (a << 16 | a >>> 16) | 5, c = d + b | 0; if (i >= n) break; i = i + 1 | 0; j = b; a = c } return Math.imul(j, 31) + a | 0 }`, [0, 3], [1, 3], [5, 9]],
]))
