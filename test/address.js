// Where an access points (src/optimize/address.js): one sum for an address whatever the
// order of its adds, the tee or the copy that carries it, and what two accesses may touch:
// on one sum their bytes, apart from that the emitter's marks, the header words a wide
// store never writes and the roots a reader proved apart. The passes that remember memory
// ask the one answer: a store forgets what it may overwrite and no more.
import test from 'tst'
import { is, ok } from 'tst/assert.js'
import { levels } from './_matrix.js'
import { oracle, run } from './util.js'
import { addressOf, evaluated, linear, keyOf, mayAlias, markCount, headerStore, byCounter, index, difference, resolve } from '../src/optimize/address.js'
import { carry, cloneIR } from '../src/ir.js'
import { unswitchStringRepLoop } from '../src/optimize/unswitch.js'
import { numberValues, STORED, LOAD_AT, SUBSCRIPT } from '../src/optimize/numbering.js'
const forwardStores = (fn, fx) => numberValues(fn, STORED, fx)
const reuseLoads = (fn, fx) => numberValues(fn, LOAD_AT, fx)
const hoistAddrBase = (fn) => numberValues(fn, SUBSCRIPT)
import { rewriteBy, LOADS } from '../src/optimize/rules.js'
import { solveEffects } from '../src/optimize/index.js'

const g = (n) => ['local.get', n], k = (v) => ['i32.const', v]
const shl = (x, s) => ['i32.shl', x, k(s)]

test('address: one sum whatever the order of the adds, the tee and the copy', () => {
  const a = addressOf(['f64.load', ['i32.add', ['i32.add', g('$p'), shl(g('$i'), 3)], k(8)]])
  const b = addressOf(['f64.load', 'offset=8', ['i32.add', shl(g('$i'), 3), g('$p')]])
  const c = addressOf(['f64.load', ['local.tee', '$t', ['i32.add', k(8), ['i32.add', ['i32.mul', g('$i'), k(8)], g('$p')]]]])
  is([a.key, a.at], [b.key, b.at], 'the add in either order, its constant in the memarg')
  is([a.key, a.at], [c.key, c.at], 'a tee and a multiply by eight')
  const copy = (n) => n[0] === 'local.get' && n[1] === '$q' ? { e: g('$p'), look: null } : undefined
  is(addressOf(['f64.load', g('$q')], copy).key, addressOf(['f64.load', g('$p')]).key, 'a copy reads as what it copies')
  is(keyOf(linear(['i32.sub', ['i32.add', g('$x'), k(12)], k(4)])), keyOf(linear(['i32.add', k(8), g('$x')])), 'a subtraction of a constant')
  ok(linear(['i32.add', g('$p'), ['i32.load', g('$q')]]) === null, 'a load is no part of a sum')
  const n = ['i32.add', g('$p'), ['i32.trunc_sat_f64_s', ['f64.load', g('$q')]]]
  ok(keyOf(linear(n)) !== keyOf(linear(n)), 'nor a float load: a number made of one is a number of its own, equal to no other')
})

test('address: a sum along a loop\'s counter, read whole, written out', () => {
  const writes = new Set(['$i', '$t'])
  const f = byCounter(['i32.add', g('$p'), shl(['i32.add', g('$i'), g('$o')], 3)], '$i', writes)
  is([f.c, f.k, f.key], [8, 0, '1*l:$p+8*l:$o'], 'the counter\'s scale, the terms that hold over the loop')
  is(byCounter(['i32.add', g('$p'), g('$t')], '$i', writes, new Map([['$t', shl(g('$i'), 2)]])).c, 4, 'an index temporary as its definition')
  ok(byCounter(['i32.add', g('$p'), g('$t')], '$i', writes) === null, 'any other local the loop writes is no term')
  ok(byCounter(['i32.add', g('$p'), ['i32.and', g('$i'), k(7)]], '$i', writes) === null, 'nor the counter other than as a term')
  ok(byCounter(['i32.add', g('$i'), ['i32.trunc_sat_f64_s', ['f64.load', g('$q')]]], '$i', writes) === null, 'nor a load, which the loop may store to')
  const wide = ['i32.wrap_i64', ['i64.add', g('$row'), ['i64.extend_i32_s', g('$i')]]]
  is(byCounter(wide, '$i', writes).c, 1, 'the low word of an i64 sum, the sum of the low words')
  const L = ['i32.add', g('$p'), ['i32.load', g('$q')]]
  const d = difference(index(['i32.add', L, k(8)]), index(L))
  is([d.k, d.terms.size], [8, 0], 'read whole, a load is an atom of its own form')
  const look = (n) => n[0] === 'local.get' && n[1] === '$a' ? { e: ['i32.add', g('$p'), k(16)], look: null } : n[1] === '$w' ? null : undefined
  is(resolve(['i32.add', g('$a'), g('$i')], look), ['i32.add', ['i32.add', g('$p'), k(16)], g('$i')], 'written out, a definition in place')
  ok(resolve(['i32.add', g('$w'), g('$i')], look) === null && resolve(['i32.load', g('$p')]) === null, 'none where the reader cannot say a local, or memory stands in it')
})

