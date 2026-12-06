// A `new` is a construction site by its own call (summary/index.js `factoryContextFor`): the
// class's factory is read at each call of it in the solve, as the inliner reads it in the text,
// so the objects of two `new` are two sites wherever the calls stand: bound to a name, an element
// of an array, an argument of a call. Each program answers as Node does; the module's bytes say
// whether each object's fields are read as its own.
import test from 'tst'
import { is, ok } from 'tst/assert.js'
import { onKernel } from './_matrix.js'
import { oracle, jz, compile } from './util.js'
import { ctx } from '../src/ctx.js'

const same = (src, calls = [[0], [1], [3], [10]], name = 'run') => {
  const want = oracle(src)[name]
  for (const optimize of [undefined, 'speed', 'size']) {
    const got = jz(src, optimize === undefined ? {} : { optimize }).exports[name]
    for (const a of calls) is(got(...a), want(...a), `${JSON.stringify(optimize) ?? 'the leg'}: ${name}(${a.join(', ')})`)
  }
}
const bytes = (src) => compile(src, { optimize: true }).length
// how many closures the summary names for each call through a member `prop` in a function
const calleesOf = (src, fn, prop) => {
  compile(src, { optimize: true })
  const f = ctx.funcs.list.find(f => f.name === fn), view = ctx.summary.at(f.name), out = [], seen = new Set()
  const walk = (n) => {
    if (!Array.isArray(n) || seen.has(n)) return
    seen.add(n)
    if (n[0] === '()' && Array.isArray(n[1]) && n[1][0] === '.' && n[1][2] === prop) { const c = view.calleeOf(n); out.push(typeof c === 'number' ? [...ctx.summary.closureMembers(c)].length : c === null ? 0 : 1) }
    n.forEach(walk)
  }
  walk(f.body)
  return out
}

// Three records of three layouts and a closure a task that reads its own record's fields
// (test/receiver-args.js): with one site for the three tasks each closure meets every record.
const RECORDS = `class A { constructor() { this.count = 3; this.step = 2 } }
class B { constructor() { this.step = 5; this.pad = 0; this.count = 1 } }
class C { constructor() { this.a = 0; this.step = 7; this.count = 100; this.b = 0 } }
class Task { constructor(fn, record, v) { this.fn = fn; this.record = record; this.v = v } }
`
const TASKS = [
  'new Task((k, r) => { r.count += r.step; return r.count + k }, new A(), 1)',
  'new Task((k, r) => { r.count = (r.count + r.step) % 9; return r.count * k }, new B(), 2)',
  'new Task((k, r) => { r.step++; r.count -= r.step; return r.count - k }, new C(), 3)']
const SPELLINGS = {
  'bound to names': `const make = () => { const t0 = ${TASKS[0]}; const t1 = ${TASKS[1]}; const t2 = ${TASKS[2]}; return [t0, t1, t2] }`,
  'elements of an array': `const make = () => [${TASKS.join(', ')}]`,
  'arguments of a call': `const make = () => { const ts = []; ts.push(${TASKS[0]}); ts.push(${TASKS[1]}); ts.push(${TASKS[2]}); return ts }`,
  'results of a helper': `const mk = (fn, record, v) => new Task(fn, record, v)\nconst make = () => [${TASKS.map(t => t.replace('new Task(', 'mk(')).join(', ')}]`,
}
const LOOP = (call) => `\nexport let run = (n) => { const ts = make(); let s = 0; for (let i = 0; i < n; i++) { const t = ts[i % 3]; s += ${call} } return s }`

test('construction sites: three tasks are three sites however their `new` is written', () => {
  for (const [how, make] of Object.entries(SPELLINGS)) {
    const src = RECORDS + make + LOOP('t.fn(t.v, t.record)')
    same(src)
    if (onKernel() || how === 'results of a helper') continue
    // each closure reads its own record at its places: smaller than with the record read another way
    const other = RECORDS + make + LOOP('t.fn(t.v, (0, t.record))')
    ok(bytes(src) < bytes(other), `${how}: each closure's record is its own task's (${bytes(src)} bytes, ${bytes(other)} read another way)`)
  }
})

