// A counted loop indexing arrays by its counter under another bound (a
// constant, a count, another array's length) runs in bounds up to the shortest
// length and as written past it (plan/loops.js splitArrayScanLoops); a loop
// from a constant start under the array's own length is in bounds outright
// (type/canonical-bounds.js scanBoundedArrIdx). Both answer what the host
// answers wherever the split must keep the loop as written: growth past the
// end, holes, a fractional, NaN or negative bound, a start past the length, a
// string element's concatenation, a `continue` and a `return` in the body, a
// copy a later pass makes of the main loop.
import test from 'tst'
import { is, ok } from 'tst/assert.js'
import { belowOpt, levels, ownedLevels } from './_matrix.js'
import { funcWat, isSum, oracle, run, wat } from './util.js'

const src = `
const N = 2
const build = (n) => { const a = []; for (let i = 0; i < n; i++) a.push(i); return a }
// every slot of an array as one number: a hole, NaN and a string each marked apart
const digest = (a) => {
  let h = a.length
  for (let i = 0; i < a.length; i++) {
    const v = a[i]
    h = (h * 31 + (v === undefined ? 7 : typeof v === 'string' ? v.length * 1000 : v !== v ? 13 : v)) | 0
  }
  return h
}
const bumpTo6 = (a) => { for (let i = 0; i < 6; i++) a[i] = a[i] + 1; return a }
const bumpTo = (a, n) => { for (let i = 0; i < n; i++) a[i] = a[i] + 1; return a }
const doubleInto = (a, b) => { for (let i = 0; i < a.length; i++) b[i] = a[i] * 2; return b }
const fillFrom5 = (a) => { for (let i = 5; i < 8; i++) a[i] = a[i] === undefined ? i : a[i] + 10; return a }
const skip2 = (a) => { for (let i = 0; i < 5; i++) { if (i === 2) continue; a[i] = a[i] * 3 } return a }
const stopAt = (a, v) => { for (let i = 0; i < 6; i++) { if (a[i] > v) return i; a[i] = -a[i] } return -1 }
const fromN = (a) => { for (let i = N + 1; i < a.length; i++) a[i] = a[i] + 1; return a }
export const fixed = (len) => digest(bumpTo6(build(len)))
export const counted = (len, n) => digest(bumpTo(build(len), n))
export const pair = (la, lb) => digest(doubleInto(build(la), build(lb)))
export const offset = (len) => digest(fillFrom5(build(len)))
export const mixed = (len) => { const a = build(len); a[1] = 'ab'; return digest(bumpTo6(a)) }
export const holes = (len) => { const a = build(len); a[len + 2] = 7; return digest(bumpTo(a, len + 4)) }
export const skip = (len) => digest(skip2(build(len)))
export const stop = (len, v) => { const a = build(len); return stopAt(a, v) * 100000 + digest(a) }
export const from = (len) => digest(fromN(build(len)))
// (a later pass copies the main loop, here on a receiver that may be missing: the tail reads the bound both see)
const filter = (data, params) => {
  const n = params.coefs.length
  if (!params.state) { params.state = new Array(n); for (let i = 0; i < n; i++) params.state[i] = [0, 0] }
  const state = params.state, c = params.coefs
  for (let i = 0; i < data.length; i++) {
    let x = data[i]
    for (let j = 0; j < n; j++) { const s = state[j], y = c[j] * x + s[0]; s[0] = c[j] * 0.5 * x - 0.25 * y + s[1]; s[1] = 0.125 * x - 0.0625 * y; x = y }
    data[i] = x
  }
  return data
}
export const filtered = (len, k) => {
  const d = []
  for (let i = 0; i < len; i++) d.push(((i * 37) % 11 - 5) * k)
  const p = { coefs: [0.9, 0.8, 0.7] }
  filter(d, p); filter(d, p)
  let h = 0
  for (let i = 0; i < len; i++) h += d[i] * (i + 1)
  return h
}`

const calls = [
  ...[0, 3, 6, 9].map(len => ['fixed', len]),
  ...[[0, 0], [5, 2.5], [5, 4], [3, 7], [4, NaN], [4, -3], [4, -2.5], [6, 6]].map(a => ['counted', ...a]),
  ...[[3, 0], [3, 2], [3, 5], [0, 4]].map(a => ['pair', ...a]),
  ...[0, 3, 5, 6, 10].map(len => ['offset', len]),
  ...[2, 4, 8].map(len => ['mixed', len]),
  ...[0, 2, 5].map(len => ['holes', len]),
  ...[0, 3, 7].map(len => ['skip', len]),
  ...[[0, 1], [4, 1], [4, 9], [8, 6]].map(a => ['stop', ...a]),
  ...[0, 2, 3, 6].map(len => ['from', len]),
  ...[[0, 1], [5, 0.3], [40, 0.07]].map(a => ['filtered', ...a]),
]

