import test from 'tst'
import { is, ok } from 'tst/assert.js'
import { run, oracle, compile } from './util.js'
import { levels, onKernel, belowOpt } from './_matrix.js'
import { parse, loopCount, count } from '../scripts/wat-probe.mjs'
import { findFunc } from './_optimizer.js'
import { hullOf as startHull } from '../src/compile/plan/counted-loops.js'
import { forCounterBounds, forCounterRange, intExprRange } from '../src/static.js'
import { typedStaticLen } from '../src/type/loop-versioning.js'
import { minAdvanceBudget, maxAdvanceBudget } from '../src/type/canonical-bounds.js'
import { MUTATE_OPS } from '../src/ast.js'
import { scanIntervalIdx } from '../src/type/interval-proof.js'
import { nrSpan } from '../src/summary/num-range.js'
import { ctx } from '../src/ctx.js'
import { createActiveFunction } from '../src/compile/active-function.js'

// A lifetime's integer hull, as a range publishes it (body-facts.js): never -0; undefined where no walk reached it.
const hullOf = (v) => v === undefined ? v : v?.nz ? nrSpan(v) : null

const compare = (source, inputs) => {
  for (const optimize of levels(0, 1, 2, 3, 'size')) {
    const actual = run(source, { optimize }), expected = oracle(source)
    for (const args of inputs) is(actual.f(...args), expected.f(...args), `O${optimize}: ${args.join(', ')}`)
  }
}

test('counter width: conditional additive assignments bound both directions and skipped steps', () => {
  for (const update of ['x = mode & 1 ? x + d : x - d', 'if (mode & 1) x = d + x; else x -= d']) {
    const source = `function reduce(a, mode) {
      let x = 0, r = 0
      for (let i = 0; i < 8; i++) {
        if (i === mode) continue
        const d = a[r++]
        ${update}
        if (i === (mode >>> 8)) break
      }
      return [x, r]
    }
    export function f(mode) { return reduce(new Uint8Array([255, 0, 127, 1, 2, 3, 4, 5]), mode) }`
    compare(source, [[0], [1], [0], [2], [257], [2048], [2049], [0]])
    if (!onKernel()) {
      const tree = parse(source, { level: 3, watr: false, sourceInline: false })
      is(loopCount(tree, n => n[0] === 'f64.add' || n[0] === 'f64.sub'), 0, 'bounded signed steps retain integer arithmetic')
    }
  }
})

test('counter width: recurrence copies require initialization on the executing path', () => {
  for (const declarations of [
    'if (mode) { var d = a[0] }; x = x + d',
    'x = x + d; var d = a[0]',
    'let d = a[0]; if (mode) d = value; x = x + d',
    'let d = a[0]; const change = () => { d = value }; if (mode) change(); x = x + d',
  ]) compare(`export function f(mode, value) {
      const a = new Uint8Array([7]); let x = 0
      for (let i = 0; i < 2; i++) { ${declarations} }
      return x
    }`, [[0, 0], [1, 0.5], [1, 4294967296], [0, 0], [1, NaN]])
})

test('counter width: conditional recurrence proofs preserve missing, zero, wide and effectful values', () => {
  for (const update of [
    'x = mode ? x + d : x - d',
    'x = (x = value, mode) ? x + d : x - d',
    'x = mode ? x + (x = value) : x - d',
  ]) compare(`export function f(mode, value, count) {
      const a = new Float64Array([value]); let x = value
      for (let i = 0; i < 2; i++) {
        if (i >= count) break
        const d = a[i]
        ${update}
      }
      return [x, 1 / x]
    }`, [[0, -0, 0], [1, -0, 1], [0, 0, 1], [1, 0.5, 1], [0, 2147483648, 1],
      [1, 9007199254740992, 1], [1, 1, 2], [1, Infinity, 2], [0, -0, 0]])
})

test('counter width: square guards preserve their first test before any range theorem holds', () => {
  for (const start of ['65536', '-65536', '4294967296', '-1', '-0', '0.5', 'start']) {
    const source = `export function f(start) {
      let count = 0, last = 19, first = 19
      for (let i = ${start}; i * i < 16; i++) { count++; last = i; if (count === 1) first = i; if (count === 4) break }
      return [count, last, first]
    }`
    compare(source, [[65536], [-65536], [0], [1], [-1], [0.5], [NaN], [Infinity]])
  }
  compare(`export function f(start) {
    let i = start, count = 0
    while (i * i < 16) { count++; i++; if (count === 4) break }
    return [count, i]
  }`, [[65536], [-65536], [0], [1], [-1], [0.5]])
})

test('counter width: canonical square bounds retain strict, inclusive and mirrored edges', () => {
  for (const condition of ['i*i < B', 'i*i <= B', 'B > i*i', 'B >= i*i'])
    for (const bound of [0, 1, 1.0000000000000002, 3.9999999999999996, 4.000000000000001, 15, 16, 17, 1073741824]) {
      const source = `export function f() {
        let count = 0, last = -1
        for (let i = 0; ${condition.replace('B', String(bound))}; i++) { count++; last = i }
        return [count, last]
      }`
      compare(source, [[]])
    }
})

test('counter width: bounded variable steps retain both range and exact iteration sequence', () => {
  const source = `export function f(s, n) {
    const stride = (s & 7) + 1, limit = (n & 31) + 1
    const out = new Int32Array(32)
    let count = 0
    for (let j = 3; j < limit; j += stride) { out[count] = j; count = (count + 1) | 0 }
    return [count, out]
  }`
  compare(source, [-1, 0, 1, 7, 2147483647].flatMap(s => [-1, 0, 1, 3, 31].map(n => [s, n])))
  if (onKernel()) return
  const tree = parse(source, { level: 2, watr: false })
  ok(loopCount(tree, n => n[0] === 'i32.add') > 0, 'the bounded counter retains integer updates')
  is(loopCount(tree, n => n[0] === 'f64.lt'), 0, 'the bound and counter compare as integers')
})

test('counter width: a variable step includes final overshoot and rejects unbounded direction', () => {
  for (const [start, condition, step] of [
    [2147483647, 'j <= 2147483647', 'j += stride'],
    [-2147483648, 'j >= -2147483648', 'j -= stride'],
  ]) compare(`export function f(s) {
    const stride = (s & 3) + 1
    let count = 0, last = 0
    for (let j = ${start}; ${condition}; ${step}) { last = j; if (++count === 3) break }
    return [count, last]
  }`, [[0], [1], [3]])
  compare(`export function f(stride) {
    let count = 0, last = 0
    for (let j = 3; j < 16; j += stride) { last = j; if (++count === 3) break }
    return [count, last]
  }`, [[-1], [0], [0.5], [1], [2147483648], [NaN]])
  for (const update of ['stride = mode ? -2 : 2', 'reset()']) compare(`export function f(mode) {
    let stride = 1, count = 0, last = 0
    const reset = () => { stride = mode ? -2 : 2 }
    for (let j = -2147483648; j < 0; j += stride) { ${update}; last = j; if (++count === 3) break }
    return [count, last]
  }`, [[0], [1]])

})

test('counter width: width bounds never advertise a varying step as an exact stride', () => {
  if (onKernel()) return
  const init = ['let', ['=', 'j', [null, 3]]], cond = ['<', 'j', [null, 32]], step = ['+=', 'j', 'stride']
  const range = n => n === 'stride' ? [1, 8] : Array.isArray(n) && n[0] == null ? [n[1], n[1]] : null
  const bound = forCounterBounds(init, cond, step, 'j', range)
  is(bound.slice(), [3, 31], 'body values follow the guard')
  is(bound.test, [3, 39], 'the final largest step belongs to the lifetime hull')
  is(bound.step, null, 'no exact stride is claimed')
  is(forCounterRange(init, cond, step, 'j', range), null, 'trip-count consumers keep their exact-step contract')
  for (const bad of [[0, 8], [-1, 8], [0.5, 8], [1, Infinity]])
    is(forCounterBounds(init, cond, step, 'j', n => n === 'stride' ? bad : range(n)), null, `${bad} is no positive integer step hull`)
})

test('counter width: a bound declared beside the counter holds its initializer only where the loop never writes it', () => {
  if (!onKernel()) {
    const init = ['let', ['=', 'i', [null, 0]], ['=', 'l', [null, 4]]], cond = ['<', 'i', 'l'], step = ['++', 'i']
    const range = n => Array.isArray(n) && n[0] == null ? [n[1], n[1]] : null
    is(forCounterBounds(init, cond, step, 'i', range, [';']).test, [0, 4], 'a bound the body leaves is its initializer')
    is(forCounterBounds(init, cond, step, 'i', range, ['=', 'l', ['*', 'l', [null, 2]]]), null, 'a bound the body doubles is not')
  }
  // (base answered 8 for 404 at every level: x[4] to x[7] read unchecked, as present)
  for (const grow of ['l = l * 2', 'l = l + 1']) compare(`export function f(k) {
    const x = new Float64Array(4); let s = 0
    for (let i = 0, l = x.length; i < l; i++) { s += x[i] === undefined ? 100 : 1; if (i === k) ${grow} }
    return s
  }`, [[0], [9]])
})

const countdown = (kind, init, body = 'out.push(i); if (++count === 4) break') => {
  if (kind === 'for') return `let out = [], count = 0; for (let i = ${init}; i--;) { ${body} }; return out`
  const loop = kind === 'do' ? `do { ${body} } while (--i)` : `while (${kind === 'post' ? 'i--' : '--i'}) { ${body} }`
  return `let out = [], count = 0, i = ${init}; ${loop}; return [out, i]`
}

test('counter width: bounded countdowns include the terminal update and early exit', () => {
  for (const kind of ['pre', 'post', 'for', 'do']) {
    const init = kind === 'post' || kind === 'for' ? 'start & 7' : '(start & 7) + 1'
    const source = `export function f(start) { ${countdown(kind, init)} }`
    compare(source, [[0], [1], [2], [6], [7], [-1]])
    if (!onKernel()) {
      const tree = parse(source, { level: 2, watr: false })
      is(loopCount(tree, n => n[0] === 'f64.sub'), 0, `${kind}: the bounded countdown stays integer`)
    }
  }
})

