// A loop that advances two counters (`for (j = 0, k = 0; j < half; j++, k +=
// step)`) still bounds the one its test names: inside, `half` is positive, so
// `a + half` is another element than `a` and the load of `re[a]` survives the
// store of `re[a + half]` (compile/cse-load.js stepCounter).
import test from 'tst'
import { ok } from 'tst/assert.js'
import { belowOpt, levels } from './_matrix.js'
import { oracle, wat, jz } from './util.js'

const butterfly = `const pass = (re, im, wre, wim, n) => {
  for (let len = 2; len <= n; len <<= 1) {
    const half = len >> 1
    const step = (n / len) | 0
    for (let i = 0; i < n; i += len) {
      for (let j = 0, k = 0; j < half; j++, k += step) {
        const wr = wre[k], wi = wim[k]
        const a = i + j, b = a + half
        const xr = re[b], xi = im[b]
        const tr = wr * xr - wi * xi
        const ti = wr * xi + wi * xr
        re[b] = re[a] - tr
        im[b] = im[a] - ti
        re[a] = re[a] + tr
        im[a] = im[a] + ti
      }
    }
  }
}
export let f = (n) => {
  const N = 64, re = new Float64Array(N), im = new Float64Array(N), wre = new Float64Array(N >> 1), wim = new Float64Array(N >> 1)
  for (let i = 0; i < N; i++) { re[i] = ((i * 7919) % 101) / 50 - 1; im[i] = 0 }
  for (let k = 0; k < (N >> 1); k++) { wre[k] = 1 - k * 0.003; wim[k] = k * 0.002 }
  for (let r = 0; r < n; r++) pass(re, im, wre, wim, N)
  let h = 0
  for (let i = 0; i < N; i++) h = h * 1.000001 + re[i] - im[i] * 0.5
  return h
}`

// The counter's own step is one; a second write of it in the step, or a step
// that is not one, bounds nothing.
const rewritten = `export let f = (n) => {
  const a = new Float64Array(16)
  for (let i = 0; i < 16; i++) a[i] = i + 1
  let h = 0
  for (let j = 0, k = 1; j < n; j++, j += k) { const t = a[j]; a[j + n] = t * 2; h += a[j] + a[j + n] }
  return h
}`

test('loop step: programs agree with the host', () => {
  for (const [src, args] of [[butterfly, [1, 3]], [rewritten, [1, 2, 5]]]) {
    const host = oracle(src).f
    for (const optimize of levels(0, 2, 3, 'size')) {
      const f = jz(src, { optimize }).exports.f
      for (const n of args) ok(Object.is(host(n), f(n)), `f(${n}) at ${optimize}: ${f(n)} for ${host(n)}`)
    }
  }
})

// Two arrays every call passes fresh are two buffers: `im[a]` survives the store
// of `re[a]` (plan/literals.js analyzeParamDistinctness), where one array
// passed twice keeps its second read.
const aliased = butterfly.replace('pass(re, im, wre, wim, N)', 'pass(re, re, wre, wim, N)')

test('loop step: a store to a distinct array keeps an element of another', () => {
  const host = oracle(aliased).f
  for (const optimize of levels(0, 2, 3, 'size')) {
    const f = jz(aliased, { optimize }).exports.f
    for (const n of [1, 3]) ok(Object.is(host(n), f(n)), `aliased f(${n}) at ${optimize}: ${f(n)} for ${host(n)}`)
  }
  if (belowOpt(2)) return
  const loads = (text) => (text.match(/f64\.load|v128\.load/g) || []).length
  ok(loads(wat(butterfly, { optimize: 2 })) < loads(wat(aliased, { optimize: 2 })), 'distinct arrays read im[a] once')
})

test('loop step: the butterfly reads each element once', () => {
  if (belowOpt(2)) return
  const loads = (text) => (text.match(/f64\.load|v128\.load/g) || []).length
  const on = wat(butterfly, { optimize: 2 }), off = wat(butterfly, { optimize: { level: 2, loadCSE: false } })
  ok(loads(on) < loads(off), `fewer loads with the cache (${loads(on)} against ${loads(off)})`)
})