test('array scan: split and constant-start loops answer what the host answers', () => {
  const host = oracle(src)
  for (const optimize of levels(0, 2, 3, 'size')) {
    const jz = run(src, { optimize })
    for (const [name, ...args] of calls) isSum(jz[name](...args), host[name](...args), optimize, `${name}(${args.join(', ')}) at ${optimize}`)
  }
})

// The innermost loops of a function's text.
const innerLoops = (text) => {
  const out = []
  for (let at = text.indexOf('(loop '); at >= 0; at = text.indexOf('(loop ', at + 1)) {
    let depth = 0, end = at
    for (; end < text.length; end++) { if (text[end] === '(') depth++; else if (text[end] === ')' && --depth === 0) break }
    const body = text.slice(at + 6, end)
    if (!body.includes('(loop ')) out.push(body)
  }
  return out
}
const shape = { sourceInline: false, watr: false }   // (each kernel a function of its own)

test('array scan: the tail counter and the store temporaries keep names of their own at every level', () => {
  // (inlined into its caller at level 3, the tail's counter met the array store's f64 temporary of one name)
  const host = oracle(src)
  for (const level of ownedLevels(3, 'speed')) {
    const exports = run(src, { optimize: level })
    for (const [name, ...args] of calls.filter(([n]) => n === 'pair' || n === 'skip' || n === 'mixed')) is(exports[name](...args), host[name](...args), `${name}(${args}) at ${level}`)
  }
})

test('array scan: under a bound other than the length, the main loop stores in place', () => {
  if (belowOpt(2)) return
  for (const level of ownedLevels(2, 'speed')) {
    const text = wat(src, { optimize: { level, ...shape } })
    for (const name of ['bumpTo6', 'bumpTo', 'doubleInto']) {
      const loops = innerLoops(funcWat(text, name))
      ok(loops.some(l => /f64\.store/.test(l) && !/\$__arr_set_idx_ptr/.test(l)), `${name} at ${level}: a loop stores without the growth call`)
      ok(loops.some(l => /\$__arr_set_idx_ptr/.test(l)), `${name} at ${level}: the steps past the end keep it`)
    }
  }
})

// The tail's counter starts where the main loop's stopped, at the min of the
// bound and the length, in a word: an index (the summary's hull of the bound,
// the word's integrality), so neither its store nor a read of the array
// elsewhere (`a[a.length - 1]`) takes the named-property path. The second
// kernel is the mixed array of a downgraded scan, its loop inside another,
// whose tail counter only the word makes whole.
const kernels = [
  [`const build = (n) => { const a = []; for (let i = 0; i < n; i++) a.push(i); return a }
  const bump = (a) => { for (let i = 0; i < 6; i++) a[i] = a[i] + 1; return a[0] + a[a.length - 1] }
  export const go = (n) => bump(build(n)) + bump(build(n + 1))`, [0, 1, 5, 6, 9]],
  [`const N = 50
  const build = (n) => { const a = []; for (let i = 0; i < n; i++) a.push(i); a[N] = { value: 7 }; a[N + 1] = 'tail'; return a }
  const bump = (a) => {
    let sum = 0
    for (let r = 0; r < 3; r++) {
      for (let i = 0; i < N; i++) a[i] = a[i] + 1
      sum = sum + a[0] + a[a.length - 1] + a[N].value
      if (a[N + 1] !== '') sum = sum + 3
    }
    return sum
  }
  export const go = (n) => bump(build(n))`, [0, 10, 50, 60]],
]

test('array scan: the tail counter is an index', () => {
  for (const [kernel, inputs] of kernels) {
    const host = oracle(kernel)
    for (const optimize of levels(0, 2, 3, 'size')) {
      const jz = run(kernel, { optimize })
      for (const n of inputs) is(jz.go(n), host.go(n), `go(${n}) at ${optimize}`)
    }
  }
  if (belowOpt(2)) return
  for (const level of ownedLevels(2, 'speed')) {
    const [plain, mixed] = kernels.map(([kernel]) => wat(kernel, { optimize: { level, ...shape } }))
    ok(!/\$__dyn_set\b/.test(plain) && !/\$__dyn_set\b/.test(mixed), `at ${level}: the tail stores at an index`)
    ok(!/\$__arr_prop\b/.test(plain), `at ${level}: the array holds no named numeric property`)
  }
})