// A countdown compared with a literal, `while (i-- > 0)`: the counted `for` it is where its declaration stands before
// it with no statement between naming it (src/normalize.js); where one does, the loop as written, its counter refined
// by the test that steps it (type/interval-proof.js).
const COMPARED = ['i-- > 0', '--i >= 0', '--i > 0', 'i-- > 2', 'i-- >= 1', '0 < i--', 'i-- !== 0', '--i !== 0', 'i-- > -2', '--i >= -3', '--i >= 3', '3 < i--', 'i-- >= 4', '--i > 5']
// (an inequality whose value lies above every start is never met: the counter runs on down, and is no word by this)
const NEVER = ['i-- !== 9', '--i !== 9', 'i-- != 12']
test('counter width: a countdown compared with a literal stays integer, and its reads in bounds are not tested', () => {
  for (const test of COMPARED) for (const between of ['', 'count += 0; ', 'if (i !== i) count += 0; ']) {
    // (`--i !== 0` from zero never meets its value: a start of one or more)
    const init = test === '--i !== 0' ? '(start & 7) + 1' : 'start & 7'
    // (the counter where the loop leaves it: read as a number, by tests a wrong hull would fold, and as an index a
    // wrong hull would leave untested)
    const source = `const t = new Float64Array(9)
      export function f(start) { for (let k = 0; k < 9; k++) t[k] = k + 0.5; let out = [], count = 0, i = ${init}; ${between}while (${test}) { out.push(i); if (++count === 12) break }
        const at = (j) => t[j] === undefined ? 'none' : t[j]
        return [out, i, i >= 1, i < 0, i > -2 ? 5 : 6, i === -1, i < -2, at(i), at(i - 1), at(i - 2), at(i + 1), at(i + 3)] }`
    compare(source, [[0], [1], [2], [3], [4], [5], [6], [7], [-1]])
    if (!onKernel()) is(loopCount(parse(source, { level: 2, watr: false }), n => n[0] === 'f64.sub'), 0, `${test}${between ? ', a statement between' : ''}: the counter stays integer`)
  }
  for (const test of NEVER) for (const between of ['', 'count += 0; ', 'if (i !== i) count += 0; ']) compare(`const t = new Float64Array(9)
      export function f(start) { for (let k = 0; k < 9; k++) t[k] = k + 0.5; let out = [], count = 0, i = start & 7; ${between}while (${test}) { out.push(i); if (++count === 12) break }
        const at = (j) => t[j] === undefined ? 'none' : t[j]
        return [out, i, i >= 1, i < 0, i < -2, at(i), at(i + 8), at(i + 12)] }`, [[0], [1], [5], [7]])
  // a read at the counter: within the array for the whole of the loop, or past an end of it
  const reads = (start, test, between) => `const a = new Float64Array(8)
    export function f(k) { for (let j = 0; j < 8; j++) a[j] = j + 0.5; let s = 0, i = ${start}; ${between}while (${test}) s += a[i] === undefined ? 1000 : a[i]; return [s, i] }`
  const tested = (src) => loopCount(parse(src, { level: 2, watr: false }), n => n[0] === 'i32.lt_u' || n[0] === 'i32.ge_u')
  for (const between of ['', 's += 0; ', 'if (i !== i) s += 0; ']) {
    for (const [start, test] of [[8, 'i-- > 0'], [8, '--i >= 0'], [8, '--i > 0'], [8, 'i-- >= 3'], [8, 'i-- !== 0'], [8, '0 < i--'], [5, 'i-- > 2']]) {
      compare(reads(start, test, between), [[0]])
      if (!onKernel()) is(tested(reads(start, test, between)), 0, `${start}, ${test}${between ? ', a statement between' : ''}: every read is in the array`)
    }
    // (past an end the answer is the test: where the check stands, in the loop or ahead of a trip peeled off, is the compiler's)
    for (const [start, test] of [[9, 'i-- > 0'], [10, '--i >= 0'], [9, '--i > 0'], [8, 'i-- > -1'], [8, '--i >= -2'], [8, 'i-- !== -2'], [12, 'i-- > 5'], [3, 'i-- > -9']])
      compare(reads(start, test, between), [[0]])
  }
})

test('counter width: unknown countdown entries and additional writes retain Number semantics', () => {
  for (const test of COMPARED) for (const between of ['', 'count += 0; ', 'if (i !== i) count += 0; ']) compare(
    `export function f(start) { let out = [], count = 0, i = start; ${between}while (${test}) { out.push(i); if (++count === 5) break }; return [out, i] }`,
    [[0], [-0], [-1], [3], [-2147483648], [2147483647], [2147483648], [4294967296], [0.5], [2.5], [NaN], [Infinity], [-Infinity]])
  for (const kind of ['pre', 'post', 'for', 'do']) {
    compare(`export function f(start) { ${countdown(kind, 'start')} }`,
      [[0], [-0], [-1], [-2147483648], [2147483647], [2147483648], [4294967296], [0.5], [NaN], [Infinity]])
    for (const write of ['i = start', 'reset()']) compare(`export function f(start) {
      let i = 3, out = [], count = 0; const reset = () => { i = start }
      while (--i) { out.push(i); ${write}; if (++count === 3) break }
      return [out, i]
    }`, [[-2147483648], [4294967296], [0.5], [NaN]])
  }
  for (const value of ['0', '-2147483648']) for (const reset of [`i = ${value}`, `(() => { i = ${value} })()`, `invoke(() => { i = ${value} })`])
    compare(`function invoke(cb) { cb() }
      export function f() {
        let out = [], count = 0
        for (let i = 1, ignored = (${reset}); --i;) { out.push(i); if (++count === 3) break }
        return out
      }`, [[]])
  compare(`export function f(start) {
    let i = 4294967296, first = i, out = []
    for (i = 3; i--;) out.push(i)
    return [first, out, i]
  }`, [[]])
  compare(`export function f(start) {
    let i = 3, out = [], count = 0
    while (--i || start) { out.push(i); if (++count === 5) break }
    return [out, i]
  }`, [[0], [1]])
  compare(`export function f(start) {
    let i = 3, out = []; while (i--) out.push(i)
    while (i--) { out.push(i); if (out.length === 6) break }
    return [out, i]
  }`, [[]])
  compare(`export function f(start) {
    let i = 3, out = []
    for(let pass = 0; pass < 2; pass++) {
      let count = 0; while (i--) { out.push(i); if (++count === 4) break }
    }
    return [out, i]
  }`, [[]])
  compare(`export function f(start) {
    let out = []
    for(let pass = 0; pass < 2; pass++) { let i = (start & 3) + 1; while (--i) out.push(i) }
    return out
  }`, [[0], [1], [3]])
})

test('counter width: same-length typed method chains carry the countdown entry to helpers', () => {
  for (const suffix of ['', '.map(x => x + 1)', '.map(x => x + 1).map(x => x * 2)']) {
    const source = `const a = new Float64Array([1, 2, 3, 4, 5, 6, 7, 8])${suffix}
      function gather(x) { const n = x.length; let i = n >>> 1, out = []; while (--i) out.push(x[i]); return out }
      export function f() { return gather(a) }`
    compare(source, [[]])
    if (!onKernel()) is(loopCount(parse(source, { level: 2, watr: false }), n => n[0] === 'f64.sub'), 0, `${suffix}: the helper receives a fixed positive entry`)
  }
  for (const suffix of ['.filter(x => x > 4)', '.slice(1, 3)', '.subarray(1, 3)', '.toReversed().map(x => x + 1)']) compare(`
    const a = new Float64Array([1, 2, 3, 4, 5, 6, 7, 8])${suffix}
    function gather(x) { const n = x.length; let i = n >>> 1, out = []; while (i--) out.push(x[i]); return [out, i, n] }
    export function f() { return gather(a) }`, [[]])
})


test('counter width: unsigned shift tightens only within one monotone word interval', () => {
  if (onKernel()) return
  for (const [input, shift, expected] of [
    [[64, 64], 1, [32, 32]], [[0, 4294967295], 1, [0, 2147483647]],
    [[2147483648, 4294967295], 0, [2147483648, 4294967295]],
    [[-2147483648, -1], 1, [1073741824, 2147483647]],
    [[-1, 1], 1, [0, 2147483647]], [[-1, 1], 0, [0, 4294967295]],
    [[0, 4294967296], 1, [0, 2147483647]], [[64, 64], 33, [32, 32]],
  ]) is(intExprRange(['>>>', 'countdown_shift_input', [null, shift]], () => input), expected, `${input} >>> ${shift}`)
})


test('counter width: exact typed constructor identity owns static method-chain lengths', () => {
  compare(`function Float64Array(n) { return { length: n + 1 } }
    export function f() { const a = new Float64Array(4); return a.length }`, [[]])
  if (onKernel()) return
  for (const ctor of ['Array', 'MyArray', 'ArrayBuffer', 'DataView']) {
    const source = ['()', 'new.' + ctor, [null, 4]]
    is(typedStaticLen(source), null, `${ctor}: no typed constructor length`)
    is(typedStaticLen(['()', ['.', source, 'map'], 'callback']), null, `${ctor}: no typed method length`)
  }
  is(typedStaticLen(['()', ['.', ['()', 'new.Float64Array', [null, 4]], 'map'], 'callback']), 4, 'known typed constructor retains its count')
})


test('counter width: interval binding hulls include every stable read and write', () => {
  if (onKernel()) return
  const loop = ['while', ['<', 'i', 4], ['++', 'i']]
  const cases = [
    ['landing', [';', ['let', ['=', 'i', 0]], loop, ['return', 'i']], [0, 4]],
    ['zero work', [';', ['let', ['=', 'i', 5]], loop, ['return', 'i']], [5, 5]],
    ['unknown word producer', [';', ['let', ['=', 'i', ['|', 'unknown', 0]]], ['return', 'i']], [-2147483648, 2147483647]],
    ['late unknown write', [';', ['let', ['=', 'i', 0]], loop, ['=', 'i', 'unknown']], null],
    ['earlier missing read', [';', ['return', 'i'], ['let', ['=', 'i', 0]], loop], null],
    ['bare declaration', [';', ['let', 'i'], ['=', 'i', 0], loop], null],
    ['conditional initializer', [';', ['if', 'flag', ['let', ['=', 'i', 0]]], ['return', 'i']], null],
    ['conditional receiver', [';', ['if', 'flag', ['let', ['=', 'i', 0]]], ['[]', 'i', 0]], null],
    ['unknown step', [';', ['let', ['=', 'i', 0]], ['while', ['<', 'i', 4], ['+=', 'i', 'step']]], null],
    // (the integers it takes, the landing past the word among them: no word's storage)
    ['overflowing final update', [';', ['let', ['=', 'i', 2147483647]], ['while', ['<=', 'i', 2147483647], ['++', 'i']]], [2147483647, 2147483648]],
    ['captured write', [';', ['let', ['=', 'i', 0]], ['=>', [], ['=', 'i', 1.5]], loop], null],
    ['unknown destructured write', [';', ['let', ['=', 'i', 0]], ['=', ['[', 'i'], 'unknown']], null],
    ['exceptional exit', [';', ['let', ['=', 'i', 0]], ['catch', [';', ['=', 'i', 2], ['()', 'call']], [';', ['return', 'i']]]], null],
  ]
  for (const [name, body, expected] of cases) {
    const prior = ctx.func, bindings = new Map([['i', undefined]])
    ctx.func = createActiveFunction({ body })
    try { scanIntervalIdx(body, () => null, { bindings }) }
    finally { ctx.func = prior }
    is(hullOf(bindings.get('i')), expected, name)
  }
})

test('counter width: bounded while lifetimes retain integer storage before loop optimization', () => {
  for (const limit of [0, 1, 31, 64]) {
    const source = `export function f(stop) {
      let i = 0, sum = 0
      while (i < ${limit}) { if (i === stop) break; sum = (sum + i) | 0; i++ }
      return [sum, i]
    }`
    compare(source, [[-1], [0], [1], [30], [64]])
    if (!onKernel()) {
      const tree = parse(source, { level: 2, watr: false })
      is(loopCount(tree, n => n[0] === 'f64.add'), 0, `${limit}: the full counter stays integer`)
      is(loopCount(tree, n => n[0] === 'f64.lt'), 0, `${limit}: the loop test stays integer`)
    }
  }
})

test('counter width: lifetime hulls reject overflow, missing entries and conditional wide writes', () => {
  compare(`export function f(step, mode) {
    let i = 2147483646, count = 0
    while (i <= 2147483647) { i += step; if (mode) i = 4294967296; if (++count === 3) break }
    return [i, count]
  }`, [[0, 0], [1, 0], [2, 0], [0.5, 0], [NaN, 0], [1, 1]])
  compare(`export function f(mode) {
    if (mode) var i = 0
    while (i < 4) i++
    return [i, 1 / i]
  }`, [[0], [1], [1], [0]])
  compare(`export function f(mode) {
    let i = 0
    while (i < 4) { if (mode) { i = -0; break } i++ }
    return [i, 1 / i]
  }`, [[0], [1], [1], [0]])
})


