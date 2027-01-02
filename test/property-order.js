import test from 'tst'
import { is, ok } from 'tst/assert.js'
import { oracle, funcWat, jz, compile } from './util.js'
import { ownedLevels } from './_matrix.js'

const snapshot = `function snapshot(o) {
  let loop = ''
  for (const k in o) loop += k + ','
  return JSON.stringify([Object.keys(o), Object.values(o), Object.entries(o), loop, JSON.stringify(o)])
}`
const check = (src, inputs) => {
  for (const optimize of ownedLevels(0, 2, 3, 'size')) {
    const got = jz(snapshot + src, { optimize }).exports, want = oracle(snapshot + src)
    for (const k of inputs) is(got.f(k), want.f(k), `O${optimize}, input ${k}`)
  }
}

test('property order: merge schema and computed numeric keys', () => {
  check(`export function f(k) {
    const o = { 1: 'one', 10: 'ten', a: 3 }
    o[k] = 'computed'
    return snapshot(o)
  }`, [2, 0, 20, 2, 2, 1])
})

test('property order: merge init and runtime keys with authoritative values', () => {
  check(`
    const o = { 1: 'one', 10: 'ten', a: 1 }
    for (const k of ['5', 'before', '3']) o[k] = 'init'
    export function f(k) {
      o[k] = 'runtime'
      o['after' + ''] = 7
      o['before' + ''] = 'overwritten'
      return snapshot(o)
    }
  `, [2, 2])
})

test('property order: empty, deleted, undefined, boundary and nested properties', () => {
  check(`export function f(k) {
    const o = { 1: 'one', a: undefined }
    const names = ['0', '4294967294', '4294967295', '01', '-1', '']
    for (let i = 0; i < names.length; i++) o[names[i]] = i
    const key = k ? '1' : 'a'
    delete o[key]
    const before = snapshot(o)
    o[key] = undefined
    return before + '|' + snapshot(o) + '|' + snapshot({}) + '|' + JSON.stringify({ nested: o })
  }`, [0, 0, 1])
})

test('property order: heap-string duplicates and durable schema reinsertion', () => {
  check(`
    const o = { schema_property_long: 1, z: 2 }
    const initial = 'dynamic_property_long'
    o[initial] = 3
    export function f(suffix) {
      o['dynamic_property_' + suffix] = 4
      const before = snapshot(o)
      const key = 'schema_property_' + suffix
      delete o[key]
      o[key] = undefined
      return before + '|' + snapshot(o)
    }
  `, ['long', 'long', 'other'])
})

test('collection order: Map and Set keep insertion order through deletion and copies', () => {
  check(`export function f(k) {
    const m = new Map(), s = new Set()
    for (let i = k; i > 0; i--) { m.set(i, i * 2); s.add(i) }
    m.delete(2); s.delete(2)
    if (k) { m.set(2, 99); s.add(2) }
    return JSON.stringify([[...m.keys()], [...m.values()], [...s], [...new Map(m)], [...new Set(s)]])
  }`, [0, 5, 5, 0, 1])
})

test('property order: reinsertion and later writes keep slot values and invalidate cached keys', () => {
  check(`export function f(k) {
    const o = { a: 1, b: 2, c: 3 }
    o['extra' + k] = 4
    const before = snapshot(o)
    delete o[k]
    const absent = snapshot(o)
    o.a = undefined
    const restored = snapshot(o)
    o.a = 9
    const updated = snapshot(o)
    delete o[k]
    o.a = 10
    return before + '|' + absent + '|' + restored + '|' + updated + '|' + snapshot(o)
  }`, ['a', 'a', 'c'])
})

test('property order: a loop lists each object by its own keys, not by those of the object before', () => {
  // ECMA-262 14.7.5.10 EnumerateObjectProperties, 20.1.2.10 Object.getOwnPropertyNames: the keys of the object asked
  const walk = `
    const keys = (list) => { let s = ''; for (const o of list) { for (const k in o) s += k + '=' + o[k] + ','; s += '/' } return s }
    const names = (list) => { let s = ''; for (const o of list) s += Object.getOwnPropertyNames(o).join() + '/'; return s }
  `
  check(`export function f(k) {
    const list = []
    for (let i = 0; i < 4; i++) { const o = { a: i, b: 'b' + i }; if (i % 3 === k) o.extra = 5; list.push(o) }
    let s = ''
    for (const o of list) { for (const key in o) s += key + '=' + o[key] + ','; s += '/' }
    return s
  }`, [0, 1, 2])
  check(walk + `export function f(k) {
    const list = [{ a: 1, b: 2 }, { a: 3, b: 4 }, { a: 5, b: 6 }, { a: 7, b: 8 }]
    list[k].extra = 5; list[k].more = 6
    delete list[k + 1].b
    delete list[k + 2].a
    return keys(list) + names(list)
  }`, [0, 1])
  // the keys written after the module ran are held apart from the object's own
  check(walk + `
    const list = [{ a: 1, b: 2 }, { a: 3, b: 4 }, { a: 5, b: 6 }]
    export function f(k) {
      list[k].late = 7
      delete list[2].a
      return keys(list) + names(list)
    }
  `, [0, 0, 1])
})

