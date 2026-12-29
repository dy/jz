// A receiver that is itself an element read whose one missing value is absence
// (`pts[i][0]`, `bones[i].start`: the array holds arrays or objects, never
// null) throws from that read's own bounds test; the check the receiver would
// have had after it is gone. An array that may hold null keeps its check, and a
// receiver whose only missing value is absence tests for undefined alone
// (module/array.js `throwAbsent`, module/core.js). The index is a counter: a
// key the host may pass as anything takes the keyed read, checks and all.
import test from 'tst'
import { is, ok, throws } from 'tst/assert.js'
import { belowOpt, levels } from './_matrix.js'
import { funcWat, oracle, run, wat } from './util.js'
import parseWat from 'watr/parse'
import { walk } from '../scripts/wat-probe.mjs'

const fnText = (text, name) => funcWat(text, name + '$exp', name)

const src = `const pts = [[1, 2], [3, 4]], objs = [{ v: [5, 6] }, { v: [7, 8] }], mixed = [[1], null, [3]]
  export const x = (n) => { let s = 0; for (let i = 0; i < n; i++) s += pts[i][0] + objs[i].v[1]; return s }
  export const y = (n) => { let s = 0; for (let i = 0; i < n; i++) s += mixed[i][0]; return s }`

test('present receiver: in-range reads answer, a read past the end throws, as the host does', () => {
  for (const optimize of levels(0, 2, 3)) {
    const host = oracle(src), jz = run(src, { optimize })
    for (const n of [0, 1, 2]) is(jz.x(n), host.x(n), `x(${n}) at ${optimize}`)
    throws(() => jz.x(3), 'x(3): the element past the end has no [0]')
    throws(() => host.x(3))
    is(jz.y(1), host.y(1), `y(1) at ${optimize}`)
    throws(() => jz.y(2), 'y(2): a null element has no [0]')
    throws(() => host.y(2))
  }
})