test('counter width: guarded ring copies prove full cursor lifetime and preserve fallback inputs', () => {
  const source = `export function f(start, count, offset, limit) {
    const a = new Float64Array([2, 3, 5, 7, 11, 13, 17, 19])
    let idx = start, N = count, off = offset, sum = 0, seen = 0
    for (let k = 0; k < N; k++) {
      sum += a[idx + off]
      idx = idx === 0 ? N - 1 : idx - 1
      if (++seen === limit) break
    }
    return [sum, idx, seen, 1 / idx]
  }`
  compare(source, [
    [0, 4, 0, 4], [4, 3, -1, 3], [0, 0, 0, 3], [0, -1, 0, 3],
    [-1, 3, 0, 3], [-2147483648, 3, 0, 3], [2147483647, 3, 0, 3],
    [0, -2147483648, 0, 3], [0, 2147483647, 0, 3], [0, 2147483648, 0, 3],
    [0.5, 4, 0, 3], [0, 3.5, 0, 3], [NaN, 4, 0, 3], [0, NaN, 0, 3],
    [-0, 3, 0, 3], [-0, 0, 0, 3], [0, 4, -2147483648, 3], [0, 4, 2147483647, 3],
  ])
})

test('counter width: guarded words preserve mutation order and object coercion on zero work', () => {
  const source = `export function f(n) {
    let calls = 0, index = 0
    const key = { valueOf() { calls++; return index++ } }
    const a = new Float64Array([2, 3, 5, 7])
    let cursor = key, N = n, sum = 0
    for (let k = 0; k < N; k++) { sum += a[cursor]; cursor = cursor === 0 ? N - 1 : cursor - 1 }
    return [sum, calls, index]
  }`
  compare(source, [[0], [1], [2], [4], [0]])
  compare(`export function f(mode) {
    const a = new Float64Array([2, 3, 5, 7])
    let cursor = 0, N = 4, sum = 0
    for (let k = 0; k < N; k++) {
      sum += a[cursor]
      cursor = cursor === 0 ? N - 1 : cursor - 1
      if (mode) { N = 4294967296; cursor = -2147483648 }
      if (k === 2) break
    }
    return [sum, cursor, N]
  }`, [[0], [1]])
})


test('counter width: a parameter the loop never writes takes a word in the guarded arm, as a local does', () => {
  // `src[start + k]` with `start` a Number parameter: the guard proves it whole and
  // the index in bounds, so the arm reads a word and the copy lifts (to lanes: of 100 bytes at most);
  // a fractional start fails the guard into the checked arm, as JS answers it
  const source = `function frame (src, start, n) {
    const out = new Uint8Array(n + 1)
    let k = 0
    while (k < n) { out[1 + k] = src[start + k]; k = k + 1 }
    let h = 0
    for (let i = 0; i <= n; i++) h = (h * 31 + out[i]) | 0
    return h
  }
  export function f(m) {
    const src = new Uint8Array(300)
    for (let i = 0; i < 300; i++) src[i] = i * 7 + 3
    let h = 0
    for (let s = 0; s < m; s++) h = (h + frame(src, s * 0.5, 100) + frame(src, s * 1.5, 50) + frame(src, 290 - s, 20)) | 0
    return h
  }`
  compare(source, [[0], [1], [9]])
  // the lift is the level-2 vectorizer's (optimize/vectorize): the leg's level compiles it
  if (!onKernel() && !belowOpt(2)) ok(/memory\.copy|v128\.store/.test(compile(source, { wat: true })), 'the copy reads a word offset')
})

test('counter width: companion while cursors need progress on every continuing path', () => {
  const constInt = x => Array.isArray(x) && x[0] == null && Number.isInteger(x[1]) ? x[1] : null
  const options = { constInt, evRange: x => constInt(x) != null ? [x[1], x[1]] : null, closureWrites: new Set() }
  // (the least over the ways that complete a round: one a `break`, a `return` or a throw ends bounds none)
  const cases = [
    ['unit', ['++', 'i'], 1],
    ['sequence', [';', ['++', 'i'], ['+=', 'i', [null, 2]]], 3],
    ['branches', ['if', 'mode', ['++', 'i'], ['+=', 'i', [null, 2]]], 1],
    ['conditional skip', ['if', 'mode', ['++', 'i']], 0],
    ['short circuit', ['&&', 'mode', ['++', 'i']], 0],
    ['nullish skip', ['??', 'mode', ['++', 'i']], 0],
    ['optional call, as prepare writes it', ['?:', ['==', 'fn', [null, null]], [], ['()', 'fn', ['++', 'i']]], 0],
    ['continue skips progress', [';', ['if', 'mode', ['continue']], ['++', 'i']], 0],
    ['continue after progress', [';', ['if', 'mode', ['{}', [';', ['+=', 'i', [null, 2]], ['continue']]]], ['++', 'i']], 1],
    ['break before progress', [';', ['if', 'mode', ['break']], ['++', 'i']], 1],
    ['every way leaves', [';', ['++', 'i'], ['break']], Infinity],
    ['a jump past the progress', ['label', 'L', ['{}', [';', ['if', 'mode', ['break', 'L']], ['++', 'i']]]], 0],
    ['a jump behind the progress', [';', ['++', 'i'], ['label', 'L', ['{}', [';', ['if', 'mode', ['break', 'L']], ['++', 'i']]]]], 1],
    ['a break of an inner loop', ['do', ['{}', [';', ['if', 'mode', ['break']], ['++', 'i']]], 'mode'], 0],
    ['an inner loop that runs once at least', ['do', ['++', 'i'], 'mode'], 1],
    ['nested loop', ['while', 'mode', ['++', 'i']], 0],
    ['a throw between', ['try', [';', ['()', 'fn', null], ['++', 'i']], ['catch', 'e', [';']]], 0],
    ['decrement', ['--', 'i'], null],
    ['decrement in a loop that may not run', ['while', 'mode', ['--', 'i']], null],
    ['unknown write', ['=', 'i', 'mode'], null],
  ]
  for (const [label, body, want] of cases)
    is(minAdvanceBudget(body, 'i', options), want, label)
  is(minAdvanceBudget([';', ['--', 'i'], ['if', 'mode', ['-=', 'i', [null, 3]]]], 'i', { ...options, down: true }), 1, 'the way down')
  is(minAdvanceBudget(['if', 'mode', ['continue']], 'i', options, ['++', 'i']), 1, 'the step of a for runs past a continue')
  is(maxAdvanceBudget(['??', 'mode', ['++', 'i']], 'i', options), 1, 'optional advance still contributes to the upper budget')

  const trial = (advance, start = 0, bound = 4, before = null) => {
    const read = ['[]', 'a', ['postfix', ['++', 'op']]]
    const body = [';', ['let', ['=', 'ip', 0], ['=', 'op', start]],
      ['while', ['<', 'ip', bound], [';', ...(before ? [before] : []), read, advance]]]
    const proven = new Set(), hulls = new Map([['op', undefined]])
    const prior = ctx.func
    ctx.func = createActiveFunction({ body })
    try { scanIntervalIdx(body, name => name === 'a' ? 4 : null, { out: proven, bindings: hulls }) }
    finally { ctx.func = prior }
    return { hit: proven.has(read), hull: hullOf(hulls.get('op')) }
  }
  is(trial(['++', 'ip']), { hit: true, hull: [0, 4] }, 'post-increment read excludes the final landing')
  const consts = ctx.scope.consts, constInts = ctx.scope.constInts, globals = ctx.scope.globalTypes
  try {
    ctx.scope.consts = new Set(['BOUND'])
    ctx.scope.constInts = new Map([['BOUND', 4]])
    ctx.scope.globalTypes = new Map([['BOUND', 'i32']])
    is(trial(['++', 'ip'], 0, 'BOUND'), { hit: true, hull: [0, 4] }, 'an immutable module bound remains stable')
  } finally { ctx.scope.consts = consts; ctx.scope.constInts = constInts; ctx.scope.globalTypes = globals }
  is(trial(['if', 'mode', ['++', 'ip'], ['++', 'ip']]), { hit: true, hull: [0, 4] }, 'both arms make progress')
  is(trial(['if', 'mode', ['++', 'ip']]), { hit: false, hull: null }, 'one skipped step removes the finite trip budget')
  is(trial(['++', 'ip'], 2147483647), { hit: false, hull: [2147483647, 2147483651] }, 'a landing outside int32 is told as it is: no word holds that hull')
  is(trial(['++', 'ip'], -0), { hit: false, hull: null }, 'initial negative zero remains observable')
  is(trial(['++', 'ip'], 0, 4, ['if', 'mode', ['continue']]), { hit: false, hull: null }, 'continue cannot hide unbounded companion advances')
})

test('counter width: bounded companion while cursors preserve outputs and final values', () => {
  for (const bound of [0, 1, 4, 5]) for (const start of ['0', '-0', '2147483647']) {
    const source = `export function f(mode) {
      const a = new Uint8Array([3, 5, 7, 11]), out = new Uint8Array(4)
      let ip = 0, op = ${start}, first = 1 / op
      while (ip < ${bound}) {
        out[op++] = a[ip]
        if (mode) ip++; else ip++
      }
      return [out.join(), ip, op, first]
    }`
    compare(source, [[0], [0], [1], [0]])
  }
  // The first loop can skip its tested advance. The second must not inherit
  // its companion's rejected range, and each invocation starts fresh.
  compare(`export function f(mode) {
    const a = new Uint8Array([3, 5, 7, 11]), out = new Uint8Array(8)
    let ip = 0, op = 0
    while (ip < 4) { out[op++] = a[ip]; if (mode || op > 4) ip++ }
    let tail = op
    while (ip < 6) { tail++; ip++ }
    return [out.join(), ip, op, tail]
  }`, [[0], [0], [1], [0]])
})

// The hull of the walk above is told whole, past the word's end too: the word is the choice of what stores the
// name, a word where every value it takes is one, the landing its last step leaves it at among them.
test('counter width: a cursor is a word where its landing is one', () => {
  if (onKernel()) return
  const type = (start, level) => findFunc(parse(`export function f(mode) {
    const a = new Uint8Array([3, 5, 7, 11]), out = new Uint8Array(4)
    let ip = 0, op = ${start}
    while (ip < 4) {
      out[op++] = a[ip]
      if (mode) ip++; else ip++
    }
    return [out.join(), ip, op]
  }`, { level, watr: false, coalesceLocals: false, sourceInline: false }), '$f').find(n => n[0] === 'local' && n[1].startsWith('$op'))[2]
  // (four rounds: 2147483643 + 4 is the word's last, 2147483644 + 4 one past it)
  for (const level of [0, 2, 'speed']) for (const [start, want] of [['0', 'i32'], ['2147483643', 'i32'], ['2147483644', 'f64'], ['2147483647', 'f64'], ['-0', 'f64'], ['0.5', 'f64']])
    is(type(start, level), want, `op from ${start} at ${level}`)
})

test('counter width: loop budgets cannot hide writes through module bindings', () => {
  const prior = ctx.func, globals = ctx.scope.globalTypes
  try {
    for (const global of ['ip', 'op']) {
      const read = ['[]', 'a', ['postfix', ['++', 'op']]]
      const body = [';', ['=', 'ip', 0], ['=', 'op', 0],
        ['while', ['<', 'ip', 4], [';', read, ['()', 'mutate', null], ['++', 'ip']]]]
      ctx.func = createActiveFunction({ body })
      ctx.scope.globalTypes = new Map([[global, 'f64']])
      const proven = new Set(), hulls = new Map([['op', undefined]])
      scanIntervalIdx(body, name => name === 'a' ? 4 : null, { out: proven, bindings: hulls })
      ok(!proven.has(read), `${global}: the call can invalidate the trip or cursor budget`)
      is(hullOf(hulls.get('op')), null, 'the complete lifetime is no hull')
    }
  } finally { ctx.func = prior; ctx.scope.globalTypes = globals }

  for (const head of ['while (ip < 4)', 'for (; ip < 4;)']) compare(`
    let ip = 0, calls = 0
    function mutate() { if (++calls < 8) ip = 0 }
    export function f() {
      ip = 0; calls = 0
      const a = new Uint8Array([3, 5, 7, 11]); let op = 0, sum = 0
      ${head} { sum += a[op++]; mutate(); ip++ }
      return [sum, ip, op, calls]
    }`, [[], [], []])
  compare(`let op = 0
    function mutate() { op = 4294967296 }
    export function f() {
      op = 0; let ip = 0, sum = 0
      const a = new Uint8Array([3, 5, 7, 11])
      while (ip < 4) { sum += a[op++]; mutate(); ip++ }
      return [sum, ip, op]
    }`, [[], [], []])
  for (const head of ['while (ip < bound)', 'for (; ip < bound;)']) compare(`let bound = 4
    function mutate() { bound = 8 }
    export function f() {
      bound = 4; let ip = 0, sum = 0
      const a = new Uint8Array([3, 5, 7, 11])
      ${head} { sum += a[ip]; mutate(); ip++ }
      return [sum, ip]
    }`, [[], [], []])
})