test('address: a tee inside one writes where it stands: what follows it reads what it wrote', () => {
  const tee = (n, v) => ['local.tee', n, v], sum = (n, look) => { const s = linear(n, look); return s && [s.k, keyOf(s)] }
  const next = ['i32.add', g('$q'), k(4)]
  is(sum(['i32.add', tee('$p', next), shl(g('$p'), 2)]), sum(['i32.add', next, shl(next, 2)]), 'a read after the tee is its value')
  is(sum(['i32.add', shl(g('$p'), 2), tee('$p', next)]), sum(['i32.add', shl(g('$p'), 2), next]), 'a read ahead of it is what the local held')
  is(sum(['i32.add', tee('$p', next), g('$p')], (n) => n[1] === '$p' ? 'l:$p@7' : undefined), sum(['i32.add', next, next]), 'whatever the reader says of the local')
  ok(linear(['i32.add', ['i32.and', ['i32.wrap_i64', ['i64.load', tee('$p', next)]], k(7)], g('$p')]) === null, 'a tee under a load is a write the sum does not follow')
  is(resolve(['i32.add', tee('$p', next), g('$p')]), ['i32.add', next, next], 'written out, the tee\'s value in both places')
  // read once it has run, a tee is its local, and one that writes what the address read ahead of it leaves nothing to say
  is(evaluated(['i32.add', tee('$p', next), g('$p')]), ['i32.add', g('$p'), g('$p')])
  is(evaluated(['i32.add', g('$q'), tee('$p', next)]), ['i32.add', g('$q'), g('$p')])
  ok(evaluated(['i32.add', g('$p'), tee('$p', next)]) === null, 'the local is another number now')
  is(evaluated(tee('$p', ['i32.add', g('$p'), k(8)])), g('$p'), 'a step of its own local')
})

// A store whose address or value writes the index the address reads, and reads after it: `a[i] = i = i + 1`,
// `a[p += 2] = x`, `a[i / 2] += 3` (whose address one local carries from the load to the store).
test('address: a store whose operands move its index lands where JavaScript puts it', () => {
  const BODIES = {
    'the value sets the index': 'i = i & 7; a[i] = (i = 5); return a[5] * 100 + a[i & 7] + i',
    'the value steps it': 'i = i & 7; a[i] = (i = i + 1) * 2; return a[i] * 100 + a[i - 1]',
    'by an increment on either side': 'i = i & 7; a[i] = ++i; a[i] = i++; return a[i] * 100 + a[i - 1] * 10 + a[i - 2 & 15]',
    'the address sets it': 'i = i & 3; a[i = i + 1] = a[i] + 7; a[i = i + 1] = a[i - 1] + 7; return a[i] * 100 + a[i - 1]',
    'the address steps it': 'let p = i & 3; const x = a[p]; a[p += 2] = x + 1; const y = a[p]; a[p += 2] = y + 1; return a[p] * 100 + a[p - 2] * 10 + a[p - 4 & 15]',
    'a half index, read and written': 'a[i / 2] += 3; a[i / 2]++; return a[i / 2]',
    'the value steps it in a loop': 'let s = 0, p = i & 1; while (p < 12) { a[p] = (p = p + 2); s = s * 3 + a[p] } return s',
  }
  for (const [type, by] of [['Float64Array', 1.5], ['Int32Array', 3], ['Float32Array', 0.5], ['Uint8Array', 9]]) for (const [name, body] of Object.entries(BODIES)) {
    const src = `const a = new ${type}(16)\nfor (let k = 0; k < 16; k++) a[k] = k * ${by} + 1\nexport let f = (i) => { ${body} }`
    for (const optimize of levels(0, 2, 'speed')) {
      const host = oracle(src), jz = run(src, { optimize })
      for (const i of [0, 1, 2, 3, 5, 6, 7]) is(jz.f(i), host.f(i), `${type}, ${name}: f(${i}) at ${optimize}`)
    }
  }
})

