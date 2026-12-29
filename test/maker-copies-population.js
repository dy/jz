// A class whose instances are used for different things has a copy for each use (src/compile/plan/maker-copies.js).
// The grid: containers by what they hold, and by how two of them meet, each program's answer Node's at every level.
// What a copy may break is told where the program can see it: the class asked of an instance, a member that only one of
// two uses runs, an instance of one use read where the other's is, an instance a method makes of its own class.
import test from 'tst'
import { is } from 'tst/assert.js'
import { levels } from './_matrix.js'
import { jz, oracle } from './util.js'
import { sample, sampled } from './_population.js'

const LEVELS = levels(0, 2, 3, 'speed', 'size')

// Each container: a way to put a value in, to read the values out, and members only some uses run.
const CONTAINERS = {
  list: `class C { constructor() { this.store = null; this.n = 0 }
    put(x) { if (this.store === null) this.store = new Array(2); else if (this.n >= this.store.length) { this.store = this.store.slice(); this.store.length *= 2 } this.store[this.n] = x; this.n += 1 }
    get(i) { return this.store === null || i >= this.n ? null : this.store[i] }
    each(fn) { for (let i = 0; i < this.n; i++) fn(this.store[i]) }
    size() { return this.n }
    twin() { const c = new C(); this.each((x) => c.put(x)); return c }
    has(x) { for (let i = 0; i < this.n; i++) if (this.store[i] === x) return true; return false } }`,
  chain: `class Link { constructor(value, next) { this.value = value; this.next = next } }
    class C { constructor() { this.head = null; this.n = 0 }
    put(x) { this.head = new Link(x, this.head); this.n += 1 }
    get(i) { let l = this.head; for (let k = this.n - 1; l !== null && k > i; k--) l = l.next; return l === null ? null : l.value }
    each(fn) { for (let i = 0; i < this.n; i++) fn(this.get(i)) }
    size() { return this.n }
    twin() { const c = new C(); this.each((x) => c.put(x)); return c }
    has(x) { for (let l = this.head; l !== null; l = l.next) if (l.value === x) return true; return false } }`,
  // (its places are in a member of a class that is copied itself)
  nested: `class Cell { constructor() { this.items = [] } add(x) { this.items.push(x) } at(i) { return this.items[i] } count() { return this.items.length } }
    class C { constructor() { this.cells = new Cell() }
    put(x) { this.cells.add(x) }
    get(i) { return i < this.cells.count() ? this.cells.at(i) : null }
    each(fn) { for (let i = 0; i < this.cells.count(); i++) fn(this.cells.at(i)) }
    size() { return this.cells.count() }
    twin() { const c = new C(); this.each((x) => c.put(x)); return c }
    has(x) { let found = false; this.each((y) => { if (x === y) found = true }); return found } }`,
  derived: `class Base { constructor(tag) { this.tag = tag; this.n = 0 } size() { return this.n } get(i) { const r = this.find(i); return r === undefined ? null : r } }
    class C extends Base { constructor() { super('c'); this.a = undefined; this.b = undefined; this.c = undefined }
    put(x) { if (this.n === 0) this.a = x; else if (this.n === 1) this.b = x; else this.c = x; this.n += 1 }
    find(i) { return i === 0 ? this.a : i === 1 ? this.b : i === 2 ? this.c : undefined }
    each(fn) { for (let i = 0; i < this.n; i++) fn(this.find(i)) }
    twin() { const c = new C(); this.each((x) => c.put(x)); return c }
    has(x) { return this.a === x || this.b === x || this.c === x } }`,
}
// Each use: three values and how one is read.
const USES = {
  number: ['1.5', '2', '-0', 'x + 1'],
  text: [`'a'`, `'longer than six'`, `''`, `x + '!' + x.length`],
  object: ['{ v: 1 }', '{ v: 2 }', '{ v: 3 }', 'x.v * 10'],
  other: [`{ w: 'p', v: 'q' }`, `{ w: 'r', v: 's' }`, `{ w: '', v: 't' }`, 'x.v + x.w'],
  truth: ['true', 'false', 'true', 'x ? 1 : 2'],
  list: ['[1, 2]', '[]', '[3]', 'x.length + x.join()'],
  typed: ['new Float64Array([1, 2])', 'new Float64Array(1)', 'new Float64Array([5])', 'x.length + x[0]'],
  mixed: ['1', `'one'`, 'null', 'typeof x + x'],
}
const read = (use) => USES[use][3], fill = (c, use) => USES[use].slice(0, 3).map(v => `${c}.put(${v})`).join('; ')
const all = (c, use) => `(() => { const out = []; ${c}.each((x) => out.push(${read(use)})); return out.join('|') + ${c}.size() })()`