// A counter that strides by a loop-invariant (`i += len`) takes values from its
// entry to the last its stride reaches below the bound, so the inner butterfly's
// extents lift to one guard ahead of it, its `k += step` counter a word there too
// (type/loop-versioning-nest.js topExtent); twiddle tables too short for a pass
// fail that guard into the checked nest.
const strided = (twiddles) => `const N = 64
const fft = (re, im, wre, wim, n) => {
  for (let len = 2; len <= n; len <<= 1) {
    const half = len >> 1
    const step = (n / len) | 0
    for (let i = 0; i < n; i += len) {
      for (let j = 0, k = 0; j < half; j++, k += step) {
        const wr = wre[k], wi = wim[k]
        const a = i + j, b = a + half
        const xr = re[b], xi = im[b]
        const tr = wr * xr - wi * xi
        const ti = wr * xi + wi * xr
        re[b] = re[a] - tr
        im[b] = im[a] - ti
        re[a] = re[a] + tr
        im[a] = im[a] + ti
      }
    }
  }
}
export let f = (rounds) => {
  const re = new Float64Array(N), im = new Float64Array(N), wre = new Float64Array(${twiddles}), wim = new Float64Array(${twiddles})
  for (let i = 0; i < N; i++) { re[i] = ((i * 7919) % 101) / 50 - 1; im[i] = 0 }
  for (let k = 0; k < wre.length; k++) { wre[k] = 1 - k * 0.003; wim[k] = k * 0.002 }
  for (let r = 0; r < rounds; r++) fft(re, im, wre, wim, N)
  let h = 0
  for (let i = 0; i < N; i++) h = h * 1.000001 + re[i] - im[i] * 0.5
  return h
}`

test('loop step: a strided counter lifts the butterfly guard and agrees with the host', () => {
  for (const twiddles of ['N >> 1', 'N >> 2', '5']) {
    const src = strided(twiddles), host = oracle(src).f
    for (const optimize of levels(0, 2, 3, 'size')) {
      const f = jz(src, { optimize }).exports.f
      for (const n of [1, 2]) ok(Object.is(host(n), f(n)), `${twiddles} twiddles, f(${n}) at ${optimize}: ${f(n)} for ${host(n)}`)
    }
  }
  if (belowOpt(2)) return
  ok(barePass(strided('N >> 1')), 'a strided loop around the vector butterfly with no guard inside')
})

