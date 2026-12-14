// A binding read from an element that may be missing holds a Number beside its
// presence (summary/kind.js valBesidePresence, the one projection the reps and the
// flow overlay share): `===` against it compares the numbers and the undefined boxes
// inline (emit/comparisons.js), the runtime helper serving values of no known kind
// only. A typed binding whose every constructor agrees reads its length from its
// header, and a subarray sorted in place reads no length through the runtime. Every
// value is a differential against the host.
import test from 'tst'
import { is, ok } from 'tst/assert.js'
import { agree, jzWat, wat, funcWat, oracle, run } from './util.js'
import { belowOpt, levels } from './_matrix.js'

// The kernel is the module's only user code: the counts are over the module. The
// shapes hold once the optimizer ran; every leg runs the differentials.
const calls = (text, name) => (text.match(new RegExp(`\\(call \\$${name}[\\s)]`, 'g')) || []).length
const shapes = (src, check) => { if (!belowOpt(2)) check(wat(src)) }

const KERNEL = (walk) => `function g(tv, n, k) {
  let s = 0
  for (let seed = 0; seed < n; seed++) {
    const rep = tv[seed + k]
    if (tv[seed * 2] === rep) s++
    if (tv[seed + k] === rep) s += 10${walk}
  }
  return s
}
export function f(n, k) {
  const tv = new Int32Array(n)
  for (let i = 0; i < n; i++) tv[i] = (i * 7) % 5 - 1
  return g(tv, n + k, k)
}`

test('present-number: strict equality against a binding that may be missing', () => {
  const src = KERNEL('')
  shapes(src, w => is(calls(w, '__eq_strict'), 0, 'the compare is inline'))
  // k > 0 reads past the end: undefined === undefined holds, undefined === number does not
  const srcBuilt = jzWat(src)
  for (const [n, k] of [[0, 0], [1, 0], [8, 0], [8, 3], [3, 5]]) agree(srcBuilt, 'f', [n, k])
})

test('present-number: the same compare against an element a loop-carried index reads', () => {
  // In range only: a loop variable that goes undefined through a read past the
  // end differs from JS before this change (every level), and is not this test's.
  const src = KERNEL(`
    for (let other = tv[seed], steps = 0; other !== -1 && steps < 4; other = tv[other], steps++) if (tv[other + 1] === rep) s += 100`)
  shapes(src, w => is(calls(w, '__eq_strict'), 0, 'the compare is inline'))
  const srcBuilt = jzWat(src)
  for (const n of [0, 1, 8, 20]) agree(srcBuilt, 'f', [n, 0])
})

test('present-number: the length of a typed binding reassigned to the same constructor', () => {
  const src = `export function f(n) {
  let buf = new Float32Array(64)
  let s = 0
  for (let i = 0; i < n; i++) {
    if (buf.length < i) buf = new Float32Array(i)
    s += buf.length
  }
  return s
}`
  shapes(src, w => is(calls(w, '__length.value'), 0, 'the length reads from the header'))
  const srcBuilt = jzWat(src)
  for (const n of [0, 1, 64, 65, 200]) agree(srcBuilt, 'f', [n])
})

test('present-number: a subarray sorted in place reads its bounds from the header', () => {
  const src = `export function f(n, k) {
  const a = new Int32Array(n)
  for (let i = 0; i < n; i++) a[i] = (i * 7919) % 101 - 50
  a.subarray(0, k).sort()
  let s = 0
  for (let i = 0; i < n; i++) s = (s * 31 + a[i]) | 0
  return s
}`
  shapes(src, w => {
    // Generic ToNumber support for k includes array/string conversion helpers,
    // whose unrelated reads need runtime lengths. Inspect the typed operation.
    const f = funcWat(w, 'f$exp', 'f')
    ok(f.length > 0, 'inspect the function containing the typed sort')
    is(calls(f, '__len'), 0, 'the typed sort reads length from its header')
    is(calls(f, '__length.value'), 0, 'the typed sort has no runtime length dispatch')
  })
  for (const [n, k] of [[0, 0], [1, 1], [10, 0], [10, 4], [10, 10], [40, 30], [40, 60], [10, -1], [10, 2.5], [10, NaN],
    [10, Infinity], [10, -Infinity], [10, '4'], [10, [4]], [10, null], [10, undefined]]) agree(src, 'f', [n, k])
})

