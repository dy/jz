// Store-to-load forwarding and dead-store elimination (src/optimize/numbering.js
// STORED, the pass table's forwardStores): a kernel that chains calls through an out
// parameter keeps its intermediate results in the locals that staged them, and the
// stores the chain overwrites go. What could alias, call, branch or loop between a
// store and a load keeps the memory round trip.
import test from 'tst'
import { is, ok } from 'tst/assert.js'
import { belowOpt, levels } from './_matrix.js'
import { agree, funcWat, wat } from './util.js'
import { numberValues, STORED } from '../src/optimize/numbering.js'
import parseWat from 'watr/parse'
import { walk } from '../scripts/wat-probe.mjs'

const forwardStores = (fn, fx) => numberValues(fn, STORED, fx)

test('store forwarding: expressions without forwarding candidates take linear traversal work', () => {
  const visits = depth => {
    let probes = 0
    const node = (...items) => new Proxy(items, { get(target, key) {
      if (key === '0') probes++
      return target[key]
    } })
    let value = node('local.get', '$x')
    for (let i = 0; i < depth; i++) value = node('f64.add', value, node('f64.const', 1))
    const fn = node('func', '$f', node('param', '$x', 'f64'), node('result', 'f64'), value)
    forwardStores(fn)
    return probes
  }
  const small = visits(128), large = visits(256)
  ok(large < small * 3, `doubling expression depth needs fewer than 3× opcode reads (${small} → ${large})`)
})

const chain = `const out = [0, 0, 0], a = [1, 2, 3], b = [4, 5, 6]
  const add = (o, x, y) => { o[0] = x[0] + y[0]; o[1] = x[1] + y[1]; o[2] = x[2] + y[2]; return o }
  const scale = (o, x, s) => { o[0] = x[0] * s; o[1] = x[1] * s; o[2] = x[2] * s; return o }
  export const f = (n) => { let acc = 0; for (let i = 0; i < n; i++) { add(out, a, b); scale(out, out, 0.5); acc += out[0] + out[2]; a[0] = acc * 1e-3 } return acc }`

test('store forwarding: a chain through an out parameter reloads nothing and keeps only the last stores', () => {
  for (const optimize of levels(0, 2, 3)) agree(chain, 'f', [7], { optimize }, `the chain at ${optimize}`)
  if (belowOpt(2)) return
  // (without sinkStores and keepLocations, which move the round's last stores past the loop,)
  // (and without the rounds, which hold each round's reads four times over)
  const text = wat(chain, { optimize: { level: 3, sinkStores: false, keepLocations: false, unrollRounds: false } })
  const body = funcWat(text, 'f$exp', 'f')
  let loops=0
  walk(parseWat(body),n=>{
    if(n[0]!=='loop')return
    loops++
    const text=JSON.stringify(n),count=re=>(text.match(re)||[]).length
    // a[0] comes from the store that ends the round before (carryStores)
    is(count(/f64\.load/g) + 2 * count(/v128\.load/g), 5, 'each loop reads a and b once each, but the a[0] it stored; intermediate values come from locals')
    // The added out[0..2] are overwritten after scale read their values: a and b
    // are arrays of other cells (src/ir/mem-alias.js), so no load between reads them.
    is(count(/f64\.store/g) + 2 * count(/v128\.store/g), 4, 'each loop keeps the three scaled stores and a[0]')
  })
  ok(loops>0,'the guarded loop paths remain present')
})

