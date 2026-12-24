// A function that runs once, as the module starts, stands at the module's level (src/prepare/run-once.js):
// each way a module calls one, over bodies that reach each rule of the move, against Node.
import test from 'tst'
import { population, sampled } from './_population.js'

// Each way of calling: `P` the parameters, `A` the arguments, `B` the body's statements, `R` what it returns.
// The module holds the result in `M`.
const FORMS = {
  'function in place': (P, A, B, R) => `const M = (function (${P}) { ${B}\nreturn ${R} })(${A})`,
  'called inside its parentheses': (P, A, B, R) => `const M = (function (${P}) { ${/[={.]/.test(P) ? '' : "'use strict'; "}${B}\nreturn ${R} }(${A}))`,
  'arrow in place': (P, A, B, R) => `const M = ((${P}) => { ${B}\nreturn ${R} })(${A})`,
  'declared, called after': (P, A, B, R) => `function make(${P}) { ${B}\nreturn ${R} }\nconst M = make(${A})`,
  'declared, called ahead': (P, A, B, R) => `const M = make(${A})\nfunction make(${P}) { ${B}\nreturn ${R} }`,
  'a const arrow': (P, A, B, R) => `const make = (${P}) => { ${B}\nreturn ${R} }\nlet M = make(${A})`,
  'a named expression': (P, A, B, R) => `var M = function make(${P}) { ${B}\nreturn ${R} }(${A})`,
  'assigned': (P, A, B, R) => `let M\nM = (function (${P}) { ${B}\nreturn ${R} })(${A})`,
  'it assigns, under !': (P, A, B, R) => `let M\n!function (${P}) { ${B}\nM = ${R} }(${A})`,
  'it assigns, through call': (P, A, B, R) => `let M;\n(function (${P}) { ${B}\nM = ${R} }).call(this${A ? ', ' + A : ''})`,
  'the middle of three': (P, A, B, R) => `const z0 = 1, M = (function (${P}) { ${B}\nreturn ${R} })(${A}), z1 = z0 + 1`,
  'its value read on': (P, A, B, R) => `const M = (function (${P}) { ${B}\nreturn [${R}] })(${A})[0]`,
  'the last of a sequence': (P, A, B, R) => `const M = (note(8), (function (${P}) { ${B}\nreturn note(9), ${R} })(${A}))`,
  'an arrow by a name other scopes take': (P, A, B, R) => `const z0 = 1, e = (${P}) => { ${B}\nreturn ${R} }, z1 = (e) => e + 1\nconst M = e(${A})`,
  'in another': (P, A, B, R) => `const M = (() => { let seen = 0; const at = (function (${P}) { ${B}\nreturn ${R} })(${A}); return { f: (x) => (seen++, at.f(x)), g: () => at.g() + seen } })()`,
  'made by another': (P, A, B, R) => `const outer = () => { const inner = (${P}) => { ${B}\nreturn ${R} }; return inner }\nconst M = outer()(${A})`,
}

