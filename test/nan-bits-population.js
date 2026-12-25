// A population of NaNs out of raw storage: a Float64Array and a Float32Array over words that spell
// NaNs of every payload, the bits of each box tag among them (layout.js: a box is a NaN whose
// payload names a kind and a pointer; a Float32Array's NaN promoted to f64 keeps the top of its
// payload), read through every emitter that takes an element: a loop's read, `at`, iteration,
// spread, a pattern, `join` and a template, the callbacks, a comparator, a key of a Set, a Map and
// an object, a field, an array's slot, a closure's capture, a call's argument, `typeof`, the tests
// of undefined and null, truthiness, a switch, arithmetic carried into a slot of any kind, JSON,
// the host boundary. Each answers what Node answers: to a program every NaN is the one NaN
// (ECMA-262 6.1.6.1, "to ECMAScript code, all NaN values are indistinguishable from each other";
// 25.1.3.13 RawBytesToNumeric gives "the NaN value" for any NaN's bytes). A compiler that takes a
// stored NaN's bits for a box answers `undefined`, a string or a record where Node answers NaN:
// before module/typedarray.js, module/array.js and optimize/typed-decode.js gave the one NaN
// where a raw float meets another kind (main 6d60cd32a), 296 of these modules' 1,204 answers
// differed from Node's.
//
// Two stores: every payload (sign, tag, ten auxiliary values, a low word or none, and sixteen
// signalling forms: 656 values), counted; and one NaN a tag beside numbers, written out. Each in
// both element types, at every level.
import test from 'tst'
import { levels } from './_matrix.js'
import { modules, sampled } from './_population.js'

const LEVELS = levels(0, 1, 2, true, 3, 'size', 'speed')

