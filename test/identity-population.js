// A population of identity: a literal that runs again is a new value each time. A record, an array,
// a typed array, a Map, a Date or a regex a function, a loop or a callback makes is told from the
// one made before it by `===`, `Object.is`, a Set's and a Map's keys, `indexOf` and `includes`,
// and by a store into one that the other does not show (ECMA-262 13.2.5 Object Initializer and
// 13.2.4 Array Initializer evaluate to a new object each evaluation; 7.2.15 IsStrictlyEqual of two
// objects is SameValueNonNumber: the same object). A compiler that places a literal once, as a
// static segment or a hoisted value, answers `true` and shows one store in both: before
// module/object.js held a record literal to where it runs once (flow-state.js runsOnce, as
// module/array.js and module/typedarray.js do; main 63811418e), 53 of these modules' 399 answers
// differed from Node's.
//
// Three modules: two records a function makes, through each test of identity; each kind of value
// a function makes; module code that runs again (a loop, a callback, a function called twice, a
// default), a store into one array read from the others. A function's own identity is not here:
// the README's "A function that captures nothing that varies is one value".
import test from 'tst'
import { levels } from './_matrix.js'
import { modules, sampled } from './_population.js'

const LEVELS = levels(0, 1, 2, true, 3, 'size', 'speed')

const records = `const mk = () => ({ a: 0, b: 1 })
const mkn = () => ({ p: { q: 1, r: 2 }, s: 3 })
const mks = () => ({ s: 'x', t: 'y' })
export const same = () => mk() === mk()
export const differ = () => mk() !== mk()
export const loose = () => mk() == mk()
export const isSame = () => Object.is(mk(), mk())
export const inSet = () => { const s = new Set(); s.add(mk()); s.add(mk()); s.add(mk()); return s.size }
export const inMap = () => { const m = new Map(); m.set(mk(), 1); m.set(mk(), 2); return m.size }
export const found = () => { const a = [mk(), mk()]; return a.indexOf(a[1]) + (a.includes(mk()) ? 10 : 0) }
export const nested = () => { const a = mkn(), b = mkn(); return (a === b ? 1 : 0) + (a.p === b.p ? 2 : 0) }
export const strs = () => mks() === mks()
export const inLoop = () => { const out = []; for (let i = 0; i < 3; i++) out.push({ a: 0, b: 1 }); return (out[0] === out[1] ? 1 : 0) + (out[1] === out[2] ? 2 : 0) }
export const viaMap = () => { const out = [1, 2, 3].map(() => ({ a: 0, b: 1 })); return out[0] === out[2] }
export const self = () => { const a = mk(); return a === a }
export const reads = () => { const a = mk(), b = mk(); return a.a + b.b + mkn().p.r + mkn().s }
const top = [0, 1, 2].map(() => ({ a: 0, b: 1 }))
export const topSame = () => top[0] === top[1]
const once = { a: 0, b: 1 }
export const onceSame = () => once === once
const lp = []
for (let i = 0; i < 3; i++) lp.push({ a: 0, b: 1 })
export const lpSame = () => (lp[0] === lp[1] ? 1 : 0) + (lp[1] === lp[2] ? 2 : 0)`

const kinds = `const mkr = () => /a+/
const mke = () => ({})
const mk1 = () => ({ a: 1 })
const mka = () => []
const mkt = () => new Float64Array(2)
const mkm = () => new Map()
const mkd = () => new Date(0)
const mkc = () => [1, 2]
const mkz = () => [{ a: 1, b: 2 }, { a: 1, b: 2 }]
const mkb = () => ({ a: 1n, b: 2n })
const mkq = () => ({ a: [1, 2], b: 'x' })
export const re = () => mkr() === mkr()
export const reSet = () => { const s = new Set(); for (let i = 0; i < 3; i++) s.add(mkr()); return s.size }
export const empty = () => mke() === mke()
export const one = () => mk1() === mk1()
export const arr = () => mka() === mka()
export const typed = () => mkt() === mkt()
export const map = () => mkm() === mkm()
export const date = () => mkd() === mkd()
export const consts = () => mkc() === mkc()
export const inner = () => { const z = mkz(); return (z[0] === z[1] ? 1 : 0) + (mkz()[0] === z[0] ? 2 : 0) }
export const big = () => mkb() === mkb()
export const mixed = () => { const a = mkq(), b = mkq(); return (a === b ? 1 : 0) + (a.a === b.a ? 2 : 0) }
export const loopSet = () => { const s = new Set(); for (let i = 0; i < 3; i++) s.add({ a: 0, b: 1 }); return s.size }
export const loopArr = () => { const s = new Set(); for (let i = 0; i < 3; i++) s.add([1, 2]); return s.size }
export const loopMix = () => { const s = new Set(); for (let i = 0; i < 3; i++) { s.add({ a: [1], b: 1 }); s.add('k' + (i & 1)) } return s.size }`