test('counter width: imul takes the product\'s range within one word, any word beyond', () => {
  if (onKernel()) return
  const range = (a, b) => intExprRange(['()', 'math.imul', [',', 'imul_a', 'imul_b']], (name) => name === 'imul_a' ? a : b)
  is(intExprRange(['()', 'math.imul', [',', [null, 3], [null, 5]]]), [15, 15], 'literals')
  is(range([0, 640], [0, 480]), [0, 307200], 'bounded names')
  is(range([-3, 2], [4, 5]), [-15, 10], 'a signed operand')
  is(range([0, 100000], [0, 100000]), [-2147483648, 2147483647], 'past one word: any word')
  is(range([0, 10], null), [-2147483648, 2147483647], 'an unknown operand: any word')
})

// A counter each pass of its loop admits by the truth of an element read at it (`(d =
// ops[i++])`, the read's own step, or `ops[i]` under `i++`) rises only through indices
// of elements its receiver holds, so it stays within the receiver's length: an array's
// eight-byte elements in a 32-bit memory, a string's i32 length (static.js
// elementCounter).
test('counter width: a counter admitted by an element read stays within its receiver\'s length', () => {
  const source = `const sum = (ops) => { let d, n = 0; for (let i = 0; (d = ops[i++]);) n += d; return n }
    const count = (ops) => { let n = 0; for (let i = 0; ops[i]; i++) n++; return n }
    const from = (ops) => { let d, i, n = 0; for (i = 1; (d = ops[i++]);) n = n * 2 + d; return n }
    const chars = (s) => { let n = 0; for (let i = 0; s[i]; i++) n += s.charCodeAt(i); return n }
    const mk = (ops) => (a, d, n, i) => { n = a; for (i = 0; (d = ops[i++]);) n += d; return n }
    export function f(a, b, c) {
      const ops = [a, b, c], g = [mk(ops), mk([c])]
      return [sum(ops), count(ops), from(ops), chars('ab' + a), g[a & 1](0), g[0](1, 2, 3, 4)]
    }`
  compare(source, [[1, 2, 3], [0, 5, 6], [4, 0, 6], [7, 8, 0], [NaN, 1, 2], [-1, -2, -3], [2.5, 1, 1]])
  if (!onKernel()) {
    // (the program's own functions: the stdlib's number parser converts digits)
    const own = parse(source, { level: 3, watr: false, sourceInline: false }).filter(n => Array.isArray(n) && n[0] === 'func' && !String(n[1]).startsWith('$__'))
    is(loopCount(own, n => n[0] === 'i32.trunc_sat_f64_s' || n[0] === 'f64.convert_i32_s'), 0, 'the counters index their arrays as words')
  }
})

// A unit's code compared admits the counter as the unit tested does: past the string's ends the code
// is NaN, which fails `>=`, `>`, `<`, `<=` and `===` (what a string's `s[i]` tested is written as,
// plan/unit-codes.js). NaN passes `!==`: that test bounds nothing.
test('counter width: a counter admitted by a unit\'s code compared stays within its string\'s length', () => {
  const source = `const upto = (s) => { let n = 0; for (let i = 0; s.charCodeAt(i) >= 48; i++) n += s.charCodeAt(i); return n }
    const equal = (s) => { let n = 0; for (let i = 0; 32 === s.charCodeAt(i); i++) n++; return n }
    const text = (s) => { let n = 0; for (let i = 0; s[i] !== undefined; i++) n += s.charCodeAt(i); return n }
    const tested = (s) => { let n = 0; for (let i = 0; s[i]; i++) n += s.charCodeAt(i); return n }
    const code = (s) => { let n = 0; for (let i = 0; s.charCodeAt(i); i++) n++; return n }
    export function f(a) { const s = '  ab' + a; return [upto('789 ' + a), equal(s), text(s), tested(s), code(s)] }`
  compare(source, [[1], ['x y'], [''], ['\u00e9'], [' '], ['a\u0000b']])
  if (!onKernel()) {
    const own = parse(source, { level: 3, watr: false, sourceInline: false }).filter(n => Array.isArray(n) && n[0] === 'func' && !String(n[1]).startsWith('$__'))
    is(loopCount(own, n => n[0] === 'i32.trunc_sat_f64_s' || n[0] === 'f64.convert_i32_s'), 0, 'the counters index their strings as words')
  }
  // a test NaN passes runs on past the end, and a read's own step ends one past a length of 2^31 - 1: Numbers
  compare(`const past = (s) => { let n = 0; for (let i = 0; s.charCodeAt(i) !== 32; i++) { n += i; if (i > 40) break } return n }
    const stepped = (s) => { let c, n = 0; for (let i = 0; (c = s.charCodeAt(i++)) < 128;) n += c; return n }
    export function f(a) { return [past('ab' + a), stepped('  ab' + a)] }`, [[1], ['x y'], [''], ['\u00e9']])
  // from a start near the top of a word: a test NaN passes, and a `charCodeAt` that is no string's, count on as Numbers
  compare(`const far = (s) => { let i = 2147483646, n = 0; for (; s.charCodeAt(i) !== 32; i++) { if (++n > 3) break } return i }
    const o = { charCodeAt: (k) => k < 3e9 ? 65 : NaN }
    const other = () => { let i = 2147483646, n = 0; for (; o.charCodeAt(i) >= 0; i++) { if (++n > 3) break } return i }
    export function f(a) { return [far('ab' + a), other()] }`, [[1], ['']])
})

test('counter width: element-admitted counters keep Number semantics past what bounds them', () => {
  // a receiver the host passes (any object), bytes (a length near 2^32), a string's
  // read's own step (one past an i32 length), a receiver the loop rebinds, a start
  // past every element (the read's step takes it past int32), a counter read after
  // the loop or captured, and a module counter
  compare(`const tail = (ops) => { let d, i; for (i = 0; (d = ops[i++]);); return i }
    const kept = (ops) => { let d, i, n = 0; const get = () => i; for (i = 0; (d = ops[i++]);) n += get(); return n }
    let shared = 0
    const outer = (ops) => { let d; for (shared = 0; (d = ops[shared++]);); return shared }
    const bytes = (u) => { let n = 0; for (let i = 0; u[i]; i++) n++; return n }
    const str = (s) => { let c, n = 0; for (let i = 0; (c = s[i++]);) n++; return n }
    const grow = (a) => { let u = a, n = 0; for (let i = 0; u[i]; i++) { n++; if (i === 1) u = [1, 1, 1, 1, 1, 1] } return n }
    const far = (ops) => { let d, i = 2147483647; for (; (d = ops[i++]);); return i }
    export function f(a, b) {
      const ops = [a, b, 0, 9]
      return [tail(ops), kept(ops), outer(ops), shared, bytes(new Uint8Array([a, b, 0])), str('xy' + a), grow([a, b]), far(ops)]
    }`, [[1, 2], [0, 1], [3, 0], [NaN, 4]])
  compare(`export function f(ops) { let d, n = 0; for (let i = 0; (d = ops[i++]);) n += d; return n }`, [[[1, 2, 3]], [[4, 0, 6]], [[]]])
})

test('counter width: a compound assignment widens an integer-declared local as its plain form does', () => {
  // `i ||= x` stores either of the two, `i **= x` a power: neither is a word because `i` began as one.
  // (a bitwise operand of 2^63 and over is the README's own divergence, so none is given)
  const args = [2.5, NaN, -0, 0.5, 4294967296, -3, 31]
  const same = (a, b) => [].concat(a).every((x, i) => Object.is(x, [].concat(b)[i]))
  for (const op of [...MUTATE_OPS].filter(op => op.length > 1 && op !== '++' && op !== '--')) {
    const src = [0, 5, -1].map((init, k) => `export let v${k} = (x) => { let i = ${init}; i ${op} x; return [i, i + 0.5, 1 / i] }
      export let l${k} = (x) => { let i = ${init}, s = 0; for (let k = 0; k < 3; k++) { i ${op} x; s += i } return [i, s] }`).join('\n')
    const want = oracle(src)
    for (const optimize of levels(0, 2, 'speed')) {
      const got = run(src, { optimize })
      for (const name in want) for (const x of args)
        ok(same(got[name](x), want[name](x)), `i ${op} ${Object.is(x, -0) ? '-0' : x} in ${name} at ${optimize}: ${got[name](x)}, node ${want[name](x)}`)
    }
  }
})

// A sum of words is no word: `a += K` at the top of the word is the Number the
// source computes, whatever names the term (a module constant or binding, a
// call's word, an element), and its copies with it.
test('counter width: a sum by a term the integer levels cannot name widens as a literal\'s does', () => {
  const pre = `const K = 3
    let G = 5
    const g = (v) => v | 0
    const T = new Int32Array([9, 2147483647])`
  const forms = {
    step: L => `let a = k | 0; a += ${L}; return [a, a + 0.5]`,
    plain: L => `let a = k | 0; a = a + ${L}; return [a, a + 0.5]`,
    down: L => `let a = (-k - 1) | 0; a -= ${L}; return [a, a + 0.5]`,
    decl: L => `const a = k | 0; const b = ${L} + a; return [b, b + 0.5]`,
    loop: L => `let a = k | 0; for (let j = 0; j < 3; j++) a += ${L}; return [a, a + 0.5]`,
    copy: L => `let a = k | 0; a += ${L}; const c = a; return [c, c | 0]`,
    arm: L => `let a = k | 0; a += 3; const e = n > 0 ? a : ${L}; return [e, e + 0.5]`,
    store: L => `let a = k | 0; a += ${L}; const F = new Float64Array(1); F[0] = a; const B = [0]; B[0] = a; return [F[0], B[0]]`,
    index: L => `let a = k | 0; a += ${L}; return [T[a] ?? -1, [4, 5][a] ?? -1]`,
    once: L => `let b = ${L}; b = g(k); b++; return [b, b + 0.5]`,
  }
  const same = (a, b) => a.length === b.length && a.every((x, i) => Object.is(x, b[i]))
  for (const leaf of ['3', 'K', 'G', 'g(n)', 'T[0]', 'K + K', 'K * 2']) {
    const src = pre + Object.entries(forms).map(([name, body]) => `\nexport let ${name} = (k, n) => { ${body(leaf)} }`).join('')
    const want = oracle(src)
    for (const optimize of levels(0, 1, 2, 'speed')) {
      const got = run(src, { optimize })
      for (const name in forms) for (const args of [[2147483647, 3], [2147483640, 9], [-2147483648, -2147483648], [1, 3]])
        ok(same(got[name](...args), want[name](...args)), `${name} by ${leaf} at ${optimize}: f(${args}) = ${got[name](...args)}, node ${want[name](...args)}`)
    }
  }
})