// A bound a constant declared before the loop holds below the lengths (`const n
// = a.length`, a `Math.min` of several) proves the loop in bounds as a bound of
// `a.length` itself does, while nothing between shrinks an array: a `pop`
// between keeps the loop as written.
const declared = `const build = (n) => { const a = []; for (let i = 0; i < n; i++) a.push(i); return a }
  const digest = (a) => { let h = a.length; for (let i = 0; i < a.length; i++) h = (h * 31 + (a[i] === undefined ? 7 : a[i] !== a[i] ? 13 : a[i])) | 0; return h }
  const bumpN = (a) => { const n = a.length; for (let i = 0; i < n; i++) a[i] = a[i] + 1; return a }
  const sum2 = (a, b) => { const n = Math.min(a.length, b.length); for (let i = 0; i < n; i++) a[i] = a[i] + b[i]; return a }
  const shrunk = (a) => { const n = a.length; a.pop(); for (let i = 0; i < n; i++) a[i] = a[i] + 1; return a }
  export const one = (len) => digest(bumpN(build(len))) + digest(bumpN(build(len + 1)))
  export const two = (la, lb) => digest(sum2(build(la), build(lb))) + digest(sum2(build(lb), build(la)))
  export const three = (len) => digest(shrunk(build(len))) + digest(shrunk(build(len + 1)))`

test('array scan: a bound declared before the loop', () => {
  const host = oracle(declared)
  for (const optimize of levels(0, 2, 3, 'size')) {
    const jz = run(declared, { optimize })
    for (const len of [0, 1, 4]) {
      is(jz.one(len), host.one(len), `one(${len}) at ${optimize}`)
      is(jz.three(len), host.three(len), `three(${len}) at ${optimize}`)
      for (const lb of [0, 2, 6]) is(jz.two(len, lb), host.two(len, lb), `two(${len}, ${lb}) at ${optimize}`)
    }
  }
  if (belowOpt(2)) return
  for (const level of ownedLevels(2, 'speed')) {
    const text = wat(declared, { optimize: { level, ...shape } })
    ok(!/\$__arr_set_idx_ptr/.test(funcWat(text, 'bumpN')), `bumpN at ${level}: in bounds, nothing grows`)
    ok(/\$__arr_set_idx_ptr/.test(funcWat(text, 'shrunk')), `shrunk at ${level}: a pop between keeps the growth call`)
  }
})

test('array scan: a constant start under the length is in bounds', () => {
  if (belowOpt(2)) return
  for (const level of ownedLevels(2, 'speed')) {
    const body = funcWat(wat(src, { optimize: { level, ...shape } }), 'fromN')
    ok(/f64\.store/.test(body) && !/\$__arr_set_idx_ptr/.test(body), `fromN at ${level}: stores in place, nothing grows`)
  }
})

// A store a canonical loop holds inside the length writes a cell the array
// has: the frame census counts no growth (analyze/frame-effects.js), so no
// mark of the heap's top stands around it.
const bounded = `const build = (n) => { const a = []; for (let i = 0; i < n; i++) a.push(i); return a }
  const bump = (a) => { for (let i = 0; i < a.length; i++) a[i] = a[i] + 1; return a[0] }
  export const go = (n) => bump(build(n)) + bump(build(n + 1))`

test('array scan: a store inside the length grows nothing', () => {
  const host = oracle(bounded)
  for (const optimize of levels(0, 2, 3, 'size')) {
    const jz = run(bounded, { optimize })
    for (const n of [0, 1, 7]) is(jz.go(n), host.go(n), `go(${n}) at ${optimize}`)
  }
  if (belowOpt(2)) return
  for (const level of ownedLevels(2, 'speed')) {
    const body = funcWat(wat(bounded, { optimize: { level, ...shape } }), 'bump')
    ok(!/global\.get \$__heap(?![\w.])/.test(body), `at ${level}: no mark of the heap's top around the store`)
  }
})

// The size tier stores in place inside the length as the speed tiers do, with
// no growth call beside the store (emit-assign.js storeArrayPayload).
test('array scan: the size tier stores in place inside the length', () => {
  const body = funcWat(wat(bounded, { optimize: { level: 'size', ...shape } }), 'bump')
  ok(/f64\.store/.test(body) && !/\$__arr_set_idx_ptr/.test(body), 'the size tier stores in place, no growth call')
})