test('collection order: nested empty and populated collections retain outer bounds', () => {
  check(`export function f(k) {
    const outer = new Map(), inner = new Map()
    if (k) { inner.set(2, 'two'); inner.set(1, 'one') }
    outer.set('first', inner); outer.set('empty', new Map()); outer.set('last', inner)
    const copy = structuredClone(outer), out = []
    for (const [key, value] of copy) out.push([key, [...value]])
    return JSON.stringify(out)
  }`, [0, 2, 2, 0])
})

test('collection order: insertion-only traversal uses one slot-offset buffer', () => {
  const wat = compile('export const f = n => { const m = new Map(); for(let i=0;i<n;i++)m.set(i,i); return [...m.keys()].length }', { optimize: 0, wat: true })
  const body = funcWat(wat, '__coll_order')
  ok(body.length > 0, 'ordering helper is present')
  is((body.match(/call \$__alloc\b/g) || []).length, 2, 'empty return and one 4N-byte offset buffer; no rank allocation')
  ok(!body.includes('$__str_index_key'), 'Map ordering does not parse property indices')
})

// A table places its entries by hash, so the order helpers gather slots in no
// order and sort them by insertion rank: an insertion sort up to 64 entries
// (core.js ORDER_SORT_MIN), a radix sort past it. Sizes on both sides of the
// bound and well past it, keys placed out of order, some deleted and put back:
// Map and Set iteration, an object's keys (indices ascending before the string
// keys, each in insertion order) through every enumeration and copy.
test('collection order: past the insertion sort\'s bound, Map, Set and object keys keep insertion order', () => {
  check(`export function f(n) {
    const m = new Map(), s = new Set(), o = {}
    for (let i = 0; i < n; i++) {
      const j = (i * 7919) % n
      m.set(j, i); s.add('s' + j)
      o[j % 3 ? 'k' + j : j] = i
    }
    for (let j = 0; j < n; j += 5) { m.delete(j); s.delete('s' + j); delete o[j % 3 ? 'k' + j : j] }
    for (let j = 0; j < n; j += 10) { m.set(j, -j); s.add('s' + j); o[j % 3 ? 'k' + j : j] = -j }
    return JSON.stringify([[...m.keys()], [...m.values()], [...s], [...new Map(m).keys()], [...new Set(s)],
      Object.keys({ ...o }), Object.keys(Object.assign({}, o)), Object.getOwnPropertyNames(o)]) + snapshot(o)
  }`, [63, 64, 65, 66, 300, 2000])
})

// The order of a large collection is linear in its entries: 300,000 entries
// placed by hash, built and enumerated in order well within a bound (the radix
// sort takes milliseconds; an insertion sort takes some 2·10^10 moves, tens of
// seconds). A bound of seconds holds on a loaded machine and fails a quadratic order.
test('collection order: a large Map, Set and object enumerate in linear work', () => {
  const { exports: e } = jz(`
    export const map = (n) => { const m = new Map(); for (let i = 0; i < n; i++) m.set((i * 7919) % n, i); let c = 0, prev = -1; for (const [k, v] of m) { if (v !== prev + 1) return -1; prev = v; c++ } return c }
    export const set = (n) => { const s = new Set(); for (let i = 0; i < n; i++) s.add('s' + ((i * 7919) % n)); let c = 0, prev = ''; for (const v of s) { if (c && v === prev) return -1; prev = v; c++ } return c }
    export const obj = (n) => { const o = {}; for (let i = 0; i < n; i++) o['k' + ((i * 7919) % n)] = i; let c = 0, prev = -1; for (const k in o) { if (o[k] !== prev + 1) return -1; prev = o[k]; c++ } return c }`)
  const N = 300000
  for (const f of ['map', 'set', 'obj']) {
    const t = performance.now(), got = e[f](N), ms = performance.now() - t
    is(got, N, `${f}: every entry, in insertion order`)
    ok(ms < 5000, `${f}: ${N} entries built and enumerated in ${ms.toFixed(0)} ms, under 5 s`)
  }
})