// A comparison reads its operand's magnitude wherever it stands: a conditional
// whose arms bound it (`a < 0 ? 1 : 0` is 0 or 1) still tests the sum.
test('counter width: a conditional\'s test observes an overflowed sum under its bounded arms', () => {
  const forms = {
    below: 'return a < 0 ? 1 : 0',
    above: 'return a > 2147483647 ? 1 : 0',
    equal: 'return a === -2147483646 ? 1 : 0',
    param: 'return a < n ? 1 : 0',
    nested: 'return (a < 0 ? 1 : 0) + 5',
    arg: 'return Math.abs(a > 100 ? 2 : 3)',
    decl: 'const r = a < 0 ? 1 : 0; return r',
    inner: 'return a < 0 ? 1 : a > 2147483647 ? 2 : 3',
  }
  const src = Object.entries(forms).map(([name, tail]) => `export let ${name} = (k, n) => { let a = k | 0; a += 3; ${tail} }`).join('\n')
  const want = oracle(src)
  for (const optimize of levels(0, 1, 2, 'speed')) {
    const got = run(src, { optimize })
    for (const name in forms) for (const args of [[2147483647, 5], [2147483644, 5], [1, 5], [-2147483648, 5]])
      is(got[name](...args), want[name](...args), `${name} at ${optimize}: f(${args})`)
  }
})

// A step under a test of its own name is the exact integer where the test
// keeps the result in the word (`rep--` under `rep > 0`, `b++` under `b < n`
// for a word `n`), and the Number everywhere else: at the word's end, under a
// test the other way, after another write, in a loop the test does not head.
test('counter width: a step keeps a word only under a test that holds it there', () => {
  const pre = `const K = 3
    const g = (v) => v | 0
    const T = new Int32Array([2147483647, -2147483648, 5, 0])`
  const forms = {
    down: 'let b = g(k), t = 0; while (b > 0) { b--; if (++t > 3) break } return [b, t]',
    downEnd: 'let b = g(k), t = 0; while (b >= -2147483648) { b--; if (++t > 3) break } return [b, b + 0.5, t]',
    up: 'let b = g(k), t = 0; while (b < (n | 0)) { b++; if (++t > 3) break } return [b, t]',
    upNumber: 'let b = g(k), t = 0; while (b < n) { b++; if (++t > 3) break } return [b, b + 0.5, t]',
    upEnd: 'let b = g(k), t = 0; while (b <= 2147483647) { b++; if (++t > 3) break } return [b, b + 0.5, t]',
    byTwo: 'let b = g(k), t = 0; while (b < 2147483647) { b += 2; if (++t > 3) break } return [b, b + 0.5, t]',
    twice: 'let b = g(k), t = 0; while (b < 2147483647) { b++; b++; if (++t > 3) break } return [b, b + 0.5, t]',
    rewritten: 'let b = 0, t = 0; b = g(n); while (b < 10) { b = g(k); b++; if (++t > 2) break } return [b, b + 0.5, t]',
    inTest: 'let b = g(n), t = 0; while (b < 10 && (b = g(k)) !== 7) { b++; if (++t > 2) break } return [b, b + 0.5, t]',
    nested: 'let b = g(k); if (b < 2147483647) { for (let j = 0; j < 3; j++) b++ } return [b, b + 0.5]',
    bottom: 'let b = g(k), t = 0; do { b++; t++ } while (b < 5 && t < 3); return [b, b + 0.5, t]',
    closure: 'let b = g(n), t = 0; const set = () => { b = g(k) }; while (b < 10) { set(); b++; if (++t > 2) break } return [b, b + 0.5, t]',
    counted: 'let b = g(k), t = 0; for (; b < 2147483647 && t < 3; b++) t++; return [b, t]',
    arm: 'let b = g(k); if (b < 2147483647) b++; if (b > -2147483648) b--; return [b, b + 0.5]',
    otherWay: 'let b = g(k); if (b > 0) b++; return [b, b + 0.5]',
    either: 'let b = g(k); if (b < 5 || n > 0) b++; return [b, b + 0.5]',
    openBound: 'let b = g(k), x = g(n) + K; if (b < x) b++; return [b, b + 0.5, x]',
    element: 'let b = g(k); if (b < T[0]) b++; if (b > T[1]) b--; return [b, b + 0.5]',
    byte: 'const s = new Uint8Array([200, 3, 9]); let rep = s[n & 3], t = 0; while (rep > 0) { t += rep; rep-- } return [rep, t]',
    unsigned: 'let b = g(k); const u = n >>> 0; if (b < u) b++; return [b, b + 0.5]',
    unsignedElement: 'const U = new Uint32Array([4294967295, 0]); let b = g(k); if (b < U[0]) b++; return [b, b + 0.5]',
  }
  const src = pre + Object.entries(forms).map(([name, body]) => `\nexport let ${name} = (k, n) => { ${body} }`).join('')
  const want = oracle(src)
  const same = (a, b) => a.length === b.length && a.every((x, i) => Object.is(x, b[i]))
  for (const optimize of levels(0, 1, 2, 'speed')) {
    const got = run(src, { optimize })
    for (const name in forms) for (const args of [[2147483647, 3], [2147483646, 3], [-2147483648, 3], [-2147483647, 3], [5, 3], [2147483645, 2147483647], [3, 2147483647], [2147483647, 4294967295]])
      ok(same(got[name](...args), want[name](...args)), `${name} at ${optimize}: f(${args}) = ${got[name](...args)}, node ${want[name](...args)}`)
  }
})