test('construction sites: each object holds what its own `new` gave it', () => {
  // a number in one and a string in the other, read by index and through the set
  same(`class Box { constructor(v, w = 7) { this.v = v; this.w = w } }
export let run = (n) => {
  const xs = [new Box(n), new Box('s' + n, 'w')]
  let out = xs[0].v + 1 + xs[0].w
  for (let i = 0; i < 2; i++) out += String(xs[i].v).length + String(xs[i].w).length
  return out + (typeof xs[1].v === 'string' ? 100 : 0) + (typeof xs[0].w === 'number' ? 1000 : 0)
}`)
  // (an element read by its index is its own `new`'s object: of three tasks each one's call
  // through its field is of the one closure that task was made with)
  const exact = RECORDS + SPELLINGS['elements of an array'] + `
export let run = (n) => { const xs = make(); return xs[0].fn(n, xs[0].record) + xs[1].fn(n, xs[1].record) + xs[2].fn(n, xs[2].record) }`
  same(exact)
  if (!onKernel()) is(calleesOf(exact, 'run', 'fn'), [1, 1, 1], 'each call is of one closure')
  // a field one `new` leaves unset is undefined there, a number in the other
  same(`class Box { constructor(v) { if (v !== undefined) this.v = v; this.n = 1 } }
export let run = (n) => {
  const xs = [new Box(), new Box(n)]
  return (xs[0].v === undefined ? 1 : 0) + (xs[1].v === undefined ? 10 : 0) + xs[1].v + (xs[n & 1].v === undefined ? 100 : 0)
}`)
})

test('construction sites: a constructor that calls a member, a base\'s, and one that hands itself on', () => {
  same(`class Base { constructor(v) { this.v = v; this.init() }
  init() { this.seen = typeof this.v === 'number' ? this.v * 2 : -1 } }
class Sub extends Base { constructor(v, w) { super(v); this.w = w } }
export let run = (n) => {
  const xs = [new Sub(n, 's'), new Sub('t', n), new Base(n + 1)]
  let out = 0
  for (let i = 0; i < 3; i++) out += xs[i].seen
  return out + (typeof xs[0].w === 'string' ? 100 : 0) + (typeof xs[1].w === 'number' ? 1000 : 0)
}`)
  same(`class Node { constructor(reg, v) { this.v = v; reg.push(this) } }
export let run = (n) => {
  const reg = []
  const a = new Node(reg, n), b = new Node(reg, 's')
  let out = 0
  for (const x of reg) out += typeof x.v === 'number' ? x.v : 50
  return out + reg.length + (a === reg[0] ? 100 : 0) + (b === reg[1] ? 1000 : 0)
}`)
})

test('construction sites: a `new` in a loop, one inside its own constructor, and a class handed about', () => {
  same(`class Cell { constructor(v) { this.v = v; this.next = null } }
export let run = (n) => {
  let head = null
  for (let i = 0; i < n; i++) { const c = new Cell(i & 1 ? i : 's'); c.next = head; head = c }
  let out = 0
  for (let c = head; c !== null; c = c.next) out += typeof c.v === 'number' ? c.v : 3
  return out
}`)
  same(`class Tree { constructor(d) { this.d = d; this.kid = d > 0 ? new Tree(d - 1) : null } }
export let run = (n) => {
  const t = new Tree(n & 3), u = new Tree(1)
  let out = 0
  for (let x = t; x !== null; x = x.kid) out += x.d + 1
  return out + u.kid.d
}`)
  same(`class Box { constructor(v) { this.v = v } }
const build = (K, v) => new K(v)
export let run = (n) => {
  const a = build(Box, n), b = build(Box, 's')
  return (typeof a.v === 'number' ? a.v : -1) + (typeof b.v === 'string' ? 100 : 0)
}`)
  // the class called by `new` here and as a value there, by a maker in a table and through a name
  same(`class Box { constructor(v) { this.v = v } }
const build = (K, v) => new K(v)
const makers = [(v) => new Box(v), (v) => new Box(v + 1)]
const each = (f, v) => f(v)
export let run = (n) => {
  const a = new Box(n), b = build(Box, 's'), c = [new Box(1), new Box(2)]
  const K = n > 0 ? Box : Box
  const d = new K('t'), e = each(makers[n & 1], 'u')
  return (typeof a.v === 'number' ? 1 : 0) + (typeof b.v === 'string' ? 10 : 0) + (typeof c[n & 1].v === 'number' ? 100 : 0) +
    (typeof d.v === 'string' ? 1000 : 0) + (typeof e.v === 'string' ? 10000 : 0)
}`)
})
