// A read that finds nothing answers undefined, whatever kind the receiver's
// elements have: an index past the end of an array, a typed array or a string,
// an empty array's `pop`, a `find` that matched nothing, a key a Map does not
// hold, an argument not passed. Its kind names what a read finds, so every
// consumer that takes a number must take the missing value to NaN first, a sum
// beside a string must concatenate "undefined", and an identity test must see
// it. Each receiver meets each binding form and each use, against the host.
import test from 'tst'
import { ok } from 'tst/assert.js'
import { levels } from './_matrix.js'
import { oracle, jz } from './util.js'
import { sample, sampled, population } from './_population.js'

const pick = 'const pick = (k) => [new Float32Array(4), new Float64Array(4), new Float64Array(8).subarray(4)][k % 3]\n'
// [module prelude, the receiver's declaration, the read]
const receivers = {
  f64: ['', 'const a = new Float64Array(4); a[0] = 1.5; a[1] = 2.5', 'a[k]'],
  f32: ['', 'const a = new Float32Array(4); a[0] = 1.5; a[1] = 2.5', 'a[k]'],
  i16: ['', 'const a = new Int16Array(4); a[0] = 3; a[1] = -2', 'a[k]'],
  openTyped: [pick, 'const a = pick(k); a[0] = 1.5; a[1] = 2.5', 'a[k]'],
  numArray: ['', 'const a = [1.5, 2.5, 3.5]', 'a[k]'],
  strArray: ['', `const a = ['x', 'y']`, 'a[k]'],
  mixArray: ['', `const a = [1.5, 2.5, 'y', true, null]`, 'a[k]'],
  pushed: ['', 'const a = []; a.push(1.5); a.push(2.5)', 'a[k]'],
  holes: ['', 'const a = new Array(4); a[1] = 2.5', 'a[k]'],
  string: ['', `const a = 'xy'`, 'a[k]'],
  map: ['', 'const a = new Map([[0, 1.5], [1, 2.5]])', 'a.get(k)'],
  field: ['', 'const a = { p: undefined, q: 2.5 }; if (k === 1) a.p = 2.5', 'a.p'],
  call: ['const pickv = (k) => { if (k === 1) return 2.5 }\n', 'const a = 0', 'pickv(k)'],
  argument: ['const second = (x, y) => y\n', 'const a = 0', '(k === 1 ? second(1, 2.5) : second(1))'],
  optional: ['', 'const a = k === 1 ? { p: 2.5 } : null', 'a?.p'],
  find: ['', 'const a = [1.5, 2.5]', 'a.find(x => x > k)'],
  pop: ['', 'const a = k === 1 ? [2.5] : []', 'a.pop()'],
}
const reads = {
  direct: ['', x => x],
  constBinding: ['const v = X', () => 'v'],
  letBinding: ['let v = X', () => 'v'],
  reassigned: ['let v = 0; v = X', () => 'v'],
  ternary: ['const v = X', () => '(v === v ? v : -3)'],
  logicalOr: ['const v = X', () => '(v || v)'],
  nullish: ['const v = X', () => '(v ?? v)'],
  // a conditional answers by its arms: the read itself, a binding, a sum
  condRead: ['', x => `(k > 0 ? ${x} : -3)`],
  clamp: ['const v = X', () => '(v > 2 ? 2 : (v < 0 ? 0 : v))'],
  sumArm: ['const v = X', () => '(k > 5 ? v : v + 1)'],
}
const uses = {
  add: x => `s = s + ${x}`, addAssign: x => `s += ${x}`, addLeft: x => `s = ${x} + s`,
  sub: x => `s -= ${x}`, mul: x => `s *= ${x}`, div: x => `s = s / ${x}`, rem: x => `s = s % ${x}`,
  neg: x => `s = -${x}`, plus: x => `s = +${x}`, mix: x => `s = s * 2 + ${x} * 3 - 1`,
  store: x => `b[1] = ${x}; s = b[1]`, store32: x => `c[1] = ${x}; s = c[1]`, storeInt: x => `d[1] = ${x}; s = d[1]`,
  cmp: x => `s = ${x} < 1 ? 5 : 6`, math: x => `s = Math.abs(${x}) + Math.sqrt(${x})`, min: x => `s = Math.min(${x}, 3)`,
  or0: x => `s = (${x} | 0) + 7`, inc: x => `let q = ${x}; q++; s = q`, pow: x => `s = ${x} ** 2`,
  ret: x => `s = ${x}`, eq: x => `s = ${x} === undefined ? 1 : 0`, typeOf: x => `s = typeof ${x} === 'undefined' ? 1 : 0`,
}
const dest = 'b = new Float64Array(4), c = new Float32Array(4), d = new Int32Array(4)'
const shells = {
  straight: (recv, decl, use) => `(k) => { ${recv}; const ${dest}; let s = 1; ${decl}; ${use}; return s }`,
  loop: (recv, decl, use) => `(k) => { ${recv}; const ${dest}; let s = 1; for (let i = 0; i < 3; i++) { ${decl}; ${use} } return s }`,
}