// A counter that counts down from a computed start toward a constant (`for (let i = n - 1; i >= 0; i--)`, n a
// parameter): a copy of the loop runs from the start's word where the start is an int32 and no minus zero, the
// loop as written elsewhere (compile/plan/counted-loops.js wordStart).
test('counter width: a counter counting down from a computed start is a word of a copy', () => {
  // (a read at the counter stands in the loop itself: behind a call the plan sees no index, and makes no copy)
  const pre = `const x = new Float64Array(12), y = new Float64Array(12)
    const fill = () => { for (let j = 0; j < 12; j++) { x[j] = j + 0.25; y[j] = 0 } }`
  const inline = (loop) => loop.replace(/at\(([^()]+)\)/g, '(x[$1] === undefined ? 1000 : x[$1])')
  const STARTS = [[5], [12], [13], [1], [0], [-0], [-3], [2.5], [0.5], [NaN], [Infinity], [-Infinity], [2147483647], [2147483648], [2147483653], [-2147483648], [4294967296], [1e300]]
  const LOOPS = [
    'for (let i = n - 1; i >= 0; i--) { if (++c > 30) break; s = s * 0.5 + at(i) }',
    'for (let i = n; i > 0; i--) { if (++c > 30) break; s = s * 0.5 + at(i - 1) }',
    'for (let i = n * 2 - 1; i >= 3; i -= 2) { if (++c > 30) break; s = s * 0.5 + at(i) }',
    'for (let i = n - 1; i > -3; --i) { if (++c > 30) break; s = s * 0.5 + at(i) }',
    // (a start of minus zero: the counter is read as a number, and stays minus zero)
    'for (let i = n; i >= 0; i--) { if (++c > 30) break; s += 1 / i + at(i) }',
    'for (let i = n - 1; i >= 0; i--) { if (++c > 30) break; if (i === 3) continue; if (i === 1) break; y[i] = at(i) * 2; s += y[i] }',
    'for (let i = n - 1; i >= 0; i--) { for (let k = i - 1; k >= 0; k--) { if (++c > 60) break; s += at(k) } if (c > 60) break }',
  ]
  for (const loop of LOOPS) compare(`${pre}
    export function f(n) { fill(); let s = 0, c = 0; ${inline(loop)}; return [s, c, y[2], y[7]] }`, STARTS)
  // a counter declared before its loop, read after it: a `for` with no declaration (a countdown in a `while`'s
  // test written out), a `while` whose body steps it, at its end, at its head, twice, under a label
  const OUTER = [
    'let i = n | 0; while (i-- > 0) { if (++c > 30) break; s = s * 0.5 + at(i) }',
    'let i = n - 1; for (; i >= 0; i--) { if (++c > 30) break; s = s * 0.5 + at(i) }',
    'let i = n - 1; while (i >= 0) { if (++c > 30) break; s = s * 0.5 + at(i); i-- }',
    'let i = n - 1; while (i > -2) { if (++c > 30) break; s = s * 0.5 + at(i); i -= 3 }',
    'let i = n; while (i >= 1) { i--; if (++c > 30) break; if (i === 3) continue; s = s * 0.5 + at(i) }',
    'let i = n - 1; while (i >= 0) { if (++c > 30) break; if (i % 2 === 1) { s += at(i); i-- } else { s -= at(i); i -= 2 } }',
    'let i = n - 1; L: while (i >= 0) { for (let k = 0; k < 3; k++) { if (++c > 60) break L; if (k === i) { i--; continue L } s += at(i) + k } i-- }',
    'let i = n - 1; for (let r = 0; r < 2; r++) { while (i >= 0) { if (++c > 30) break; s = s * 0.5 + at(i); i-- } i += 3 }',
    // (a `continue` ahead of the step that ends the body does not take the step: the body is no `for`'s)
    'let i = n - 1; while (i >= 0) { if (++c > 30) break; if (i === 3 && c < 6) continue; s = s * 0.5 + at(i); i-- }',
    'let i = n - 1; while (i >= 0) { if (++c > 30) break; if (i === 4) i--; s = s * 0.5 + at(i); i-- }',
    // (a body that takes the counter off the integers, or up: the copy is the same loop, whatever it does)
    'let i = n - 1; while (i >= 0) { if (++c > 30) break; s = s * 0.5 + at(i); i = i > 5 ? i - 2.5 : i - 1 }',
    'let i = n - 1; while (i >= 0) { if (++c > 30) break; s = s * 0.5 + at(i); if (c === 2) i += 3; i-- }',
  ]
  // a counter something else reads while the loop runs keeps its one name: a closure's, a module's; and a body
  // that holds a closure is copied with none of its own
  // (the closure is kept in an array and called through it: one the compiler writes in place reads nothing while
  // the loop runs)
  compare(`${pre}
    export function f(n) { fill(); let s = 0, c = 0, i = n - 1; const peek = [() => i, () => i * 2]; while (i >= 0) { if (++c > 30) break; s = s * 0.5 + ${inline('at(i)')} + peek[c & 1](); i-- } return [s, c, i] }`, STARTS)
  // (the module's reader calls itself: one the compiler writes in place is copied with the loop, and reads the copy's name)
  compare(`${pre}
    let g = 0
    function peek(d) { return d > 0 ? peek(d - 1) + 1 : g }
    export function f(n) { fill(); let s = 0, c = 0; g = n - 1; while (g >= 0) { if (++c > 30) break; s = s * 0.5 + ${inline('at(g)')} + peek(c & 3); g-- } return [s, c, g] }`, STARTS)
  compare(`${pre}
    export function f(n) { fill(); let s = 0, c = 0; const fs = []; for (let i = n - 1; i >= 0; i--) { if (++c > 30) break; const k = c; fs.push(() => k * 2); s = s * 0.5 + ${inline('at(i)')} } for (const h of fs) s += h(); return [s, c] }`, STARTS)
  // a loop a `try` guards: a throw from its body is caught with the counter where the loop left it
  compare(`${pre}
    export function f(n) { fill(); let s = 0, c = 0, i = n - 1; try { while (i >= 0) { if (++c > 30) break; if (i === 2) throw new Error('two'); s = s * 0.5 + ${inline('at(i)')}; i-- } } catch (e) { s += 7 } return [s, c, i] }`, STARTS)
  // (a word of a Number past 2^63 is the compiler's known other answer, test/audit-regressions.js: not asked here)
  for (const loop of OUTER) compare(`${pre}
    export function f(n) { fill(); let s = 0, c = 0; ${inline(loop)}; return [s, c, i, 1 / i] }`, loop.includes('n | 0') ? STARTS.filter(([v]) => !(Math.abs(v) >= 2 ** 63)) : STARTS)
  if (onKernel()) return
  // the copy is made, and its counter is a word: the map over it is in lanes at the speed tier
  const map = (start, test = 'i >= 0') => `const a = new Float64Array(64), b = new Float64Array(64), o = new Float64Array(64)
    export function f(n) { for (let i = ${start}; ${test}; i--) o[i] = a[i] * 0.5 + b[i]; return o[3] }`
  const loops = (src) => count(findFunc(parse(src, { level: 2, watr: false }), '$f'), n => n[0] === 'loop')
  const lanes = (src) => /f64x2/.test(JSON.stringify(findFunc(parse(src, { level: 'speed' }), '$f')))
  ok(loops(map('n - 1')) > loops(map('a.length - 1')), 'a start of a parameter: a copy beside the loop as written')
  ok(lanes(map('n - 1')) && lanes(map('n', 'i > 0').replace(/\[i\]/g, '[i - 1]')), 'in lanes')
  const outer = (loop) => `const a = new Float64Array(64), b = new Float64Array(64), o = new Float64Array(64)
    export function f(n) { ${loop}; return o[3] }`
  ok(lanes(outer('let i = n - 1; while (i >= 0) { o[i] = a[i] * 0.5 + b[i]; i-- }')), 'a `while` that steps its counter at the end of its body: in lanes')
  ok(lanes(outer('let i = n | 0; while (i-- > 0) o[i] = a[i] * 0.5 + b[i]')), 'a countdown in a `while`\'s test from a word: in lanes')
  ok(lanes(outer('let i = n - 1; for (; i >= 0; i--) o[i] = a[i] * 0.5 + b[i]')), 'a `for` with no declaration: in lanes')
  // a counter read after its loop: the copy's is declared ahead of it, a word in lanes all the same, and a copy
  // of elements a bulk move
  const read = (loop) => `const a = new Float64Array(64), b = new Float64Array(64), o = new Float64Array(64)
    export function f(n) { ${loop}; return i }`
  ok(lanes(read('let i = n - 1; while (i >= 0) { o[i] = a[i] * 0.5 + b[i]; i-- }')), 'a `while`\'s counter read after it: in lanes')
  ok(lanes(read('let i = n - 1; for (; i >= 0; i--) o[i] = a[i] * 0.5 + b[i]')), 'a found counter of a `for` read after it: in lanes')
  ok(/memory\.copy/.test(JSON.stringify(findFunc(parse(read('let i = n - 1; while (i >= 0) { b[i] = a[i]; i-- }'), { level: 2 }), '$f'))), 'elements copied counting down, the counter read after: a bulk move')
  // not where the start is an integer already, nor where the counter is no index or is written
  // (a start that is an integer whatever it reads, one below the words at most: the loop under its own first test,
  // which holds the start a word; no copy)
  ok(lanes(map('(n | 0) - 1')), 'a word less one lies one below the words: in lanes under its own first test')
  // (a copy stores where the loop as written stores)
  const stores = (src) => count(findFunc(parse(src, { level: 2, watr: false }), '$f'), n => n[0] === 'f64.store')
  ok(stores(map('(n | 0) - 1')) < stores(map('n - 1')), 'a word less one: no copy, where a Number takes one')
  // (a product may be minus zero, `0 * -3`, and its counter a Number under a first test alone: the copy. The top
  // of this one is a word; of `(n | 0) * -1` it is past them, which takes the copy for that)
  ok(stores(map('(n >>> 1) * -3')) > stores(map('(n | 0) - 1')), 'a product that may be minus zero: a copy')
  ok(stores(map('n - 1')) > stores(map('a.length - 1')) && stores(map('a.length - 1')) === stores(map('63')), 'a length less one: no copy, as a literal takes none')
  const idle = (start) => `export function f(n) { const a = new Float64Array(8); let s = 0; for (let i = ${start}; i >= 0; i--) s += i * 0.5 + a[1]; return s }`
  is(count(findFunc(parse(idle('n - 1'), { level: 2, watr: false }), '$f'), n => n[0] === 'loop'), count(findFunc(parse(idle('63'), { level: 2, watr: false }), '$f'), n => n[0] === 'loop'), 'a counter that indexes nothing: no copy')
  ok(stores(map('n | 0')) < stores(map('n - 1')), 'a word: no copy')
  const within = (name, src) => count(findFunc(parse(src, { level: 2, watr: false }), name), n => n[0] === 'loop')
  const handed = (make, read) => `function g(t) { let s = 0; for (let i = t.length - 1; i >= 0; i--) s += ${read}; return s }
    export function f(n) { return g(${make('n')}) + g(${make('n + 1')}) }`
  is(within('$g', handed(n => `new Float64Array(${n})`, 't[i]')), 1, 'the length of a typed array a function is handed, less one: no copy')
  is(within('$g', handed(n => `"abc" + (${n})`, 't.charCodeAt(i) + t[i].length')), 1, 'the length of a string, less one: no copy')
  // (a copy's guard asks `floor` of a start that is a Number: no `floor` where none is made)
  const floors = (src) => count(findFunc(parse(src, { level: 2, watr: false }), '$f'), n => n[0] === 'f64.floor')
  const shaped = (head, body) => `const a = new Float64Array(64), b = new Float64Array(64), o = new Float64Array(64)
    export function f(n, p) { for (${head}) ${body}; return o[3] }`
  ok(floors(shaped('let i = n - 1; i >= 0; i--', 'o[i] = a[i] * 0.5 + b[i]')) > 0, 'a copy: its guard')
  is(floors(shaped('let i = n - 1; i >= 0; i--', '{ o[i] = a[i] * 0.5 + b[i]; if (o[i] > 5) i-- }')), 0, 'a `for` whose body writes its counter: no copy')
  is(floors(shaped('let i = n - 1; i > 0; i++', 'o[i & 63] = a[i & 63] * 0.5')), 0, 'a counter that steps up: no copy')
  is(floors(shaped('let i = n - 1; i >= 0;', '{ o[i] = a[i] * 0.5 + b[i]; if (o[i] < 5) break }')), 0, 'a counter nothing steps: no copy')
  is(floors(shaped('let i = n - 1; i >= 0; i--', '{ const k = o[i]; fs.push(() => k * 2) }').replace('for (', 'const fs = []; for (')), 0, 'a body that makes a closure: no copy')
  ok(floors(shaped('let i = n > 3 ? n : "" + n; i >= 0; i--', 'o[0] += o[i]')) < floors(shaped('let i = n - 1; i >= 0; i--', 'o[0] += o[i]')), 'a start that may be a string: no copy, where a Number takes one')
  // (a ring's cursor from a parameter takes the plan's integral copy; the loop left as written beside it is cold)
  is(floors(shaped('let i = n - 1; i >= 0; i--', '{ o[i] = a[p]; p = (p + 1) % 64 }')), 0, 'the loop as written beside an integral copy: no copy')
  // which starts lie among the int32s whatever they read, and take no copy: the hull, over a function's bindings
  const numberOf = (name) => ({ w: { lo: -2147483648, hi: 2147483647, int: true }, u8: { lo: 0, hi: 255, int: true }, f: { lo: 0, hi: 9, int: false }, inf: { lo: 0, hi: Infinity, int: true } })[name]
  const L = (v) => [null, v], hull = (e) => startHull(e, numberOf, null)
  is(hull(L(7)), [7, 7], 'a literal')
  is(hull(L(2.5)), null, 'a fraction')
  is(hull('u8'), [0, 255], 'a binding within integer ends')
  is([hull('f'), hull('inf'), hull('x')], [null, null, null], 'a binding of fractions, of no end, of no number')
  is(hull(['-', 'w', L(1)]), [-2147483649, 2147483646], 'a word less one: one below the words')
  is(hull(['|', 'x', L(0)]), [-2147483648, 2147483647], 'a word operation, whatever it reads')
  is(hull(['&', 'x', L(63)]), [0, 63], 'a mask of no sign bit')
  is(hull(['&', L(-8), 'x']), [-2147483648, 2147483647], 'a mask with the sign bit')
  is([hull(['>>>', 'x', L(0)]), hull(['>>>', 'x', L(1)]), hull(['>>>', 'x', L(28)])], [[0, 4294967295], [0, 2147483647], [0, 15]], 'an unsigned shift by its count')
  is([hull(['>>', 'x', L(0)]), hull(['>>', 'x', L(24)])], [[-2147483648, 2147483647], [-128, 127]], 'a signed shift by its count')
  is(hull(['+', ['*', 'u8', L(-3)], ['-', L(10), 'u8']]), [-765 - 245, 10], 'sums, differences and products of hulls')
  is([hull(['/', 'u8', L(2)]), hull(['+', 'u8', 'f']), hull(['~', 'x'])], [null, null, [-2147483648, 2147483647]], 'a quotient is none, nor a sum with none; a complement is a word')
})