// A number that may be missing (an element of a typed binding that is a box)
// is truthy where it is a number other than zero, inline: a box is a NaN.
test('present-number: the truthiness of an element that may be missing', () => {
  const src = `export function f(n, k) {
  let flags = new Uint8Array(4)
  if (n > 4) flags = new Uint8Array(n)
  for (let i = 0; i < n; i++) flags[i] = (i * 7 + k) % 3
  let a = 0, b = 0, c = 0
  for (let i = 0; i < n + 2; i++) {
    if (flags[i]) a++
    if (!flags[i]) b++
    c += flags[i] ? 2 : 1
  }
  return a * 10000 + b * 100 + c
}`
  if (!belowOpt(2)) is(wat(src).includes('$__is_truthy'), false, 'no truthiness through the runtime')
  const srcBuilt = jzWat(src)
  for (const n of [0, 1, 3, 4, 5, 9, 16]) for (const k of [0, 1, 2]) agree(srcBuilt, 'f', [n, k])
})

// A Number's kind is of a value that is there. An array of Numbers has cells inside its length
// that hold none: a hole (a literal's elision, a count left unfilled), and undefined where a
// missing value was stored (a read past another array's end, put in a literal, pushed, assigned).
// A read there is undefined: "undefined" as a string, no NaN to Number.isNaN, undefined to `===`,
// `??` and typeof, a TypeError as a receiver (ECMA-262 10.1.8.1 OrdinaryGet, 7.1.17 ToString,
// 21.1.2.4 Number.isNaN: false for what is no Number, 13.3.2.1). The index inside the length was
// taken for a Number that is there (kind/val-type-of.js isPresentNumber, module/number.js
// Number.isNaN), and a closure's parameter for one wherever every call passed an element
// (emit/call.js numericArg): "NaN" for "undefined". The expected values are Node's.
const CELLS = `
  const g = [1.5, 0]
  const st = { k: 5, z: 0 }
  const mk = () => { const a = new Array(4); a[0] = 1.5; a[3] = 2.5; return a }
  const lit = () => [1.5, , 2.5, 3.5]
  const und = () => { const a = [g[st.k], 2.5, g[st.k], 3.5]; return a }
  const fix = () => { const a = [1.5, 2.5, 3.5, 4.5]; return a }
  export const strC = () => { const a = mk(); return String(a[1]) }
  export const strL = () => { const a = lit(); return String(a[1]) }
  export const strU = () => { const a = und(); return String(a[0]) }
  export const strF = () => { const a = fix(); return String(a[1]) }
  export const tplC = () => { const a = mk(); return \`\${a[1]}|\${a[0]}\` }
  export const tplU = () => { const a = und(); return \`\${a[0]}|\${a[1]}\` }
  export const catC = () => { const a = mk(); return '' + a[1] + a[3] }
  export const catU = () => { const a = und(); return '' + a[0] + a[1] }
  export const maskC = () => { const a = mk(); let s = ''; for (let i = 0; i < 8; i++) s += a[i & 3] + ','; return s }
  export const maskL = () => { const a = lit(); let s = ''; for (let i = 0; i < 8; i++) s += a[i & 3] + ','; return s }
  export const maskU = () => { const a = und(); let s = ''; for (let i = 0; i < 8; i++) s += a[i & 3] + ','; return s }
  export const maskF = () => { const a = fix(); let s = ''; for (let i = 0; i < 8; i++) s += a[i & 3] + ','; return s }
  export const loopC = () => { const a = mk(); let s = ''; for (let i = 0; i < a.length; i++) s += a[i] + ','; return s }
  export const loopU = () => { const a = und(); let s = ''; for (let i = 0; i < a.length; i++) s += a[i] + ','; return s }
  export const loop4C = () => { const a = mk(); let s = ''; for (let i = 0; i < 4; i++) s += a[i] + ','; return s }
  export const loop4U = () => { const a = und(); let s = ''; for (let i = 0; i < 4; i++) s += a[i] + ','; return s }
  export const eqC = () => { const a = mk(); let n = 0; for (let i = 0; i < 4; i++) if (a[i] === undefined) n++; return n }
  export const eqU = () => { const a = und(); let n = 0; for (let i = 0; i < 4; i++) if (a[i] === undefined) n++; return n }
  export const typC = () => { const a = mk(); let s = ''; for (let i = 0; i < 4; i++) s += typeof a[i]; return s }
  export const typU = () => { const a = und(); let s = ''; for (let i = 0; i < 4; i++) s += typeof a[i]; return s }
  export const nulC = () => { const a = mk(); let s = 0; for (let i = 0; i < 4; i++) s += a[i] ?? 100; return s }
  export const nulU = () => { const a = und(); let s = 0; for (let i = 0; i < 4; i++) s += a[i] ?? 100; return s }
  export const sumC = () => { const a = mk(); let s = 0; for (let i = 0; i < 4; i++) s += a[i]; return s }
  export const sumU = () => { const a = und(); let s = 0; for (let i = 0; i < 4; i++) s += a[i]; return s }
  export const fixC = () => { const a = mk(); try { return a[1].toFixed(1) } catch (e) { return 'threw' } }
  export const fixU = () => { const a = und(); try { return a[0].toFixed(1) } catch (e) { return 'threw' } }
  export const fixLoopU = () => { const a = und(); let s = ''; try { for (let i = 0; i < 4; i++) s += a[i].toFixed(1) } catch (e) { return 'threw ' + s } return s }
  export const jsonC = () => JSON.stringify(mk())
  export const jsonU = () => JSON.stringify(und())
  export const joinC = () => mk().join()
  export const joinU = () => und().join()
  export const keyC = () => { const a = mk(); const o = {}; for (let i = 0; i < 4; i++) o[a[i]] = i; return Object.keys(o).join() }
  export const keyU = () => { const a = und(); const o = {}; for (let i = 0; i < 4; i++) o[a[i]] = i; return Object.keys(o).join() }
  export const mapC = () => { const a = mk(); const m = new Map(); for (let i = 0; i < 4; i++) m.set(a[i], i); return m.size + ':' + m.has(undefined) + m.has(NaN) }
  export const mapU = () => { const a = und(); const m = new Map(); for (let i = 0; i < 4; i++) m.set(a[i], i); return m.size + ':' + m.has(undefined) + m.has(NaN) }
  export const idxC = () => { const a = mk(); const t = [7, 8]; let s = ''; for (let i = 0; i < 4; i++) s += t[a[i]] + ','; return s }
  export const isnC = () => { const a = mk(); let n = 0; for (let i = 0; i < 4; i++) if (Number.isNaN(a[i])) n++; return n }
  export const isnU = () => { const a = und(); let n = 0; for (let i = 0; i < 4; i++) if (Number.isNaN(a[i])) n++; return n }
  export const objisU = () => { const a = und(); let n = 0; for (let i = 0; i < 4; i++) if (Object.is(a[i], undefined)) n++; return n }
  export const copyU = () => { const a = und(); const b = []; for (let i = 0; i < 4; i++) b.push(a[i]); return b.join() + '|' + String(b[0]) }
  export const copyC = () => { const a = mk(); const b = []; for (let i = 0; i < 4; i++) b.push(a[i]); return b.join() + '|' + String(b[1]) }
  export const argU = () => { const a = und(); const f = (x) => x === undefined ? 'u' : 'n'; let s = ''; for (let i = 0; i < 4; i++) s += f(a[i]); return s }
  export const argC = () => { const a = mk(); const f = (x) => x === undefined ? 'u' : 'n'; let s = ''; for (let i = 0; i < 4; i++) s += f(a[i]); return s }
  export const fieldU = () => { const a = und(); const r = { v: 0 }; r.v = a[0]; return String(r.v) }
  export const fieldC = () => { const a = mk(); const r = { v: 0 }; r.v = a[1]; return String(r.v) }
  export const cmpU = () => { const a = und(); let s = ''; for (let i = 0; i < 4; i++) s += (a[i] == null) + ','; return s }
  export const cmpC = () => { const a = mk(); let s = ''; for (let i = 0; i < 4; i++) s += (a[i] == null) + ','; return s }`