test('array scan: a loop the split would leave a bounds test in keeps one copy of its body', () => {
  // (`v[a[k]]` stays tested in either copy: the proof frees no iteration, and the copy costs at each entry)
  const left = `const f = (a, v, n) => { let s = 0; for (let k = 0; k < n; k++) s += v[a[k]] + a[k]; return s }
    export let go = (n) => { const a = [], v = []; for (let i = 0; i < n; i++) { a.push(n - 1 - i); v.push(i * 2) } return f(a, v, n) + f(a, v, n >> 1) }`
  const free = left.replace('s += v[a[k]] + a[k]', 's += v[k] + a[k]')
  const split = (src) => /\$\S*asm\d+/.test(funcWat(wat(src, { optimize: { level: 'speed', ...shape } }), 'f') ?? '')   // (the bound it plants)
  for (const src of [left, free]) { const want = oracle(src).go, got = run(src, { optimize: 'speed' }).go; for (const n of [0, 1, 7, 40]) is(got(n), want(n), `n=${n}`) }
  if (belowOpt(2)) return
  ok(split(free), 'a body the proof frees of its tests is split')
  ok(!split(left), 'a body it leaves a test in is not')
})


// Past its growth budget (src/growth.js SOURCE_FULL, 3000 source nodes) a
// function still splits its kernel loops, as it versions them: a function the
// inliner grew holds the loops its callees ran (fabrik's save of each bone,
// spliced into `run`), whose stores past the end of the array would otherwise
// test its forward word and length and keep the growth call every pass.
test('array scan: a kernel loop splits in a function past the growth budget', () => {
  const pad = Array.from({ length: 500 }, (_, k) => `pad[${k}] = n * ${k % 7} + ${k}`).join('\n  ')
  const big = `const sol = []
const pts = []
for (let i = 0; i < 4; i++) pts.push({ x: i, y: i * 2 })
const pad = new Float64Array(500)
export let go = (n) => {
  ${pad}
  const s = pad[0] + pad[499]
  for (let i = 0; i < pts.length; i++) { const p = pts[i], o = i * 2; sol[o] = p.x + n; sol[o + 1] = p.y }
  return s + sol[1] + sol[7] + sol.length
}`
  const host = oracle(big)
  for (const optimize of levels(0, 2, 3, 'size')) {
    const jz = run(big, { optimize })
    for (const n of [0, 1, 5]) is(jz.go(n), host.go(n), `go(${n}) at ${optimize}`)
  }
  if (belowOpt(2)) return
  for (const level of [2, 'speed']) {
    const loops = innerLoops(funcWat(wat(big, { optimize: { level, ...shape } }), 'go'))
    ok(loops.some(l => /f64\.store/.test(l) && !/\$__arr_set_idx_ptr/.test(l) && !/\$__ptr_offset_fwd/.test(l)), `at ${level}: a loop stores without the growth call or the forward test`)
  }
})

// An array a module `let` holds is missing until the init call that sets it
// runs: the split runs where each receiver holds an array, its loop reading
// them as present, and the loop as written where one does not, which throws
// where it reads it, past what the steps before that read did.
const late = `const N = 40
let a, c
const out = []
export let fill = (n) => { a = []; c = []; for (let i = 0; i < n; i++) { a.push(i * 0.5); c.push(0) } return 0 }
export let drop = () => { a = undefined; return 0 }
export let prefix = () => { let s = 0; for (let i = 0; i < N; i++) { s += a[i]; c[i] = s } return s + c.length * 1000 }
export let first = () => { let s = 0; for (let i = 0; i < N; i++) { out[i] = i; s += a[i]; c[i] = s } return s }
export let seen = () => out.length
export let copy = () => { for (let i = 0; i < a.length; i++) c[i] = a[i] * 2; return c.length * 1000 + c[a.length - 1] }`
const lateCalls = [['prefix'], ['first'], ['seen'], ['copy'], ['fill', 3], ['prefix'], ['first'], ['seen'], ['copy'], ['fill', 50], ['prefix'], ['copy'],
  ['drop'], ['prefix'], ['first'], ['seen'], ['copy']]

test('array scan: a receiver an init call sets splits where it holds an array', () => {
  const answer = (m, [name, ...args]) => { try { return m[name](...args) } catch { return 'throws' } }
  for (const optimize of levels(0, 2, 3, 'size')) {
    const host = oracle(late), jz = run(late, { optimize })
    for (const call of lateCalls) is(answer(jz, call), answer(host, call), `${call.join(' ')} at ${optimize}`)
  }
  if (belowOpt(2)) return
  for (const level of [2, 'speed']) {
    const loops = innerLoops(funcWat(wat(late, { optimize: { level, ...shape } }), 'prefix'))
    ok(loops.some(l => /f64\.store/.test(l) && !/\$__(arr_set_idx_ptr|ptr_offset_fwd|throw_property_nullish)/.test(l) && !/__durable_arr_seen/.test(l)),
      `at ${level}: a loop stores in place, with no growth call, forward test, missing-receiver test or snapshot test`)
  }
})