// A countdown toward a bound that is no constant (`for (let i = n - 1; i >= k; i--)`), and one whose test steps the
// counter itself from a start no form makes an integer (`let i = n; while (i-- > 0)`): a copy runs from the start's
// word to the bound's where both are int32s, the bound above the words' floor where the last step passes it, and
// the loop as written elsewhere (compile/plan/counted-loops.js wordStart, downTest). A `while` over words that
// steps at the end of its body, an integral copy's among them, is the `for` of that step in place.
test('counter width: a countdown to a bound that is no constant, and one its test steps, are words of a copy', () => {
  const pre = `const x = new Float64Array(12), y = new Float64Array(12), HALF = 2.5
    const fill = () => { for (let j = 0; j < 12; j++) { x[j] = j + 0.25; y[j] = 0 } }`
  const inline = (loop) => loop.replace(/at\(([^()]+)\)/g, '(x[$1] === undefined ? 1000 : x[$1])')
  const program = (loop) => `${pre}
    export function f(n, k) { fill(); let s = 0, c = 0; ${inline(loop)}; return [s, c, y[2], y[7]] }`
  // starts and bounds: among the elements, past them, fractions, no numbers, the words' ends and one past each;
  // and the two from which a counter reaches the words' floor, where a word would wrap
  const PAIRS = [[-2147483646, -2147483648], [-2147483646, -2147483647]]
  for (const n of [5, 12, 13, 0, 2.5, NaN, 2147483647, 2147483648, -2147483648]) for (const k of [0, 2, -0, -2, 3.5, -1.5, NaN, 12, -2147483648, -2147483647, -2147483649, 2147483647, Infinity, -Infinity]) PAIRS.push([n, k])
  const BOUND = [
    'for (let i = n - 1; i >= k; i--) { if (++c > 30) break; s = s * 0.5 + at(i) }',
    'for (let i = n - 1; i > k; i--) { if (++c > 30) break; s = s * 0.5 + at(i) }',
    'for (let i = n - 1; k <= i; i--) { if (++c > 30) break; s = s * 0.5 + at(i) }',
    'for (let i = n - 1; i >= k - 2; i -= 2) { if (++c > 30) break; s = s * 0.5 + at(i) }',
    'for (let i = n - 1; i >= k; i--) { if (++c > 30) break; if (i === 3) continue; y[i] = at(i) * 2; s += y[i] }',
    'const kk = k | 0; for (let i = n - 1; i >= kk; i--) { if (++c > 30) break; s = s * 0.5 + at(i) }',
    'const kk = k & 7; for (let i = n - 1; i >= kk; i--) { if (++c > 30) break; s = s * 0.5 + at(i) }',
    'for (let i = x.length - 1; i >= k; i--) { if (++c > 30) break; s = s * 0.5 + at(i) }',
    'let i = n - 1; while (i >= k) { if (++c > 30) break; s = s * 0.5 + at(i); i-- } s += i',
    'const kk = k & 7; let i = x.length - 1; while (i > kk) { if (++c > 30) break; s = s * 0.5 + at(i); i-- } s += i',
    // a test that steps the counter, against a bound that is no constant
    'let i = n; while (i-- > k) { if (++c > 30) break; s = s * 0.5 + at(i) } s += i',
    'let i = n; while (i-- >= k) { if (++c > 30) break; s = s * 0.5 + at(i) } s += i',
    'let i = n; while (--i >= k) { if (++c > 30) break; s = s * 0.5 + at(i) } s += i',
    'let i = n; while (--i > k) { if (++c > 30) break; s = s * 0.5 + at(i) } s += i',
    'let i = n; while (k < i--) { if (++c > 30) break; s = s * 0.5 + at(i) } s += i',
    'let i = n; while (i-- !== k) { if (++c > 30) break; s = s * 0.5 + at(i) } s += i',
    'let i = x.length; while (i-- > k) { if (++c > 30) break; s = s * 0.5 + at(i) } s += i',
    // (a bound the loop writes, in its body or through a closure it calls: the loop as written)
    'for (let i = n - 1; i >= k; i--) { if (++c > 30) break; s = s * 0.5 + at(i); if (i === 4) k = 6 }',
    'const set = [() => { k = 6 }, () => { k = 7 }]; for (let i = n - 1; i >= k; i--) { if (++c > 30) break; s = s * 0.5 + at(i); if (i === 4) set[c & 1]() }',
    // (a bound that is a constant and no int32: a literal takes no copy; the module's fraction comes to the sweep
    // as the word an integral copy named it, in a copy that never runs)
    'for (let i = n - 1; i >= 0.5; i--) { if (++c > 30) break; s = s * 0.5 + at(i) }',
    'for (let i = n - 1; i > HALF; i--) { if (++c > 30) break; s = s * 0.5 + at(i) }',
    'for (let i = n - 1; i >= 4294967296; i--) { if (++c > 30) break; s = s * 0.5 + at(i) }',
    // (a constant at the words' floor: the last step passes below them, and the copy's test of it never holds)
    'for (let i = n - 1; i >= -2147483648; i--) { if (++c > 30) break; s = s * 0.5 + at(i) }',
  ]
  for (const loop of BOUND) compare(program(loop), PAIRS)
  // (a bound the module holds, written by a function the loop calls: one that calls itself is not written in place)
  compare(`${pre}
    let lim = 0
    function raise(d) { if (d > 0) return raise(d - 1) + 1; lim = 6; return 0 }
    export function f(n, k) { fill(); lim = k - 0; let s = 0, c = 0; for (let i = n - 1; i >= lim; i--) { if (++c > 30) break; s = s * 0.5 + ${inline('at(i)')}; if (i === 8) s += raise(c & 1) } return [s, c, lim] }`, PAIRS)
  const STARTS = [5, 12, 13, 1, 0, -0, -3, 2.5, 0.5, NaN, Infinity, -Infinity, 2147483647, 2147483648, -2147483648, -2147483647, -2147483649, 4294967296, 1e300].map(v => [v, 0])
  const STEP = [
    'let i = n; while (i-- > 0) { if (++c > 30) break; s = s * 0.5 + at(i) } s += i',
    'let i = n; while (--i >= 0) { if (++c > 30) break; s = s * 0.5 + at(i) } s += i',
    // (read for truth: met from above alone, and a start below runs as written, to no end)
    'let i = n; while (i--) { if (++c > 30) break; s = s * 0.5 + at(i) } s += i',
    'let i = n; while (--i) { if (++c > 30) break; s = s * 0.5 + at(i) } s += i',
    'let i = n; while (i-- !== 2) { if (++c > 30) break; s = s * 0.5 + at(i) } s += i',
    'let i = n; while (i-- != 2) { if (++c > 30) break; s = s * 0.5 + at(i) } s += i',
    'let i = n; while (i-- >= 1) { if (++c > 30) break; if (i === 3) continue; if (i === 1) break; s = s * 0.5 + at(i) } s += i',
    'let i = n; while (0 < i--) { if (++c > 30) break; s = s * 0.5 + at(i) } s += i',
    'for (let i = n; i-- > 0;) { if (++c > 30) break; s = s * 0.5 + at(i) }',
    'for (let i = n + 1; --i > 0;) { if (++c > 30) break; s = s * 0.5 + at(i - 1) }',
    'let i = n; for (; i-- > 0;) { if (++c > 30) break; s = s * 0.5 + at(i) } s += 1 / i',
    'while (n-- > 0) { if (++c > 30) break; s = s * 0.5 + at(n) } s += n',
    // (a body that writes the counter, a step beside the test's, a test that steps by two, a loop under its
    // label: as written)
    'let i = n; while (i-- > 0) { if (++c > 30) break; s = s * 0.5 + at(i); if (i === 5) i-- } s += i',
    'for (let i = n; i-- > 0; i--) { if (++c > 30) break; s = s * 0.5 + at(i) }',
    'let i = n; while ((i -= 2) > 0) { if (++c > 30) break; s = s * 0.5 + at(i) } s += i',
    'let i = n; L: while (i-- > 0) { for (let j = 0; j < 2; j++) { if (++c > 30) break L; if (j === (i & 1)) continue L; s = s * 0.5 + at(i) } } s += i',
  ]
  for (const loop of STEP) compare(program(loop), STARTS)
  // A start that is an integer whatever it reads, its top a word: the loop under its own first test, no copy. Where
  // that test fails the loop has run: a test that steps has stepped once. A start that may be minus zero (a
  // product), or whose top is past the words, takes the copy; a test of inequality the loop as written beside it.
  // (a word of a Number past 2^63 is the compiler's known other answer, test/audit-regressions.js: not asked here)
  const WORDS = [
    'for (let i = (n | 0) - 1; i >= 0; i--) { if (++c > 30) break; s = s * 0.5 + at(i) }',
    'for (let i = (n | 0) - 3; i > k; i--) { if (++c > 30) break; s = s * 0.5 + at(i) }',
    'let i = (n | 0) - 5; while (i-- > 0) { if (++c > 30) break; s = s * 0.5 + at(i) } s += i',
    'let i = (n | 0) - 5; while (--i >= 2) { if (++c > 30) break; s = s * 0.5 + at(i) } s += i',
    'let i = (n | 0) - 5; while (i--) { if (++c > 30) break; s = s * 0.5 + at(i) } s += i',
    'let i = (n | 0) + 5; while (i-- > 0) { if (++c > 30) break; s = s * 0.5 + at(i) } s += i',
    'for (let i = (n | 0) * -1; i >= 0; i--) { if (++c > 30) break; s += 1 / i + at(i) }',
    'for (let i = (n | 0) - 1; i >= -2147483648; i--) { if (++c > 30) break; s = s * 0.5 + at(i) }',
    // (a loop's own counter: its start's hull is the expression's, where a counter found declared has its
    // lifetime's. A test of inequality from below its constant runs on; a product whose top is a word is minus
    // zero at zero, and the loop reads it as one)
    'for (let i = (n | 0) - 5; i--;) { if (++c > 30) break; s = s * 0.5 + at(i) }',
    'for (let i = (n >>> 1) * -3; i >= 0; i--) { if (++c > 30) break; s += 1 / i + at(i) }',
  ]
  for (const loop of WORDS) compare(program(loop), PAIRS.filter(([v]) => !(Math.abs(v) >= 2 ** 63)).concat([[-5, 0], [6, 0], [7, 0], [-2147483643, 0], [2147483647, 2], [-0, 0]]))
  // the same from a start and a bound the function reads from an array: the plan's integral copy names them as
  // words first (a counter one below the words is no word of its own there), and the countdown is a copy inside it
  const held = (loop) => `${pre}
    const cfg = new Float64Array(2)
    export function f(nIn, kIn) { fill(); cfg[0] = nIn; cfg[1] = kIn; let n = cfg[0], k = cfg[1], s = 0, c = 0; ${inline(loop)}; return [s, c, y[2], y[7]] }`
  for (const loop of [BOUND[0], BOUND[1], BOUND[4], BOUND[8], BOUND[10], BOUND[11], BOUND[17]]) compare(held(loop), PAIRS)
  for (const loop of [STEP[0], STEP[1], STEP[2]]) compare(held(loop), STARTS)
  if (onKernel()) return
  // the copies are made, their counters words: a map over each is in lanes at the speed tier
  const outer = (loop) => `const a = new Float64Array(64), b = new Float64Array(64), o = new Float64Array(64)
    export function f(n, k) { ${loop}; return o[3] }`
  const func = (src, level) => findFunc(parse(src, { level }), '$f')
  const lanes = (loop) => /f64x2/.test(JSON.stringify(func(outer(loop), 'speed')))
  const B = 'o[i] = a[i] * 0.5 + b[i]'
  for (const loop of [`for (let i = n - 1; i >= k; i--) ${B}`, `for (let i = n - 1; i > k; i--) ${B}`, `for (let i = n - 1; k <= i; i--) ${B}`,
    `const kk = k | 0; for (let i = n - 1; i >= kk; i--) ${B}`, `for (let i = a.length - 1; i >= k; i--) ${B}`,
    `let i = n; while (i-- > 0) ${B}`, `let i = n; while (--i >= 0) ${B}`, `let i = n; while (i--) ${B}`, `while (n-- > 0) o[n] = a[n] * 0.5 + b[n]`,
    `for (let i = n; i-- > 0;) ${B}`, `let i = n; while (i-- > k) ${B}`, `let i = n; while (i-- >= k) ${B}`, `let i = a.length; while (i-- > k) ${B}`,
    // (the step on the right of its test, against a name and against a constant; a test of loose inequality)
    `let i = n; while (k < i--) ${B}`, `let i = n; while (0 < i--) ${B}`, `let i = n; while (i-- != 0) ${B}`,
    // (an integer start whose top is past the words: no word under its first test alone, so the copy)
    `for (let i = (n | 0) + 5; i-- > 0;) ${B}`,
    // (an integral copy's `while`, its counter and its bound words: the `for` of its step, in place)
    `let i = n - 1; while (i >= k) { ${B}; i-- }`, `let i = a.length - 1; while (i >= k) { ${B}; i-- }`])
    ok(lanes(loop), `in lanes: ${loop.replace(B, 'B')}`)
  // (a start and a bound read from an array: the copy inside the integral copy)
  const read = (loop) => `const a = new Float64Array(64), b = new Float64Array(64), o = new Float64Array(64), cfg = new Float64Array(2)
    export function set(n, k) { cfg[0] = n; cfg[1] = k }
    export function f() { const n = cfg[0], k = cfg[1]; ${loop}; return o[3] }`
  for (const loop of [`for (let i = n - 1; i >= k; i--) ${B}`, `for (let i = n - 1; i >= 0; i--) ${B}`, `let i = n; while (i-- > k) ${B}`])
    ok(/f64x2/.test(JSON.stringify(func(read(loop), 'speed'))), `in lanes, from an array's elements: ${loop.replace(B, 'B')}`)
  ok(/memory\.copy/.test(JSON.stringify(func(outer('for (let i = n - 1; i >= k; i--) b[i] = a[i]'), 2))), 'elements copied counting down to a parameter: a bulk move')
  // no copy where the loop is not the countdown: its guard asks `floor` of a Number, and none is asked
  const floors = (loop) => count(func(outer(loop), 2), n => n[0] === 'f64.floor')
  ok(floors(`let i = n; while (i-- > 0) ${B}`) > 0, 'a copy: its guard')
  // (one whose start and bound an integral copy tests: two loops more than the loop as written has)
  const loops = (loop) => count(func(outer(loop), 2), n => n[0] === 'loop')
  is([`for (let i = n - 1; i >= k; i--) ${B}`, `for (let i = n - 1; i >= 0.5; i--) ${B}`].map(loops), [4, 2], 'a countdown to a parameter: a copy; to a fraction: none')
  // (an integer start under its own first test asks nothing of it; one that may be minus zero is a Number's)
  is(floors(`for (let i = (n | 0) - 1; i >= 0; i--) ${B}`), 0, 'a word less one: no guard')
  is(floors(`let i = n; while (i-- > 0) { ${B}; if (o[i] > 5) i-- }`), 0, 'a test that steps a counter the body writes: no copy')
  is(floors(`for (let i = n; i-- > 0; i--) ${B}`), 0, 'a step beside the test\'s: no copy')
  is(floors(`let i = n; while ((i -= 2) > 0) ${B}`), 0, 'a test that steps by two: no copy')
  // (a word as written takes no copy, and a `while` of words is its `for`: the same loops)
  is(loops(`const kk = k & 63; let i = a.length - 1; while (i > kk) { ${B}; i-- }`), loops(`const kk = k & 63; for (let i = a.length - 1; i > kk; i--) ${B}`), 'a `while` over words that steps at its end: the loops its `for` has')
  is(floors(`const kk = k & 63; for (let i = a.length - 1; i >= kk; i--) ${B}`), 0, 'a start and a bound among the words: no copy')
})

