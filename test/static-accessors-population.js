// A class's static accessors: whose they are, where the code that reads or stores them stands, and
// how it does, against Node. The class is a function of the module and an accessor two members
// beside it, so a read of the name has to be known for a call of the getter: by the class's
// declaration wherever it stands, through a base, an alias or an import, and at run time where the
// class is a value.
//
// On the tree before the fixes this came with (main 8c483470a) 368 of the 1,170 answers of the first
// grid below differed at two levels and 128 programs were refused: code above the class in the text,
// its own constructor and methods included, read `undefined` and stored past the setter.
//
// An accessor as a pattern's target (`[S.v] = xs`) is refused, and not here: .work/architecture.md.
import test from 'tst'
import { is } from 'tst/assert.js'
import { jz, oracle } from './util.js'
import { levels } from './_matrix.js'
import { population, sample, sampled } from './_population.js'

const configs = levels(0, true, 3, 'size')
const S = 'class S { static k = 3; static get v() { return S.k + 2 } static set v(x) { S.k = x } static get only() { return 9 } static m() { return S.k } }'
const WHOSE = {   // [the declarations, the class read]
  own: [S, 'S'], inherited: [`${S}\nclass D extends S {}`, 'D'],
  overridden: [`${S}\nclass D extends S { static get v() { return 100 + S.k } static set v(x) { S.k = x * 2 } }`, 'D'],
}
const USE = {
  read: C => `String(${C}.v)`, key: C => `String(${C}['v'])`, link: C => `String(${C}?.v)`, 'link key': C => `String(${C}?.['v'])`, 'or missing': C => `String(${C}.v ?? 7)`, missing: C => `String(${C}.v === undefined)`,
  truth: C => `String(${C}.v ? 1 : 2)`, neg: C => `String(-${C}.v)`, typeof: C => `typeof ${C}.v`, taken: C => `(() => { const { v } = ${C}; return String(v) })()`, text: C => '`${' + C + '.v}`', index: C => `String([9, 8, 7, 6, 5, 4, 3, 2][${C}.v])`,
  store: C => `(${C}.v = i + 1, String(S.k))`, worth: C => `String(${C}.v = i + 1)`, 'store key': C => `(${C}['v'] = i + 1, String(S.k))`, add: C => `(${C}.v += 4, String(S.k))`, inc: C => `(${C}.v++, String(S.k))`, 'inc worth': C => `String(${C}.v++)`,
  or: C => `(${C}.v ||= 4, String(S.k))`, and: C => `(${C}.v &&= 4, String(S.k))`, only: C => `String(${C}.only)`, sum: C => `String(${C}.v + ${C}.only)`, call: C => `String(${C}.m())`, in: C => `String('v' in ${C})`,
}
const at = (e) => `export const f = (i) => { S.k = 3; return ${e} }`
const PLACE = {
  below: (cls, C, u) => `${cls}\n${at(u(C))}`,
  above: (cls, C, u) => `const g = (i) => ${u(C)}\n${cls}\n${at('g(i)')}`,
  'a method above': (cls, C, u) => `class A { m(i) { return ${u(C)} } }\n${cls}\n${at('new A().m(i)')}`,
  'a constructor above': (cls, C, u) => `class A { constructor(i) { this.x = ${u(C)} } }\n${cls}\n${at('new A(i).x')}`,
  'a const of the name': (cls, C, u) => `${cls}\nconst T = ${C}\n${at(u('T'))}`,
  'a let of the name': (cls, C, u) => `${cls}\nlet T = ${C}\nexport const f = (i) => { S.k = 3; T = ${C}; return ${u('T')} }`,
  'a local of the name': (cls, C, u) => `${cls}\nexport const f = (i) => { S.k = 3; const T = ${C}; return ${u('T')} }`,
  'a choice': (cls, C, u) => `${cls}\nexport const f = (i) => { S.k = 3; const T = i > 1 ? ${C} : S; return ${u('T')} }`,
  'a parameter': (cls, C, u) => `${cls}\nconst g = (T, i) => ${u('T')}\n${at(`g(${C}, i)`)}`,
  'an element': (cls, C, u) => `${cls}\nconst cs = [${C}]\n${at(u('cs[i - i]'))}`,
  'a field': (cls, C, u) => `${cls}\nconst o = { c: ${C} }\n${at(u('o.c'))}`,
  'a returned class': (cls, C, u) => `${cls}\nconst g = () => ${C}\n${at(u('g()'))}`,
  'a closure': (cls, C, u) => `${cls}\n${at(`[i].map((i) => ${u(C)})[0]`)}`,
  'in a function': (cls, C, u) => `export const f = (i) => { ${cls}\n return ${u(C)} }`,
  'in a function, above': (cls, C, u) => `export const f = (i) => { const g = (i) => ${u(C)}; ${cls}\n return g(i) }`,
}
const inside = (member, e) => (u) => `${S.replace('class S { ', `class S { ${member(u('S'))} `)}\n${at(e)}`
const WITHIN = {
  'its own method': inside(e => `m1(i) { return ${e} }`, 'new S().m1(i)'), 'its own static method': inside(e => `static q(i) { return ${e} }`, 'S.q(i)'),
  'its own constructor': inside(e => `constructor(i) { this.x = ${e} }`, 'new S(i).x'), 'its own field': inside(e => `x = ((i) => ${e})(3);`, 'new S().x'),
  'its own static field': (u) => `${S.slice(0, -1)}static z = ((i) => ${u('S')})(3) }\n${at('S.z')}`,
}
const all = Object.entries(USE).flatMap(([use, u]) => [
  ...Object.entries(WHOSE).flatMap(([whose, [cls, C]]) => Object.entries(PLACE).map(([place, mk]) => ({ name: `${use} of an ${whose} static accessor, ${place}`, src: mk(cls, C, u), args: [[3]] }))),
  ...Object.entries(WITHIN).map(([place, mk]) => ({ name: `${use} of a static accessor in ${place}`, src: mk(u), args: [[3]] }))])
test(sampled(`static accessors: ${all.length} programs of a class's static accessor by whose, where and how, against Node`), () =>
  population('static accessors', all, { configs, own: ['S', 'D', 'A', 'T', 'g', 'o', 'cs'], chunk: 24 }))

// Two modules: the class and the code that names it apart. [the module, the main module's head, the class there, what Node evaluates ahead of the uses]
const IMPORTED = {
  imported: (cls, C) => [cls.replaceAll(/^class/gm, 'export class'), `import { S${C === 'S' ? '' : ', D'} } from './m.js'`, C, cls],
  'imported by another name': (cls, C) => [cls.replaceAll(/^class/gm, 'export class'), `import { S, ${C} as Q } from './m.js'`, 'Q', `${cls}\nconst Q = ${C}`],
  'a namespace': (cls, C) => [cls.replaceAll(/^class/gm, 'export class'), `import * as ns from './m.js'\nimport { S } from './m.js'`, `ns.${C}`, `${cls}\nconst ns = { S, D: ${C} }`],
  'a default': (cls, C) => [`${cls}\nexport { S }\nexport default ${C}`, `import Q, { S } from './m.js'`, 'Q', `${cls}\nconst Q = ${C}`],
  'the base imported': (cls, C) => { const [base, own = ''] = cls.split('\n'); return [`export ${base}`, `import { S } from './m.js'\n${own}`, C, cls] },
  'the base imported, above': (cls, C) => { const [base, own = ''] = cls.split('\n'); return [`export ${base}`, `import { S } from './m.js'`, C, cls, own] },
}
const pairs = Object.entries(IMPORTED).flatMap(([how, mk]) => Object.entries(WHOSE).map(([whose, [cls, C]]) => ({ name: `an ${whose} static accessor of a class, ${how}`, parts: mk(cls, C) })))
test(sampled(`static accessors: ${pairs.length} pairs of modules, the class in one and its accessor used in the other, against Node`), () => {
  const names = Object.keys(USE), shown = [], kept = sample(pairs, 'static accessors, imported')
  let checks = 0
  for (const { name, parts: [module, head, C, node, below = ''] } of kept) {
    const uses = names.map((use, k) => at(USE[use](C)).replace('const f', `const f${k}`)).join('\n'), want = oracle(`${node}\n${uses}`)
    for (const optimize of configs) {
      const got = jz(`${head}\n${uses}\n${below}`, { optimize, modules: { './m.js': module } }).exports
      names.forEach((use, k) => { checks++; const r = got[`f${k}`](3), w = want[`f${k}`](3); if (r !== w) shown.push(`${use} of ${name} at ${JSON.stringify(optimize)}: ${r} for ${w}`) })
    }
  }
  is(shown.length ? `${shown.length} of ${checks} answers differ: ${shown.slice(0, 8).join('; ')}` : `${checks} answers`, `${checks} answers`, `static accessors, imported: ${kept.length} pairs, ${configs.length} configurations`)
})