const cases = [
  ['a store through another name between', `const x = [1, 2]
    const put = (o, p) => { o[0] = 1; p[0] = 2; return o[0] }
    export const f = () => put(x, x)`, []],
  ['a call between', `const x = [1, 2]
    let k = 0
    const bump = () => { k++; x[0] = k * 10 }
    const put = (o) => { o[0] = 1; bump(); return o[0] }
    export const f = () => put(x) + put(x)`, []],
  ['a conditional store between', `const x = [1, 2]
    const put = (o, c) => { o[0] = 1; if (c > 0) o[0] = 2; return o[0] }
    export const f = (c) => put(x, c)`, [1]],
  ['a load before the store in a loop body', `const o = [0]
    export const f = (n) => { let s = 0; for (let i = 0; i < n; i++) { s += o[0]; o[0] = s + 1 } return s }`, [5]],
  ['the value local rewritten before the load', `const x = [0, 0]
    export const f = (n) => { let t = n; x[0] = t; t = t + 1; return x[0] + t }`, [3]],
  ['a slot read by a wider access between two stores', `const x = new Float64Array(2), v = new Float64Array(x.buffer)
    export const f = () => { x[0] = 1; const r = v[0]; x[0] = 2; return r + x[0] }`, []],
]

test('store forwarding: what could alias, call or branch keeps the round trip', () => {
  for (const [name, src, args] of cases)
    for (const optimize of levels(0, 2, 3)) agree(src, 'f', args, { optimize }, `${name} at ${optimize}`)
})

// An `if` whose arms only set locals and store: past it the list knows what both arms
// leave, a slot both store holds one value through a local each arm sets beside its
// store, and a pending store both arms overwrite, unread, is dead.
test('store forwarding: a slot both arms of an if store is read from the local they set, and the store they overwrite goes', () => {
  const g = (n) => ['local.get', n], st = (v, off) => off ? ['f64.store', `offset=${off}`, g('$o'), v] : ['f64.store', g('$o'), v]
  const fn = (...body) => ['func', '$f', ['param', '$o', 'i32'], ['param', '$c', 'i32'], ['param', '$x', 'f64'], ['param', '$y', 'f64'], ['local', '$r', 'f64'], ...body]
  const load = () => ['local.set', '$r', ['f64.load', g('$o')]]
  const f = fn(st(g('$x')), ['if', g('$c'), ['then', st(g('$y'))], ['else', st(['f64.const', 2])]], load())
  forwardStores(f)
  is(f, fn(['local', '$__fj0', 'f64'],
    ['if', g('$c'), ['then', st(g('$y')), ['local.set', '$__fj0', g('$y')]], ['else', st(['f64.const', 2]), ['local.set', '$__fj0', ['f64.const', 2]]]],
    ['local.set', '$r', g('$__fj0')]), 'the first store is dead, the reload reads the joined local')
  const kept = (body, why) => { const before = JSON.stringify(fn(...body)); const h = fn(...JSON.parse(JSON.stringify(body))); forwardStores(h); is(JSON.stringify(h), before, why) }
  kept([st(g('$x')), ['if', g('$c'), ['then', st(g('$y'))]], load()], 'one arm stores: the slot holds either value')
  // (a word of it read in an arm is a read of its bytes; a load of the slot, the value it stored)
  const word = ['drop', ['i32.load', g('$o')]]
  const read = fn(st(g('$x')), ['if', g('$c'), ['then', word, st(g('$y'))], ['else', st(g('$y'))]], load())
  forwardStores(read)
  is(read[8], st(g('$x')), 'an arm reads the first store: it stays')
  is(read.at(-1), ['local.set', '$r', g('$__fj0')], 'and the reload past the if still reads the joined local')
  const taken = fn(st(g('$x')), ['if', g('$c'), ['then', load(), st(g('$y'))], ['else', st(g('$y'))]], load())
  forwardStores(taken)
  is(taken[8][2][1], ['local.set', '$r', g('$x')], 'an arm\'s load of the slot takes the value stored')
  ok(!taken.slice(8).some(s => JSON.stringify(s) === JSON.stringify(st(g('$x')))), 'and the store no load reads goes')
  // (a call that may read and write memory before an arm's store: the first store is read, the slot holds the arm's)
  const called = fn(st(g('$x')), ['if', g('$c'), ['then', ['call', '$h'], st(g('$y'))], ['else', st(g('$y'))]], load())
  forwardStores(called)
  is(called[8], st(g('$x')), 'an arm calls before its store: the first store stays')
  is(called.at(-1), ['local.set', '$r', g('$__fj0')], 'and the reload past the if reads the joined local')
  // (a call that may write memory after an arm's store: the slot holds what the call left)
  const calls = fn(st(g('$x')), ['if', g('$c'), ['then', st(g('$y')), ['call', '$h']], ['else', st(g('$y'))]], load())
  forwardStores(calls)
  is(calls.at(-1), load(), 'an arm calls past its store: the reload stays')
  // another slot of another name the arms store: its pending store stays, the value forgotten
  const other = fn(st(g('$x'), 8), ['if', g('$c'), ['then', ['f64.store', g('$p'), g('$y')]], ['else', ['f64.store', g('$p'), g('$x')]]], ['local.set', '$r', ['f64.load', 'offset=8', g('$o')]])
  forwardStores(other)
  is(other.at(-1), ['local.set', '$r', ['f64.load', 'offset=8', g('$o')]], 'a store through another name may reach the slot: the reload stays')
})