// Each body: `f` takes a number and moves the state, `g` reads it.
const BODIES = {
  'state in a let': ['p', '3', 'let n = p; const f = (x) => { n = n + x; return n }', '{ f, g: () => n }'],
  'a parameter as the state': ['p', '3', '', '{ f: (x) => p += x, g: () => p }'],
  'declared functions': ['p, q', '3, 4', 'var n = 0; function f(x) { n += h(x) * p; return n } function h(x) { return x < 2 ? q : h(x - 1) + 1 }', '{ f, g: function () { return n } }'],
  'a var read ahead of its value': ['', '', 'var was = typeof v; var v = 2; for (var i = 0; i < 3; i++) v += i', '{ f: (x) => v * x + i, g: () => was.length }'],
  'a var of the parameter': ['p', '3', 'var p; var q = p; p = 5', '{ f: (x) => p * x + q, g: () => p - q }'],
  'a missing argument': ['p, q', '3', 'const none = q === undefined ? 1 : 0; q = 4', '{ f: (x) => q * x + none, g: () => p }'],
  'defaults': ['p = 2, q = p + 1, r = 9', 'undefined, 5', 'let n = p * 100 + q * 10 + r', '{ f: (x) => n += x, g: () => n }'],
  'patterns': ['{ a = 1, b: { c } }, [d, ...e]', '{ b: { c: 4 } }, [5, 6, 7]', 'let n = a + c * 10 + d * 100 + e.length * 1000', '{ f: (x) => n += x + e[1], g: () => n }'],
  'a class': ['p', '3', 'class A { constructor(v) { this.v = v } add(x) { this.v += x; return this.v } } class B extends A { add(x) { return super.add(x * 2) } get twice() { return this.v * 2 } static of(v) { return new B(v) } } const o = B.of(p)', '{ f: (x) => o.add(x), g: () => o.twice }'],
  'a class with a static count': ['', '', 'class C { static made = 0; constructor() { C.made++ } } const all = []', '{ f: (x) => { for (let i = 0; i < x; i++) all.push(new C()); return C.made }, g: () => all.length }'],
  'getters and methods with a receiver': ['p', '3', 'let n = p; const o = { get n() { return n }, set n(v) { n = v * 2 }, k: 1, up(x) { this.k += x; return this.k } }', '{ f: (x) => { o.n = x; return o.up(x) + o.n }, g: () => n + o.k }'],
  'names spelled as keys': ['p', '3', 'let n = p, k = 1; const o = { n, k: n + 1, p: { n: 5 } }; const f = (x) => { k += o.n + o.k + o.p.n * x; return k }', '{ f, g: () => o.p.n + k }'],
  'names nested functions take again': ['p', '3', 'let n = p; const q = (n) => { let p = n * 2; { const n = p + 1; p = n } return p }; const f = (x) => { for (const n of [1, 2]) x += n; return n += q(x) }', '{ f, g: () => n }'],
  'names the module spells': ['x0', '3', 'let count = x0; const table = [1, 2, 3], add = (x) => { count += table[x % 3]; return count }', '{ f: add, g: () => count }'],
  'names the language gives': ['name', '3', 'const max = Math.max, parseInt = (v) => v | 0, self = { v: name }; let status = 0', '{ f: (x) => status = max(status, parseInt(x) + self.v), g: () => status }'],
  'a table a loop fills': ['p', '16', 'const t = new Uint32Array(p); let c = 0; for (let i = 0; i < p; i++) { c = i; for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; t[i] = c }', '{ f: (x) => t[x & 15] % 1000, g: () => t.length }'],
  'a closure a round': ['', '', 'const fs = []; for (let i = 0; i < 4; i++) fs.push((x) => i++ * x); var j = 0; while (j < 2) { const k = j++; fs.push(() => k) }', '{ f: (x) => fs[x & 3](x) + fs[4 + (x & 1)](), g: () => fs[3](1) + fs.length }'],
  'arguments with effects, in order': ['a, b', 'note(1), note(2)', 'note(3); const k = log.length', '{ f: (x) => (note(x), k), g: () => log.join() }'],
  'an argument the frame moves': ['a, b', 'seed, bump()', 'seed = 50; const s = seed', '{ f: (x) => a * 1000 + b * x, g: () => seed + s }'],
  'a return ahead of the end': ['p', '3', 'let n = p; if (n > 100) return { f: () => -1, g: () => -1 }', '{ f: (x) => n += x, g: () => n }'],
  'its arguments': ['p', '3, 4, 5', 'const n = arguments.length; let s = 0; for (let i = 0; i < arguments.length; i++) s += arguments[i]', '{ f: (x) => s += x * n, g: () => s }', 'arrow'],
  'a rest parameter': ['p, ...q', '3, 4, 5', 'let s = q.length', '{ f: (x) => s += q[0] * x, g: () => s + p }'],
  'a spread argument': ['p, q', '...[3, 4]', 'let s = q', '{ f: (x) => s += p * x, g: () => s }'],
  'a try, a switch and a label': ['p', '3', 'let n = 0; try { if (p === 3) throw new Error("no"); n = 1 } catch (e) { n = e.message.length } out: for (const a of [1, 2, 3]) for (const b of [1, 2]) { if (a * b === 4) break out; n += b } switch (p) { case 3: n += 10; break; default: n += 100 }', '{ f: (x) => n += x, g: () => n }'],
  'strings, nulls and a map': ['p', '"ab"', 'let last = null, text = p; const seen = new Map()', '{ f: (x) => { last = seen.get(x) ?? null; seen.set(x, text); text += x; return last === null ? -1 : last.length }, g: () => text }'],
  'a factory a factory calls': ['p', '3', 'const make = (n) => { let v = n; return { up: (x) => v += x, at: () => v } }; const c = make(p)', '{ f: (x) => c.up(x), g: () => c.at() }'],
  'a factory it calls twice': ['p', '3', 'const make = (n) => { let v = n; return { up: (x) => v += x, at: () => v } }; const c = make(p), d = make(p + 1)', '{ f: (x) => c.up(x) * 100 + d.up(1), g: () => c.at() - d.at() }'],
  'no function that stays': ['p', '3', 'let s = 0; [1, 2, 3].forEach((v) => { s += v * p }); const o = { f: s, g: s }', '({ f: (x) => o.f + x, g: () => o.g })'],
}

// What stands around the call: the names it spells, ahead of it and after.
const AROUND = {
  'names of the frame ahead': ['const count = 5, table = [9], n = 1000; let p = 7', 'f0 = count + table[0] + n + p'],
  'names of the frame after': ['', 'const inc = (n, p) => { let v = n + p; return v }; const o = { n: 1, c: inc(2, 3), t: 4 }; f0 = o.n + o.c + o.t'],
}
const HEAD = 'const log = []; const note = (v) => { log.push(v); return v }; let seed = 1; const bump = () => { seed += 1; return seed }; let f0 = 0'
// (every name a program declares at the module's level: a population joins its programs in one module)
const OWN = ['M', 'make', 'e', 'outer', 'z0', 'z1', 'count', 'table', 'n', 'p', 'inc', 'o', 'log', 'note', 'seed', 'bump', 'f0']

const all = []
for (const [form, make] of Object.entries(FORMS)) for (const [body, [P, A, B, R, but]] of Object.entries(BODIES)) for (const [around, [before, after]] of Object.entries(AROUND)) {
  // (an arrow has no arguments of its own, and a function that assigns its result returns nothing)
  if (but === 'arrow' && /arrow|another/.test(form) || body === 'a return ahead of the end' && form.startsWith('it assigns')) continue
  all.push({ name: `${form}, ${body}, ${around}`, args: [[2], [3]], src: `${HEAD};\n${before};\n${make(P, A, B, R)};\n${after}\nexport const f = (x) => M.f(x)\nexport const g = () => M.g() + ' ' + (f0 + log.length * 1000 + seed);` })
}

// (each form of each body in one surrounding at level 2, in the other at the speed tier; a third of them at level 0 and the size tier)
const CHUNK = { own: OWN, chunk: 40 }
test(sampled('a function that runs once stands at the module\'s level: as Node'), () => {
  population('functions run once', all.filter((_, i) => i % 2 === 0), { configs: [2], ...CHUNK })
  population('functions run once, the speed tier', all.filter((_, i) => i % 2 === 1), { configs: ['speed'], ...CHUNK })
  population('functions run once, level 0 and the size tier', all.filter((_, i) => i % 6 === 1), { configs: [0, 'size'], ...CHUNK })
})