test('address: what two accesses may touch', () => {
  const at = (off, op = 'f64.load', base = g('$p')) => addressOf([op, `offset=${off}`, base])
  ok(!mayAlias(at(0), at(8)), 'two slots of one sum eight bytes apart')
  ok(mayAlias(at(0), at(4)), 'two slots four bytes apart share four bytes')
  ok(!mayAlias(at(0), at(8, 'i32.load')) && mayAlias(at(4, 'i32.load'), at(0)), 'a word beside a slot, a word inside it')
  ok(mayAlias(at(0), at(0, 'f64.load', g('$q'))), 'two names may be one array')
  const e1 = at(0), e2 = at(0, 'f64.store', g('$q'))
  e1.mem = 'e1'; e2.mem = 'e2'
  ok(!mayAlias(e1, e2), 'arrays of two cells')
  const box = ['i32.wrap_i64', ['i64.and', ['i64.reinterpret_f64', g('$x')], ['i64.const', 4294967295]]]
  const len = addressOf(['i32.load', ['i32.sub', box, k(8)]]), put = addressOf(['f64.store', ['i32.add', box, shl(g('$i'), 3)], ['f64.const', 1]])
  ok(len.header && !mayAlias(len, put), 'a length word and a payload store of a wide type')
  ok(mayAlias(len, addressOf(['i32.store', ['i32.add', box, shl(g('$i'), 2)], k(1)])), 'a word store may write it')
  const roots = new Set(['r:$a', 'r:$b']), root = (n) => n[0] === 'local.get' && n[1] !== '$i' ? 'r:' + n[1] : undefined
  ok(mayAlias(addressOf(['f64.load', g('$a')], root), addressOf(['f64.store', ['i32.add', g('$b'), g('$i')], ['f64.const', 0]], root), roots), 'a root plus a word of no scale may point anywhere')
  ok(!mayAlias(addressOf(['f64.load', g('$a')], root), addressOf(['f64.store', ['i32.add', g('$b'), shl(g('$i'), 3)], ['f64.const', 0]], root), roots), 'two buffers the plan proved apart')
  ok(headerStore(['i64.store', ['i32.sub', g('$p'), k(12)], ['i64.const', 0]]) && !headerStore(['f64.store', ['i32.add', g('$ks'), ['i32.sub', g('$top'), k(8)]], g('$v')]),
    'a store stepping back from a pointer, not a stack\'s top less a slot')
  ok(!headerStore(['v128.store', ['i32.sub', ['i32.add', g('$b'), ['i32.sub', k(79), g('$x')]], k(15)], g('$v')]), 'nor a row of bytes walked down')
})

// D6 and D8: a store on the sum a slot is remembered at forgets it where their bytes meet,
// of any width; elsewhere it leaves it.
test('address: forwardStores forgets a slot a store of any width overlaps, and no other', () => {
  const fn = (...body) => ['func', '$f', ['param', '$p', 'i32'], ['local', '$r', 'f64'], ...body]
  const run = (...mid) => {
    const f = fn(['f64.store', g('$p'), ['f64.const', 1.5]], ...mid, ['local.set', '$r', ['f64.load', g('$p')]])
    forwardStores(f)
    return f[f.length - 1][2]
  }
  is(run(['f64.store', 'offset=8', g('$p'), ['f64.const', 2]]), ['f64.const', 1.5], 'a slot eight bytes on')
  is(run(['i32.store', 'offset=8', g('$p'), k(7)]), ['f64.const', 1.5], 'a word past the slot')
  is(run(['f64.store', 'offset=4', g('$p'), ['f64.const', 2]])[0], 'f64.load', 'a slot four bytes on shares four')
  is(run(['i32.store', 'offset=4', g('$p'), k(7)])[0], 'f64.load', 'a word inside the slot')
  is(run(['i32.store8', 'offset=7', g('$p'), k(7)])[0], 'f64.load', 'its last byte')
  is(run(['f64.store', g('$q'), ['f64.const', 2]])[0], 'f64.load', 'a store through another name')
})

