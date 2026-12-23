import test from 'tst'
import { is, ok, throws } from 'tst/assert.js'
import { run, wat, funcWat, oracle } from './util.js'
import { belowOpt, levels } from './_matrix.js'
import parseWat from 'watr/parse'


// Expression body multi-return

test('multi: 2-value return', () => {
  const { f } = run('export let f = (a, b) => [a + 1, b * 2]')
  const [x, y] = f(3, 5)
  is(x, 4)
  is(y, 10)
})

test('multi: 3-value return', () => {
  const { f } = run('export let f = (a, b, c) => [a * 2, b * 3, c * 4]')
  const [x, y, z] = f(1, 2, 3)
  is(x, 2)
  is(y, 6)
  is(z, 12)
})

test('multi: identity', () => {
  const { f } = run('export let f = (a, b) => [a, b]')
  const [x, y] = f(42, 99)
  is(x, 42)
  is(y, 99)
})

// Block body multi-return

test('multi: block body return', () => {
  const { f } = run(`export let f = (x) => {
    let y = x * 2
    return [x, y]
  }`)
  const [a, b] = f(5)
  is(a, 5)
  is(b, 10)
})

test('multi: block body with if', () => {
  const { f } = run(`export let f = (x) => {
    if (x > 0) return [x, 1]
    return [-x, -1]
  }`)
  const [a, b] = f(5)
  is(a, 5)
  is(b, 1)
  const [c, d] = f(-3)
  is(c, 3)
  is(d, -1)
})

// Color-space pattern

test('multi: rgb2xyz pattern', () => {
  const { rgb2xyz } = run(`export let rgb2xyz = (r, g, b) => [
    r * 0.4124 + g * 0.3576 + b * 0.1805,
    r * 0.2126 + g * 0.7152 + b * 0.0722,
    r * 0.0193 + g * 0.1192 + b * 0.9505
  ]`)
  const [x, y, z] = rgb2xyz(1, 1, 1)
  // Sum of coefficients for each row
  ok(Math.abs(x - 0.9505) < 0.001)
  ok(Math.abs(y - 1.0) < 0.001)
  ok(Math.abs(z - 1.089) < 0.001)
})

// Single-value still works in multi profile

test('multi profile: single return still works', () => {
  const { f } = run('export let f = (a, b) => a + b')
  is(f(2, 3), 5)
})

test('multi profile: block single return', () => {
  const { f } = run(`export let f = (x) => {
    let y = x * 2
    return y
  }`)
  is(f(5), 10)
})


test('multi: conditional tuple arms share the existing multiple-result ABI', () => {
  const src = `export const pair = n => n > 0 ? [n, 1] : n < 0 ? [-n, -1] : [0, 0]
    export function mixed(n) { return n ? [false, 7n, 'yes', -0] : [true, -9n, 'no', undefined] }
    export const mixedExpr = n => n ? [false, 7n, 'yes', -0] : [true, -9n, 'no', undefined]
    export const literalExpr = () => [false, 7n, 'yes', -0, undefined]
    export const limit = n => n ? [1,2,3,4,5,6,7,8] : [8,7,6,5,4,3,2,1]
    export function indirect(n) { const f = pair; return f.call(null, n) }
    export function retained(n) { const a = pair(n), b = pair(n); a[0] = 99; return [a[0], b[0], a !== b] }
    export function consumed(n) { const [a, b] = pair(n); return a * 10 + b }`
  const host = oracle(src)
  const body = funcWat(wat(src, { optimize: { level: 2, watr: false } }), 'pair')
  is(parseWat(body).filter(n => n[0] === 'result').length, 2, 'two result lanes')
  ok(!/__alloc_hdr|__arr_new/.test(body), 'the tuple producer allocates no array')
  for (const optimize of levels(0, 1, 2, 3, 'size')) {
    const ex = run(src, { optimize })
    for (const n of [0, 0, 1, -2, 0]) for (const name of ['pair', 'mixed', 'mixedExpr', 'literalExpr', 'limit', 'indirect', 'retained', 'consumed'])
      is(ex[name](n), host[name](n), `${name}(${n}) O${optimize}`)
    ok(Object.is(ex.mixed(1)[3], -0), 'negative zero survives the element carrier')
    ok(Object.is(ex.mixedExpr(1)[3], -0), 'conditional expression keeps negative zero')
    ok(Object.is(ex.literalExpr()[3], -0), 'literal expression keeps negative zero')
  }
})

