// A population of rows whose shape the program changes: an array of typed rows built one way
// (a literal, Array.from, map, concat, a spread, slots filled in a loop, pushes) and then, or not,
// changed another (a store through an alias, a parameter, a field, a closure or a callback; a row
// of another length, element type or kind; null, a string, a record; the array grown, shrunk,
// reversed, reassigned), read in a nest `tables[i][key]` under each key form: a byte, a wider or
// signed or float element, arithmetic that leaves the row (`buf[k] + 1`, `* 2`, `| 256`, a
// fraction, a negative, NaN, a string), the loop's counters, a literal at and past the end. Each
// module fills, sums, counts the reads that miss (`=== undefined`) and sums one row with its
// misses marked, against Node: a read past a row's length is undefined (ECMA-262 10.4.5.15
// TypedArrayGetElement; 10.4.2 for an Array), and a row is what was last stored there.
//
// A compiler that takes the rows for one shape (one length, one element type, all present) from
// how the array was built reads past a shorter row, reads another type's bytes or loads a row
// that is not one. On the tree before the fixes this population came with (main 28e8b5a84), 7 of
// its 3,640 answers differed: the read of a row its literal left out, at every level.
import test from 'tst'
import { levels } from './_matrix.js'
import { modules, sampled } from './_population.js'

const LEVELS = levels(0, 1, 2, true, 3, 'size', 'speed')

const ONE = 'Array.from({ length: 3 }, () => new Float32Array(256))'
const prog = ({ make = ONE, after = '', key = 'buf[k]', buf = 'Uint8Array', pre = '', mask = 255, inFill = '', decl = 'const', T = 'tables', edge = 'buf[0] = 255; buf[1] = 0; buf[2] = 128' } = {}) => `const buf = new ${buf}(64)
${pre}
${decl} tables = ${make}
${after}
export let fill = () => { for (let i = 0; i < 64; i++) buf[i] = (i * 37 + 11) & ${mask}
  ${edge}
  ${inFill}
  for (let t = 0; t < ${T}.length; t++) { const row = ${T}[t]; if (row && typeof row !== 'string') for (let j = 0; j < row.length; j++) row[j] = t + j / 256 } }
export let sum = () => { let s = 0
  for (let k = 0; k < 64; k++) for (let i = 0; i < ${T}.length; i++) s += ${T}[i][${key}]
  return s }
export let cnt = () => { let c = 0
  for (let k = 0; k < 64; k++) for (let i = 0; i < ${T}.length; i++) if (${T}[i][${key}] === undefined) c++
  return c }
export let one = () => { let s = 0
  for (let k = 0; k < 64; k++) { const i = 1, v = ${T}[1][${key}]; s += v === undefined ? -1000 : v }
  return s }`
