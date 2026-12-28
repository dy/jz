// A body that reads bytes through a parameter no caller gives a kind (src/compile/plan/byte-reads.js): a copy where it
// holds a Uint8Array, and what it was for anything else.
import test from 'tst'
import { is, ok } from 'tst/assert.js'
import { levels, belowOpt } from './_matrix.js'
import { jz, oracle, wat, funcWat } from './util.js'

// Buffers out of a table of every kind, so no caller names one.
const table = `
class Bytes extends Uint8Array { slice(a, b) { return this.subarray(a, b) } }
const bytes = (n) => { const b = new Uint8Array(n); for (let i = 0; i < n; i++) b[i] = i * 37 + 11 & 255; return b }
const of = {
  owned: () => bytes(24), view: () => bytes(40).subarray(8, 32), empty: () => new Uint8Array(0), short: () => bytes(3), own: () => new Bytes(bytes(24)),
  clamped: () => new Uint8ClampedArray([1, 300, 3, 4, 5, 6, 7, 8]), signed: () => new Int8Array([-1, 2, -3, 4, 5, 6, 7, 8]), words: () => new Uint32Array([1, 2 ** 31, 3, 4, 5, 6, 7, 8]),
  floats: () => new Float64Array([1.5, 2.5, NaN, 4, 5, 6, 7, 8]), list: () => [1, 2, 3, 4, 5, 6, 7, 8], mixed: () => [1, 'a', null, undefined, { valueOf: () => 7 }, 6],
  text: () => 'text of bytes', record: () => ({ 0: 9, 1: 8, 2: 7, 3: 6 }), number: () => 5,
}
const held = new Map()
for (const k in of) held.set(k, of[k])
const get = (k) => held.has(k) ? held.get(k)() : undefined
const run = (f) => { try { return f() } catch (e) { return e.name } }
export let kinds = () => Object.keys(of).concat('none').join()
`

test('byte reads: every kind of receiver, every index', () => {
  const src = table + `
const rd32 = (e, t) => e[t] << 24 | e[t + 1] << 16 | e[t + 2] << 8 | e[t + 3]
const rd16 = function (e, t) { return e[t] * 256 + (e[t + 1] | e[t] << 8) + (e[t + 2] ^ e[t + 3] & 255) }
const wr32 = (e, t, v) => { e[t] = v >>> 24 & 255; e[t + 1] = v >>> 16 & 255; e[t + 2] = v >>> 8 & 255; e[t + 3] = v & 255 }
const fns = { rd32, rd16, wr32, len: (e, t) => { let s = 0; for (let i = t; i < e.length; i++) s = (s << 1 ^ e[i] << 8) | 0; return s } }
const ops = new Map(Object.entries(fns))
export let read = (k, t) => run(() => { const b = get(k); return ['rd32', 'rd16', 'len'].map(n => ops.get(n)(b, t)).join() })
export let write = (k, t, v) => run(() => { const b = get(k); ops.get('wr32')(b, t, v); return b.length > 0 ? Array.from(b).map(String).join() : JSON.stringify(b) })`
  const js = oracle(src)
  for (const optimize of levels(0, 2, 3)) {
    const w = jz(src, { optimize }).exports
    for (const k of js.kinds().split(',')) for (const t of [0, 1, 5, 21, 23, 24, -1, 0.5, NaN]) {
      if (t >= 0 && t % 1 === 0 || k !== 'list' && k !== 'mixed') is(w.write(k, t, 0x81928394), js.write(k, t, 0x81928394), `write ${k} at ${t}, ${optimize}`)
      is(w.read(k, t), js.read(k, t), `read ${k} at ${t}, ${optimize}`)
    }
  }
})

test('byte reads: one name\'s bytes say another\'s, a loop\'s and a block\'s', () => {
  const src = table + `
const mask = { key: null }
const xor = function (o, i, n, a, s) { const k = mask.key; for (let u = 0; u < s; u++) o[i + u] = n[a + u] ^ k[u & 3]; return o }
const early = (e, t) => { if (t > e.length - 4) return -1; let r = 0; for (let i = 0; i < 4; i++) { if (e[t + i] === 48) continue; r = r * 256 + e[t + i]; if (r > 1e9) break } return r + (e[t] << 8) }
const ops = new Map([['xor', xor], ['early', early]])
export let f = (a, b, k) => run(() => { mask.key = get(k); const o = get(a); ops.get('xor')(o, 1, get(b), 2, 6); return Array.from(o).join() + ' ' + [0, 3, 19, 21].map(t => ops.get('early')(o, t)).join() })`
  const js = oracle(src)
  for (const optimize of levels(0, 2, 3)) {
    const w = jz(src, { optimize }).exports
    for (const a of ['owned', 'view', 'own', 'clamped', 'words', 'floats']) for (const b of ['owned', 'view', 'signed', 'list', 'text', 'short']) for (const k of ['owned', 'view', 'list', 'signed'])
      is(w.f(a, b, k), js.f(a, b, k), `${a} ${b} ${k}, ${optimize}`)
  }
})

test('byte reads: a copy of loads alone, none where the kind is known', () => {
  if (belowOpt(2)) return
  const loads = (src) => (wat(table + src, { optimize: true }).match(/i32\.load8_u/g) ?? []).length
  const body = 'ops = new Map(); ops.set("f", F); export let f = (k, t) => ops.get("f")(get(k), t)', E = ['e[t]', 'e[t + 1]', 'e[t + 2]', 'e[t + 3]']
  const plain = loads(`const F = (e, t) => ${E.join(' + ')}, ${body}`)
  ok(loads(`const F = (e, t) => ${E.map((x, i) => `${x} << ${24 - 8 * i}`).join(' | ')}, ${body}`) >= plain + 4, 'shifted into a word: each element a load')
  const known = wat('const b = new Uint8Array(64), F = (e, t) => e[t] << 24 | e[t + 1] << 16 | e[t + 2] << 8 | e[t + 3]; export let f = (t) => { let s = 0; for (let i = 0; i < 60; i++) s ^= F(b, i); return s + t }', { optimize: true })
  ok(!/__typed_idx|__instanceof|2146959360/.test(known), 'a kind the callers say: no test')
})
