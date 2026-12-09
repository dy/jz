// Record parameters as lanes (src/compile/plan/lanes.js): a callee that reads
// its parameter only field by field takes the fields as scalars, and a call
// site that spelled the record as a literal never allocates it.
import test from 'tst'
import { is, ok } from 'tst/assert.js'
import { levels, onWasi } from './_matrix.js'
import { jz, compile, oracle, funcWat } from './util.js'

const NO_INLINE = { optimize: { sourceInline: false } }   // keep the callee a call, so the ABI shows
const wat = (src) => compile(src, { wat: true, ...NO_INLINE })

test('lanes: a literal record passed to a field-reading callee becomes scalar parameters', () => {
  const src = `function len(v) { return Math.sqrt(v.x * v.x + v.y * v.y) }
    export function dist(ax, ay, bx, by) { return len({ x: bx - ax, y: by - ay }) }`
  const w = wat(src)
  ok(/\(func \$len\$lanes/.test(w), 'the lane sibling exists')
  ok(/\(param \$v\$x f64\)\s+\(param \$v\$y f64\)/.test(w), 'one f64 parameter per field read')
  ok(!/alloc/.test(funcWat(w, 'dist')), 'the caller allocates nothing')
  ok(!/\(func \$len\b[^$]/.test(w), 'the record form is dead and shaken')
  for (const optimize of levels(0, 2, 3)) is(jz(src, { optimize }).exports.dist(0, 0, 3, 4), 5, `O${optimize}`)
})

test('lanes: a literal held in a binding is read only through the lanes and dissolves', () => {
  const src = `function len(v) { return Math.sqrt(v.x * v.x + v.y * v.y) }
    export function f(ax, ay) { const v = { x: ax, y: ay }; return len(v) + len(v) }`
  const w = wat(src)
  // Value numbering computes `len(v)` once for `len(v) + len(v)`, which leaves the lane
  // sibling one caller, and watr then inlines it; either way the record form is gone.
  ok(/\(func \$len\$lanes/.test(w) || !/call \$len\b/.test(funcWat(w, 'f')), 'the lane sibling exists, or inlined into its one call')
  ok(!/\(func \$len\b(?!\$lanes)/.test(w), 'the record form is gone')
  ok(!/alloc/.test(funcWat(w, 'f')), 'the binding scalarizes')
  for (const optimize of levels(0, 2, 3)) is(jz(src, { optimize }).exports.f(3, 4), 10, `O${optimize}`)
})

test('lanes: a record of known shape has its fields loaded at the call', () => {
  const src = `function len(v) { return Math.sqrt(v.x * v.x + v.y * v.y) }
    const pts = [{ x: 3, y: 4 }, { x: 6, y: 8 }]
    export function f() { let s = 0; for (const p of pts) s += len(p); return s }`
  const w = wat(src)
  ok(!/\(func \$len\b[^$]/.test(w), 'the record form is gone: the lanes are read at the call, and the sibling inlines as a leaf')
  for (const optimize of levels(0, 2, 3)) is(jz(src, { optimize }).exports.f(), 15, `O${optimize}`)
})

test('lanes: the lanes keep the literal\'s evaluation order or its effect-free values', () => {
  // Effectful values spelled against the callee's read order stay a record.
  const reordered = `let n = 0
    const tick = () => ++n
    function sub(v) { return v.x - v.y }
    export function f() { return sub({ y: tick(), x: tick() }) }`
  ok(!/\$sub\$lanes/.test(wat(reordered)), 'effectful values out of lane order decline')
  for (const optimize of levels(0, 2, 3)) is(jz(reordered, { optimize }).exports.f(), 1, `O${optimize}: x = 2, y = 1`)
  // Effect-free values in any order take the lanes.
  const free = `function sub(v) { return v.x - v.y }
    export function f(a, b) { return sub({ y: b, x: a }) }`
  ok(/\$sub\$lanes/.test(wat(free)), 'effect-free values reorder freely')
  for (const optimize of levels(0, 2, 3)) is(jz(free, { optimize }).exports.f(5, 2), 3, `O${optimize}`)
})

test('lanes: a callee that writes a field, passes the record on, or is exported keeps it', () => {
  const cases = {
    writes: `function bump(v) { v.x += 1; return v.x }
      export function f() { return bump({ x: 1 }) }`,
    passes: `function id(o) { return o }
      function len(v) { return id(v).x }
      export function f() { return len({ x: 2 }) }`,
    exported: `export function len(v) { return v.x + v.y }
      export function f() { return len({ x: 1, y: 1 }) }`,
    computed: `function get(v, k) { return v[k] }
      export function f() { return get({ x: 2 }, 'x') }`,
    closure: `export function run(h) { return h() }
      function len(v) { const g = () => v.x; return run(g) }
      export function f() { return len({ x: 2 }) }`,
  }
  for (const [name, src] of Object.entries(cases)) {
    // (the export is the host's: the function the module calls beside it, where the level makes one
    // (narrow/param-abi.js splitHostWorld), is the module's alone and takes the lanes)
    ok(!(name === 'exported' ? /\(func \$len\$lanes/ : /\$lanes/).test(wat(src)), `${name}: no lane sibling`)
    for (const optimize of levels(0, 2, 3)) is(jz(src, { optimize }).exports.f(), 2, `${name} O${optimize}`)
  }
})

// The fields are read at the call only of a record that is there: read of one that may
// be missing, they threw where the callee read nothing (a read under a condition, an
// optional one) or before what the callee did first.
test('lanes: a record that may be missing is read where the callee reads it', () => {
  const programs = {
    'a read under a condition': `class Box { constructor(v) { this.v = v } }
      const g = (o, c) => { let r = 0; r = c ? o.v + 1 : 0; return r }
      export const f = (p) => { const o = p % 3 === 0 ? null : new Box(p); try { return g(o, p > 3) } catch (e) { return 1000 } }`,
    'an optional read': `class Box { constructor(v) { this.v = v } }
      const g = (o, c) => { const x = o?.v; return x === undefined ? -1 : x + c }
      export const f = (p) => { const o = p % 3 === 0 ? null : new Box(p); try { return g(o, 1) } catch (e) { return 1000 } }`,
    'a read after the callee\'s own answer': `class Box { constructor(v) { this.v = v } }
      const g = (o, c) => { if (c < 2) return 7; return o.v * 2 }
      export const f = (p) => { const o = p % 3 === 0 ? null : new Box(p); try { return g(o, p) } catch (e) { return 1000 } }`,
  }
  for (const [name, src] of Object.entries(programs)) {
    const want = [0, 1, 2, 3, 4, 5, 6].map(oracle(src).f)
    for (const optimize of levels(0, 2, 3, 'size', 'speed')) is([0, 1, 2, 3, 4, 5, 6].map(jz(src, { optimize }).exports.f), want, `${name} at ${optimize}`)
    for (const optimize of levels(2)) is([0, 1, 2, 3, 4, 5, 6].map(jz(src, { optimize: { level: optimize, sourceInline: false } }).exports.f), want, `${name}, the callee a call`)
  }
})

test('lanes: a site passing an unknown value keeps the record form everywhere', () => {
  // (the opaque site is the module's own, a value an earlier call kept: a call an export makes with what
  // the host handed it goes to a copy of the callee where the level makes one, narrow/param-abi.js splitHostWorld)
  const src = `function len(v) { return v.x + v.y }
    let held = null
    export function keep(o) { held = o }
    export function g() { return len(held) }
    export function f() { return len({ x: 1, y: 1 }) }`
  ok(!/\$lanes/.test(wat(src)), 'one opaque site declines the callee')
  for (const optimize of levels(0, 2, 3)) {
    const m = jz(src, { optimize })
    is(m.exports.f(), 2, `O${optimize}: literal site`)
    if (!onWasi()) { m.exports.keep({ x: 2, y: 3 }); is(m.exports.g(), 5, `O${optimize}: boundary site`) }   // wasi: no host objects cross
  }
})

test('lanes: a key the callee never reads is evaluated only when effect-free', () => {
  const src = `function len(v) { return v.x }
    export function f(a, b) { return len({ x: a, y: b }) }`
  ok(/\$len\$lanes/.test(wat(src)), 'an unread effect-free key drops')
  for (const optimize of levels(0, 2, 3)) is(jz(src, { optimize }).exports.f(4, 9), 4, `O${optimize}`)
  const effect = `let n = 0
    const tick = () => ++n
    function len(v) { return v.x }
    export function f(a) { return len({ x: a, y: tick() }) + n }`
  ok(!/\$len\$lanes/.test(wat(effect)), 'an unread effectful key keeps the record')
  for (const optimize of levels(0, 2, 3)) is(jz(effect, { optimize }).exports.f(4), 5, `O${optimize}: the effect ran`)
})

test('lanes: a getter or a conversion method an argument runs keeps it evaluated and in order', () => {
  const getter = `let n = 0
    const o = { get f() { n++; return 1 } }
    function len(v) { return v.x * 3 }
    export function f(a) { return len({ x: a, y: o.f }) * 100 + n }`
  const valueOf = `let n = 0
    const o = { valueOf() { n++; return 1 } }
    function len(v) { return v.x * 3 }
    export function f(a) { return len({ x: a, y: o + 1 }) * 100 + n }`
  const order = `let s = ''
    const a = { valueOf() { s += 'a'; return 1 } }, b = { valueOf() { s += 'b'; return 2 } }
    function f2(p) { return p.x * 10 + p.y }
    export function f() { const r = f2({ y: b * 1, x: a * 1 }); return s + r }`
  for (const [label, src, args] of [['getter', getter, [2]], ['valueOf', valueOf, [2]], ['order', order, []]]) {
    const want = oracle(src).f(...args)
    for (const optimize of levels(2, 3)) is(jz(src, { optimize: { level: optimize, sourceInline: false } }).exports.f(...args), want, `O${optimize}: ${label}`)
  }
})