const after = {
  base: '',
  paramAlias: 'const put = (a, i, v) => { a[i] = v }\nput(tables, 1, new Float32Array(100))',
  nameAlias: 'const al = tables; al[2] = new Float32Array(10)',
  field: 'const o = { t: tables }; o.t[0] = new Float32Array(7)',
  closure: 'const setter = () => { tables[0] = new Float32Array(5) }\nsetter()',
  unshift: 'tables.unshift(new Float32Array(3))',
  subarray: 'tables[0] = tables[0].subarray(0, 100)',
  slice: 'tables[2] = tables[2].slice(10)',
  u8same: 'tables[1] = new Uint8Array(256)',
  f64same: 'tables[1] = new Float64Array(256)',
  f64bytes: 'tables[1] = new Float64Array(128)',
  u8bytes: 'tables[1] = new Uint8Array(1024)',
  i16bytes: 'tables[1] = new Int16Array(512)',
  fromBuffer: 'tables[1] = new Float32Array(new ArrayBuffer(64))',
  fromArray: 'tables[1] = new Float32Array([1, 2, 3])',
  fromTyped: 'tables[1] = new Float32Array(new Uint8Array(40))',
  viaLet: 'let n = 256; n = 100; tables[1] = new Float32Array(n)',
  destructure: ';[tables[0], tables[1]] = [new Float32Array(2), new Float32Array(3)]',
  other: 'const other = [new Float32Array(12)]\ntables[1] = other[0]',
  otherSpread: 'const other = [new Float32Array(12)]\ntables.push(...other)',
  spliceIn: 'tables.splice(0, 0, new Float32Array(4), new Float32Array(256))',
  len: 'tables.length = 5',
  lenShort: 'tables.length = 1; tables.push(new Float32Array(2))',
  nul: 'tables[1] = null',
  arr: 'tables[1] = [1, 2, 3]',
  str: "tables[1] = 'abcdef'",
  obj: 'tables[1] = { 5: 1 }',
  num: 'tables[1] = 7',
  runtime: 'tables[buf.length & 1] = buf.length > 100 ? new Float32Array(256) : new Float32Array(1)',
  popPush: 'tables.pop(); tables.push(new Float32Array(1))',
  reverse: 'tables.reverse(); tables.sort((a, b) => a.length - b.length)',
  copyWithin: 'const o2 = [new Float32Array(3), new Float32Array(256), new Float32Array(256)]\nfor (let i = 0; i < 3; i++) tables[i] = o2[(i + 1) % 3]',
  forOf: 'let q = 0; for (const t of tables) { if (q === 1) tables[q] = new Float32Array(q + 1); q++ }',
  forEach: 'tables.forEach((t, i, all) => { if (i === 2) all[i] = new Float32Array(6) })',
  swapFn: 'const sw = (xs) => { const t = xs[0]; xs[0] = new Float32Array(1); xs[2] = t }\nsw(tables)',
  ternaryStore: 'const pick = (c) => c ? new Float32Array(256) : new Float32Array(255)\ntables[1] = pick(buf.length > 100)',
  nested: 'const wrap = [tables]; wrap[0][1] = new Float32Array(20)',
  objAssign: 'Object.assign(tables, [new Float32Array(1)])',
  at: 'const g = (a) => { a[a.length - 1] = new Float32Array(31) }\ng(tables)',
  whileStore: 'let w = 0; while (w < 3) { tables[w] = new Float32Array(254 + w); w++ }',
  compound: 'tables[1] ||= new Float32Array(3); tables[3] ??= new Float32Array(3)',
  logical: 'tables[2] &&= new Float32Array(9)',
}
const make = {
  concat: `${ONE}.concat([new Float32Array(3)])`,
  mapSwap: `${ONE}.map((a, i) => i === 1 ? new Float32Array(5) : a)`,
  mapSame: `${ONE}.map(a => a)`,
  mapNew: `[0, 1, 2].map(i => new Float32Array(256 >> i))`,
  twoReturns: 'Array.from({ length: 3 }, (_, i) => { if (i === 1) return new Float32Array(9); return new Float32Array(256) })',
  ternary: 'Array.from({ length: 3 }, (_, i) => i < 2 ? new Float32Array(256) : new Float32Array(255))',
  spread: `[...${ONE}, new Float32Array(4)]`,
  hole: '[new Float32Array(256), , new Float32Array(256)]',
  literalSame: '[new Float32Array(256), new Float32Array(256), new Float32Array(256)]',
  literalDiff: '[new Float32Array(256), new Float32Array(256), new Float64Array(128)]',
  slice: `${ONE}.slice(1).concat([new Float32Array(2)])`,
  filter: `[new Float32Array(256), new Float32Array(3)].filter(a => a.length < 400)`,
  flat: `[[new Float32Array(256)], [new Float32Array(3)]].flat()`,
  fromArr: `Array.from([new Float32Array(256), new Float32Array(3)])`,
  arrayOf: `Array.of(new Float32Array(256), new Float32Array(3))`,
  newArray: 'new Array(3)',
}
const withPre = {
  fnCount: { pre: 'const mk2 = (n) => new Float32Array(n)', make: '[mk2(256), mk2(256), mk2(8)]' },
  rec: { pre: 'const rec = (d) => d > 0 ? rec(d - 1) : new Float32Array(d + 9)', make: '[rec(2), rec(1)]' },
  recMix: { pre: 'const rec = (d) => d > 0 ? rec(d - 1) : d < 0 ? new Float32Array(256) : new Float32Array(9)', make: 'Array.from({ length: 3 }, (_, i) => rec(i))' },
  shared: { pre: 'const shared = new Float32Array(30)', make: 'Array.from({ length: 3 }, () => shared)' },
  named: { pre: 'const mk = (_, i) => new Float32Array(i ? 256 : 10)', make: 'Array.from({ length: 3 }, mk)' },
  letCount: { pre: 'let n = 256', make: 'Array.from({ length: 3 }, () => new Float32Array(n))', after: 'n = 3; tables[1] = new Float32Array(n)' },
  letCountCb: { pre: 'let n = 256', make: 'Array.from({ length: 3 }, () => { n -= 50; return new Float32Array(n) })' },
  inFill: { inFill: 'tables[2] = new Float32Array(buf[3] & 7)' },
  inFillSame: { inFill: 'tables[2] = new Float32Array(256)' },
  reassigned: { decl: 'let', after: 'tables = [new Float32Array(3)]' },
  reassignedIn: { decl: 'let', inFill: 'tables = [new Float32Array(3), new Float32Array(256)]' },
  objHeld: { pre: `const st = { tables: ${ONE} }`, make: 'st.tables', T: 'st.tables', after: 'st.tables[1] = new Float32Array(17)' },
  objHeld2: { pre: `const st = { tables: ${ONE} }`, make: '0', T: 'st.tables', after: 'st.tables = [new Float32Array(17), new Float32Array(256)]' },
  slotFill: { make: 'new Array(3)', after: 'for (let i = 0; i < 3; i++) tables[i] = new Float32Array(i === 2 ? 100 : 256)' },
  slotFillSame: { make: 'new Array(3)', after: 'for (let i = 0; i < 3; i++) tables[i] = new Float32Array(256)' },
  slotFillPart: { make: 'new Array(3)', after: 'for (let i = 0; i < 2; i++) tables[i] = new Float32Array(256)' },
  pushLoop: { make: '[]', after: 'for (let i = 0; i < 3; i++) tables.push(new Float32Array(256 - i))' },
  pushLoopSame: { make: '[]', after: 'for (let i = 0; i < 3; i++) tables.push(new Float32Array(256))' },
  two: { pre: `const a1 = ${ONE}, a2 = [new Float32Array(3), new Float32Array(3)]`, make: 'buf.length > 100 ? a1 : a2' },
  twoFn: { pre: `const a1 = ${ONE}, a2 = [new Float32Array(3), new Float32Array(3)]\nconst pickT = (c) => c ? a2 : a1`, make: 'pickT(buf.length < 100)' },
}
const keys = {
  u16: { buf: 'Uint16Array', mask: 1023 }, i8: { buf: 'Int8Array' }, clamped: { buf: 'Uint8ClampedArray', mask: 1023 }, i16: { buf: 'Int16Array', mask: 65535 },
  f32: { buf: 'Float32Array', edge: 'buf[0] = 1.5; buf[1] = -0; buf[2] = 255.999; buf[3] = NaN; buf[4] = 256' },
  u32: { buf: 'Uint32Array', edge: 'buf[0] = 4294967295; buf[1] = 256; buf[2] = 4294967040' },
  plus1: { key: 'buf[k] + 1' }, times2: { key: 'buf[k] * 2' }, minus1: { key: 'buf[k] - 1' }, half: { key: 'buf[k] / 2' }, neg: { key: '-buf[k]' },
  or256: { key: 'buf[k] | 256' }, not: { key: '~buf[k]' }, shl: { key: 'buf[k] << 1' }, shr: { key: 'buf[k] >> 1' }, plusHalf: { key: 'buf[k] + 0.5' },
  and1ff: { key: '(buf[k] * 3) & 0x1ff' }, mod300: { key: '(buf[k] * 7) % 300' }, oob: { key: 'buf[k + 60]' }, sq: { key: 'buf[k] ** 2' }, orElse: { key: 'buf[k] || 300' },
  k5: { key: 'k * 5' }, km1: { key: 'k - 1' }, k2: { key: 'k / 2' }, kmod: { key: '(k * 9) % 257' }, tern: { key: 'buf[k] === 255 ? 256 : buf[k]' },
  min: { key: 'Math.min(buf[k], 256)' }, max: { key: 'Math.max(buf[k], 256)' }, abs: { key: 'Math.abs(buf[k] - 300)' }, xor: { key: 'buf[k] ^ 256' }, ushr: { key: 'buf[k] >>> 0' },
  dbl: { key: 'buf[k] + buf[k]' }, strKey: { key: "'' + buf[k]" }, strKey2: { key: 'String(buf[k] + 1)' }, len: { key: 'buf.length * 4 + k' }, lenOf: { key: 'tables[0].length - k' },
  lenOf0: { key: 'tables[i].length - 1 - k' }, lenOfEq: { key: 'tables[i].length' }, i: { key: 'i * 128' }, round: { key: 'Math.round(buf[k] * 1.004)' }, floor: { key: 'Math.floor(buf[k] * 1.01)' },
  trunc: { key: 'Math.trunc(buf[k] - 0.5)' }, toInt: { key: '(buf[k] + 0.7) | 0' }, bool: { key: 'buf[k] > 100' }, undef: { key: 'undefined' }, nan: { key: 'NaN' }, inf: { key: 'Infinity' },
  negZero: { key: '-0' }, big: { key: '4294967296 + buf[k]' }, twoP31: { key: '2147483648' }, lit256: { key: '256' }, lit255: { key: '255' },
}

const rows = [
  ...Object.entries(after).map(([k, v]) => ({ name: `rows changed after: ${k}`, src: prog({ after: v }) })),
  ...Object.entries(make).map(([k, v]) => ({ name: `rows made by: ${k}`, src: prog({ make: v, after: k === 'newArray' ? 'tables[0] = new Float32Array(256); tables[2] = new Float32Array(256)' : '' }) })),
  ...Object.entries(withPre).map(([k, v]) => ({ name: `rows: ${k}`, src: prog(v) })),
  ...Object.entries(keys).map(([k, v]) => ({ name: `a key: ${k}`, src: prog(v) })),
]

test(sampled(`row shapes population: ${rows.length} modules of typed rows built, changed and keyed each way, against Node`), () => modules('row shapes', rows, { configs: LEVELS }))