// A descending counted loop gives its counter the integers it takes, from its bound up
// to where it starts (summary/index.js descendingCounter): a store by it inside a length
// the array keeps grows nothing and tests no forwarding, as an ascending loop's does. It
// was an open array's store: `for (let i = 7; i >= 0; i--) a[i] = x` kept the growth arm.
const A8 = `const a = [0, 0, 0, 0, 0, 0, 0, 0]\n`
const downKept = A8 + `const put = (i, x) => { a[i] = x }
  export const dec = (x) => { for (let i = 7; i >= 0; i--) a[i] = i + x; return a[3] + a[0] * 10 }
  export const step = (x) => { for (let i = 7; i > 0; i -= 2) a[i] = i * x; return a[7] + a[1] + a[0] }
  export const viaParam = (x) => { for (let i = 7; i >= 0; i -= 1) put(i, x + i); return a[5] + a[2] }
  export const frac = (x) => { let n = 0; for (let i = 7; i >= 0.5; i--) { a[i] = x; n++ } return n + a[1] }`
const downOpen = {
  'starts past the end': A8 + `export const f = (x) => { for (let i = 8; i >= 0; i--) a[i] = x; return a.length + a[8] }`,
  'runs below zero': A8 + `export const f = (x) => { let s = 0; for (let i = 3; i >= -2; i--) { a[i] = x; s += a[i] === x ? 1 : 0 } return s * 100 + a.length }`,
  'the body moves the counter': A8 + `export const f = (x) => { let n = 0; for (let i = 7; i >= 0; i--) { a[i] = x; n++; if (x > 2) i -= 1 } return n * 100 + a[4] + a[5] }`,
  // (counted, the array would keep its first length: a read past it would miss, a loop to it stop short)
  'the body moves it up past the end': A8 + `export const f = (x) => { let n = 0; for (let i = 7; i >= 0; i--) { if (n++ === 0) i += 4; a[i] = x } let s = 0; for (let k = 0; k < 12; k++) s += a[k] === x ? 1 : 0; return a.length * 1000 + s * 10 + (a[10] === x ? 1 : 0) }`,
  'a start an outer counter puts past the end': A8 + `export const f = (x) => { for (let j = 0; j < 6; j++) for (let i = j + 4; i >= 0; i--) a[i] = x + j; let s = 0; for (let k = 0; k < 10; k++) s += a[k] === undefined ? 0 : 1; return a.length * 1000 + s * 10 + (a[9] === x + 5 ? 1 : 0) }`,
  'a bound some call puts below zero': A8 + `const fill = (k, x) => { for (let i = 7; i >= k; i--) a[i] = x }
    export const f = (x) => { fill(3, x); fill(-2, x + 1); return a.length * 1000 + a[4] * 10 + a[0] + (a[-1] === x + 1 ? 500 : 0) }`,
  'a start some call puts past the end': A8 + `const fill = (k, x) => { for (let i = k; i >= 0; i--) a[i] = x }
    export const f = (x) => { fill(3, x); fill(9, x + 1); return a.length * 1000 + a[9] * 10 + a[0] }`,
  'a counter stepping up under a test from below': A8 + `export const f = (x) => { for (let i = 5; i >= 0; i++) { a[i] = x; if (i > 9) break } let s = 0; for (let k = 0; k < 11; k++) s += a[k] === x ? 1 : 0; return a.length * 100 + s }`,
  'an index one below the counter': A8 + `export const f = (x) => { for (let i = 7; i >= 0; i--) a[i - 1] = x; return a.length * 1000 + a[6] * 10 + (a[-1] === x ? 5 : 0) }`,
  'a bound that is no number': A8 + `export const f = (x) => { let n = 0; for (let i = 7; i >= undefined; i--) { a[i] = x; n++ } return n + a[7] }`,
}