test('multi: conditional tuples preserve selected evaluation and finalizers', () => {
  const src = `let trace = 0
    function mark(n) { trace = trace * 10 + n; return n }
    function pair(n) {
      try { if (n >= 0) return mark(n) === 1 ? [mark(2), mark(3)] : [mark(4), mark(5)] }
      finally { mark(6) }
      return [mark(7), mark(8)]
    }
    export function run(n) { trace = 0; const [a, b] = pair(n); return [a, b, trace] }
    export function override(n) { try { return n ? [1, 2] : [3, 4] } finally { return [7, 8] } }
    function fail() { throw new Error('selected') }
    export function selected(n) { return n ? [1, 2] : [fail(), 3] }`
  const host = oracle(src)
  for (const optimize of levels(0, 1, 2, 3, 'size')) {
    const ex = run(src, { optimize })
    for (const n of [1, 1, 0, -1, 2, 1]) {
      is(ex.run(n), host.run(n), `selected effects and finally, O${optimize}`)
      is(ex.override(n), [7, 8], 'finally overrides the tuple return')
    }
    is(ex.selected(1), [1, 2], 'the other arm does not throw')
    throws(() => ex.selected(0), /selected/)
    is(ex.selected(1), [1, 2], 'a subsequent call still returns both lanes')
  }
})

test('multi: incompatible conditional arrays retain array results', () => {
  const src = `export function fallthrough(n) { if (n) return n > 0 ? [1, 2] : [3, 4] }
    export function literalFallthrough(n) { if (n) return [1, 2] }
    export function bare(n) { if (!n) return; return n > 0 ? [1, 2] : [3, 4] }
    export const empty = n => n ? [] : [1, 2]
    export const single = n => n ? [1] : [2]
    export const uneven = n => n ? [1, 2] : [3, 4, 5]
    export const wide = n => n ? [1,2,3,4,5,6,7,8,9] : [9,8,7,6,5,4,3,2,1]
    export const spread = (n, a) => n ? [1, ...a] : [2, 3]`
  const host = oracle(src)
  for (const optimize of levels(0, 1, 2, 3, 'size')) {
    const ex = run(src, { optimize })
    for (const name of Object.keys(host)) for (const n of [0, 1, 0])
      is(ex[name](n, [6, 7]), host[name](n, [6, 7]), `${name}(${n}) O${optimize}`)
  }
})