test('present receiver: the bounds test is the only test, a null-holding array keeps its check', () => {
  if (belowOpt(2)) return
  const text = wat(src, { optimize: 2 })
  const x = fnText(text, 'x'), y = fnText(text, 'y')
  let loops = 0
  walk(parseWat(x), n => {
    if(n[0]!=='loop')return
    loops++
    is((JSON.stringify(n).match(/i64\.eq|"i32\.eqz",\["i32\.wrap_i64"/g) || []).length, 0, 'each x loop tests no receiver: they throw from their bounds tests')
  })
  ok(loops>0,'the guarded paths contain loops')
  ok(/call \$__throw_property_nullish/.test(x), 'the miss arm throws')
  ok(/i32\.eqz\s*\(i32\.wrap_i64/.test(y), 'y still tests the element it read: the array holds a null')
})

// A program's one missing-receiver check still calls the throw helper
// (compile/index.js programPins): spliced into its one caller, the
// error's allocation and stores would sit in the loop's cold arm.
const once = `const ps = [{ v: 1 }, undefined, { v: 3 }]
  export const g = (n) => { let s = 0; for (let i = 0; i < n; i++) s += ps[i % 3].v; return s }`

test('present receiver: a sole missing-receiver check throws as the host does', () => {
  for (const optimize of levels(0, 2, 3)) {
    const host = oracle(once), jz = run(once, { optimize })
    is(jz.g(1), host.g(1), `g(1) at ${optimize}`)
    throws(() => jz.g(2), 'g(2): the hole has no v')
    throws(() => host.g(2))
  }
})

test('present receiver: a sole missing-receiver check calls the throw helper, no allocation in the loop', () => {
  if (belowOpt(2)) return
  const g = fnText(wat(once, { optimize: 2 }), 'g')
  ok(/call \$__throw_property_nullish/.test(g), 'the miss arm calls the helper')
  ok(!/call \$__alloc/.test(g), 'the error is built in the helper, not in g')
})

// A row a const names is the element read: a missing one has no length and no
// element, and a row the program grows or replaces has the length it has then.
// Node's message names the key; jz's is its prefix.
const rows = `export const len = (n) => { const a = [[1]]; const d = a[n]; return d.length }
  export const elem = (n) => { const a = [[1]]; const d = a[n]; return d[0] }
  export const pushed = (n) => { const rows = [[1, 2], [3]]; const row = rows[0]; row.push(n); return row.length }
  export const replaced = (n) => { const rows = [[1, 2], [3]]; rows[0] = [n]; const row = rows[0]; return row.length }
  export const padded = (n) => { const lens = [2, 3]; const out = [0, 0, 0]; for (let i = 0; i < lens[n]; i++) out[i] = 1; return out.join() }
  export const written = (n) => { const lens = [2, 3]; lens[1] = 1; const out = [0, 0, 0]; for (let i = 0; i < lens[n]; i++) out[i] = 1; return out.join() }
  export const chord = (t) => { const prog = [[0, 3, 7, 10, 14], [5, 8, 12, 15], [7, 11, 14, 17], [0, 3, 7, 10, 14]]; const ch = prog[(t * .5 | 0) % 4]; let pad = 0; for (let i = 0; i < ch.length; i++) pad += ch[i] * t; return pad }`

const thrown = (f) => { try { f() } catch (e) { return e } }

test('present receiver: a row a const names answers its own length, and a missing one throws as the host does', () => {
  for (const optimize of levels(0, 2, 3)) {
    const host = oracle(rows), jz = run(rows, { optimize })
    for (const [f, n, missing] of [['len', 0, 5], ['elem', 0, 5], ['chord', 3, -2]]) {
      is(jz[f](n), host[f](n), `${f}(${n}) at ${optimize}`)
      const got = thrown(() => jz[f](missing)), want = thrown(() => host[f](missing))
      ok(got instanceof TypeError && want.message.startsWith(got.message), `${f}(${missing}) at ${optimize}: ${got?.message}`)
    }
    for (const t of [0, 1.5, 4.25, 7]) is(jz.chord(t), host.chord(t), `chord(${t}) at ${optimize}`)
    for (const f of ['pushed', 'replaced', 'padded', 'written'])
      for (const n of [0, 1, 5]) is(jz[f](n), host[f](n), `${f}(${n}) at ${optimize}`)
  }
})

// A read of a position its literal left empty (an elision, an index past its last element) finds
// nothing, and as a receiver throws the TypeError any missing receiver throws, which the program's
// own handler catches (ECMA-262 13.3.2.1: the member's base goes through RequireObjectCoercible;
// 13.2.4.1 ArrayAccumulation: an elision adds to the length and defines no element). The array's
// other elements name a kind (typed arrays, arrays, strings, Maps, closures), and the summary holds
// this read to be nothing at all, a kind with no value in it. The emitter asked "may it be missing
// beside its value" (isNullable), heard no, and took the array's word for the kind: a float out of
// memory at the missing value's bits, a trap no handler catches, a length of 0, a typed store
// through it. Such a read has no value kind (kind/val-type-of.js VT['[]']); a member read through
// it is the TypeError itself (module/core.js dotRead) and the typed element store tests it
// (summary/kind.js receiverMayMiss).
const EMPTY = `const show = (f) => { try { return String(f()) } catch (e) { return e instanceof TypeError ? 'TypeError' : 'other' } }
  const tf = [new Float32Array(4), , new Float32Array(4)], tp = [new Float32Array(4), new Float32Array(4)]
  const ta = [[1, 2], , [3, 4]], ap = [[1, 2], [3, 4]]
  const ts = ['ab', , 'cd'], sp = ['ab', 'cd']
  const tm = [new Map([[1, 2]]), , new Map()], mp = [new Map([[1, 2]]), new Map()]
  const tc = [() => 1, , () => 2], cp = [() => 1, () => 2]
  const st = { one: 1, two: 2 }
  export const typed = () => show(() => tf[1][0]) + show(() => tf[1].length) + show(() => tp[2][0]) + show(() => tp[5].length) + show(() => tf[st.one][0]) + show(() => tp[st.two].length)
  export const typedLoop = () => show(() => { let s = 0; for (let k = 0; k < 4; k++) s += tf[1][k]; return s }) + show(() => { let s = 0; for (let k = 0; k < 4; k++) s += tp[2][k]; return s })
  export const arr = () => show(() => ta[1][0]) + show(() => ta[1].length) + show(() => ap[2][0]) + show(() => ap[2].length)
  export const str = () => show(() => ts[1][0]) + show(() => ts[1].length) + show(() => sp[2].length)
  export const map = () => show(() => tm[1].size) + show(() => tm[1].get(1)) + show(() => mp[2].size)
  export const fn = () => show(() => tc[1]()) + show(() => cp[2]())
  export const local = () => show(() => { const r = tf[1]; return r[0] }) + show(() => { const r = tp[2]; return r.length }) + show(() => { const r = ap[2]; return r.length }) + show(() => { const r = sp[3]; return r.length })
  export const made = () => show(() => { const l = [new Float32Array(4), , new Float32Array(4)]; return l[1][0] }) + show(() => { const l = [[1], [2]]; return l[2].length }) + show(() => { const l = ['a', 'b']; return l[2].length })
  export const present = () => tf[0].length + tp[1].length + ta[2][1] + ap[0][0] + ts[2].length + tm[0].get(1) + tc[2]() + cp[0]()
  export const kinds = () => typeof tf[1] + typeof tp[2] + (ta[1] === undefined) + (sp[2] == null) + (1 in tf) + tf.length + ts.join('-')`

test('present receiver: a position its literal left empty, an elision or an index past its last, is a missing receiver', () => {
  for (const optimize of levels(0, 1, 2, true, 3, 'size', 'speed')) {
    const host = oracle(EMPTY), jz = run(EMPTY, { optimize })
    for (const f of Object.keys(host)) if (f !== 'show') is(jz[f](), host[f](), `${f}() at ${JSON.stringify(optimize)}`)
  }
})

// The same read in every other place it is used: a store, a compound store, a loop, an alias, an
// argument, a method, a pattern, and what tells it from a value (`===`, typeof, String, `??`, JSON).
const USES = `
  const tf = [new Float64Array(2), , new Float64Array(2)]
  const ta = [[1, 2], , [3, 4]]
  const to = [{ a: 1 }, , { a: 3 }]
  const tm = [new Map(), , new Map()]
  const tn = [[[1]], , [[2]]]
  const two = [new Float64Array(2), new Float64Array(2)]
  const st = { n: 2 }
  export const tStore = () => { tf[1][0] = 1; return 1 }
  export const tStorePast = () => { two[2][0] = 1; return 1 }
  export const tCompound = () => { tf[1][0] += 1; return 1 }
  export const tIncr = () => { two[2][0]++; return 1 }
  export const tLoop = () => { let s = 0; for (let i = 0; i < 2; i++) s += tf[1][i]; return s }
  export const tLoopN = () => { let s = 0; for (let i = 0; i < st.n; i++) s += two[2][i]; return s }
  export const tLoopStore = () => { for (let i = 0; i < 2; i++) tf[1][i] = i; return 1 }
  export const tAlias = () => { const r = tf[1]; return r[0] }
  export const tAliasPast = () => { const r = two[2]; let s = 0; for (let i = 0; i < 2; i++) s += r[i]; return s }
  export const tAliasStore = () => { const r = two[2]; r[0] = 5; return 1 }
  export const tMethod = () => tf[1].fill(1).length
  export const tSet = () => { two[2].set([1, 2]); return 1 }
  export const tSub = () => two[2].subarray(0, 1).length
  export const tBytes = () => tf[1].byteLength
  export const tIn = () => { let s = 0; for (const x of tf[1]) s += x; return s }
  export const tSpread = () => [...two[2]].length
  export const tArg = () => { const f = (r) => r[0]; return f(tf[1]) }
  export const tArgLen = () => { const f = (r) => r.length; return f(two[2]) }
  export const aStore = () => { ta[1][0] = 1; return 1 }
  export const aPush = () => { ta[1].push(1); return 1 }
  export const aLoop = () => { let s = 0; for (let i = 0; i < 2; i++) s += ta[1][i]; return s }
  export const aAlias = () => { const r = ta[1]; return r.length }
  export const aNested = () => tn[1][0][0]
  export const aNestedStore = () => { tn[1][0][0] = 5; return 1 }
  export const oStore = () => { to[1].a = 5; return 1 }
  export const oCompound = () => { to[1].a += 5; return 1 }
  export const oKeyed = () => to[1]['a']
  export const oKeyedStore = () => { to[1]['a'] = 2; return 1 }
  export const oAlias = () => { const r = to[1]; return r.a }
  export const oDestr = () => { const { a } = to[1]; return a }
  export const oArg = () => { const f = (r) => r.a; return f(to[1]) }
  export const oOpt = () => String(to[1]?.a)
  export const oIn = () => { try { return 'a' in to[1] } catch (e) { throw e } }
  export const mSet = () => { tm[1].set(1, 2); return 1 }
  export const mAlias = () => { const m = tm[1]; return m.size }
  export const eq = () => tf[1] === undefined
  export const typ = () => typeof tf[1] + typeof ta[1] + typeof to[1] + typeof two[2]
  export const str = () => String(tf[1]) + String(two[2]) + String(to[1])
  export const nul = () => (tf[1] ?? 'none') + (two[2] ?? 'none')
  export const truthy = () => (tf[1] ? 1 : 0) + (to[1] ? 1 : 0)
  export const inst = () => tf[1] instanceof Float64Array
  export const isArr = () => Array.isArray(ta[1])
  export const json = () => JSON.stringify([tf[1], to[1]])`

test('present receiver: a position its literal left empty, stored through, aliased, passed and told from a value', () => {
  const host = oracle(USES)
  const answer = (f) => { try { return String(f()) } catch (e) { return e?.constructor?.name } }
  for (const optimize of levels(0, 1, 2, true, 3, 'size', 'speed')) {
    const wasm = run(USES, { optimize })
    for (const f of Object.keys(host)) is(answer(wasm[f]), answer(host[f]), `${f}() at ${JSON.stringify(optimize)}`)
  }
})

// A receiver the program only ever leaves null or undefined (a field, a binding, an argument
// every call passes) is nothing at all to the summary too, and the read through it is the
// TypeError alone (ECMA-262 6.2.5.5 GetValue step 3.a, ToObject of the base, 7.1.18): no test of
// what is known, no read behind it.
const NEVER = `const o = { values: null, u: undefined, n: 1 }
  const st = { on: 0 }
  let g
  let gn = null
  export const fLen = () => o.values.length
  export const fIdx = () => o.values[0]
  export const fProp = () => o.values.x
  export const fCall = () => o.values.push(1)
  export const uLen = () => o.u.length
  export const uProp = () => o.u.x
  export const gLen = () => g.length
  export const gProp = () => g.x
  export const gnProp = () => gn.x
  export const lLen = () => { let x; return x.length }
  export const lProp = () => { let x = null; return x.a }
  export const pLen = () => { const f = (v) => v.length; return f(null) }
  export const pProp = () => { const f = (v) => v.a; return f(undefined) }
  export const dead = () => { if (st.on) return o.values.length; return 7 }
  export const deadIdx = () => { let s = 0; for (let i = 0; i < st.on; i++) s += o.values[i]; return s }
  export const opt = () => String(o.values?.length) + String(g?.x)
  export const store = () => { o.values.x = 1; return 1 }
  export const storeIdx = () => { o.values[0] = 1; return 1 }
  export const storeG = () => { g.x = 1; return 1 }
  export const ofOp = () => { let s = 0; for (const k of o.values) s++; return s }
  export const spread = () => [...o.values].length
  export const told = () => String(o.values) + (o.values === null) + typeof o.u + (g ?? 'none')`

test('present receiver: a receiver only ever left null or undefined throws as the host does', () => {
  const host = oracle(NEVER)
  const answer = (f) => { try { return String(f()) } catch (e) { return e?.constructor?.name } }
  for (const optimize of levels(0, 1, 2, true, 3, 'size', 'speed')) {
    const wasm = run(NEVER, { optimize })
    for (const f of Object.keys(host)) is(answer(wasm[f]), answer(host[f]), `${f}() at ${JSON.stringify(optimize)}`)
  }
})

test('present receiver: the read of a receiver that is never there is the throw alone', () => {
  for (const read of ['o.values.length', 'o.values.x', 'o.u.length', 'g.x', 'gn.x']) {
    const body = funcWat(wat(`const o = { values: null, u: undefined, n: 1 }; let g; let gn = null; export const f = () => ${read}`, { optimize: 2 }), 'f', 'f$exp')
    const calls = [...body.matchAll(/\(call (\$[\w$.]+)/g)].map(m => m[1]).filter(c => c !== '$__start')
    is(calls.join(), '$__throw_property_nullish', `${read} calls the throw alone`)
    is(body.split('(if').length - 1, body.includes('$__init_done') ? 1 : 0, `${read} tests nothing: ${body}`)
  }
})

// An index inside an array's length reads what the cell holds, and a cell inside the length may be
// a hole: of a literal's elision, of a count never filled, of a length written, of a store past the
// end. A record read there is a missing receiver. The member read took "in bounds" for "present"
// and loaded the record's field at the hole's bits, a 0 where Node throws, and the member store
// wrote through them (module/core.js dotRead, compile/emit-assign.js missingTest; the one rule,
// type/canonical-bounds.js kindInBounds: in bounds is present where the cells hold no hole).
const HOLES = `const show = (f) => { try { return String(f()) } catch (e) { return e instanceof TypeError ? 'TypeError' : 'other' } }
  const lit = [{ a: 1, b: 2 }, , { a: 3, b: 4 }]
  const count = new Array(3); count[0] = { a: 1, b: 2 }; count[2] = { a: 3, b: 4 }
  const len = [{ a: 1, b: 2 }]; len.length = 3; len[2] = { a: 3, b: 4 }
  const past = [{ a: 1, b: 2 }]; past[2] = { a: 3, b: 4 }
  const full = [{ a: 1, b: 2 }, { a: 5, b: 6 }, { a: 3, b: 4 }]
  const walk = (t) => show(() => { let s = ''; for (let i = 0; i < t.length; i++) s += t[i].a; return s })
  export const ofLit = () => show(() => { let s = ''; for (let i = 0; i < lit.length; i++) s += lit[i].a; return s })
  export const ofCount = () => show(() => { let s = ''; for (let i = 0; i < count.length; i++) s += count[i].a; return s })
  export const ofLen = () => show(() => { let s = 0; for (let i = 0; i < len.length; i++) s += len[i].a + len[i].b; return s })
  export const ofPast = () => show(() => { let s = 0; for (let i = 0; i < past.length; i++) s += past[i].b; return s })
  export const ofFull = () => show(() => { let s = ''; for (let i = 0; i < full.length; i++) s += full[i].a; return s })
  export const handed = () => walk(lit) + walk(count) + walk(full)
  export const guarded = () => { let s = 0; for (let i = 0; i < lit.length; i++) { const o = lit[i]; s += o ? o.a : -1 } return s }
  export const stored = () => show(() => { for (let i = 0; i < count.length; i++) count[i].b = i; return count[0].b + count[2].b })`

test('present receiver: a hole inside the length of an array of records is a missing receiver', () => {
  for (const optimize of levels(0, 1, 2, true, 3, 'size', 'speed')) {
    const host = oracle(HOLES), jz = run(HOLES, { optimize })
    for (const f of Object.keys(host)) if (f !== 'show' && f !== 'walk') is(jz[f](), host[f](), `${f}() at ${JSON.stringify(optimize)}`)
  }
})