// ---- every payload, counted ------------------------------------------------------------------
const every = (ctor) => ctor === 'Float32Array' ? `const u = new Uint32Array(1280), f = new Float32Array(u.buffer)
let N = 0
for (let sign = 0; sign < 2; sign++) for (let tag = 0; tag < 16; tag++) for (let a = 0; a < 10; a++) for (let low = 0; low < 2; low++) {
  const aux = [0, 1, 2, 3, 4, 5, 0x4000, 0x2000, 0x7fff, 0x1000][a]
  u[N++] = (0x7fc00000 | (sign ? 0x80000000 : 0) | (tag << 18) | (aux << 3) | (low ? 7 : 0)) >>> 0
}
for (let k = 0; k < 16; k++) u[N++] = (0x7f800001 + k * 0x00080000) >>> 0` : `const u = new Uint32Array(2560), f = new Float64Array(u.buffer)
let N = 0
for (let sign = 0; sign < 2; sign++) for (let tag = 0; tag < 16; tag++) for (let a = 0; a < 10; a++) for (let low = 0; low < 2; low++) {
  const aux = [0, 1, 2, 3, 4, 5, 0x4000, 0x2000, 0x7fff, 0x1000][a]
  u[2 * N] = low ? 0x10 + a * 8 : 0
  u[2 * N + 1] = (0x7ff80000 | (sign ? 0x80000000 : 0) | (tag << 15) | aux) >>> 0
  N++
}
for (let k = 0; k < 16; k++) { u[2 * N] = k + 1; u[2 * N + 1] = (0x7ff00000 + k * 0x00010000) >>> 0; N++ }`
const counted = `
const id = (x) => x
const held = { v: 0 }
export const count = () => N
export const types = () => { let c = 0; for (let i = 0; i < N; i++) if (typeof f[i] === 'number') c++; return c }
export const undef = () => { let c = 0; for (let i = 0; i < N; i++) if (f[i] === undefined) c++; return c }
export const nul = () => { let c = 0; for (let i = 0; i < N; i++) if (f[i] == null) c++; return c }
export const truthy = () => { let c = 0; for (let i = 0; i < N; i++) if (f[i]) c++; return c }
export const strs = () => { let c = 0; for (let i = 0; i < N; i++) if ('' + f[i] === 'NaN') c++; return c }
export const tmpl = () => { let c = 0; for (let i = 0; i < N; i++) if (\`\${f[i]}\` === 'NaN') c++; return c }
export const isnan = () => { let c = 0; for (let i = 0; i < N; i++) if (Number.isNaN(f[i])) c++; return c }
export const self = () => { let c = 0; for (let i = 0; i < N; i++) if (f[i] !== f[i]) c++; return c }
export const sum = () => { let s = 0; for (let i = 0; i < N; i++) s += f[i]; return s }
export const sum8 = () => { let s = 0; for (let i = 0; i < 8; i++) s += f[i * 37]; return s }
export const raw = () => f[45]
export const raw2 = () => f[3] + f[130]
export const sumType = () => { let s = 0; for (let i = 0; i < N; i++) s += f[i]; return typeof s + (s ? 't' : 'f') + s }
export const sumHeld = () => { let s = 0; for (let i = 0; i < N; i++) s += f[i] * 0.5; held.v = s; return typeof held.v + (held.v ? 't' : 'f') + held.v + (held.v === undefined) }
export const sumArr = () => { let s = 1; for (let i = 0; i < N; i++) s = s * 0.5 + f[i]; const a = [s, 1]; return typeof a[0] + (a[0] ? 't' : 'f') + a[0] + (a[0] == null) }
export const pushed = () => { const a = []; for (let i = 0; i < N; i++) a.push(f[i]); let c = 0; for (let i = 0; i < N; i++) { const v = a[i]; if (typeof v === 'number' && v !== v && !v && v !== undefined && v !== null) c++ } return c }
export const pushedSum = () => { const a = []; let s = 0; for (let i = 0; i < N; i++) { const v = f[i]; s += v; a.push(v + 1) } let c = 0; for (let i = 0; i < N; i++) if (typeof a[i] === 'number' && !a[i] && String(a[i]) === 'NaN') c++; return c + (s !== s ? 0.5 : 0) }
export const viaFn = () => { let c = 0; for (let i = 0; i < N; i++) { const v = id(f[i]); if (typeof v === 'number' && !v) c++ } return c }
export const json = () => { let c = 0; for (let i = 0; i < N; i += 7) if (JSON.stringify([f[i]]) === '[null]') c++; return c }
export const orElse = () => { let c = 0; for (let i = 0; i < N; i++) if ((f[i] || 5) === 5) c++; return c }
export const nullish = () => { let c = 0; for (let i = 0; i < N; i++) if (Number.isNaN(f[i] ?? 5)) c++; return c }
export const plus = () => { let c = 0; for (let i = 0; i < N; i++) { const g = f[i] + 1; if (typeof g === 'number' && !g && '' + g === 'NaN') c++ } return c }
export const toInt = () => { let c = 0; for (let i = 0; i < N; i++) c += (f[i] | 0) + (f[i] >>> 0) + ~~f[i]; return c }
export const mx = () => { let c = 0; for (let i = 0; i < N; i++) if (Math.max(f[i], 1) !== Math.max(f[i], 1) && !(f[i] < 1) && !(f[i] >= 1)) c++; return c }
export const fixed = () => { let c = 0; for (let i = 0; i < N; i += 5) if (f[i].toFixed(1) === 'NaN' && String(f[i]) === 'NaN') c++; return c }
export const mapKey = () => { const m = new Map(); for (let i = 0; i < N; i++) m.set(f[i], i); return m.size }
export const setKey = () => { const s = new Set(); for (let i = 0; i < N; i++) s.add(f[i]); return s.size }
export const incl = () => { let c = 0; const one = [NaN]; for (let i = 0; i < N; i++) if (one.includes(f[i]) && Object.is(f[i], NaN) && one.indexOf(f[i]) === -1) c++; return c }
export const mixed = () => { let s = 0, c = 0; for (let i = 0; i < N; i++) { const v = f[i]; s += v * 2; if (typeof v !== 'number') c++ } return c + (s !== s ? 0.5 : 0) }
export const last = () => { let s = 0, l = 0; for (let i = 0; i < N; i++) { const v = f[i]; s = s + v; l = v } return typeof l + String(l) + (l ? 1 : 0) + (l === undefined) }
export const chosen = () => { let s = 0; for (let i = 0; i < N; i++) { const v = f[i]; s += i & 1 ? v : 1 } return typeof s + s }
export const closed = () => { let s = 0; const add = (v) => { s += v }; for (let i = 0; i < N; i++) add(f[i]); return typeof s + s + (s ? 1 : 0) }
export const copied = () => { const g = new Float64Array(N); for (let i = 0; i < N; i++) g[i] = f[i]; let c = 0; for (let i = 0; i < N; i++) { const v = g[i]; if (typeof v === 'number' && !v && v !== undefined && '' + v === 'NaN') c++ } return c }
export const copied32 = () => { const g = new Float32Array(N); g.set(f); const a = Array.from(g); let c = 0; for (let i = 0; i < N; i++) if (typeof a[i] === 'number' && !a[i] && a[i] !== undefined) c++; return c }
export const sorted = () => { const a = []; for (let i = 0; i < 64; i++) a.push(f[i * 9], i); a.sort((x, y) => x - y); return typeof a[0] + typeof a[127] }
export const switched = () => { let c = 0; for (let i = 0; i < N; i++) switch (f[i]) { case undefined: c += 100; break; case null: c += 1000; break; default: c++ } return c }
export const ternary = () => { let c = 0; for (let i = 0; i < N; i++) { const x = i & 1 ? f[i] : 'k'; if (typeof x === 'number') c++ } return c }
export const sumAfter = () => { let s = 0, t = 0; for (let i = 0; i < N; i++) { s += f[i]; t += f[N - 1 - i] * f[i] } const r = [s, t]; return r.map(x => typeof x + (x ? 1 : 0) + x).join() }
export const dot = () => { let a = 0, b = 0; for (let k = 0; k < 64; k++) { a += f[k] * 0.25; b += f[k + 64] - f[k] } return (a === undefined) + ' ' + (b == null) + ' ' + a + b + typeof a }
`