// Each way two containers of uses A and B meet: what the program answers.
const MEETINGS = {
  apart: (a, b) => `const p = new C(), q = new C(); ${fill('p', a)}; ${fill('q', b)}; return ${all('p', a)} + ' ' + ${all('q', b)}`,
  // a member one use alone runs, and an instance a member makes of its own class
  members: (a, b) => `const p = new C(), q = new C(); ${fill('p', a)}; ${fill('q', b)}
    const t = p.twin(), v = q.get(1); return ${all('t', a)} + ' ' + q.has(v) + p.has(p.get(0)) + (t instanceof C) + t.size()`,
  // one instance in the place of the other: a binding, an element, a property
  chosen: (a, b) => `const p = new C(), q = new C(); ${fill('p', a)}; ${fill('q', b)}
    let r = p, s = ''; for (let i = 0; i < 3; i++) { s += r.size() + ',' + r.has(p.get(0)); r = i & 1 ? p : q } return s + (r === q) + ${all('p', a)}`,
  both: (a, b) => `const p = new C(), q = new C(), l = [p, q]; ${fill('p', a)}; ${fill('q', b)}
    let s = ''; for (const c of l) s += c.size() + typeof c.get(0) + c.has(q.get(1)); l.reverse(); return s + (l[0] === q) + l.map(c => c.get(2) === null).join()`,
  held: (a, b) => `const p = { c: new C() }, q = { c: new C() }; ${fill('p.c', a)}; ${fill('q.c', b)}
    const was = p.c; p.c = q.c; q.c = was; return ${all('was', a)} + ' ' + p.c.size() + (p.c instanceof C) + typeof p.c.get(1) + q.c.has(was.get(1))`,
  // a container of containers, its own use the class of what it holds
  inside: (a, b) => `const p = new C(), q = new C(), o = new C(); ${fill('p', a)}; ${fill('q', b)}; o.put(p); o.put(q)
    let s = ''; o.each((c) => { s += c.size() + (c instanceof C) + typeof c.get(0) }); return s + o.has(q) + o.get(0).size() + (o.get(5) === null) + ${all('q', b)}`,
  // what the class answers of itself
  asked: (a, b) => `const p = new C(), q = new C(); ${fill('p', a)}; ${fill('q', b)}
    return (p instanceof C) + ',' + (q instanceof C) + (p.constructor === q.constructor) + (p.constructor === C) + Object.keys(p).join() + Object.keys(q).join() + ('n' in q) + (p === q)`,
  // through a value of any kind
  unknown: (a, b) => `const p = new C(), q = new C(); ${fill('p', a)}; ${fill('q', b)}
    const box = [1, 'x', p, q, null]; let s = ''; for (const v of box) s += v instanceof C ? v.size() + typeof v.get(1) + v.has(q.get(0)) : v; return s`,
  // made by one function for both, and by the class handed as a value
  made: (a, b) => `const make = (F) => new F(), p = make(C), q = make(C), r = new C(); ${fill('p', a)}; ${fill('q', b)}; ${fill('r', b)}
    return p.size() + typeof p.get(0) + typeof q.get(0) + q.has(q.get(1)) + ${all('r', b)}`,
}

const programs = []
for (const [name, source] of Object.entries(CONTAINERS)) for (const [how, body] of Object.entries(MEETINGS))
  for (const [a, b] of [['number', 'text'], ['object', 'other'], ['text', 'text'], ['truth', 'list'], ['typed', 'number'], ['mixed', 'object']])
    programs.push({ at: programs.length, name: `${name} ${how} ${a} ${b}`, src: `${source}\nexport let f = () => { ${body(a, b)} }` })

test(sampled(`maker copies population: ${programs.length} programs of two containers by what they hold and how they meet, against Node`), () => {
  const shown = []
  let checks = 0
  for (const { name, src, at } of sample(programs, 'maker copies')) {
    const optimize = LEVELS[at % LEVELS.length], want = oracle(src).f()
    checks++
    let got
    try { got = jz(src, { optimize }).exports.f() } catch (e) { got = `throws ${e.message}` }
    if (!Object.is(got, want)) shown.push(`${name} at ${optimize}: ${got} for ${want}`)
  }
  is(shown.length ? `${shown.length} of ${checks} differ: ${shown.slice(0, 8).join('; ')}` : 'none differs', 'none differs')
})