const quats = `const out = [0, 0, 0, 1], inv = [0, 0, 0, 1]
  const mul = (o, a, b) => { const ax = a[0], aw = a[3], bx = b[0], bw = b[3]; o[0] = ax * bw + aw * bx; o[3] = aw * bw - ax * bx; return o }
  const invert = (o, a) => { const d = a[0] * a[0] + a[3] * a[3]; if (d === 0) { o[0] = 0; o[3] = 0; return o } o[0] = -a[0] / d; o[3] = a[3] / d; return o }
  const qs = [[1, 2, 3, 4], [0, 0, 0, 0], [-2, 1, 0.5, 3]]
  export const f = (n) => { let s = 0; for (let i = 0; i < n; i++) { const q = qs[i % 3]; mul(out, q, q); s += out[0]; invert(inv, q); mul(out, inv, q); s += out[3] } return s + out[0] + inv[3] }`

test('store forwarding: an out parameter an if stores reads back through the joined local', () => {
  for (const optimize of levels(0, 2, 3)) for (const n of [0, 1, 2, 5]) agree(quats, 'f', [n], { optimize }, `n = ${n} at ${optimize}`)
})

// The load goes, and what its address wrote stays: `xs[(k = i)]`, or an address two reads share, kept by the first.
test('store forwarding: a local the address of a forwarded load writes is written', () => {
  const bodies = ['xs[i] = c; const y = xs[(k = i)]; return y * 100 + k', 'if (c > 0) xs[i] = c; else xs[i] = 4; const y = xs[(k = i)]; xs[k] += 2; return y * 100 + k + xs[i]',
    'if (c > 2) xs[i] = c; else xs[i] = xs[i] + 1; const r = [xs[i], xs[i]]; return r.join()', "if (c > 2) xs[i] = c; else xs[i] = xs[i] + 1; return xs[i] + ',' + xs[i]"]
  const src = `let c = 0\n${bodies.map((b, n) => `export const f${n} = (v) => { c = +v; const xs = new Float64Array([5, 6, 7, 8]), i = c & 3; let k = 0; ${b} }`).join('\n')}`
  for (const optimize of levels(0, 2, 3, 'size')) for (let n = 0; n < bodies.length; n++) for (const v of [0, 1, 3, 7]) agree(src, 'f' + n, [v], { optimize })
})

