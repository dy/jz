// A population of member accesses, each program answering what Node answers at every level
// (.work/architecture.md, phase 13: "a member access of every form (call, read, store, optional,
// literal key) on a receiver of every knowledge (one class, two, any, missing) over a member of
// every kind (method, getter, setter, field, own property over a method)").
//
// The member is `m`, of two classes that differ in it. Its kinds: a method, one inherited, one
// overridden; a getter, a setter, the pair; a field the class declares and one its constructor
// assigns; an own property over a method, a closure the constructor gives the instance; an accessor
// the constructor stores through, the class's own and a derived class's; a setter that grows an
// array the instance holds.
//
// The receiver, by what the compiler can know of it: an instance of one class; of one of two, by
// the argument; an element of an array of instances of both and of plain objects with the member
// and without; an instance or null; a parameter of a function two classes' instances are handed
// to, and one an instance or null is handed to; a field another object holds, given another
// class's instance on the way.
//
// The access: a call, a read, a store and the read after it, a compound store, the optional forms
// of each, a literal key, a key a name holds, `in`, `typeof`, a pattern.
//
// A method read off its receiver and called apart from it is left out (README, "Class methods
// stay bound").
import test from 'tst'
import { population, sampled } from './_population.js'

const CONFIGS = [0, 1, 2, 3, 'size', 'speed']

// [name, class Ka's members, class Kb's, what stands before the classes, what Ka's constructor does, Kb's,
//  what the export reads of the receiver after the access (of `r` and the argument `n`)]
const KINDS = [
  ['a method', 'm(d) { return this.v * 2 + (d === undefined ? 0 : d) }', 'm(d) { return this.v + 100 + (d === undefined ? 0 : d) }'],
  ['an inherited method', '', 'm(d) { return this.v + 100 }', 'class Kbase { constructor(v) { this.v = v } m(d) { return this.v * 5 + (d === undefined ? 0 : d) } }'],
  ['a getter', 'get m() { return this.v + 1 }', 'get m() { return this.v + 200 }'],
  ['a setter', 'set m(x) { this.v = x * 3 }', 'set m(x) { this.v = x + 7 }'],
  ['a getter and a setter', 'get m() { return this.v + 1 } set m(x) { this.v = x * 3 }', 'get m() { return this.v + 200 } set m(x) { this.v = x + 7 }'],
  ['a declared field', 'm = 5', "m = 'five'"],
  ['a field the constructor assigns', '', '', null, 'this.m = v + 10', "this.m = 's' + v"],
  ['an own property over a method', 'm(d) { return 1 }', 'm(d) { return 2 }', null, 'this.m = (d) => v * 7 + (d === undefined ? 0 : d)', ''],
  ['an accessor the constructor stores through', 'get m() { return this.w + 1 } set m(x) { this.w = x * 3 }', 'get m() { return this.w + 200 } set m(x) { this.w = x + 7 }', null, 'this.w = 0; this.m = v', 'this.w = 0; this.m = v'],
  // (a setter that grows an array the instance holds: a store through it is a call, whatever slot the name has)
  ['a setter that grows an array', "get m() { return (this.xs[9] === undefined ? 'u' : 'd') + this.xs.length } set m(x) { this.xs[x] = 7 }", "get m() { return 'b' + this.xs.length } set m(x) { this.xs.push(x) }",
    null, 'this.xs = [1]; this.m = v', 'this.xs = [1]; this.m = v'],
  // (a setter under a name a method of its class assigns through its receiver: the layout has a slot of the
  // name, and the setter takes every store; what it grows is read where the access stands. Each constructor,
  // after the `!`, is written whole: one class holds the array alone, the other no `v`.)
  ['a setter under a name a method assigns', 'set m(i) { this.v[i] = 7 } go() { this.m = 1; return this.v.length }', 'set m(i) { this.n = i } get m() { return this.n }',
    null, '!this.v = [0, 0, 0, 0]', '!this.n = 0', "((n & 3) ? '' : '/' + r.v.length + (r.v[9] === 7 ? 'y' : 'n'))"],
  ["a derived class's accessor the base's constructor stores through", 'get m() { return this.w + 1 } set m(x) { this.w = x * 3 }', 'get m() { return this.w + 200 } set m(x) { this.w = x + 7 }',
    'class Kbase { constructor(v) { this.v = v; this.w = 0; this.m = v } }'],
]

