// A class whose instances are used for different things has a copy for each use (src/compile/plan/maker-copies.js).
// The grid of containers, by what they hold and by how two of them meet, is test/maker-copies-population.js.
import test from 'tst'
import { is, ok } from 'tst/assert.js'
import { belowOpt, levels, onKernel, onWasi } from './_matrix.js'
import { funcWat, jz, oracle, wat } from './util.js'

const LEVELS = levels(0, 2, 3, 'speed', 'size')
const agrees = (src) => { const want = oracle(src).f(); for (const optimize of LEVELS) is(jz(src, { optimize }).exports.f(), want, `at ${optimize}`) }
// The copies the module's functions name: `Table` made for a second use is `Tablem1`.
const plain = (src) => wat(src, { optimize: 2 }).replace(/[\uE000-\uF8FF]/g, '')   // (a name's own marks are no part of what a test asks)
const copiesOf = (text, name) => new Set([...text.matchAll(/\(func \$([^\s()]+)/g)].map(m => m[1].match(new RegExp(`^${name}m\\d+`))?.[0]).filter(Boolean)).size

const TABLE = `class Entry { constructor(key, value, next) { this.key = key; this.value = value; this.next = next } }
  class Table { constructor() { this.head = null; this.n = 0 }
    find(key) { let e = this.head; while (e !== null) { if (e.key === key) return e; e = e.next } return null }
    put(key, value) { const e = this.find(key); if (e !== null) e.value = value; else { this.head = new Entry(key, value, this.head); this.n += 1 } }
    get(key) { const e = this.find(key); return e === null ? null : e.value } }`
const LIST = `class List { constructor() { this.store = null; this.n = 0 }
    add(x) { if (this.store === null) this.store = new Array(4); else if (this.n >= this.store.length) { this.store = this.store.slice(); this.store.length *= 2 } this.store[this.n] = x; this.n += 1 }
    at(i) { return this.store === null || i >= this.n ? null : this.store[i] }
    each(fn) { for (let i = 0; i < this.n; i++) fn(this.store[i]) } }`

test('maker copies: a table keyed by Numbers compares Numbers alone beside one keyed by texts', () => {
  const src = (b) => `${TABLE}
    const ids = new Table(), names = new Table()
    export const fill = (n) => { for (let i = 0; i < n; i++) { ids.put(i, 'v' + i); names.put(${b}, i * 2) } ids.put(3, 'three'); names.put(${b.replace('i', '3')}, 0.5) }
    export const read = (n) => { let s = 0; for (let i = 0; i < n; i++) { const v = ids.get(i), w = names.get(${b}); if (v !== null) s += v.length; if (w !== null) s += w } return s + ids.n + names.n }`
  const called = (text) => `${text}\nexport const f = () => { fill(20); return read(24) }`
  agrees(called(src(`'k' + i`))); agrees(called(src('i')))
  if (onKernel() || belowOpt(2)) return
  const text = plain(src(`'k' + i`)), gets = ['Tableget', 'Tablem1get'].map(name => funcWat(text, name).includes('call $__str_eq'))
  is(gets.sort().join(), 'false,true', 'one of the two compares texts')
  is(copiesOf(text, 'Table'), 1, 'one copy for the two')
})

test('maker copies: uses alike share the class, whatever hides that they are', () => {
  // two lists of Numbers; the lists of a list; blocks that hold lists of blocks (what each is handed is read of another)
  const alike = `${LIST}\nexport const f = () => { const a = new List(), b = new List(); for (let i = 0; i < 9; i++) { a.add(i); b.add(i / 2) } let s = 0; for (let i = 0; i < 9; i++) s += a.at(i) * b.at(i); return s }`
  const blocks = `${LIST}
    class Block { constructor(id) { this.id = id; this.outs = new List(); this.ins = new List() } }
    class Graph { constructor() { this.blocks = new List(); this.names = new List() }
      make(name) { const b = new Block(this.blocks.n); this.blocks.add(b); this.names.add(name); return b }
      join(a, b) { this.blocks.at(a).outs.add(this.blocks.at(b)); this.blocks.at(b).ins.add(this.blocks.at(a)) } }
    export const f = () => { const g = new Graph(); for (let i = 0; i < 7; i++) g.make('b' + i); for (let i = 0; i < 6; i++) { g.join(i, i + 1); g.join(i, 0) }
      let s = ''; const seen = new List(); const walk = (b) => { seen.add(b.id); s += g.names.at(b.id); b.outs.each((o) => { let was = false; seen.each((x) => { if (x === o.id) was = true }); if (!was) walk(o) }) }
      walk(g.blocks.at(0)); let n = 0; g.blocks.each((b) => { n += b.ins.n }); return s + n }`
  agrees(alike); agrees(blocks)
  if (onKernel() || belowOpt(2)) return
  is(copiesOf(plain(alike), 'List'), 0, 'two lists of Numbers')
  ok(copiesOf(plain(blocks), 'List') <= 2, 'lists of blocks, of texts and of Numbers')
})

test('maker copies: a list whose array is stored into past its class has a copy of its own', () => {
  // blocks by number, stored straight into the array of a list; Numbers in another, by the list's own `add`
  const src = (store) => `${LIST}
    class Block { constructor(id) { this.id = id; this.seen = new List() } key() { return this.id * 3 } }
    const blocks = new List()
    export const make = (n) => { for (let i = 0; i < n; i++) { while (blocks.n <= i) blocks.add(null); ${store} } }
    export const read = (n) => { let s = 0; for (let i = 0; i < n; i++) { const b = blocks.at(i); b.seen.add(i); b.seen.add(i / 2); s += b.key() + b.seen.at(1) } return s }
    export const f = () => { make(9); return read(9) }`
  agrees(src('blocks.store[i] = new Block(i)')); agrees(src('blocks.store[i] = null; blocks.store.push(new Block(-1)); blocks.store[i] = new Block(i + 1)'))
  if (onKernel() || belowOpt(2)) return
  // the Numbers a list is given by `add` are Numbers where they are read: their sum asks no text
  ok(!/__add_slow|__str_concat/.test(funcWat(plain(src('blocks.store[i] = new Block(i)')), 'read')), 'a Number read of the other is a Number')
})

test('maker copies: a copy is its class to whoever asks', () => {
  agrees(`${LIST.replace('each(fn)', 'twin() { const l = new List(); this.each((x) => l.add(x)); return l }\n    static of(x) { const l = new List(); l.add(x); return l }\n    each(fn)')}
    class Named extends List { constructor(name) { super(); this.name = name } add(x) { super.add(x + this.name) } }
    export const f = () => { const a = new List(), b = new List(), c = new Named('!'), d = List.of(3), e = List.of('t')
      a.add(1); b.add('x'); c.add('y')
      const A = a.constructor, B = b.constructor, all = [a, b, c, d, e, a.twin(), b.twin(), new A(), new B()]
      all[7].add('late'); all[8].add(5)
      return all.map((l) => [l instanceof List, l instanceof Named, l.constructor === List, typeof l.at(0), l.n, Object.keys(l).join('+')].join()).join(' ') }`)
  // each instance reads the member another use alone was seen to run
  agrees(`${LIST}\nconst pick = (l, i) => l[i]
    export const f = () => { const a = new List(), b = new List(); a.add(1); a.add(2); b.add('x'); let s = ''
      const l = pick([a, b], 1); l.each((x) => { s += x }); pick([b, a], 1).each((x) => { s += x + 1 }); return s + pick([a, b], 0).at(1) + l.at(0) }`)
})

test('maker copies: a class the host holds is one class to it', () => {
  if (onWasi()) return
  const src = `export ${LIST}\nexport const numbers = () => { const l = new List(); l.add(1.5); return l }; export const texts = () => { const l = new List(); l.add('t'); return l }`
  for (const optimize of LEVELS) {
    const { List, numbers, texts } = jz(src, { optimize }).exports, a = numbers(), b = texts()
    is([a instanceof List, b instanceof List, a.at(0), b.at(0), a.constructor === b.constructor].join(), 'true,true,1.5,t,true', `at ${optimize}`)
  }
})