test('array scan: a descending counter stays inside the length', () => {
  // (each program's calls run once on the host, in the order jz runs them on a fresh instance: the array keeps what a call left)
  const calls = (m) => ['dec', 'step', 'viaParam', 'frac'].flatMap(name => [3, -1.5].map(x => m[name](x)))
  const want = calls(oracle(downKept)), grows = /\$__arr_set|\$__ptr_offset_fwd/
  for (const optimize of levels(0, 2, 3, 'size')) is(calls(run(downKept, { optimize })), want, `the kept loops at ${optimize}`)
  for (const [name, one] of Object.entries(downOpen)) {
    const host = oracle(one).f, answer = [host(3), host(1)]
    for (const optimize of levels(0, 2, 3, 'size')) { const got = run(one, { optimize }).f; is([got(3), got(1)], answer, `${name} at ${optimize}`) }
  }
  if (belowOpt(2)) return
  for (const level of ownedLevels(2, 'speed')) {
    const text = wat(downKept, { optimize: { level, ...shape } })
    for (const name of ['dec', 'step', 'put', 'frac']) ok(!grows.test(funcWat(text, name)), `${name} at ${level}: stores in place, nothing grows`)
    ok(grows.test(funcWat(wat(downOpen['starts past the end'], { optimize: { level, ...shape } }), 'f')), `a start past the end keeps the growth at ${level}`)
  }
})

// A loop over an array of fixed length stores at the array's base read into a local of its
// own (emit-assign.js storeFixedElement), and the vectorizer took that local for lane data: a
// strip then stored through the local's scalar, which only the loop as written sets (through
// zero, or an earlier call's base). The descending counter's span made such stores of every
// descending fill (optimize/vectorize/superword.js reads an address through its locals' definitions). Each form
// answers what Node answers from every start, counting down and up.
test('array scan: a counted loop over an array of fixed length stores where the array is, either way', () => {
  const zeros = Array.from({ length: 64 }, () => 0).join(', ')
  const forms = (head) => `const v = [${zeros}], w = [${zeros}]
    const sum = (a) => { let s = 0; for (let i = 0; i < a.length; i++) s = (s * 31 + a[i]) | 0; return s }
    const fillConst = (k) => { ${head('k & 63', 0)} v[i] = 4 }
    const fillParam = (k, x) => { ${head('k & 63', 0)} v[i] = x }
    const fillExpr = (k, x) => { ${head('k & 63', 0)} v[i] = x * 2 + i }
    const bump = (k, x) => { ${head('k & 63', 0)} v[i] = v[i] + x }
    const copy = (k) => { ${head('k & 63', 0)} w[i] = v[i] }
    const scale = (k, x) => { ${head('k & 63', 0)} w[i] = v[i] * x + 1 }
    const total = (k) => { let s = 0; ${head('k & 63', 0)} s += v[i]; return s }
    const above = (k, x) => { ${head('k & 63', 1)} v[i] = x }
    export const run = (k) => { let h = 0
      fillConst(k); h = (h * 7 + sum(v)) | 0
      fillParam(k + 3, 9); h = (h * 7 + sum(v)) | 0
      fillExpr(k + 5, 3); h = (h * 7 + sum(v)) | 0
      bump(k + 9, 2); h = (h * 7 + sum(v)) | 0
      copy(k + 11); h = (h * 7 + sum(w)) | 0
      scale(k + 13, 3); h = (h * 7 + sum(w)) | 0
      h = (h * 7 + total(k + 17)) | 0
      above(k + 23, 8); h = (h * 7 + sum(v)) | 0
      return h }`
  const down = forms((start, low) => `for (let i = ${start}; i >= ${low}; i--)`), up = forms((start, low) => `for (let i = ${low}; i <= (${start}); i++)`)
  for (const [name, src] of [['down', down], ['up', up]]) {
    const want = [0, 1, 2, 30, 62, 63].map(oracle(src).run)
    for (const optimize of levels(0, 1, 2, 3, 'size', 'speed')) is([0, 1, 2, 30, 62, 63].map(run(src, { optimize }).run), want, `counting ${name} at ${optimize}`)
  }
})

// A descent from below an array's length to zero or above (`for (let i = a.length - 1;
// i >= 0; i--)`) keeps its counter inside the length, as `i < a.length` does upward:
// the counter starts below the length and only falls, while the body shrinks no
// receiver (type/canonical-bounds.js scanBoundedArrIdx). An index above the counter is
// inside too, short of the start's distance from the length.
const BUILD = `const build = (n) => { const a = []; for (let i = 0; i < n; i++) a.push(i); return a }\n`
const sum = `const sum = (a) => { let s = a.length; for (let i = 0; i < a.length; i++) s = s * 31 + (a[i] === undefined ? 7 : a[i]) | 0; return s }\n`
const descentKept = BUILD + sum + `const rev = (a, x) => { for (let i = a.length - 1; i >= 0; i--) a[i] = a[i] + x; return a }
  const suffix = (a) => { for (let i = a.length - 2; i >= 0; i--) a[i] = a[i] + a[i + 1]; return a }
  const above = (a, x) => { for (let i = a.length - 1; i > -1; i--) a[i] = x - i; return a }
  export const go = (n) => sum(rev(build(n), 2)) + sum(suffix(build(n + 1))) * 3 + sum(above(build(n), 9)) * 5`