// One module a receiver: every shell, binding form and use is an export of it (under
// JZ_TEST_SAMPLE, a sample of them).
const moduleOf = ([pre, recv, x], receiver) => {
  const forms = []
  for (const [sn, wrap] of Object.entries(shells)) for (const [bn, [decl, ref]] of Object.entries(reads)) for (const [un, stmt] of Object.entries(uses))
    forms.push([`${sn}_${bn}_${un}`, wrap(recv, decl.replace('X', x), stmt(ref(x)))])
  const kept = sample(forms, receiver)
  return { src: pre + kept.map(([name, fn]) => `export let ${name} = ${fn}\n`).join(''), names: kept.map(([name]) => name) }
}

for (const [receiver, row] of Object.entries(receivers))
  test(sampled(`missing read: ${receiver}`), () => {
    const { src, names } = moduleOf(row, receiver)
    const host = oracle(src)
    for (const optimize of levels(0, 2, 3, 'size')) {
      const mod = jz(src, { optimize }).exports
      for (const name of names) for (const k of [1, 9]) {
        const want = host[name](k), got = mod[name](k)
        ok(Object.is(want, got), `${name}(${k}) at ${optimize}: ${String(got)} for ${String(want)}`)
      }
    }
  })

// An element of an integer typed array is a number of its width or missing, and a missing one is no number: as the
// key of a table every such number indexes it reads nothing, as the count of a loop it runs no round, and it is the
// same value as another missing one, which a NaN is not (`v === w` over two of them holds, and neither is a key).
const keyed = {
  at: x => `s = t[${x}]`, mask: x => `s = t[${x} & 3]`, word: x => `s = t[${x} | 0]`, next: x => `s = t[${x} + 1]`, half: x => `s = t[${x} >> 1]`, rem: x => `s = t[${x} % 3]`,
  min: x => `s = t[Math.min(${x}, 7)]`, max: x => `s = t[Math.max(${x}, 0)]`, abs: x => `s = t[Math.abs(${x})]`, neg: x => `s = t[9 - ${x}]`,
  same: x => `s = ${x} === ${x} ? t[${x}] : -1`, other: x => `s = ${x} !== ${x} ? -1 : t[${x}]`, twin: x => `const w = a[k + 1]; s = ${x} === w ? t[${x}] : -2`,
  twinLoose: x => `const w = a[k + 1]; s = ${x} == w ? t[w] : -2`, twinNot: x => `const w = a[k + 1]; s = ${x} !== w ? -2 : t[${x}]`,
  told: x => `s = ${x} === undefined ? -5 : t[${x}]`, nullish: x => `s = t[${x} ?? 2]`, or: x => `s = t[${x} || 2]`, truthy: x => `s = ${x} ? t[${x}] : -1`,
  held: x => `s = ${x} >= 0 ? t[${x}] : -1`, failed: x => `s = ${x} > 5 ? -1 : t[${x}]`, stored: x => `o[${x}] = 5; s = o[2] + o[0]`, summed: x => `let q = 0; q += ${x}; s = t[q]`,
  count: x => `let q = ${x}, p = 0; while (q > 0) { if (p > 40) break; o[p] = p + 1; p++; q-- } s = p * 10 + o[2]`,
  from: x => `let p = 0; for (let j = ${x}; j < 6; j++) { if (p > 40) break; o[p++] = j } s = p * 10 + o[0]`,
  end: x => `let p = 0; for (let j = 0; j < ${x}; j++) { if (j > 40) break; o[p++] = j } s = p * 10 + o[1]`,
}
const elements = Object.entries({ constant: ['const v = a[k]', 'v'], changed: ['let v = 1; v = a[k]', 'v'], direct: ['', 'a[k]'] }).flatMap(([read, [decl, x]]) =>
  Object.entries(keyed).flatMap(([use, stmt]) => ['Uint8Array', 'Int16Array'].map(type => ({
    name: `${type}, ${read}, ${use}`, args: [[0], [1], [2], [3], [4], [9], [-1]],
    src: `export const f = (k) => { const a = new ${type}([3, 2, 0, 5]), t = new Float64Array(300), o = new Float64Array(64); let s = 0; for (let i = 0; i < 300; i++) t[i] = i + 0.5; ${decl}; ${stmt(x)}; return s }`,
  }))))