// A function of tuple results returns the literal of its lanes at every return, or a
// conditional of such. A leaf the speed tier splices into an arm needs statements there,
// and the conditional left its return as a name: one value where the signature has a
// result a lane, a module no engine takes ("not enough arguments on the stack for
// local.set"), at level 3 and 'speed'. The conditional leaves as a conditional of returns.
test('multi: a conditional of tuples stays a tuple where a leaf is spliced into an arm', () => {
  const pick = `function pick(k) { if (k > 5) return 1; let t = k * 2; t += 1; return t }`
  const programs = {
    'a leaf in each arm': `${pick}
      export function f(n) { return n ? [pick(n), 2] : [pick(n + 9), 3] }`,
    'a leaf in one arm': `${pick}
      export function f(n) { return n ? [1, 2] : [pick(n + 9), 3] }`,
    'a chain of conditionals': `${pick}
      export function f(n) { return n === 1 ? [pick(n), 2] : n === 3 ? [pick(n + 1), 4] : [pick(n + 9), 3] }`,
    'a test that calls the leaf': `${pick}
      export function f(n) { return pick(n) > 2 ? [pick(n), 2] : [pick(n + 9), 3] }`,
    'a conditional inside a lane': `${pick}
      export function f(n) { return n > 2 ? [pick(n), n > 5 ? pick(n + 1) : 4, 2] : [1, pick(n), 3] }`,
    'under an if, with a return after': `${pick}
      export function f(n) { if (n > 2) { return n > 5 ? [pick(n), 2] : [pick(n + 9), 3] } return [0, pick(n)] }`,
    'in a loop of the function': `${pick}
      export function f(n) { for (let i = 0; i < 4; i++) { if (i === n) return i ? [pick(i), 2] : [pick(i + 9), 3] } return [0, 0] }`,
    'a body that only throws': `function fail(k) { throw new RangeError('at ' + k) }
      export function f(n) { return n ? [1, 2] : [fail(n), 3] }`,
    'a throw in a middle lane': `function fail(k) { throw new RangeError('at ' + k) }
      ${pick}
      export function f(n) { return n > 2 ? [pick(n), n > 5 ? fail(n) : 4, 2] : [1, pick(n), 3] }`,
    'a kept tuple callee, destructured in a loop': `${pick}
      function pair(n) { return n ? [pick(n), 2] : [pick(n + 9), 3] }
      export function f(n) { let s = 0; for (let i = 0; i < n + 2; i++) { const [a, b] = pair(i); s = s * 7 + a * 10 + b } return s }`,
    'effects in order, under try and finally': `let trace = 0
      function mark(n) { trace = trace * 10 + n; return n }
      function fail() { throw new Error('selected') }
      function pair(n) { try { if (n >= 0) return mark(n) === 1 ? [mark(2), mark(3)] : [n === 3 ? fail() : mark(4), mark(5)] } finally { mark(6) } return [mark(7), mark(8)] }
      export function f(n) { trace = 0; let r; try { r = pair(n) } catch (e) { r = [e.message] } return [...r, trace] }`,
  }
  const caught = (f) => { try { return { value: f() } } catch (e) { return { error: e.constructor.name, message: e.message } } }
  for (const [label, src] of Object.entries(programs)) {
    const host = oracle(src)
    for (const optimize of levels(0, 1, 2, 3, 'size', 'speed')) {
      const ex = run(src, { optimize })
      for (const n of [1, 0, 3, 7, -1]) is(caught(() => ex.f(n)), caught(() => host.f(n)), `${label}, f(${n}) at ${optimize}`)
    }
  }
  if (belowOpt(3)) return
  // the leaf is in its caller, and the caller still answers a result a lane
  const body = funcWat(wat(programs['a leaf in each arm'], { optimize: 3 }), 'f')
  is(parseWat(body).filter(n => n[0] === 'result').length, 2, 'two result lanes with the leaf spliced')
  ok(!/\(call \$pick\b/.test(body), 'the leaf is spliced into the arm')
})

// A pattern over a call to a tuple helper that stays a function (called from
// several sites, too large to splice) takes the call's results into its names:
// `const [x, y] = cell(…)` is the call and two sets, no array between, and a
// frame that destructures that way allocates nothing to give back.
test('multi: a pattern over a kept tuple call binds its results, no array', () => {
  const src = `const tbl = new Float64Array(64)
    for (let i = 0; i < 64; i++) tbl[i] = (i * 37 % 11) - 3.5
    const cell = (h, v, C) => {
      if (C <= 0) return [0.3, 0.4]
      const c0 = Math.floor(C / 2 - 1)
      if (c0 < 0) return [tbl[h * 9 + v] * C, tbl[h * 9 + v + 1] * C]
      if (c0 > 5) return [tbl[h], tbl[v]]
      return [tbl[h * 9 + v + c0] + C, tbl[h * 9 + v + c0 + 1] - C]
    }
    const corner = (h, v, C, alt) => {
      const k = tbl[h * 9 + v] > 0 ? h : tbl[alt * 9 + v] > 0 ? alt : -1
      if (k < 0) return [0.3, 0.4]
      const [x, y] = cell(k, v, C)
      return [x, y]
    }
    export let run = (H, V, C) => {
      const [ax, ay] = corner(H, V, C, H + 1), [bx, by] = corner(H + 1, V, C, H)
      const [cx, cy] = corner(H, V + 1, C, H + 1), [dx, dy] = corner(H + 1, V + 1, C, H)
      return ax * bx + ay * by + cx * dx + cy * dy
    }
    export let parts = (H, V, C) => {
      const [x] = cell(H, V, C), [, y] = cell(V, H, C)
      let a = 0, b = 0, c = 0
      ;[a, b] = cell(H, H, C)
      ;[c, c] = cell(V, V, C)
      return [x, y, a, b, c]
    }`
  const host = oracle(src)
  const args = [[0, 0, 1], [1, 2, 3.5], [2, 1, 0], [3, 4, -1], [5, 5, 13], [0.5, 1, 2], [NaN, 1, 2], [1, 2, NaN], [6, 6, 7]]
  for (const optimize of levels(0, 1, 2, 3, 'size')) {
    const ex = run(src, { optimize })
    for (const a of args) {
      is(ex.run(...a), host.run(...a), `run(${a}) O${optimize}`)
      is(ex.parts(...a), host.parts(...a), `parts(${a}) O${optimize}`)
    }
  }
  // a loop's float accumulator one of whose writes takes a result off the stack:
  // the speed tier's range folds read it as unbounded (it read the absent value node)
  const acc = `const tbl = new Float64Array(16)
    for (let i = 0; i < 16; i++) tbl[i] = i * 0.75 - 2
    const two = (x, y) => {
      if (x > 3) return [tbl[x & 15] - y, x + 1]
      if (y > 8) return [y * 0.25, x - y]
      return [x * 2.5, x / 2]
    }
    export let g = (x) => { const [p, q] = two(x, 1); return p - q }
    export let f = (n) => {
      let s = 0, a = 0.5, b = 0
      for (let i = 0; i < n; i++) {
        a = a + 0.25
        if (i & 1) [a, b] = two(i, a)
        s += tbl[a | 0 & 15] + (a | 0) + b
      }
      return s
    }`
  const accHost = oracle(acc)
  for (const optimize of levels(0, 2, 3, 'speed')) {
    const ex = run(acc, { optimize })
    for (const n of [0, 1, 7, 40]) is(ex.f(n), accHost.f(n), `f(${n}) O${optimize}`)
    is(ex.g(5), accHost.g(5), `g O${optimize}`)
  }
  if (belowOpt(2)) return
  const text = wat(src, { optimize: 'speed' })
  ok(/\(func \$cell\b/.test(text) && /\(func \$corner\b/.test(text), 'both helpers stay functions')
  for (const fn of ['corner', 'run']) {
    const body = funcWat(text, fn)
    ok(!/__alloc|__mkptr|__made|global\.set \$__heap/.test(body), `${fn} binds the results it destructures: no array, no frame to give back`)
  }
})

// A binding of a kept tuple call that is read only by position, wherever its reads stand, holds
// no array: the results go into its slots (analyze-scans.js flatObjectCandidate). A pattern's
// pulls taken apart from its temp by a splice are the same shape (munsell's fourth corner, once
// its sibling declarators were spliced, made the pair on the heap every round: 18% of its work).
// A read of the length, or the binding passed on, keeps the array.
test('multi: a kept tuple call read by position holds no array, wherever its reads stand', () => {
  const src = `const tbl = new Float64Array(72)
    for (let i = 0; i < 72; i++) tbl[i] = (i * 2654435761) % 10000 / 1e4
    const corner = (h, c) => {
      if (c > 100) { const [p, q] = corner(h + 1, c - 100); return [p, q] }
      const o = (h & 31) * 2
      return [tbl[o] * c, tbl[o + 1] * c]
    }
    export let f = (n) => { let s = 0; for (let i = 0; i < n; i++) { const t = corner(i, 1.5 + (i & 7)); const u = i * 0.5; s += u + t[0] * 3; s -= t[1] } return s }
    export let g = (n) => { let s = 0; for (let i = 0; i < n; i++) { let x, y; const t = corner(i, 99.5 + (i & 3)); x = t[0]; y = t[1]; s += x * 3 - y } return s }
    export let h = (n) => { let s = 0; const keep = []; for (let i = 0; i < n; i++) { const t = corner(i, 2.5), w = corner(i, 3); keep.push(w); s += t.length + t[0] + w[1] } return s + keep.length }`
  const host = oracle(src)
  for (const optimize of levels(0, 1, 2, 3, 'size')) {
    const ex = run(src, { optimize })
    for (const n of [0, 1, 9, 40]) for (const fn of ['f', 'g', 'h']) is(ex[fn](n), host[fn](n), `${fn}(${n}) O${optimize}`)
  }
  if (belowOpt(2)) return
  for (const optimize of [2, 'speed']) {
    const text = wat(src, { optimize })
    ok(/\(func \$corner\b/.test(text), 'the helper stays a function')
    for (const fn of ['f', 'g']) ok(!/call \$__(alloc|mkptr)/.test(funcWat(text, fn)), `${fn} at ${optimize}: the pair goes into its slots, no array (no __alloc*, no __mkptr*)`)
  }
})

// A binding of a kept tuple call takes the results off the stack into its slots (`local.set
// $res#1`, `local.set $res#0`: no operand), and a copy of a slot read straight after (`r =
// res[0]`) follows the last of them. nan-canon, once it drops a canonicalization (here `-r`'s),
// folds a temp read once into its copy (`local.set t v; local.set y (local.get t)` into
// `local.set y v`): it took the operand as given and wrote `local.set $r undefined`, the
// stack's value left behind, and the module failed to assemble at the default options.
test('multi: a result taken off the stack into a slot folds into the slot\'s copy', () => {
  const pair = `const pair = (x) => {
      let a = 0, b = 1, c = 2
      for (let k = 0; k < 5; k++) { a += x * k; b = b * 0.5 + a; if (a > 100) a -= 50; else c += a * 0.25 }
      for (let k = 0; k < 7; k++) { c = c * 0.75 + b; if (c > 1e3) { c = c / 3; b += 1 } else b -= 0.5 }
      if (x < 0) return [a - c, b + c]
      return [a + b, c - a]
    }
    const other = (y) => { const t = pair(y * 2); return t[0] - t[1] }`
  const srcs = {
    'a copy before a loop': `${pair}
      export let f = (x, k) => { let r = 0, g = 0; const res = pair(x); r = res[0]; g = res[1]; let s = 0; for (let i = 0; i < k; i++) { const u = i & 1 ? r : -r; s = s + u * g } return s + other(x) }`,
    'a copy in a loop': `${pair}
      export let f = (x, k) => { let s = 0; for (let i = 0; i < k; i++) { const res = pair(x + i); const r = res[0]; const u = i & 1 ? x : -x; s = s + r * res[1] + u } return s + other(x) }`,
  }
  const args = [[1, 3], [-2, 5], [0.5, 0], [3, 8], [-0.25, 2]]
  const opts = levels(true, 0, 2, 3, 'speed', { level: 'speed', loopInvariants: false }, { level: 'speed', versionTypedBounds: false }, { level: 'size', numericArrays: false })
  for (const [name, src] of Object.entries(srcs)) {
    const host = oracle(src)
    for (const optimize of opts) {
      const ex = run(src, { optimize })
      for (const a of args) is(ex.f(...a), host.f(...a), `${name}: f(${a}) at ${JSON.stringify(optimize)}`)
    }
  }
})

// A small tuple helper spliced into a loop leaves no list behind: the pattern
// that takes its first lane reads the lane's local, and a call whose result
// is dropped keeps only what its elements run (plan/inline.js, literals.js).
test('multi: a spliced tuple helper allocates nothing per iteration', () => {
  const src = `function svf (s, x, f, q) { s.l += f * s.b; let h = x - s.l - q * s.b; s.b += f * h; return [s.l, s.b, h] }
    const st = { l: 0, b: 0 }, st2 = { l: 0, b: 0 }
    export let f = (d) => { let s = 0; for (let i = 0; i < d.length; i++) { let [a, , h] = svf(st, d[i], 0.1, 1.2); svf(st2, a + h, 0.2, 0.8); s += st2.b } return s }`
  const d = [1, -0.5, 0.25, 2, -3, 0.125]
  for (const optimize of levels(0, 2, 3)) { const ex = run(src, { optimize }), js = oracle(src); is(ex.f(d), js.f(d), `O${optimize}`); is(ex.f(d), js.f(d), `O${optimize}, the state carried`) }
  if (belowOpt(2)) return
  const text = wat(src, { optimize: 2 })
  // every loop of the module, as written
  const loops = []
  for (let at = text.indexOf('(loop'); at >= 0; at = text.indexOf('(loop', at + 1)) {
    let depth = 0, end = at
    do { const c = text[end++]; if (c === '(') depth++; else if (c === ')') depth-- } while (depth && end < text.length)
    loops.push(text.slice(at, end))
  }
  ok(loops.length && !/\(func \$svf\b/.test(text), 'the helper is spliced')
  ok(loops.every(l => !/call \$__alloc/.test(l)), 'no loop allocates')
})

// A tuple call unpacks its results into locals, one set a result, popped in turn. Results nobody reads leave drops, and
// watr's vacuum took two side by side for a value and its drop (optimize/vacuum.js): over callers that read each
// subset of two to five results, 337 wrong answers and invalid modules beside 3,174 answers.
test('multi: a caller reads any of the results of a tuple call, whichever go unread', () => {
  const NAMES = ['a', 'b', 'c', 'd'], VALUES = ['x + 1', 'y * 2', 'x - y', 'x * y']
  for (const k of [3, 4]) {
    const all = NAMES.slice(0, k), make = `const make = (x, y) => [${VALUES.slice(0, k).join(', ')}]`
    const callers = []
    for (let s = 0; s < 1 << k; s++) {
      const read = all.filter((_, i) => s >> i & 1), sum = read.map((n, i) => `${n} * ${i + 2}`).join(' + ') || '1'
      callers.push(`export const once${s} = (x, y) => { const [${all}] = make(x, y); return ${sum} }`,
        `export const loop${s} = (x, y) => { let r = 0; for (let i = 0; i < 9; i++) { const [${all}] = make(x + i, y); r += ${sum} } return r }`,
        `export const two${s} = (x, y) => { const [${all}] = make(x, y), t = make(y, x); return ${sum} + t[${s % k}] }`)
    }
    const src = `${make}\n${callers.join('\n')}`, host = oracle(src)
    for (const optimize of levels(0, 1, 2, true, 3, 'size', 'speed')) {
      const ex = run(src, { optimize })
      for (const fn of Object.keys(host)) for (const [x, y] of [[3, 4], [0.5, -2]]) is(ex[fn](x, y), host[fn](x, y), `${k} results, ${fn}(${x}, ${y}) O${optimize}`)
    }
  }
})

// (the rounds run without the pass only where they left a result and its pop apart: the runtime's helpers pop results
// they all read, and a module that links them kept every `nop` the rounds write)
test('multi: a module whose helpers pop results is as clean as any', () => {
  if (belowOpt(2)) return
  for (const optimize of levels(2, true, 3, 'size', 'speed'))
    ok(!/\(nop\)/.test(wat('export let f = (x) => Number(x) + 1; export let g = (x) => String(x)', { optimize })), `no nop at ${optimize}`)
})