// A store forgot what it may overwrite by a walk of every slot the list held: the
// stores of one straight list took their square (an array of 10,000 literals: 3.6
// s of a compile). It finds them by the sum and the offset, and by the kind of
// access elsewhere: t(4n) / t(n) at most 8, where linear is 4 and quadratic 16.
test('address: forwardStores takes a time in a run of stores', () => {
  const fn = (n) => ['func', '$f', ['param', '$p', 'i32'], ['param', '$q', 'i32'], ['local', '$r', 'f64'],
    ...Array.from({ length: n }, (_, i) => ['f64.store', `offset=${8 * i}`, g('$p'), ['f64.const', i]]),
    ['local.set', '$r', ['f64.load', 'offset=8', g('$p')]]]
  const clock = process.threadCpuUsage ?? process.cpuUsage
  const time = (n) => { const f = fn(n), c0 = clock(); forwardStores(f); const c = clock(c0); return [(c.user + c.system) / 1000, f] }
  time(1000)
  let ratio = Infinity
  for (let i = 0; i < 3 && !(ratio <= 8); i++) ratio = Math.min(ratio, time(8000)[0] / time(2000)[0])
  ok(ratio <= 8, `t(8,000) / t(2,000) = ${ratio.toFixed(1)}`)
  const [, f] = time(50)
  is(f[f.length - 1][2], ['f64.const', 1], 'the slot reads what its store left, past the stores of the other slots')
})

// D5: a load through a copy of a local reads what a load through the local read.
test('address: reuseLoads reads a load through a copy, and past a store of other bytes', () => {
  const fn = (...body) => ['func', '$f', ['param', '$a', 'i32'], ['local', '$a2', 'i32'], ['result', 'f64'], ...body]
  const f = fn(['local.set', '$a2', g('$a')], ['f64.add', ['f64.load', g('$a')], ['f64.load', g('$a2')]])
  ok(reuseLoads(f), 'the second load reads the first')
  is(f[f.length - 1][2], ['local.get', '$__rl0'], 'through the copy')
  const h = fn(['f64.add', ['f64.load', g('$a')], ['block', ['result', 'f64'], ['i32.store', 'offset=8', g('$a'), k(0)], ['f64.load', g('$a')]]])
  ok(reuseLoads(h), 'a word stored past the slot leaves it')
  const w = fn(['f64.add', ['f64.load', g('$a')], ['block', ['result', 'f64'], ['i32.store', 'offset=4', g('$a'), k(0)], ['f64.load', g('$a')]]])
  ok(!reuseLoads(w), 'a word stored inside the slot ends it')
  const r = fn(['local.set', '$a2', g('$a')], ['local.set', '$a', ['i32.const', 64]], ['f64.add', ['f64.load', g('$a')], ['f64.load', g('$a2')]])
  ok(!reuseLoads(r), 'a copy of a local written since is the old value')
})