// (six programs a module: the facts of the whole program that a longer one settles hide what a walk makes of one)
test(sampled('missing read: a typed element as a key, a count and an identity'), () => {
  population('missing element', elements, { configs: levels(0, 2, 'size', 'speed'), chunk: 6 })
})

// What keeps such an element keeps undefined where it is missing, whatever integer every other one of its writes is.
const keepers = {
  "a literal's field": ['', 'const box = { v: a[k], w: 1 }', 'box.v'],
  "a kept object's field": ['const keep = []', 'const box = { v: 0, w: 1 }; keep.push(box); box.v = a[k]', 'box.v'],
  "a class's field": ['class Held { constructor(v) { this.v = v } get() { return this.v } }', 'const p = new Held(a[k])', 'p.get()'],
  'an element': ['', 'const l = []; l.push(a[k])', 'l[0]'],
  "a module's name": ['let held = 0', 'held = a[k]', 'held'],
  "a closure's write": ['', 'let v = 1; const h = () => { v = a[k] }; h()', 'v'],
  'a result': ['const at = (a, k) => a[k]', '', 'at(a, k)'],
}
const askers = {
  itself: x => `${x} === undefined ? 1 : 0`, type: x => `typeof ${x}`, text: x => `'' + ${x}`, number: x => `String(+${x})`, 'its number kept': x => `[+${x}][0] === undefined ? 1 : 0`,
  floor: x => `[Math.floor(${x})][0] === undefined ? 1 : 0`, json: x => `JSON.stringify([${x}, { a: ${x} }])`, nullish: x => `${x} ?? 7`, 'an argument': x => `or7(${x})`, key: x => `t[${x}]`, 'a sum as key': x => `t[${x} + 1]`,
  'a key of a map': x => `new Map([[undefined, 5], [2, 6]]).get(${x})`, 'a case': x => `(() => { switch (${x}) { case undefined: return 1; case 2: return 2; default: return 3 } })()`, 'a pattern': x => `(({ q = 3 }) => q)({ q: ${x} })`,
  'a search': x => `[NaN, undefined, 2].indexOf(${x})`, 'a search from the end': x => `[2, undefined, null, 5].lastIndexOf(${x})`, 'a search of a NaN too': x => `[1, undefined].includes(${x}) ? 1 : 0`, 'an array of it': x => `new Array(${x}).length`,
}
const kept = Object.entries(keepers).flatMap(([keeper, [pre, decl, x]]) => Object.entries(askers).map(([asker, of]) => ({
  name: `${keeper}, ${asker}`, args: [[1], [2], [4], [-1]],
  src: `${pre}\nconst or7 = (x = 7) => x\nexport const f = (k) => { const a = new Uint16Array([3, 2, 0, 5]), t = new Float64Array(9); for (let i = 0; i < 9; i++) t[i] = i + 0.5; ${decl}; return ${of(x)} }`,
})))
test(sampled('missing read: what keeps a typed element'), () => {
  population('kept element', kept, { configs: levels(0, 2, 'size', 'speed'), own: ['keep', 'Held', 'held', 'at', 'or7'], chunk: Object.keys(askers).length })
})

// What a search looks for, and a lone argument of Array, is undefined where the element that gave it is missing,
// whatever keeps it on the way.
test('missing read: a search for one, and an array of one', () => {
  const keepers = [['', '', 'a[k]'], ['', 'const box = { v: a[k], w: 1 }', 'box.v'], ['', 'let v = 1; const h = () => { v = a[k] }; h()', 'v'], ['const at = (a, k) => a[k]', '', 'at(a, k)'],
    ['class Held { constructor(v) { this.v = v } get() { return this.v } }', 'const p = new Held(a[k])', 'p.get()']]
  const asks = x => `[[NaN, undefined, 2].indexOf(${x}), [2, undefined, null, 5].lastIndexOf(${x}), [1, undefined].includes(${x}), [NaN, 1].includes(+${x}), [NaN, 1].indexOf(+${x}), new Array(${x}).length].join()`
  const src = keepers.map(([pre, decl, x], i) => `${pre}\nexport const f${i} = (k) => { const a = new Uint16Array([3, 2, 0, 5]); ${decl}; return ${asks(x)} }`).join('\n')
  const want = oracle(src)
  for (const optimize of levels(0, 2, 'size', 'speed')) {
    const got = jz(src, { optimize }).exports
    for (let i = 0; i < keepers.length; i++) for (const k of [1, 2, 4, -1]) ok(got[`f${i}`](k) === want[`f${i}`](k), `${keepers[i][2]} at ${k}, ${optimize}: ${got[`f${i}`](k)}, not ${want[`f${i}`](k)}`)
  }
})