// whether some strided loop holding the vector butterfly tests no extent of its own
const barePass = (src) => {
  const fn = wat(src, { optimize: 'speed' })
  const seg = (from) => { let d = 0, i = from; for (; i < fn.length; i++) { if (fn[i] === '(') d++; else if (fn[i] === ')' && --d === 0) break } return fn.slice(from, i + 1) }
  const loops = []
  for (let at = fn.indexOf('(loop'); at >= 0; at = fn.indexOf('(loop', at + 5)) loops.push(seg(at))
  return loops.some(l => /v128\.store/.test(l) && (l.match(/\(loop/g) || []).length >= 3 && !/i64\.(lt|le|ge|gt)_s/.test(l))
}

// The same pass as a `while` that ends its round with the step, as written or as the planner leaves the
// copy over words of a pass whose twiddles start at a sum (type/loop-versioning.js tailStep).
test('loop step: a `while` that ends its round with the step by a value is bounded as its `for`', () => {
  const at = strided('N').replace('for (let len', 'let from = 0\n  for (let len').replace('const step = (n / len) | 0', 'const step = 1')
    .replace('wre[k], wi = wim[k]', 'wre[from + k], wi = wim[from + k]').replace('      }\n    }\n  }\n}', '      }\n    }\n    from += half\n  }\n}')
  const loop = (src, step) => src.replace('for (let i = 0; i < n; i += len) {', 'let i = 0\n    while (i < n) {').replace('im[a] + ti\n      }\n', `im[a] + ti\n      }\n      ${step}\n`)
  const forms = { 'twiddles from a sum': at }
  for (const step of ['i += len', 'i = i + len', 'i = (i + len) | 0']) { forms[step] = loop(strided('N >> 1'), step); forms[`${step}, twiddles from a sum`] = loop(at, step) }
  for (const [name, src] of Object.entries(forms)) {
    const host = oracle(src).f
    for (const optimize of levels(0, 2, 3, 'size')) ok(Object.is(host(2), jz(src, { optimize }).exports.f(2)), `${name} at ${optimize}`)
    if (!belowOpt(2)) ok(barePass(src), `${name}: no guard inside`)
  }
})

// Past the word's end a step that is the word of its sum comes round below the bound: the guard asks that
// the last value and a step more stay inside.
test('loop step: a word that steps past its end leaves the bounded copy', () => {
  const top = 2147483647
  for (const [name, body] of [['a store', 'y[i - o] = s'], ['a loop of stores', 'for (let j = 0; j < 2; j++) y[i + j - o] = s']]) {
    const src = `export let f = (p) => {
      const n = p[1] | 0, d = p[2] | 0, o = p[3] | 0, y = new Float64Array(16)
      let i = p[0] | 0, s = 0
      while (i < n) { if (s > 40) break; s++; ${body}; i = (i + d) | 0 }
      let t = 0
      for (let q = 0; q < 16; q++) t = t * 3 + y[q]
      return t
    }`
    const host = oracle(src).f
    for (const optimize of levels(0, 2, 3)) {
      const f = jz(src, { optimize }).exports.f
      for (const p of [[top - 9, top, 4, top - 9], [top - 9, top, 12, top - 9], [top - 7, top, 9, top - 7], [0, 16, 4, 0]]) ok(Object.is(host(p), f(p)), `${name}, by ${p[2]} from ${p[0]} at ${optimize}: ${f(p)} for ${host(p)}`)
    }
  }
})

// The guard of a nest reads a stride once: of one the rounds move, `e` of 3, then 2, then 1, the first
// value's last place (15 of 17) is short of what the others reach (16).
test('loop step: a stride the outer loop moves is no stride of the nest\'s guard', () => {
  for (const [name, head, step] of [['counting down', 'let e = 3; e > 0; e--', 'i += e'], ['counting up', 'let e = 2; e < 6; e++', 'i += e'], ['a product', 'let e = 1; e < 4; e++', 'i += 2 * e'], ['a word', 'let e = 3; e > 0; e--', 'i = (i + e) | 0']])
    for (const loop of [`for (let i = 0; i < n; ${step}) s += x[i]`, `let i = 0; while (i < n) { s += x[i]; ${step} }`]) {
      const src = `export let f = (p) => { const n = p[0] | 0, x = new Float64Array(16).fill(1); let s = 0; for (${head}) { ${loop} } return s }`
      const host = oracle(src).f
      for (const optimize of levels(0, 2, 3, 'size')) {
        const f = jz(src, { optimize }).exports.f
        for (const n of [15, 16, 17, 18, 19]) ok(Object.is(host([n]), f([n])), `${name}, n = ${n} at ${optimize}: ${f([n])} for ${host([n])}`)
      }
    }
})

// A step by arithmetic the loop holds is a stride as a name is: one guard ahead of the loop.
test('loop step: a step by a product takes one guard', () => {
  const src = `const pass = (x, n, d) => { for (let i = 0; i < n; i += 2 * d) { const a = x[i], b = x[i + d]; x[i] = a + b; x[i + d] = a - b } }
export let f = (n, d) => { const x = new Float64Array(64); for (let i = 0; i < 64; i++) x[i] = i % 7; pass(x, n, d); let h = 0; for (let i = 0; i < 64; i++) h = h * 1.01 + x[i]; return h }`
  const host = oracle(src).f
  for (const optimize of levels(0, 2, 3, 'size')) {
    const f = jz(src, { optimize }).exports.f
    for (const [n, d] of [[64, 1], [64, 4], [63, 3], [70, 4], [64, 1.5], [10.5, 2], [0, 1], [64, 40]]) ok(Object.is(host(n, d), f(n, d)), `f(${n}, ${d}) at ${optimize}: ${f(n, d)} for ${host(n, d)}`)
  }
  if (belowOpt(2)) return
  // an innermost loop of two loads and two stores that tests its counter alone
  const text = wat(src, { optimize: 'speed' }), loops = []
  for (let at = text.indexOf('(loop'); at >= 0; at = text.indexOf('(loop', at + 5)) { let d = 0, i = at; for (; i < text.length; i++) { if (text[i] === '(') d++; else if (text[i] === ')' && --d === 0) break } loops.push(text.slice(at, i + 1)) }
  ok(loops.some(l => l.lastIndexOf('(loop') === 0 && (l.match(/f64\.store/g) || []).length === 2 && !/_u |trunc|\(if/.test(l)), 'the copy under the guard tests no index')
})
