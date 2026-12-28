// BigInts of any size (src/std/bigint.js, module/number/wide.js; ECMA-262 6.1.6.2): a program whose source shows a value
// past 64 bits keeps each in cells of 32-bit limbs, one below 2^62 in its box as ever. Every value is held to the host's.
import test from 'tst'
import { is, ok } from 'tst/assert.js'
import { levels, onWasi } from './_matrix.js'
import { jz, oracle } from './util.js'

const show = (v) => typeof v === 'bigint' ? v + 'n' : Array.isArray(v) ? '[' + v.map(show) + ']' : v && typeof v === 'object' ? '{' + Object.keys(v).map(k => k + ':' + show(v[k])) + '}' : typeof v + ':' + String(v)
// [source, calls over its exports]
const PROGRAMS = [
  [`const P = (1n << 255n) - 19n
const mod = (a, b = P) => { const r = a % b; return r >= 0n ? r : b + r }
const pow = (x, e, m) => { let r = 1n; x = mod(x, m); while (e > 0n) { if (e & 1n) r = r * x % m; x = x * x % m; e >>= 1n } return r }
export let f = (a, b) => [pow(BigInt(a), P - 2n, P).toString(16), mod(pow(BigInt(a), P - 2n, P) * BigInt(a)), pow(2n, BigInt(b), P)].join()`, `f(12345, 1000); f(7, 255); f(999, 3)`],
  [`const inv = (n, m) => { let a = n % m, b = m, x = 0n, y = 1n, u = 1n, v = 0n; while (a !== 0n) { const q = b / a, r = b % a, p = x - u * q, s = y - v * q; b = a, a = r, x = u, y = v, u = p, v = s } return [b, x] }
export let f = (n) => { const m = 0xffffffff00000001000000000000000000000000ffffffffffffffffffffffffn; const [g, x] = inv(BigInt(n), m); return [g, ((x % m) + m) % m * BigInt(n) % m, x].join() }`, `f(3); f(65537); f(123456789)`],
  [`export let fact = (n) => { let r = 1n; for (let i = 1n; i <= BigInt(n); i++) r *= i; return String(r) }
export let fib = (n) => { let a = 0n, b = 1n; for (let i = 0; i < n; i++) [a, b] = [b, a + b]; return a.toString(36) }
export let digits = () => (2n ** 521n - 1n).toString().length`, `fact(200); fact(25); fact(20); fib(1000); fib(90); fib(93); digits()`],
  [`class Pt { constructor(x, y, z) { this.x = x; this.y = y; this.z = z } add(o) { return new Pt(this.x + o.x, this.y * o.y, this.z ^ o.z) } eq(o) { return this.x === o.x && this.y === o.y && this.z === o.z } }
export let f = (n) => { let p = new Pt(1n << 80n, 3n, -5n), q = p; for (let i = 0; i < n; i++) q = q.add(p); return [q.x, q.y, q.z, q.eq(p), q.eq(new Pt(q.x + 0n, q.y * 1n, q.z))].join() }`, `f(1); f(50); f(200)`],
  [`let state = 1n, log = [], seen = new Map(), box = { v: 0n, w: null }
export let step = (k) => { state = state * 3n + BigInt(k); if (state > 1n << 300n) state >>= 200n; log.push(state); if (log.length > 20) log = log.slice(10); seen.set(state % 1000003n, state); box = { v: state - 1n, w: box.w === null ? null : box.v }; let t = 0n; for (let i = 0; i < 300; i++) t += state * BigInt(i); return [state, t, log.length, log[0], seen.size, box.v].join() }
export let sum = () => { let t = 0n; for (const v of log) t += v; for (const [k, v] of seen) t ^= k * v; return t.toString(16) }`, `step(0); step(1); step(2); step(50); sum()`],
  [`export let f = (n) => { let a = []; let s = 1n << 70n; for (let i = 0; i < n; i++) { s = s * 6364136223846793005n + 1442695040888963407n & (1n << 130n) - 1n; a.push(i % 3 ? s : s % 100n - 50n) } a.sort((x, y) => x < y ? -1 : x > y ? 1 : 0); return a.map(x => x.toString(16)).join() }
export let g = () => [3n, 1n << 99n, -(1n << 99n), 2n].sort().join()
export let h = () => { const a = [1n << 65n, 5n, -1n]; return [a.includes(1n << 65n), a.indexOf(36893488147419103232n), a.reduce((x, y) => x + y), Math.max(...a.map(Number)), a.map(x => typeof x), a.filter(x => x > 0n).length, \`\${a[0]}\`, a.some(x => x == 5)].join() }`, `f(40); g(); h()`],
  [`const buf = new DataView(new ArrayBuffer(32))
export let f = (s) => { const v = BigInt(s); buf.setBigUint64(0, v); buf.setBigInt64(8, v, true); buf.setBigUint64(16, v >> 64n, true); return [buf.getBigUint64(0), buf.getBigInt64(0), buf.getBigUint64(8, true), buf.getBigInt64(8, true), buf.getUint32(4), buf.getBigUint64(16, true) << 64n | buf.getBigUint64(8, true)].join() }`, `f('0xffffffffffffffff'); f('-1'); f('0x8000000000000000'); f('0x4000000000000000'); f('0x3fffffffffffffff'); f('123456789012345678901234567890'); f('-9223372036854775809')`],
  [`export let f = (n) => { const b = n > 2 ? 1n << 77n : n > 1 ? null : undefined; switch (b) { case 1n << 77n: return 'big' + (b ?? 0n); case null: return 'null' } return typeof b }
export let g = (n) => { try { return String((1n << 90n) / BigInt(n)) } catch (e) { return e instanceof RangeError ? 'R:' + e.message : 'other' } }
export let h = (n) => { let r = []; for (const x of [1n, 1n << 64n, 0n, -0n, -(2n ** 64n)]) r.push(x ? 't' : 'f', !x, x || 'zero', x && 'one', Boolean(x), x > 0, x < 2 ** 64, x == 2 ** 64); return r.join() }`, `f(1); f(2); f(3); g(3); g(0); h(1)`],
  [`export let id = (x) => x + 0n
export let neg = (x) => typeof x === 'bigint' ? -x : 0
export let obj = (s) => { const x = BigInt(s); return { a: x * x, b: [x, -x], c: { d: x ** 2n } } }
export let mk = (s) => { const x = BigInt(s); return (t) => x * BigInt(t) }
export let big = () => (1n << 90n) + 7n
export let small = () => (1n << 62n) - 1n
export let edge = () => 1n << 62n
export let str = (x) => typeof x === 'bigint' ? x.toString(16) : 'no'`, `id(1n << 200n); id(-(1n << 200n)); id(5n); id(-1n); id(1n << 62n); id(-(1n << 62n)); id(-(1n << 62n) - 1n); id(1n << 63n); id(1n << 64n); neg(0xffffffffffffffffffffffffn); big(); small(); edge(); str((1n << 100n) + 0x7ffc000000000010n); show(obj(2 ** 70)); show(obj('-3')); mk(2 ** 66)(2 ** 66); mk(3)('-5')`],
  [`const TOP = 1n << 256n
const enc = (n, len) => { const out = new Uint8Array(len); for (let i = len - 1; i >= 0; i--) { out[i] = Number(n & 0xffn); n >>= 8n } return out }
const dec = (b) => { let n = 0n; for (const x of b) n = (n << 8n) | BigInt(x); return n }
const hex = (b) => BigInt('0x' + Array.from(b, x => x.toString(16).padStart(2, '0')).join(''))
export let f = (n) => { const v = (1n << BigInt(n)) - 0x1234567n; const e = enc(v, 40); return [dec(e) === v, hex(e) === v, dec(e), hex(e) == dec(e)].join() }`, `f(300); f(64); f(65); f(33)`],
  [`export let f = (k) => { let o = { n: 1n }, g = () => { o.n = o.n * 1000003n; return o.n }; let last; for (let i = 0; i < k; i++) last = g(); const { n, m = 1n << 88n } = o; const [a = 1n << 89n, b] = [undefined, n]; return [last === n, m, a, b].join() }
const big = (...xs) => xs.reduce((a, b) => a * b, 1n)
export let sp = () => Math.max(Number(big(1n << 40n, 1n << 40n)), 3) + String(big(...[1n << 50n, 3n]))
const wide = 1n << 64n`, `f(3); f(40); sp()`],
  [`export let f = (n) => { let h = 0xcbf29ce484222325n; for (let i = 0; i < n; i++) { h ^= BigInt(i & 255); h = BigInt.asUintN(64, h * 0x100000001b3n) } return h.toString(16) + BigInt.asIntN(64, h) }
export let g = (n) => { let c = 1n << 65n, r = ''; for (let i = 0; i < n; i++) { c = i & 1 ? c >> 1n : c * 3n; r += c % 10n } return r }`, `f(1000); f(3); g(50)`],
  // (a field of a layout, moved by a splice and by the arena's growth)
  [`const S = []
export let f = (n) => { for (let i = 0; i < n; i++) { const o = { b: (1n << 99n) * BigInt(i + 1), i, s: 'x' + i }; S.push(o); if (S.length > 7) S.splice(0, 3) } return S.map(o => o.b.toString(16) + o.i + o.s).join() }`, `f(40); f(3); f(2000)`],
]