// A load is a slot of the numbering's memory: its bytes, by the address's sum and start, and its op.
test('address: reuseLoads names a load by its bytes and its op', () => {
  const fn = (...body) => ['func', '$f', ['param', '$a', 'i32'], ['local', '$b', 'i32'], ['result', 'f64'], ...body]
  const b8 = ['local.set', '$b', ['i32.add', g('$a'), k(8)]]
  const f = fn(b8, ['f64.add', ['f64.load', 'offset=8', g('$a')], ['f64.load', g('$b')]])
  ok(reuseLoads(f), 'a local that holds the sum reads the load at the sum\'s constant offset')
  is(f[f.length - 1][2], ['local.get', '$__rl0'], 'through $b')
  const s = fn(b8, ['f64.add', ['f64.load', g('$a')], ['block', ['result', 'f64'], ['f64.store', g('$b'), ['f64.const', 1]], ['f64.load', g('$a')]]])
  ok(reuseLoads(s), 'a store through $b writes the bytes past the slot')
  const t = fn(b8, ['f64.add', ['f64.load', 'offset=8', g('$a')], ['block', ['result', 'f64'], ['f64.store', g('$b'), ['f64.const', 1]], ['f64.load', 'offset=8', g('$a')]]])
  ok(!reuseLoads(t), 'and ends the slot it writes')
  const lane = fn(['f64.add', ['f64.load', g('$a')], ['block', ['result', 'f64'], ['v128.store8_lane', '0', g('$a'), ['v128.const', 'i64x2', '0', '0']], ['f64.load', g('$a')]]])
  ok(!reuseLoads(lane), 'a lane\'s store ends what it may write')
  const ops = ['func', '$f', ['param', '$a', 'i32'], ['result', 'i32'],
    ['i32.add', ['i32.add', ['i32.load', g('$a')], ['i32.load8_u', g('$a')]], ['i32.add', ['i32.load', g('$a')], ['i32.load8_s', g('$a')]]]]
  ok(reuseLoads(ops), 'the word read twice')
  const text = JSON.stringify(ops), count = (op) => text.split(`"${op}"`).length - 1
  is([count('i32.load'), count('i32.load8_u'), count('i32.load8_s')], [1, 1, 1], 'a byte of it read with another op, or another sign, is a value of its own')
  ok(text.includes('"local.tee","$__rl0",["i32.load"'), 'the word tees the local')
})

// A loop's head is reached from before the loop and from the end of each round: the walk's memory keeps there
// every slot no write of the loop may reach, wherever in its round the write stands, so a load in the loop of
// bytes read or stored before it reads that value; a write past the load, which the next round's load meets,
// ends the slot as one before it does.
test('address: a loop keeps the slots no write in it may reach', () => {
  const fn = (...body) => ['func', '$f', ['param', '$a', 'i32'], ['param', '$q', 'i32'], ['local', '$i', 'i32'], ['local', '$s', 'f64'], ...body]
  const loop = (...body) => ['block', '$out', ['loop', '$l', ['br_if', '$out', ['i32.ge_s', g('$i'), k(9)]],
    ...body, ['local.set', '$i', ['i32.add', g('$i'), k(1)]], ['br', '$l']]]
  const sum = (x) => ['local.set', '$s', ['f64.add', g('$s'), x]]
  const reads = (...mid) => {
    const f = fn(sum(['f64.load', g('$a')]), loop(sum(['f64.load', g('$a')]), ...mid))
    reuseLoads(f)
    return JSON.stringify(f).split('"f64.load"').length - 1
  }
  is(reads(), 1, 'a load in the loop reads the local the load before it filled')
  is(reads(['f64.store', 'offset=8', g('$a'), g('$s')]), 1, 'past a store of other bytes')
  is(reads(['f64.store', g('$a'), g('$s')]), 2, 'a store of its bytes later in the round ends it')
  is(reads(['f64.store', g('$q'), g('$s')]), 2, 'and a store through another name')
  is(reads(['local.set', '$a', g('$q')]), 2, 'a loop that writes the address reads another slot')
  is(reads(['call', '$g']), 2, 'a call that may write memory ends it')
  const stored = (...mid) => {
    const f = fn(['f64.store', g('$a'), ['f64.const', 1.5]], loop(sum(['f64.load', g('$a')]), ...mid))
    forwardStores(f)
    return JSON.stringify(f).includes('"f64.load"')
  }
  ok(!stored(), 'a store before the loop: the load in it reads the value')
  ok(stored(['f64.store', g('$a'), g('$s')]), 'a store of the bytes later in the round: it loads')
  ok(stored(['f64.store', g('$q'), g('$s')]), 'a store through another name: it loads')
  // a call that never comes back writes what the next round reads where a handler in the loop catches it
  const fail = ['func', '$fail', ['param', '$p', 'i32'], ['f64.store', g('$p'), ['f64.const', 2]], ['throw', '$e']]
  const thrown = (handled) => {
    const call = ['call', '$fail', g('$a')]
    const f = fn(['f64.store', g('$a'), ['f64.const', 1.5]], loop(sum(['f64.load', g('$a')]), handled ? ['block', '$c', ['try_table', ['catch_all', '$c'], call]] : call))
    forwardStores(f, solveEffects([f, fail]))
    return JSON.stringify(f).includes('"f64.load"')
  }
  ok(thrown(true), 'a store before the loop, a throwing call that writes it caught in the loop: it loads')
  ok(!thrown(false), 'uncaught in the loop, the call leaves it: the load reads the value')
})

