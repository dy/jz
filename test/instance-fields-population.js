// The fields an instance has, in their order: each made where the construction runs to it, by an
// assignment, one inside another, a destructuring, a field declaration, a method or a setter the
// constructor calls, a base class's constructor; beside an accessor or a method of the class under the
// same name. The class stands at the module's level or inside a function (jzify/classes.js lowers the
// one to a record with module functions, the other to closures over the instance), alone or derived
// from. Each program answers the instance's keys, its JSON, and what `x` and `m` read, each with its type.
//
// Left out: a constructor's own arrow called after later assignments. A layout is fixed where the
// constructor begins, so its keys stand where the arrow is written.
import test from 'tst'
import { population, sampled } from './_population.js'

// [name, the class's members]: the constructor takes `q`
const MEMBERS = [
  ['assigned in turn', 'constructor(q) { this.a = q; this.b = 2 }'],
  ['one assigned inside another', 'constructor(q) { this.a = (this.b = q); this.c = 2 }'],
  ['a method called first', 'constructor(q) { this.reset(); this.y = q } reset() { this.z = 0; this.w = 1 }'],
  ['a field as the argument of a method that makes one', 'constructor(q) { this.set(this.k = q); this.y = 4 } set(v) { this.z = v }'],
  ['methods that call each other', 'constructor(q) { this.one(q); this.y = 4 } one(q) { this.p = q; this.two(); this.q = 2 } two() { this.r = 3; if (this.r < 0) this.one(1) }'],
  ['declared, one by a method that makes another', 'a = this.mk(); b = 2; constructor(q) { this.c = q } mk() { this.m = 9; return 1 }'],
  ['declared with nothing', 'a; b = 2; constructor(q) { this.c = q; this.a = 1 }'],
  ['a destructuring', 'constructor(q) { [this.a, this.b] = [q, 2]; ({ q: this.c } = { q: 3 }); this.d = 4 }'],
  ['inside a literal', 'constructor(q) { this.t = { v: (this.u = q) }; this.w = [this.s = 2, 3] }'],
  ['a loop\'s own', 'constructor(q) { this.n = 0; for (this.i = 0; this.i < q; this.i++) this.n += 2; for (this.e of [q, 4]) this.n += this.e }'],
  ['a setter that makes another', 'constructor(q) { this.x = q; this.y = 4 } get x() { return this.z } set x(v) { this.z = v }'],
  ['a getter that makes one', 'constructor(q) { this.y = this.x; this.q = q } get x() { return this.z ??= 7 }'],
  ['an accessor pair that answers a boolean', 'constructor(q) { this.on = q > 1; this.x = false; this.y = 4 } get x() { return this.on } set x(v) { this.last = v }'],
  ['a setter alone', 'constructor(q) { this.x = q; this.y = 1 } set x(v) { this.z = v }'],
  ['a getter alone', 'constructor(q) { this.y = q } get x() { return this.y > 1 }'],
  ['`||=` through an accessor', 'constructor(q) { this.on = q > 1; this.r = (this.x ||= 5); this.t = typeof this.r } get x() { return this.on } set x(v) { this.on = v }'],
  ['`&&=` through an accessor', 'constructor(q) { this.on = q > 1; this.r = (this.x &&= 5); this.t = typeof this.r } get x() { return this.on } set x(v) { this.on = v }'],
  ['`??=` through an accessor', 'constructor(q) { this.on = q > 1; this.r = (this.x ??= 5); this.t = typeof this.r } get x() { return this.on } set x(v) { this.on = v }'],
  ['`||=` of a plain field', 'constructor(q) { this.on = q > 1; this.r = (this.on ||= 5); this.t = typeof this.r }'],
  ['a method\'s name assigned', 'constructor(q) { this.m = q; this.y = 1 } m() { return 1 }'],
  ['a method\'s name declared', 'm = 3; y = 1; m() { return 1 }'],
  ['a method bound where it stands', 'constructor(q) { this.v = q; this.m = this.m.bind(this) } m() { return this.v }'],
  ['a method bound in a declaration', 'v = 5; m = this.m.bind(this); m() { return this.v }'],
  ['a method taken over by another', 'constructor(q) { this.v = q; if (q > 1) this.v++; this.m = this.fast } m() { return 1 } fast() { return 2 }'],
  ['an arrow over the instance', 'v = 5; m = () => this.v; constructor(q) { this.v += q }'],
]
// [name, what the class derives from it is, or none]
const DERIVED = [
  ['alone', null],
  ['derived from', 'constructor(q) { super(q); this.last2 = 1 }'],
  ['derived from, a field declared', 'extra = 2'],
]
const READ = `const show = (v) => typeof v + ':' + (typeof v === 'function' ? v() : v)
const read = (c) => Object.keys(c).join('|') + ' ' + JSON.stringify(c) + ' ' + show(c.x) + ' ' + show(c.m)`

const all = []
MEMBERS.forEach(([member, body]) => DERIVED.forEach(([derived, D]) => {
  const C = `class C { ${body} }`, made = D === null ? C : `${C}\nclass D extends C { ${D} }`, name = D === null ? 'C' : 'D'
  const at = [
    ['at the module\'s level', `${READ}\n${made}\nexport const f = (k) => read(new ${name}(k))`],
    ['inside a function', `${READ}\nexport const f = (k) => { ${made}\nreturn read(new ${name}(k)) }`],
    ['inside a function that returns the instance', `${READ}\nconst make = (k) => { ${made}\nreturn new ${name}(k) }\nexport const f = (k) => read(make(k)) + read(make(k + 1))`],
  ]
  for (const [place, src] of at) all.push({ name: `${member}, ${derived}, ${place}`, src, args: [[1], [2]] })
}))

test(sampled('the fields an instance has: as Node'), () => population('instance fields', all, { configs: [0, 2, 'size', 'speed'], chunk: 1 }))