const STORED = `
  const g = [1.5, 0]
  const gs = ['a', 'b']
  const go = [{ q: 1 }, { q: 2 }]
  const gb = [true, false]
  const st = { k: 5 }
  export const lit = () => { const a = [g[st.k], g[0]]; return String(a[0]) }
  export const litEq = () => { const a = [g[st.k], g[0]]; return a[0] === undefined }
  export const litLoop = () => { const a = [g[st.k], g[0]]; let s = ''; for (let i = 0; i < a.length; i++) s += a[i] + ','; return s }
  export const litSum = () => { const a = [g[st.k], g[0]]; let s = 0; for (let i = 0; i < a.length; i++) s += a[i]; return s }
  export const litCount = () => { const a = [g[st.k], g[0]]; let n = 0; for (let i = 0; i < a.length; i++) if (a[i] === undefined) n++; return n }
  export const litMap = () => [g[st.k], g[0]].map(x => x === undefined ? 'u' : 'n').join('')
  export const litForEach = () => { let n = 0; [g[st.k], g[0]].forEach(() => { n++ }); return n }
  export const litStr = () => { const a = [gs[st.k], gs[0]]; let s = ''; for (let i = 0; i < a.length; i++) s += a[i]; return s }
  export const litStrLen = () => { const a = [gs[st.k], gs[0]]; let s = 0; try { for (let i = 0; i < a.length; i++) s += a[i].length } catch (e) { return 'threw' } return s }
  export const litObj = () => { const a = [go[st.k], go[0]]; let s = 0; try { for (let i = 0; i < a.length; i++) s += a[i].q } catch (e) { return 'threw' } return s }
  export const litObjStore = () => { const a = [go[st.k], go[0]]; try { for (let i = 0; i < a.length; i++) a[i].q = 5 } catch (e) { return 'threw' } return 1 }
  export const litBool = () => { const a = [gb[st.k], gb[0]]; let s = ''; for (let i = 0; i < a.length; i++) s += a[i]; return s }
  export const push = () => { const a = []; a.push(g[st.k]); a.push(g[0]); let s = ''; for (let i = 0; i < a.length; i++) s += a[i] + ','; return s }
  export const pushObj = () => { const a = []; a.push(go[st.k]); a.push(go[0]); let s = 0; try { for (let i = 0; i < a.length; i++) s += a[i].q } catch (e) { return 'threw' } return s }
  export const store = () => { const a = [1, 2]; a[0] = g[st.k]; let s = ''; for (let i = 0; i < a.length; i++) s += a[i] + ','; return s }
  export const storeObj = () => { const a = [{ q: 1 }, { q: 2 }]; a[0] = go[st.k]; let s = 0; try { for (let i = 0; i < a.length; i++) s += a[i].q } catch (e) { return 'threw' } return s }
  export const field = () => { const r = { v: 1 }; r.v = g[st.k]; return String(r.v) }
  export const fieldInit = () => { const r = { v: g[st.k] }; return String(r.v) + (r.v === undefined) }
  export const fieldObj = () => { const r = { v: go[st.k] }; try { return r.v.q } catch (e) { return 'threw' } }
  export const local = () => { const v = g[st.k]; return String(v) + (v === undefined) }
  export const localObj = () => { const v = go[st.k]; try { return v.q } catch (e) { return 'threw' } }
  export const ret = () => { const f = () => g[st.k]; const v = f(); return String(v) }
  export const retObj = () => { const f = () => go[st.k]; try { return f().q } catch (e) { return 'threw' } }
  export const arg = () => { const f = (x) => String(x) + (x === undefined); return f(g[st.k]) }
  export const argObj = () => { const f = (x) => x.q; try { return f(go[st.k]) } catch (e) { return 'threw' } }
  export const mapV = () => { const m = new Map(); m.set(1, go[st.k]); try { return m.get(1).q } catch (e) { return 'threw' } }
  export const nested = () => { const a = [[g[st.k], 1], [2, 3]]; return String(a[0][0]) }
  export const spread = () => { const a = [...[g[st.k], g[0]]]; return String(a[0]) }
  export const tuple = () => { const f = () => [g[st.k], g[0]]; const [x, y] = f(); return String(x) + y }
  export const tupleObj = () => { const f = () => [go[st.k], go[0]]; const [x, y] = f(); try { return x.q + y.q } catch (e) { return 'threw' } }
  export const typedStore = () => { const a = [new Float64Array(1), new Float64Array(1)]; const b = [a[st.k], a[0]]; try { let s = 0; for (let i = 0; i < b.length; i++) s += b[i].length; return s } catch (e) { return 'threw' } }`