test('address: a rebuilt access keeps its region', () => {
  const load = ['f64.load', g('$p')]
  load.mem = 'e3'
  const out = rewriteBy(LOADS, ['i64.reinterpret_f64', load])
  is(out[0], 'i64.load', 'the bits of a load are the other load')
  is(out.mem, 'e3', 'the mark goes with it')
  const f = ['func', '$f', ['drop', load], ['drop', ['i32.load', g('$q')]]]
  is(markCount(f), { accesses: 2, marked: 1 }, 'the accesses and the marked ones')
  is(carry(load, ['f64.load', 'offset=8', g('$p')]).mem, 'e3', 'carry')
})

test('address: a copy says what its original did: the memory it names, the layout it makes, where it was written', () => {
  const load = Object.assign(['f64.load', g('$p')], { mem: 'e3', schemaSid: 4, sourceLoc: 17 })
  const inner = cloneIR(['f64.neg', load])[1]
  ok(inner !== load, 'a node of its own')
  is([inner.mem, inner.schemaSid, inner.sourceLoc], ['e3', 4, 17], 'cloneIR')
  // a loop copied for a short string and for one in memory (unbase64 of three decoders of the bench lost the mark)
  const either = ['select', g('$s$ccp64'), g('$s$ccldb'), g('$s$ccsso')]
  const f = ['func', '$f', ['loop', '$l', ['drop', load], ['drop', either]]]
  unswitchStringRepLoop(f)
  is(f[2][0], 'if', 'one copy a representation')
  is(markCount(f), { accesses: 2, marked: 2 }, 'both keep the mark')
})

// `pts[(o + i) * 2]` and `pts[(o + i) * 2 + 1]`, the second's field in the memarg: one sum, which
// a loop stepping `i` gathers lane by lane (test/simd.js, the strided record fields)
test('address: two fields of a record at one sum, held by no local where its loop steps it', () => {
  const oi = () => ['i32.add', g('$o'), g('$i')]
  const x = () => ['f64.load', ['i32.add', g('$p'), shl(oi(), 4)]]
  const y = () => ['f64.load', 'offset=8', ['i32.add', g('$p'), shl(shl(oi(), 1), 3)]]
  const u = () => ['f64.load', ['i32.add', g('$u'), shl(g('$i'), 3)]]
  is(keyOf(linear(x()[1])), keyOf(linear(y()[2])), 'one sum')
  const fn = (...body) => ['func', '$f', ['param', '$p', 'i32'], ['param', '$u', 'i32'], ['param', '$o', 'i32'], ['local', '$i', 'i32'], ['local', '$s', 'f64'], ...body]
  const loop = (...body) => ['block', '$out', ['loop', '$l', ['br_if', '$out', ['i32.eqz', ['i32.lt_s', g('$i'), k(9)]]],
    ...body, ['local.set', '$i', ['i32.add', g('$i'), k(1)]], ['br', '$l']]]
  const held = (f) => JSON.stringify(f).includes('__ab')
  const straight = fn(['local.set', '$s', ['f64.add', x(), y()]])
  hoistAddrBase(straight)
  ok(held(straight), 'held where no loop steps it')
  const fields = fn(loop(['local.set', '$s', ['f64.add', x(), y()]]))
  hoistAddrBase(fields)
  ok(!held(fields), 'a loop stepping it sixteen bytes a round, past its eight: none')
  const elems = fn(loop(['local.set', '$s', ['f64.add', u(), ['f64.mul', u(), u()]]]))
  hoistAddrBase(elems)
  ok(held(elems), 'an element the round steps by its own bytes is held')
})