const descentOpen = {
  'a start at the length': `const f = (a, x) => { for (let i = a.length; i >= 0; i--) a[i] = x; return a }`,
  'a start at the length less zero': `const f = (a, x) => { for (let i = a.length - 0; i >= 0; i--) a[i] = x; return a }`,
  'a start no lower than zero, on an empty array': `const f = (a, x) => { for (let i = Math.max(a.length - 1, 0); i >= 0; i--) a[i] = x; return a }`,
  'a body that shrinks the array': `const f = (a, x) => { let once = true; for (let i = a.length - 1; i >= 0; i--) { a[i] = x; if (once) { once = false; a.pop(); a.pop() } } return a }`,
  'a body that binds the name again': `const f = (a, x) => { let b = a; for (let i = b.length - 1; i >= 0; i--) { b[i] = x; if (i === 3) b = [] } return b.length ? b : a }`,
  'a test that admits minus one': `const f = (a, x) => { for (let i = a.length - 1; i >= -1; i--) a[i] = x; a[0] = a[-1] === x ? 50 : 60; return a }`,
  'an index above the counter': `const f = (a, x) => { for (let i = a.length - 1; i >= 0; i--) a[i + 1] = x; return a }`,
  'an index two above, the start two below': `const f = (a, x) => { for (let i = a.length - 2; i >= 0; i--) a[i + 2] = x; return a }`,
  'a counter stepping up from below the length': `const f = (a, x) => { let n = 0; for (let i = a.length - 1; i >= 0; i++) { a[i] = x; if (++n > 2) break } return a }`,
  'a callee that shrinks it': `const cut = (a) => { a.length = 1 }\nconst f = (a, x) => { for (let i = a.length - 1; i >= 0; i--) { a[i] = x; if (i === 4) cut(a) } return a }`,
}
// (reads that must miss, each marked: one held inside the length would load what lies beside the elements)
const MISS = `a[i] === undefined ? 1000 : a[i]`
const descentMisses = {
  'a start at the length less zero': `const f = (a) => { let s = 0; for (let i = a.length - 0; i >= 0; i--) s += ${MISS}; return s }`,
  'a test that admits minus one': `const f = (a) => { let s = 0; for (let i = a.length - 1; i >= -1; i--) s += ${MISS}; return s }`,
  'a name bound again': `const f = (b) => { let a = b, s = 0; for (let i = a.length - 1; i >= 0; i--) { s += ${MISS}; if (i === 3) a = [] } return s }`,
  'a body that shrinks the array': `const f = (a) => { let s = 0, once = true; for (let i = a.length - 1; i >= 0; i--) { s += ${MISS}; if (once) { once = false; a.pop(); a.pop() } } return s }`,
}
// A module's array stored into by a descent keeps the length it was built with: another function's read of it is a direct one.
const descentFixed = `const a = [0, 0, 0, 0, 0, 0, 0, 0]
  const down = (x) => { for (let i = a.length - 1; i >= 0; i--) a[i] = x + i }
  const at = (k) => a[k & 7]
  export const go = (x) => { down(x); return at(x) + at(x + 3) * 10 + a.length * 100 }`

