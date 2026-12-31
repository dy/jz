// A field's declared `undefined` is a value its slot never holds when the
// constructor assigns the field before anything can read the instance
// (summary definiteStores). The proof ends where the instance is read: a
// method the constructor calls sees the fields after it still undefined, its
// own and a derived class's. Statements that do not name the instance (the
// values a constructor computes first) run between the stores.
import test from 'tst'
import { ok } from 'tst/assert.js'
import { ctx } from '../src/ctx.js'
import { core, K, tagOf } from '../src/summary/kind.js'
import { belowOpt, levels, onKernel } from './_matrix.js'
import { compileInProcess, funcWat, oracle, wat, jz } from './util.js'

const agrees = (src, args, label) => {
  const host = oracle(src)
  for (const optimize of levels(0, 2, 3, 'size')) {
    const mod = jz(src, { optimize }).exports
    for (const name of Object.keys(host)) for (const a of args) {
      const want = host[name](...a), got = mod[name](...a)
      ok(Object.is(want, got), `${label}: ${name}(${a}) at ${optimize}: ${String(got)} for ${String(want)}`)
    }
  }
}

test('definite init: a method the constructor calls reads a later field as undefined', () => {
  agrees(`class P { constructor() { this.a = 1; this.note(); this.b = 2 } note() { this.was = this.b * 2; this.kind = typeof this.b } }
export let product = (n) => { const o = new P(); return o.was }
export let kind = (n) => { const o = new P(); return o.kind }
export let later = (n) => { const o = new P(); return o.b * n }`, [[5]], 'own field')
})

test('definite init: a base constructor reads a derived field before its initializer', () => {
  agrees(`class A { constructor() { this.a = 1; this.peek() } peek() { this.total = this.y + 1; this.seen = this.y } }
class B extends A { y = 5; constructor() { super() } }
export let total = (n) => { const b = new B(); return b.total }
export let seen = (n) => { const b = new B(); return b.seen === undefined ? 100 + n : b.seen + n }
export let own = (n) => { const b = new B(); return b.y + n }`, [[5]], 'derived field')
})

test('definite init: a field stored on one path only is undefined on the other', () => {
  // The instance literal is the class's schema (its brand salts the id): its
  // `undefined` inits are writes the int census sees, so `b` is no integer
  // slot and `o.b * 2` converts the absent value instead of multiplying its
  // bits (the payload of the undefined NaN would ride out as `undefined`).
  agrees(`class P { constructor(x) { this.a = 1; if (x > 0) this.b = 2 } }
export let product = (n) => { const o = new P(n); return o.b * 2 }
export let plain = (n) => { const o = new P(n); return o.b }`, [[5], [-5]], 'one path')
})

test('definite init: a return before the stores leaves the fields undefined', () => {
  agrees(`class Q { constructor(x) { this.a = 1; if (x < 0) return; this.b = x * 2 } }
export let f = (n) => { const o = new Q(n); return o.b === undefined ? -1 : o.b + o.a }`, [[5], [-5]], 'early return')
})

const counter = `class Acc {
  #n = 0
  #len
  #tag
  constructor(len, tag) { const limit = len * 2; let t = tag; if (typeof t === 'number') t = 'n' + t; this.#len = limit; this.#tag = t }
  step(c) { this.#n += c; return this.#n }
  span() { return this.#len + this.#n }
  left() { return this.#len - this.#n }
  label() { return this.#tag + this.#n }
}
export let f = (n) => { const a = new Acc(n * 1, 'x'); let h = 0; for (let i = 0; i < n; i++) { a.step(i & 3); h += a.span() * 2 + a.left() } return h }
export let g = (n) => { const a = new Acc(n * 1, 7); a.step(n * 1); return a.label() }`

test('definite init: statements that compute values run between the stores', () => {
  agrees(counter, [[5], [12]], 'counter')
})

test('definite init: a field stored after such statements keeps its kind', () => {
  if (belowOpt(2)) return
  // `#len` is stored a number after the constructor computed it: a number
  // where `span` adds to it, in its own function or inlined into the loop of `f`.
  const text = wat(counter, { optimize: 2 })
  const starts = [...text.matchAll(/\(func\s+(\$[^\s)]+)/g)]
  let seen = 0
  for (let i = 0; i < starts.length; i++) {
    const name = starts[i][1]
    if (!/span$|^\$f(\$exp)?$/.test(name)) continue
    seen++
    const body = text.slice(starts[i].index, i + 1 < starts.length ? starts[i + 1].index : text.length)
    ok(!/call \$__is_str_key/.test(body), `no string test in ${name}`)
    ok(!/call \$__add_slow/.test(body), `no generic sum in ${name}`)
  }
  ok(seen > 0, 'the functions are there')
})

test('definite init: beside a class over a base the run chooses, a field starts undefined where that class has a member of its name', () => {
  // `Failed` may stand over any class of the program, its members put on the instance ahead of the fields (ECMA-262 10.2.2):
  // the store of the declared field gives `note` its undefined back, and `last` and `#step` have none to give.
  const src = `const Chosen = globalThis.DOMException
class Failed extends (Chosen || Error) { constructor(m) { super(m); this.at = 1 } note() { return this.at } }
class Acc { #step; last; note; constructor(step) { this.#step = step; this.last = step * 2; this.note = step * 3 } tick(i) { return this.last * i + this.note + this.#step } }
export let f = (n) => { let h = 0; for (let i = 0; i < 3; i++) h += new Acc(n + i).tick(i); return h }
export let g = (n) => { try { if (n > 2) throw new Failed('a' + n) } catch (e) { return e.message + e.note() } return n }`
  agrees(src, [[5], [1]], 'beside')
  if (onKernel()) return
  compileInProcess(src, { optimize: 0 })
  const sid = ctx.schema.list.findLastIndex((keys) => keys.includes('last')), kindOf = (key) => ctx.summary.fieldKind(sid, key)
  for (const key of ctx.schema.list[sid]) if (/last|step/.test(key)) ok(tagOf(kindOf(key)) === K.NUMBER && core(kindOf(key)) === kindOf(key), `${key} is a Number`)
  ok(core(kindOf('note')) !== kindOf('note'), 'note may be undefined')
})