// [name, the statements that give `r` (of the argument `n`), what stands before the export]
const RECEIVERS = [
  ['one class', 'const r = new Ka(3)'],
  ['one of two classes', 'const r = n & 1 ? new Kb(3) : new Ka(3)'],
  ['an element of any kind', 'const r = rs[n & 3]', 'const rs = [new Ka(3), new Kb(4), { m: 42, v: 1 }, { v: 2 }]'],
  ['an instance or null', 'const r = n & 1 ? null : new Ka(3)'],
  ['a field given another class on the way', 'if (n & 1) hold.r = new Kb(5); const r = hold.r', 'const hold = { r: new Ka(3) }'],
]
// (a parameter of a function instances of both classes are handed to: the access stands in it;
// and one an instance or null is handed to, at two sites, so the function stays a call)
const HANDED = 'a parameter two classes reach', MISSING = 'a parameter an instance or null reaches'

// [name, the access (of `r`): an expression, or statements that set `x`]
const FORMS = [
  ['a call', 'x = r.m(1)'],
  ['a read', 'x = r.m'],
  ['a store and the read after', 'r.m = 9; x = show(r.m) + show(r.v)'],
  ['a compound store', 'r.m += 2; x = show(r.m) + show(r.v)'],
  ['an optional read', 'x = r?.m'],
  ['an optional call', 'x = r?.m(1)'],
  ['a call where the member is present', 'x = r.m?.(1)'],
  ['a literal key', "x = r['m']"],
  ['a call by a literal key', "x = r['m'](1)"],
  ['a key a name holds', 'x = r[key]', "const key = 'm'"],
  ['in', "x = 'm' in r ? 'has' : 'lacks'"],
  ['typeof', 'x = typeof r.m'],
  ['a pattern', 'const { m } = r; x = m'],
]

const P = []
// (a function under `+` is its source's text, which no compiled module holds: `r.m += 2` on a method reads as 'text')
const SHOW = "const show = (x) => typeof x === 'function' ? 'fn' : x === undefined ? 'undef' : x === null ? 'null' : typeof x === 'string' && x.length > 12 ? 'text' : '' + x"
for (const [kn, ka, kb, base, ca = '', cb = '', probe = "''"] of KINDS) for (const [fname, access, fpre = ''] of FORMS) {
  const ext = base ? ' extends Kbase' : ''
  const ctor = (own) => own[0] === '!' ? `constructor(v) { ${own.slice(1)} }` : base ? (own ? `constructor(v) { super(v); ${own} }` : '') : `constructor(v) { this.v = v; ${own} }`
  const classes = `${base ?? ''}\nclass Ka${ext} { ${ctor(ca)} ${ka} }\nclass Kb${ext} { ${ctor(cb)} ${kb} }`
  for (const [rn, make, rpre = ''] of RECEIVERS)
    P.push({ name: `${kn}, ${fname}, ${rn}`, args: [[0], [1], [2], [3]],
      src: `${SHOW}\n${classes}\n${rpre}\n${fpre}\nexport let f = (n) => { ${make}; let x; ${access}; return show(x) + ${probe} }` })
  P.push({ name: `${kn}, ${fname}, ${HANDED}`, args: [[0], [1], [2], [3]],
    src: `${SHOW}\n${classes}\n${fpre}\nconst use = (r) => { let x; ${access}; return show(x) }\nexport let f = (n) => n & 1 ? use(new Kb(n)) : use(new Ka(n))` })
  P.push({ name: `${kn}, ${fname}, ${MISSING}`, args: [[0], [1], [2], [3]],
    src: `${SHOW}\n${classes}\n${fpre}\nconst use = (r) => { let x; ${access}; return show(x) }\nexport let f = (n) => { const o = n & 1 ? null : new Ka(n); return n & 2 ? use(o) : use(o) }` })
}

test(sampled(`member population: ${P.length} member accesses, ${CONFIGS.length} configurations`), () =>
  population('member', P, { configs: CONFIGS, own: ['Ka', 'Kb', 'Kbase', 'show', 'rs', 'hold', 'key', 'use'], chunk: 40 }))