test('array scan: a descent from the length stays inside it', () => {
  const grows = /\$__arr_set/   // (a parameter's array resolves its forwarding once at entry, either way)
  const want = [0, 1, 2, 7].map(oracle(descentKept).go)
  for (const optimize of levels(0, 2, 3, 'size')) is([0, 1, 2, 7].map(run(descentKept, { optimize }).go), want, `the kept descents at ${optimize}`)
  const open = (body) => BUILD + sum + body + `\nexport const go = (n) => sum(f(build(n), 5)) + sum(f(build(n + 3), 6)) * 3`
  for (const [name, body] of Object.entries(descentOpen)) {
    const answer = [0, 1, 6].map(oracle(open(body)).go)
    for (const optimize of levels(0, 2, 3, 'size')) is([0, 1, 6].map(run(open(body), { optimize }).go), answer, `${name} at ${optimize}`)
  }
  for (const [name, body] of Object.entries(descentMisses)) {
    const src = BUILD + body + `\nexport const go = (n) => f(build(n)) + f(build(n + 5)) * 3`, answer = [0, 1, 6].map(oracle(src).go)
    for (const optimize of levels(0, 2, 3, 'size')) is([0, 1, 6].map(run(src, { optimize }).go), answer, `reads, ${name} at ${optimize}`)
  }
  const fixed = [3, 6].map(oracle(descentFixed).go)
  for (const optimize of levels(0, 2, 3, 'size')) is([3, 6].map(run(descentFixed, { optimize }).go), fixed, `a module's array at ${optimize}`)
  if (belowOpt(2)) return
  for (const level of ownedLevels(2, 'speed')) {
    const text = wat(descentKept, { optimize: { level, ...shape } })
    ok(!/\$__ptr_offset_fwd|\$__arr_value|\$__arr_set/.test(funcWat(wat(descentFixed, { optimize: { level, ...shape } }), 'at')), `a module's array keeps its length at ${level}: another function reads it directly`)
    for (const name of ['rev', 'suffix', 'above']) ok(/f64\.store/.test(funcWat(text, name)) && !grows.test(funcWat(text, name)), `${name} at ${level}: stores in place, nothing grows`)
    ok(grows.test(funcWat(wat(open(descentOpen['a start at the length']), { optimize: { level, ...shape } }), 'f')), `a start at the length keeps the growth at ${level}`)
  }
})

// The bound may be among the steps (`i <= n`) and may be arithmetic of steady Numbers (`n + 1`,
// `n / 2`): the split takes the first integer above it. Every form answers what Node answers at a
// bound short of the arrays, past them, a fraction, NaN, -0 and below zero, and holds as many lanes
// as `i < n` does. It took `i < n` alone, so whatever counts from 1 ran each element through its test.
const steadyBounds = ['i <= n', 'i < n + 1', 'i <= n - 1', 'i <= n * 2 - 1', 'i <= n / 2', 'i < (n >> 1) + 2', 'i <= n % 5', 'i <= n - k', 'i <= m', 'i <= 8', 'i <= p.length - 1', 'i <= q.length']
const boundBodies = {
  copy: 'q[i] = p[i]', sum: 's += p[i]', scale: 'p[i] = p[i] * 2', next: 's += p[i + 1] - p[i]', under: 'if (p[i] > 2) c++', fill: 'p[i] = i',
  pairs: 's += p[2 * i + 1]', shift: 'p[i] = p[i + 1]', length: 'p[i] = p.length', carry: 's += p[i] * q[i]; p[i] = s',
}
const boundForms = (forms, made = Object.entries(boundBodies)) => `const mk = (n, d) => { const a = []; for (let i = 0; i < n; i++) a.push((i * 5) % 7 + d); return a }
` + forms.flatMap((test, t) => [0, 3].flatMap(from => made.filter(([k]) => !(/q\.length/.test(test) && k === 'copy')).map(([k, body]) =>   // (that one grows its own bound: endless)
  `export const f${t}_${from}_${k} = (n, k) => { const p = mk(9, 0.5), q = mk(6, 1.25), m = n + 0.5; let s = 0, c = 0, r = 0; for (let i = ${from}; ${test}; i++) { ${body}; r++ } return JSON.stringify([s, c, r, p, q]) }`))).join('\n')

test('array scan: a bound among the steps, or made of steady Numbers, splits as `i < n` does', () => {
  const src = boundForms(steadyBounds), host = oracle(src)
  for (const optimize of ownedLevels(0, 2, 3, 'size')) {
    const jz = run(src, { optimize })
    for (const [name, f] of Object.entries(host)) for (const n of [0, -0, -1, 2.5, 5, 7.999, 8, 9, 14.25, NaN]) is(jz[name](n, 0.5), f(n, 0.5), `${name} at n = ${n}, ${optimize}`)
  }
  if (belowOpt(2)) return
  const lanes = (test, body) => (wat(`const mk = (n) => { const a = []; for (let i = 0; i < 90; i++) a.push(i % 7 + 0.5); return a }
export const f = (n) => { const p = mk(n), q = mk(n); let s = 0; for (let i = 0; ${test}; i++) ${body}; return s + q[1] + p[2] }`, { optimize: { level: 'speed', ...shape } }).match(/v128\.load/g) ?? []).length
  for (const body of ['q[i] = p[i]', 's += p[i]', 'p[i] = p[i] * 2']) {
    const want = lanes('i < n', body)
    ok(want > 0, `lanes under i < n: ${body}`)
    for (const test of ['i <= n', 'i < n + 1', 'i <= n - 1']) is(lanes(test, body), want, `lanes under ${test}: ${body}`)
  }
})