const ARGS = `
  const g = [1.5, 0]
  const st = { k: 5, z: 0 }
  const top = (x) => String(x) + (x === undefined)
  function decl(x) { return String(x) + (x === undefined) }
  const two = (x, y) => String(x) + String(y)
  const tpl = (x) => \`\${x}\`
  const cat = (x) => '' + x
  const fix = (x) => { try { return x.toFixed(1) } catch (e) { return 'threw' } }
  const add = (x) => x + 1
  const isn = (x) => Number.isNaN(x)
  const nul = (x) => x ?? 'none'
  const def = (x = 7) => x
  const typ = (x) => typeof x
  const js = (x) => JSON.stringify(x)
  export const a1 = () => { const f = (x) => String(x) + (x === undefined); return f(g[st.k]) }
  export const a2 = () => top(g[st.k])
  export const a3 = () => decl(g[st.k])
  export const a4 = () => { const v = g[st.k]; return top(v) }
  export const a5 = () => two(g[st.k], g[0])
  export const a6 = () => tpl(g[st.k])
  export const a7 = () => cat(g[st.k])
  export const a8 = () => fix(g[st.k])
  export const a9 = () => String(add(g[st.k]))
  export const a10 = () => isn(g[st.k])
  export const a11 = () => nul(g[st.k])
  export const a12 = () => def(g[st.k])
  export const a13 = () => typ(g[st.k])
  export const a14 = () => String(js(g[st.k]))
  export const a15 = () => { let s = ''; for (let i = 0; i < 4; i++) s += top(g[i]); return s }
  export const a16 = () => { const o = { m(x) { return String(x) } }; return o.m(g[st.k]) }
  export const a17 = () => [0].map(() => g[st.k]).map(x => String(x)).join()
  export const a18 = () => { const r = (x) => x; return String(r(g[st.k])) }`

test('present number: a cell inside the length that holds no Number reads undefined', () => {
  for (const [label, src] of [['cells', CELLS], ['stored', STORED], ['arguments', ARGS]]) {
    const host = oracle(src)
    for (const optimize of levels(0, 1, 2, true, 3, 'size', 'speed')) {
      const wasm = run(src, { optimize })
      for (const name of Object.keys(host)) is(wasm[name](), host[name](), `${label}: ${name}() at ${JSON.stringify(optimize)}`)
    }
  }
})