const again = `const rows = []
for (let i = 0; i < 3; i++) { const r = [0, 0, 0, 0]; r[0] = i; rows.push(r) }
export const loop = () => rows.map(r => r.join('')).join()
const made = Array.from({ length: 3 }, (_, i) => { const r = [1, 2, 3, 4]; r[1] = i; return r })
export const from = () => made.map(r => r.join('')).join()
const w2 = []; let q = 0
do { const z = [9, 9, 9, 9]; z[q] = 0; w2.push(z); q++ } while (q < 3)
export const doWhile = () => w2.map(r => r.join('')).join()
const ws = []
;[1, 2, 3].forEach(i => { const z = [5, 5, 5, 5]; z[0] = i; ws.push(z) })
export const each = () => ws.map(r => r.join('')).join()
const mkz = () => [7, 7, 7, 7]
const z1 = mkz(), z2 = mkz()
z1[0] = 1
export const fn = () => z1.join('') + z2.join('')
const fo = []
for (const i of [0, 1, 2]) { const r = [4, 4, 4, 4]; r[i] = 0; fo.push(r) }
export const forOf = () => fo.map(r => r.join('')).join()
const mp = [0, 1, 2].map(i => { const r = [3, 3, 3, 3]; r[i] = 1; return r })
export const mapped = () => mp.map(r => r.join('')).join()
const iife = []
for (let i = 0; i < 3; i++) iife.push((() => { const r = [6, 6, 6, 6]; r[3] = i; return r })())
export const inIife = () => iife.map(r => r.join('')).join()
const ty = []
for (let i = 0; i < 3; i++) { const t = new Float32Array([1, 2, 3, 4]); t[0] = i * 10; ty.push(t) }
export const typedLit = () => ty.map(r => r.join('')).join()
const tz = []
for (let i = 0; i < 3; i++) { const t = new Int32Array(4); t[i] = 1; tz.push(t) }
export const typedZero = () => tz.map(r => r.join('')).join()
const tw = []; let wi = 0
while (wi < 3) { const t = new Uint8Array(4); t[wi] = 9; tw.push(t); wi++ }
export const typedWhile = () => tw.map(r => r.join('')).join()
const p1 = [1, 2, 3, 4], p2 = [1, 2, 3, 4]
p1[0] = 9
export const twins = () => p1.join('') + p2.join('')
const nest = [0, 1].map(i => [0, 1].map(j => [i, j, 0, 0]))
nest[0][0][2] = 5
export const nested = () => nest.map(a => a.map(r => r.join('')).join()).join()
const red = [0, 1, 2].reduce((acc, i) => { const r = [8, 8, 8, 8]; r[i] = 0; acc.push(r); return acc }, [])
export const reduced = () => red.map(r => r.join('')).join()
const fl = [0, 1, 2].flatMap(i => { const r = [2, 2, 2, 2]; r[i] = 7; return [r] })
export const flat = () => fl.map(r => r.join('')).join()
const fil = [0, 1, 2].filter(i => { const r = [1, 1, 1, 1]; r[0] = i; return r[0] + r[1] > 1 })
export const filt = () => fil.join()
const lab = []
outer: for (let i = 0; i < 3; i++) { for (let j = 0; j < 2; j++) { const r = [0, 0, 0, 0]; r[j] = i + 1; lab.push(r); if (i === 1) continue outer } }
export const labelled = () => lab.map(r => r.join('')).join()
const sw = []
for (let i = 0; i < 3; i++) switch (i) { case 0: { const r = [1, 1, 1, 1]; r[0] = 5; sw.push(r); break } default: { const r = [1, 1, 1, 1]; r[i] = 6; sw.push(r) } }
export const switched = () => sw.map(r => r.join('')).join()
const tr = []
for (let i = 0; i < 3; i++) { try { const r = [4, 5, 6, 7]; r[i] = 0; tr.push(r); if (i === 1) throw new Error('x') } catch (e) { const r = [0, 0, 0, 0]; r[0] = i; tr.push(r) } }
export const tried = () => tr.map(r => r.join('')).join()
const objs = []
for (let i = 0; i < 3; i++) { const o = { a: [1, 2, 3, 4], b: 0 }; o.a[0] = i; o.b = i; objs.push(o) }
export const inObj = () => objs.map(o => o.a.join('') + o.b).join()
const strs = []
for (let i = 0; i < 3; i++) { const r = ['a', 'b', 'c', 'd']; r[i] = 'z'; strs.push(r) }
export const strings = () => strs.map(r => r.join('')).join()
const once = [1, 2, 3, 4]
once[0] = 2
export const single = () => once.join('')
let late = null
const init = () => { late = [5, 6, 7, 8]; return late }
const l1 = init(); l1[0] = 0
const l2 = init()
export const viaCall = () => l1.join('') + l2.join('')
const cond = []
for (let i = 0; i < 4; i++) cond.push(i & 1 ? [1, 2, 3, 4] : [5, 6, 7, 8])
cond[0][0] = 0; cond[1][0] = 0
export const ternaryLit = () => cond.map(r => r.join('')).join()
const spreadLit = []
for (let i = 0; i < 3; i++) spreadLit.push([...[1, 2, 3, 4]])
spreadLit[0][0] = 0
export const spread = () => spreadLit.map(r => r.join('')).join()
const defs = []
const dflt = (r = [1, 2, 3, 4]) => { r[0]++; return r }
defs.push(dflt(), dflt())
export const defaults = () => defs.map(r => r.join('')).join()`

test(sampled('identity population: a literal that runs again is a new value each time, against Node'), () => modules('identity', [
  { name: 'two records a function made, through each test of identity', src: records },
  { name: 'each kind of value a function makes', src: kinds },
  { name: 'a literal in module code that runs again', src: again },
], { configs: LEVELS }))