// A store no one reads goes, and what its value did besides stays: `let x = next(); x = 0` of a name a closure holds
// still calls.
test('store forwarding: a store overwritten unread leaves behind what its value does', () => {
  const g = (n) => ['local.get', n], st = (v) => ['f64.store', g('$o'), v]
  const left = (v, ...after) => {
    const f = ['func', '$f', ['param', '$o', 'i32'], ['param', '$x', 'f64'], ['local', '$t', 'f64'], ['local', '$r', 'f64'], st(v), st(['f64.const', 2]), ...after]
    forwardStores(f)
    return f.slice(6, -1 - after.length)
  }
  const block = (...body) => ['block', ['result', 'f64'], ...body], sum = (v) => ['f64.add', v, ['f64.const', 1]], tee = () => ['local.tee', '$t', sum(g('$x'))]
  for (const [why, value] of [
    ['a call', () => ['call', '$h']], ['a call in a sum', () => sum(['call', '$h'])], ['a write of a global', () => block(['global.set', '$g', tee()], g('$t'))],
    ['a store of its own', () => block(['i32.store8', g('$o'), ['i32.const', 1]], g('$x'))], ['a way out', () => block(['br_if', '$out', g('$o')], g('$x'))],
    ['a stop', () => block(['if', g('$o'), ['then', ['unreachable']]], g('$x'))],
  ]) is(left(value()), [['drop', value()]], why + ' stays')
  for (const [why, value] of [
    ['a sum', () => sum(g('$x'))], ['a load', () => sum(['f64.load', 'offset=8', g('$o')])], ['a temporary nothing reads', () => sum(tee())],
    ['a temporary it alone reads', () => block(['local.set', '$t', sum(g('$x'))], ['f64.mul', g('$t'), g('$t')])], ['a call that only computes', () => ['call', '$math.sin', g('$x')]],
  ]) is(left(value()), [], why + ' goes whole')
  is(left(tee(), ['local.set', '$r', g('$t')]), [['drop', tee()]], 'a local read after it is written')
  // (the read one the walk itself left: a load of the bytes a local of the store's value was loaded from)
  const other = () => ['f64.load', 'offset=8', g('$o')], loaded = () => block(['local.set', '$t', other()], sum(g('$t')))
  is(left(loaded(), ['local.set', '$r', other()]), [['drop', loaded()]], 'a local a later load is read from')

  const held = `const W = []\nconst X = [0.5, undefined, 2.5, true, null, 7, 0, false]
    const h = (a, b) => { b = a; W[0] = (k) => { a; X[b] }; W[0](7); a ^= b; a = b; return a }\nexport const f = (n) => h(X[n & 7], n)`
  for (const optimize of levels(0, 2, 3, 'size')) for (let n = 0; n < 8; n++) agree(held, 'f', [n], { optimize }, `a name two closures share, given ${n} at ${optimize}`)

  const values = ['t(n)', 'g = n + 1.5', 'g |= 4', 'g++', 'k = n + 2.5', 'q.z = n + 0.5', 'L.push(n)', '(t(1), n)', 'n > 2 ? t(1) : 3.5', 'thrown(n)']
  const places = [['let x = 1; const c = [() => x]', 'x', 'c[0]()'], ['const o = { x: 1, y: n }; L[0] = o', 'o.x', 'L[0].x + L[0].y'], ['const a = [1, n, 3]; L[0] = a', 'a[1]', 'L[0].join()']]
  for (const [made, x, read] of places) {
    const src = `let g = 1\nconst q = { z: 1 }, t = (n) => { g = g * 3 + n; if (n > 0) t(n - 1); return g % 1000 }
      const thrown = (n) => { g = g + 7; if (n > 2) throw new Error('no'); return n }
      ${values.map((v, i) => `export const f${i} = (n) => { const L = [0]; let k = 2, e = ''; ${made}; try { ${x} = ${v}; ${i % 2 ? `if (n & 1) { ${x} = 7.5 } else { ${x} = 2 }` : `${x} = 7.5`} } catch (w) { e = w.message } return [${read}, g, k, q.z, L.length, e].join(' ') }`).join('\n')}`
    for (const optimize of levels(0, 2, 3)) for (let i = 0; i < values.length; i++) for (const n of [5, 1, 2]) agree(src, 'f' + i, [n], { optimize }, `${x} = ${values[i]} at ${optimize}, n = ${n}`)
  }
})