test('wide BigInt: programs', () => {
  if (onWasi()) return   // (their arguments and answers are BigInts of the host)
  const at = levels(0, 2, 3)
  PROGRAMS.forEach(([src, calls], i) => {
    const host = oracle(src), got = jz(src, { optimize: at[i % at.length] }).exports
    const answers = (api) => calls.split('; ').map(call => { try { return show(new Function(...Object.keys(host), 'show', `return ${call}`)(...Object.keys(host).map(n => api[n]), show)) } catch (e) { return e.name + ': ' + e.message } })
    is(answers(got), answers(host), `${calls} at ${at[i % at.length]} of ${src}`)
  })
})

// Every operator over operands of up to 18 limbs, a limb mostly all zeros or ones, where a division's digit is
// guessed wrong most often (Knuth 4.3.1, algorithm D).
test('wide BigInt: the operators over random operands', () => {
  const src = `let wide = 1n << 100n
const F = {
  add: (a, b) => a + b, sub: (a, b) => a - b, mul: (a, b) => a * b, div: (a, b) => a / b, rem: (a, b) => a % b,
  and: (a, b) => a & b, or: (a, b) => a | b, xor: (a, b) => a ^ b,
}
export let bin = (k, s, t) => {
  let a = BigInt(s), b = BigInt(t)
  if (k == 0) return String(a + b)
  if (k == 1) return String(a - b)
  if (k == 2) return String(a * b)
  if (k == 3) return String(a / b)
  if (k == 4) return String(a % b)
  if (k == 5) return String(a & b)
  if (k == 6) return String(a | b)
  if (k == 7) return String(a ^ b)
  if (k == 8) return [a < b, a <= b, a > b, a >= b, a === b, a == b, a !== b].join()
  if (k == 9) { let c = a; c += b; c *= b; c -= a; c ^= b; return c.toString(16) }
  if (k == 10) return [Number(a), Number(b)].join()
  if (k == 11) return [-a, ~a, a++, a, --b, b].join()
  if (k == 12) { let m = new Map(); m.set(a, 'a'); m.set(b, 'b'); return [m.get(BigInt(s)), m.get(BigInt(t)), m.size, new Set([a, b, a]).size, [a, b].indexOf(b)].join() }
  if (k == 13) { let o = { x: a, y: [b] }; o.x = o.x * o.y[0]; o.y.push(o.x); return o.y.join() + typeof o.x + (o.x ? 1 : 0) + !o.y[0] }
  if (k == 14) return F.mul(F.add(a, b), F.sub(a, b)).toString(36)
  if (k == 15) return String(F.div(a, b)) + F.rem(a, b) + F.and(a, b) + F.or(a, b) + F.xor(a, b)
  return ''
}
export let sh = (k, s, n) => {
  let a = BigInt(s)
  if (k == 0) return String(a << BigInt(n))
  if (k == 1) return String(a >> BigInt(n))
  if (k == 2) return String(BigInt.asUintN(n, a))
  if (k == 3) return String(BigInt.asIntN(n, a))
  if (k == 4) return a.toString(2 + n % 35)
  if (k == 5) return String(a << -BigInt(n)) + (a >> -BigInt(n))
  return ''
}
export let num = (s, x) => { let a = BigInt(s); return [a < x, a > x, a == x, a <= x, x < a, x >= a, a != x, a < s, a == s].join() + (Number.isInteger(x) ? BigInt(x) : '') }
`
  let s = 20261227
  const R = () => { s = (s + 0x6D2B79F5) | 0; let t = Math.imul(s ^ s >>> 15, 1 | s); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296 }
  const int = (n) => Math.floor(R() * n)
  const EDGE = [0n, 1n, 2n, 3n, 10n, 0xffffffffn, 1n << 32n, (1n << 62n) - 1n, 1n << 62n, (1n << 62n) + 1n, (1n << 63n) - 1n, 1n << 63n, (1n << 64n) - 1n, 1n << 64n, (1n << 96n) - 1n, 1n << 96n, (1n << 128n) - 1n, 1n << 128n, 1n << 127n]
  const big = () => {
    const k = int(8); let v
    if (k < 2) v = EDGE[int(EDGE.length)] + BigInt(int(3) - 1)
    else if (k < 4) v = BigInt(int(100000))
    else {
      // limbs mostly zeros and ones, where a division's digit is wrong most often
      const n = 1 + int(k < 6 ? 4 : 18); v = 0n
      for (let i = 0; i < n; i++) { const c = int(6); v = v << 32n | BigInt(c === 0 ? 0 : c === 1 ? 0xffffffff : c === 2 ? 0x80000000 : c === 3 ? 1 : int(4294967296)) }
      v >>= BigInt(int(32))
    }
    return R() < .35 ? -v : v
  }
  const run = (f, ...a) => { try { return f(...a) } catch (e) { return e.name + ': ' + e.message } }
  const text = (v) => R() < .3 && v >= 0n ? '0x' + v.toString(16) : String(v)
  const host = oracle(src)
  for (const optimize of levels(0, 2, 3)) {
    const got = jz(src, { optimize }).exports, wrong = []
    for (let i = 0; i < 4000; i++) {
      const a = big(), b = R() < .1 ? a : R() < .15 ? a + BigInt(int(3) - 1) : big(), which = int(10), y = Number(b)
      const [name, args] = which < 7 ? ['bin', [int(16), text(a), text(b)]] : which < 9 ? ['sh', [int(6), text(a), int(R() < .5 ? 70 : 700)]]
        : ['num', [text(a), [Number(a), y, y + .5, Number(a) * (1 + 2 ** -52), 0, -1.5, NaN, Infinity, -Infinity][int(9)]]]
      const x = run(host[name], ...args), v = run(got[name], ...args)
      if (x !== v) wrong.push(`${name}(${args.join()}): ${v}, not ${x}`)
    }
    is(wrong.slice(0, 5), [], `at ${optimize}`)
  }
})