// ---- one NaN a tag beside numbers, through the emitters ----------------------------------------
const tags64 = `const u = new Uint32Array(96), f = new Float64Array(u.buffer)
let N = 0
for (let tag = 0; tag < 16; tag++) { u[2 * N] = tag * 8 + 16; u[2 * N + 1] = (0x7FF80000 | (tag << 15) | (tag & 1 ? 2 : 0)) >>> 0; N++ }
for (let k = 0; k < 8; k++) { u[2 * N] = k; u[2 * N + 1] = (0xFFF80000 | (k << 15) | 2) >>> 0; N++ }
u[2 * N] = 0; u[2 * N + 1] = 0x7FF80002; N++
f[N++] = 1.5; f[N++] = -0; f[N++] = 3; f[N++] = Infinity`
const tags32 = `const u = new Uint32Array(48), f = new Float32Array(u.buffer)
let N = 0
for (let tag = 0; tag < 16; tag++) { u[N++] = (0x7fc00000 | (tag << 18) | (tag & 1 ? 16 : 0) | 7) >>> 0 }
for (let k = 0; k < 8; k++) { u[N++] = (0xffc00000 | (k << 18) | 16) >>> 0 }
u[N++] = 0x7fc00010
f[N++] = 1.5; f[N++] = -0; f[N++] = 3; f[N++] = Infinity`
const emitted = `
const show = (v) => typeof v + (v !== v ? '!' : v === 0 ? (1 / v > 0 ? '+0' : '-0') : String(v))
const deep = (v, n) => n > 0 ? deep(v, n - 1) : typeof v
export const forOf = () => { let s = ''; for (const v of f) s += show(v) + ','; return s }
export const spread = () => [...f].map(show).join()
export const from = () => Array.from(f).map(show).join()
export const fromMap = () => Array.from(f, show).join()
export const pattern = () => { const [a, b, c, d] = f; return show(a) + show(b) + show(c) + show(d) }
export const rest = () => { const [a, ...r] = f; return show(a) + r.length + show(r[3]) + show(r[N - 2]) }
export const joined = () => f.join()
export const joinSep = () => f.join('|')
export const str = () => String(f) + ('' + f).length
export const tpl = () => { let s = ''; for (let i = 0; i < N; i++) s += \`\${f[i]}/\`; return s }
export const concat = () => { let s = ''; for (let i = 0; i < N; i++) s += 'a' + f[i] + (f[i] + 'b'); return s }
export const has = () => (f.includes(NaN) ? 1 : 0) + (f.includes(undefined) ? 2 : 0) + (f.includes(null) ? 4 : 0) + f.indexOf(NaN) * 8 + f.indexOf(1.5) * 100
export const maxMin = () => show(Math.max(...f)) + show(Math.min(f[1], 1)) + show(Math.max(f[N - 4], f[N - 2]))
export const json = () => JSON.stringify(Array.from(f)) + JSON.stringify({ v: f[1], w: f[N - 4] })
export const sorted = () => Float64Array.from(f).sort().join()
export const each = () => { let s = ''; f.forEach((v, i) => { s += show(v) + i }); return s }
export const mapped = () => Array.from(f.map((v) => v)).map(show).join()
export const filtered = () => f.filter((v) => typeof v === 'number').length * 100 + f.filter((v) => v !== v).length
export const reduced = () => f.reduce((a, v) => a + (typeof v === 'number' ? 1 : 0) + (v == null ? 100 : 0), 0) + f.reduceRight((a, v) => a + (v === undefined ? 1000 : 0), 0)
export const found = () => show(f.find((v) => v !== v)) + show(f.findLast((v) => v !== v)) + f.findIndex((v) => v !== v) + f.findLastIndex((v) => v !== v)
export const someEvery = () => (f.some((v) => typeof v !== 'number') ? 1 : 0) + (f.every((v) => typeof v === 'number') ? 2 : 0) + (f.some((v) => v == null) ? 4 : 0)
export const pushed = () => { const a = []; for (let i = 0; i < N; i++) a.push(f[i]); return a.map(show).join() }
export const stored = () => { const a = new Array(N); for (let i = 0; i < N; i++) a[i] = f[i]; return a.map(show).join() + a.includes(NaN) + a.indexOf(1.5) }
export const field = () => { let s = ''; for (let i = 0; i < N; i++) { const o = { v: f[i], k: i }; s += show(o.v) + (o.v === undefined ? 'U' : '') + (o.v == null ? 'N' : '') } return s }
export const setKeys = () => { const s = new Set(); for (let i = 0; i < N; i++) s.add(f[i]); return s.size * 10 + (s.has(NaN) ? 1 : 0) + (s.has(undefined) ? 2 : 0) }
export const mapKeys = () => { const m = new Map(); for (let i = 0; i < N; i++) m.set(f[i], i); return m.size * 1000 + m.get(NaN) + (m.has(null) ? 500 : 0) }
export const dynKey = () => { const o = {}; for (let i = 0; i < N; i++) o[f[i]] = i; return Object.keys(o).join() }
export const logic = () => { let s = ''; for (let i = 0; i < N; i++) s += show(f[i] || 'x') + show(f[i] ?? 'y') + (f[i] ? 1 : 2) + (!f[i] ? 3 : 4); return s }
export const equal = () => { let n = 0; for (let i = 0; i < N; i++) n += (f[i] === f[i] ? 1 : 0) + (f[i] == null ? 10 : 0) + (Object.is(f[i], NaN) ? 100 : 0) + (Number.isNaN(f[i]) ? 1000 : 0) + (isNaN(f[i]) ? 10000 : 0) + (f[i] === undefined ? 100000 : 0); return n }
export const captured = () => { let s = ''; for (let i = 0; i < N; i++) { const v = f[i]; const g = () => v; s += show(g()) } return s }
export const passed = () => { let s = ''; for (let i = 0; i < N; i++) s += deep(f[i], i & 3); return s }
export const raw1 = () => f[1]
export const raw9 = () => f[9]
export const raw17 = () => f[17]
export const rawLast = () => f[N - 5]
export const view = () => { const d = new DataView(u.buffer); let s = ''; for (let i = 0; i < 6; i++) s += show(f.BYTES_PER_ELEMENT === 8 ? d.getFloat64(i * 8, true) : d.getFloat32(i * 4, true)); return s }
export const at = () => show(f.at(1)) + show(f.at(-5)) + show(f.at(N + 50)) + show(f.at(-N - 60))
export const arith = () => { const a = []; for (let i = 0; i < N; i++) { a.push(f[i] + 1); a.push(f[i] * 2); a.push(-f[i]); a.push(Math.abs(f[i])); a.push(Math.sqrt(f[i])); a.push(Math.fround(f[i])); a.push(+f[i]); a.push(f[i] - f[i]) } return a.map(show).join() }
export const arithField = () => { let s = ''; for (let i = 0; i < N; i++) { const o = { v: -f[i], w: f[i] * 1 }; s += show(o.v) + show(o.w) + (o.v === undefined) + (o.w == null) } return s }
export const words = () => { let n = 0; for (let i = 0; i < N; i++) n += (f[i] | 0) + (f[i] >>> 0) + ~~f[i] + Math.trunc(f[i] === f[i] && f[i] < 1e9 ? f[i] : 0); return n }
export const numArr = () => { const a = [1.5, 2.5, 3.5]; for (let i = 0; i < N; i++) { a[i % 3] = f[i] * 1; a.push(f[i] - 0) } return a.map(show).join() + a.includes(NaN) + a.indexOf(a[1]) }
export const copied = () => { const g = new Float64Array(N); for (let i = 0; i < N; i++) g[i] = f[i]; const h = new Float32Array(N); h.set(f.subarray(0, N)); return Array.from(g).map(show).join() + Array.from(h).map(show).join() }
export const sliced = () => Array.from(f.slice(1, 6)).map(show).join() + [...f.subarray(14, 20)].map(show).join()
export const cond = () => { let s = ''; for (let i = 0; i < N; i++) { const v = i & 1 ? f[i] : 'k'; s += show(v) } return s }
export const sw = () => { let n = 0; for (let i = 0; i < N; i++) { switch (f[i]) { case undefined: n += 1; break; case null: n += 10; break; case 1.5: n += 100; break; default: n += 1000 } } return n }
export const outOf = () => { let s = ''; for (let i = N - 2; i < N + 60; i += 29) s += show(f[i]) + (f[i] === undefined ? 'U' : 'D'); return s }
`