// A counter a `for` found declared (`let w = 60; for (; w >= 0; w--)`) leaves the loop where its test failed or a
// `break` took it: among the head's values, a word past the loop as it is inside it (type/interval-proof.js
// visitFor). Dropped there, the counter was a Number for its whole life and its loop in no lift, where the same
// loop written as a `while` was.
test('counter width: a counter a `for` found declared keeps its range past the loop', () => {
  const pre = `const x = new Float64Array(61)
    const fill = () => { for (let j = 0; j < 61; j++) x[j] = j + 0.25 }`
  const FORMS = [
    'let w = 60; for (; w >= 0; w--) s += x[w]',
    'let w = 60; for (; w > 3; w--) s += x[w]',
    'let w = 0; for (; w < 61; w++) s += x[w]',
    'let w = 0; for (; w <= 60; w += 4) s += x[w]',
    'let w = 2; for (; w + 3 <= 60; w += 5) s += x[w + 3]',
    'let w = 0; for (; w < 61; w += 3) { if (w === k) break; s += x[w] }',
    'let w = 60; for (; w >= 0; w--) { if (w === k) break; if (w === 7) continue; s += x[w] }',
    // (no pass: the counter is where it was)
    'let w = 5; for (; w < 3; w++) s += x[w]',
    'let w = 5; for (; w >= 9; w--) s += x[w]',
    // (assigned by the head; and a loop run twice, its counter moved between)
    'let w = 9; for (w = 1; w < 50; w += 7) s += x[w]',
    'let w = 0; for (let r = 0; r < 2; r++) { for (; w < 30; w += 2) s += x[w]; w -= 9 }',
  ]
  // (the reads past the loop stand at the counter and beside it: one past either end names no element)
  for (const form of FORMS) compare(`${pre}
    export function f(k) { fill(); let s = 0; ${form}; return [s, w, 1 / w, x[w] === undefined ? 1000 : x[w], x[w - 1] === undefined ? 1000 : x[w - 1]] }`, [[-1], [0], [3], [12], [60]])
  if (onKernel()) return
  const lifted = (body, by) => by.test(JSON.stringify(findFunc(parse(`const a = new Float64Array(64), b = new Float64Array(64), o = new Float64Array(64)
    export function f() { ${body} }`, { level: 2 }), '$f')))
  ok(lifted('let w = 60; for (; w >= 0; w--) b[w] = a[w]; return w', /memory\.copy/), 'elements copied counting down, the counter read after: a bulk move')
  ok(lifted('let w = 0; for (; w < 61; w++) b[w] = a[w]; return w', /memory\.copy/), 'counting up: a bulk move')
  ok(lifted('let w = a.length - 4; for (; w >= 0; w--) b[w] = a[w]; return w', /memory\.copy/), 'from a length: a bulk move')
  ok(lifted('let w = 60; for (; w >= 0; w--) o[w] = a[w] * 0.5 + b[w]; return w', /f64x2/), 'a map, its counter read after: in lanes')
})

// A cursor a loop steps and resets where it is tested equal to a constant (`p = p + 1 === M ? 0 : p + 1`,
// `p++; if (p === M) p = 0`): the test takes one point out, which bounds nothing of a hull open past it, and the
// hull that ends at the point is closed under the loop. The loop's fixpoint tries it (type/interval-proof.js
// loopFixpoint, tested points): the cursor is a word and its reads of the ring are in bounds.
test('counter width: a cursor reset where it is tested equal to a constant stays in its ring', () => {
  const pre = `const M = 16
    const ring = new Float64Array(M), x = new Float64Array(64)
    const fill = () => { for (let j = 0; j < 64; j++) x[j] = (j * 7 % 13) - 6; for (let j = 0; j < M; j++) ring[j] = 0 }`
  const RINGS = [
    'p = p + 1 === M ? 0 : p + 1',
    'p = p + 1 == M ? 0 : p + 1',
    'p = p === M - 1 ? 0 : p + 1',
    'p = p + 1 !== M ? p + 1 : 0',
    'p++; if (p === M) p = 0',
    'p += 1; if (p == M) p = 0',
    'if (++p === M) p = 0',
    // (the reset is to another place, and the point another than the ring's size: a ring of fewer slots)
    'p++; if (p === M) p = 3',
    'p++; if (p === 8) p = 0',
    // (down to a point below)
    'p--; if (p === -1) p = M - 1',
    'p -= 1; if (p == -1) p = M - 1',
    'p = p === 0 ? M - 1 : p - 1',
    'p = p - 1 === -1 ? M - 1 : p - 1',
    // (a test of order: the loop's own budget for the cursor, its trips, stood over what the test leaves)
    'p++; if (p >= M) p = 0',
    'p += 1; if (p > M - 1) p = 0',
    'if (++p >= M) p -= M',
    'p++; if (p >= M) p -= M',
    'p += 3; if (p >= M) p -= M',
    'p = p > 0 ? p - 1 : M - 1',
    // (the point stands off the name by more than one: `p + 3 >= M + 2` is `p >= M - 1`)
    'p = p + 3 >= M + 2 ? 0 : p + 1',
    'p--; if (p < 0) p += M',
    // (the step by an amount written in the test: its value is the name as the step leaves it)
    'if ((p += 1) >= M) p = 0',
    'if ((p += 3) >= M) p -= M',
    'if ((p -= 1) < 0) p += M',
  ]
  // (rings of the slots from 8, and from 4 to 11)
  const SHIFTED = [['p--; if (p === 7) p = 15', 12], ['p++; if (p === 12) p = 4', 6]]
  // (no ring: a step of two passes the point, a point the cursor starts beyond, a reset out of the array)
  const OPEN = ['p += 2; if (p === M + 1) p = 0', 'p++; if (p === -5) p = 0', 'p++; if (p === 4) p = 40']
  const loop = (ring, entry) => `${pre}
    export function f(n, p0) { fill(); let p = ${entry}, s = 0; for (let i = 0; i < n; i++) { s += x[i] - (ring[p] === undefined ? 1000 : ring[p]); ring[p] = x[i]; ${ring} } return [s, p, ring[3], ring[15]] }`
  for (const [ring, entry] of SHIFTED) compare(loop(ring, String(entry)), [[0, 0], [1, 0], [5, 0], [6, 0], [40, 0], [64, 0]])
  for (const ring of [...RINGS, ...OPEN]) {
    // (entered from a literal, the form the fixpoint tries a hull for; and from a parameter, any Number)
    compare(loop(ring, '0'), [[0, 0], [1, 0], [15, 0], [16, 0], [17, 0], [40, 0], [64, 0]])
    compare(loop(ring, '5'), [[0, 0], [11, 0], [12, 0], [64, 0]])
    compare(loop(ring, 'p0'), [[0, 0], [40, 0], [64, 5], [64, 15], [64, 16], [64, -1], [64, 17], [20, 2.5]])
  }
  // a `while` over the same cursors, and a cursor two loops share
  for (const ring of RINGS.slice(0, 5)) compare(`${pre}
    export function f(n) { fill(); let p = 0, s = 0, i = 0; while (i < n) { s += x[i & 63] - ring[p]; ring[p] = x[i & 63]; ${ring}; i++ } for (let k = 0; k < 5; k++) { s += ring[p]; ${ring} } return [s, p] }`, [[0], [1], [16], [33], [200]])
  if (onKernel()) return
  // the ring's reads are in bounds: no conversion of the cursor and no test of it against the length
  const tests = (src) => count(findFunc(parse(src, { level: 2 }), '$f'), n => n[0] === 'i32.lt_u' || /trunc_sat/.test(n[0]) || n[0] === 'f64.eq')
  const plain = (ring) => `const M = 16
    const ring = new Float64Array(M), x = new Float64Array(64), y = new Float64Array(64)
    export function f() { let p = 0, s = 0; for (let i = 0; i < 64; i++) { s += x[i] - ring[p]; ring[p] = x[i]; y[i] = s; ${ring} } return y[63] }`
  for (const ring of RINGS) is(tests(plain(ring)), 0, `${ring}: the cursor a word, its reads untested`)
  // (entered inside the ring, above where an upward cursor is reset to and below where a downward one is: the end
  // no point stands beyond is a constant the loop assigns, and the low point itself the end of one counting down)
  for (const ring of ['p++; if (p >= M) p = 0', 'p++; if (p === M) p = 0', 'p--; if (p < 0) p = M - 1', 'p = p > 0 ? p - 1 : M - 1'])
    is(tests(plain(ring).replace('let p = 0', 'let p = 5')), 0, `${ring}, entered at 5: its reads untested`)
  // (a ring that does not begin at zero: its low end is one above the point it is tested at, or where it is reset to)
  for (const [ring, entry] of SHIFTED) is(tests(plain(ring).replace('let p = 0', `let p = ${entry}`)), 0, `${ring}, entered at ${entry}: its reads untested`)
  for (const ring of OPEN) ok(tests(plain(ring)) > 0, `${ring}: no ring, its reads tested`)
  // two cursors of one loop, the second entered above where it is reset to; a phase stepped past its table's end
  const two = `const a = new Float64Array(16), b = new Float64Array(32)
    export function f(n) { let p = 0, q = 5, s = 0; for (let i = 0; i < n; i++) { s += a[p] * b[q]; a[p] = i; b[q] = s; if (++p === 16) p = 0; q++; if (q >= 32) q = 0 } return [s, p, q] }`
  const phase = `const t = new Float64Array(1024)
    export function f(n) { let ph = 0, s = 0; for (let i = 0; i < n; i++) { s += t[ph]; t[ph] = i; ph += 37; if (ph >= 1024) ph -= 1024 } return [s, ph] }`
  // (a cursor that closes beside a name that is tested and reset and does not: each on its own)
  const beside = `const a = new Float64Array(16)
    export function f(n) { let p = 0, q = 0, s = 0; for (let i = 0; i < n; i++) { s += a[p] + q; a[p] = i; if (++p === 16) p = 0; q += 2; if (q === 17) q = 1 } return [s, p, q] }`
  compare(beside, [[0], [1], [33], [100], [4096]])
  is(tests(beside.replace('i < n', 'i < 4096')), 0, 'a cursor in its ring beside a name that passes its point')
  // (counted to a literal: a parameter's bound is converted, which the count of tests would take for one)
  for (const src of [two, phase]) { compare(src, [[0], [1], [33], [100], [4096]]); is(tests(src.replace('i < n', 'i < 4096')), 0, 'each cursor in its ring') }
})