// ---- a slot kept in locals: an object, an array and a call's several results nothing else holds, their
// slots read as more kinds than a number (a store there takes the NaN the slot's other readers know)
const slots = (tags) => `${tags}
const both = (i) => [f[i], i]
const named = (i) => ({ v: f[i], k: i })
export const typed = () => { let c = 0; for (let i = 0; i < N; i++) { const o = { v: f[i], k: i }; if (typeof o.v !== 'number') c += o.k + 1 } return c }
export const undef = () => { let c = 0; for (let i = 0; i < N; i++) { const o = { v: f[i], k: i }; if (o.v === undefined) c += o.k + 1 } return c }
export const nullish = () => { let c = 0; for (let i = 0; i < N; i++) { const o = { v: f[i], k: i }; if (o.v == null) c += o.k + 1 } return c }
export const text = () => { let s = ''; for (let i = 0; i < N; i++) { const o = { v: f[i], k: i }; s += o.v + ',' } return s }
export const written = () => { let c = 0; const o = { v: 0, k: 0 }; for (let i = 0; i < N; i++) { o.v = f[i]; if (typeof o.v !== 'number' || o.v == null) c += i + 1 } return c }
export const stepped = () => { let c = 0; for (let i = 0; i < N; i++) { const o = { v: 0, k: i }; o.v += f[i]; if (typeof o.v !== 'number' || o.v == null) c += o.k + 1 } return c }
const either = (n) => { let c = 0; for (let i = 0; i < N; i++) { const o = { v: n, k: i }; if (i & 1) o.v = f[i]; if (typeof o.v !== 'number') c += o.k + 1 } return c }
export const eithers = () => either(1) + ' ' + either('k') + ' ' + either()
export const cell = () => { let c = 0; for (let i = 0; i < N; i++) { const p = [f[i], i]; if (typeof p[0] !== 'number' || p[0] == null) c += p[1] + 1 } return c }
export const cellWritten = () => { let c = 0; const p = [0, 1]; for (let i = 0; i < N; i++) { p[0] = f[i]; if (typeof p[0] !== 'number' || p[0] == null) c += i + p[1] } return c }
export const results = () => { let c = 0; for (let i = 0; i < N; i++) { const p = both(i); if (typeof p[0] !== 'number' || p[0] == null) c += p[1] + 1 } return c }
export const taken = () => { let c = 0; for (let i = 0; i < N; i++) { const [v, k] = both(i); if (typeof v !== 'number' || v == null) c += k + 1 } return c }
export const record = () => { let c = 0; for (let i = 0; i < N; i++) { const o = named(i); if (typeof o.v !== 'number' || o.v == null) c += o.k + 1 } return c }
export const outside = () => { const o = { v: f[2], k: 1 }; return o.v }
export const outsideCell = () => { const p = [f[3], 1]; return typeof p[0] === 'number' ? p[0] : 'box' }
`

test(sampled('nan bits population: a NaN of any bits out of a float array is the one NaN, against Node'), () => modules('nan bits', [
  { name: "a Float64Array's NaNs of every payload, counted", src: every('Float64Array') + counted },
  { name: "a Float32Array's NaNs of every payload, counted", src: every('Float32Array') + counted },
  { name: "a Float64Array's NaN a tag, through the emitters", src: tags64 + emitted },
  { name: "a Float32Array's NaN a tag, through the emitters", src: tags32 + emitted },
  { name: "a Float64Array's NaN a tag, in slots kept in locals", src: slots(tags64) },
  { name: "a Float32Array's NaN a tag, in slots kept in locals", src: slots(tags32) },
], { configs: LEVELS }))
