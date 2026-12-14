// A population of receivers read out of an array: a row, a typed row or a record that may be
// missing, the key a fraction, a hull of indices or past the end, the record's fields stored. A
// loop that never runs reads no row, a read under an arm no round takes reads none, and a read of
// a missing row throws where the program reaches it and not before: after what the rounds before
// it did, and after the key's own effects (ECMA-262 13.3.2 Property Accessors: the base and the
// key are evaluated, then RequireObjectCoercible throws for undefined; 14.7.4 a for statement's
// body runs while its test holds). A key that is no array index reads a property the row lacks:
// undefined (10.4.2 an Array's own index keys are the canonical numeric strings of integers;
// 10.4.5.15 TypedArrayGetElement is undefined where IsValidIntegerIndex is false). A record read
// from an array is the receiver of its field stores: a store through one name shows through
// another, and a field holds what was stored whatever was there (a fraction after integers, a
// value past 2^31, NaN, -0, a string, undefined).
//
// A compiler that hoists a row's load out of its loop loads a missing row the loop never read,
// one that keys rows by an integer hull takes a fraction's truncation, one that holds a field in
// a narrow local keeps the integer, and one that takes an index inside the length for a cell that
// holds a value loads through a hole: on the tree before the fixes this population came with
// (main 28e8b5a84), 644 of its 9,016 answers differed from Node's.
import test from 'tst'
import { levels } from './_matrix.js'
import { modules, sampled } from './_population.js'

const LEVELS = levels(0, 1, 2, true, 3, 'size', 'speed')

// a missing receiver, no round, an arm no round takes
const missing = `const rows = [[1, 2, 3], undefined, [4, 5, 6]]
const tabs = [new Float64Array([1, 2, 3]), undefined, new Float64Array([4, 5, 6])]
const objs = [{ p: new Float64Array([1, 2, 3]), n: 3 }, undefined, { p: new Float64Array([7, 8, 9]), n: 3 }]
const st = { n: 0, k: 1 }
export const zeroRounds = () => { let s = 0; const k = 1; for (let i = 0; i < 0; i++) s += rows[k][i]; return s }
export const zeroTyped = () => { let s = 0; for (let i = 0; i < st.n; i++) s += tabs[1][i]; return s }
export const zeroObj = () => { let s = 0; for (let i = 0; i < st.n; i++) s += objs[1].p[i] * objs[1].n; return s }
export const zeroWhile = () => { let s = 0, i = 3; while (i < 3) { s += tabs[st.k][i]; i++ } return s }
export const first = () => { let s = 0; try { for (let i = 0; i < 3; i++) s += rows[1][i] } catch (e) { return 'threw ' + s } return s }
export const firstTyped = () => { let s = 5; try { for (let i = 0; i < 3; i++) s += tabs[st.k][i] } catch (e) { return 'threw ' + s } return s }
export const firstObj = () => { let s = 5; try { for (let i = 0; i < 3; i++) s += objs[st.k].p[i] } catch (e) { return 'threw ' + s } return s }
export const late = () => { let s = 0, k = 0; try { for (let i = 0; i < 3; i++) { s += tabs[k][i]; if (i === 1) k = 1 } } catch (e) { return 'threw ' + s } return s }
export const arm = () => { let s = 0; for (let i = 0; i < 4; i++) { if (i > 5) s += tabs[1][0]; s += i } return s }
export const armObj = () => { let s = 0; for (let i = 0; i < 4; i++) { if (i === 9) s += objs[1].p[0]; s += objs[0].p[1] * i } return s }
export const guarded = () => { let s = 0; const r = tabs[1]; for (let i = 0; i < 3; i++) { if (r === undefined) { s -= 1; continue } s += r[i] } return s }
export const second = () => { let s = 0; try { for (let i = 0; i < 6; i++) { s += tabs[0][i % 3]; s += tabs[i][0] } } catch (e) { return 'threw ' + s } return s }
export const both = () => { let s = 0; try { for (let i = 0; i < 3; i++) { s += objs[0].p[i]; if (i > 0) s += objs[1].n } } catch (e) { return 'threw ' + s } return s }
export const inner = () => { let s = 0; try { for (let j = 0; j < 3; j++) for (let i = 0; i < 3; i++) s += tabs[j][i] * objs[2].p[i] } catch (e) { return 'threw ' + s } return s }
export const good = () => { let s = 0; for (let j = 0; j < 2; j++) for (let i = 0; i < 3; i++) s += tabs[j * 2][i] * objs[2].p[i] + objs[0].n; return s }
export const repeated = () => { let s = 0; for (let i = 0; i < 3; i++) { const a = objs[0].p[0]; if (i === 1) s += objs[0].p[0] * 10; s += a + objs[2].p[i] } return s }
export const optional = () => { let s = 0; for (let i = 0; i < 3; i++) s += objs[1]?.p[i] ?? -1; return s }
export const nullTest = () => { let s = 0; for (let i = 0; i < 3; i++) { const o = objs[i]; s += o ? o.p[i] + o.n : -100 } return s }`

// a key of a hull of indices under a receiver that may be missing
const keyed = `const rows = [[10, 11, 12, 13], undefined, [20, 21, 22, 23]]
const trows = [new Float64Array([1, 2, 3, 4]), undefined, new Float64Array([5, 6, 7, 8])]
const bytes = new Uint8Array([0, 1, 2, 3, 4, 5, 6, 7])
const j0 = { j: 0 }
export const half = () => { let s = ''; for (let j = 0; j < 8; j++) s += rows[0][bytes[j] / 2] + ','; return s }
export const tHalf = () => { let s = ''; for (let j = 0; j < 8; j++) s += trows[0][bytes[j] / 2] + ','; return s }
export const tHalf2 = () => { let s = ''; for (let j = 0; j < 8; j++) s += trows[j0.j][bytes[j] * 0.5] + ','; return s }
export const shr = () => { let s = ''; for (let j = 0; j < 8; j++) s += rows[2][bytes[j] >> 1] + ',' + trows[2][bytes[j] >> 1] + ','; return s }
export const mod = () => { let s = ''; for (let j = 0; j < 8; j++) s += rows[0][j % 2.5] + ',' + trows[0][j % 2.5] + ','; return s }
export const cond = () => { let s = ''; for (let j = 0; j < 8; j++) s += rows[0][j > 2 ? 1.5 : 2] + ',' + trows[0][j > 2 ? 1.5 : 2] + ','; return s }
export const mn = () => { let s = ''; for (let j = 0; j < 8; j++) s += rows[0][Math.min(j, 2.5)] + ',' + trows[2][Math.min(j, 2.5)] + ','; return s }
export const and = () => { let s = ''; for (let j = 0; j < 8; j++) s += rows[0][j & 3] + ',' + trows[0][j & 7] + ','; return s }
export const sq = () => { let s = ''; for (let j = 0; j < 8; j++) s += rows[0][Math.sqrt(bytes[j])] + ',' + trows[0][Math.sqrt(bytes[j])] + ','; return s }
export const third = () => { let s = ''; for (let j = 0; j < 8; j++) s += rows[2][bytes[j] / 3] + ',' + trows[2][j / 3] + ','; return s }
export const byteKey = () => { let s = ''; for (let j = 0; j < 8; j++) s += rows[j & 2][bytes[j]] + ',' + trows[j & 2][bytes[j]] + ','; return s }
export const incr = () => { let j = 0, s = 0; while (j < 4) s += rows[0][j++] + trows[2][j & 3]; return s + j }
export const order = () => { let n = 0; try { rows[1][n++ & 3] } catch (e) { return 'threw ' + n } return n }
export const order2 = () => { let n = 0; const key = () => { n++; return 2 }; try { return rows[1][key() & 3] } catch (e) { return 'threw ' + n } }
export const order3 = () => { let n = 0; try { return trows[1][bytes[n++]] } catch (e) { return 'threw ' + n } }
export const order4 = () => { let n = 0; try { return trows[j0.j + 1][bytes[n += 2] & 3] } catch (e) { return 'threw ' + n } }
export const missOpt = () => { let s = ''; for (let j = 0; j < 4; j++) s += rows[j & 1]?.[bytes[j]] + ',' + trows[j & 1]?.[bytes[j] & 3] + ','; return s }
export const big = () => { let s = ''; for (let j = 0; j < 8; j++) s += rows[0][bytes[j] * 536870912] + ',' + trows[0][bytes[j] * 1073741824] + ','; return s }
export const neg = () => { let s = ''; for (let j = 0; j < 8; j++) s += rows[0][bytes[j] - 1] + ',' + trows[0][bytes[j] - 1] + ','; return s }
export const frac = () => { let s = ''; for (let j = 0; j < 8; j++) s += rows[0][(bytes[j] & 3) + 0.5] + ',' + trows[0][(bytes[j] & 3) * 1.5] + ','; return s }
export const boolKey = () => { let s = ''; for (let j = 0; j < 4; j++) s += rows[0][j > 1] + ',' + trows[0][+(j > 1)] + ','; return s }
export const nanKey = () => { let s = ''; for (let j = 0; j < 4; j++) s += rows[0][bytes[j] / bytes[0]] + ',' + trows[0][bytes[0] / bytes[0]] + ','; return s }
export const store = () => { const r = [[0, 0, 0, 0], undefined]; const t = [new Float64Array(4), undefined]; for (let j = 0; j < 8; j++) { r[0][bytes[j] / 2] = j; t[0][bytes[j] / 2] = j } return r[0].join() + '|' + t[0].join() }`

// a record read from an array is the receiver of its field stores
const stored = `const chans = new Array(2)
for (let c = 0; c < 2; c++) chans[c] = { k0: 10, k1: 10, sum: 0 }
const step = (c, v) => { const ch = chans[c]; ch.k0 = ch.k0 + v; ch.sum += ch.k0 >> 1; return ch.k0 }
export const ints = () => { let s = 0; for (let i = 0; i < 5; i++) s += step(i & 1, i * 3); return s + chans[0].sum + chans[1].sum }
export const fracs = () => { const ch = chans[1]; ch.k0 = 0.5; ch.k1 = ch.k0 * 3; return ch.k0 + ch.k1 }
export const after = () => { const ch = chans[1]; return ch.k0 + ',' + ch.k1 + ',' + (ch.k0 | 0) + ',' + step(1, 0.25) }
export const big = () => { const ch = chans[0]; ch.k0 = 4294967296; ch.k1 = -2147483649; ch.sum = 2 ** 53; return ch.k0 + ch.k1 + ch.sum }
export const afterBig = () => { const ch = chans[0]; return ch.k0 + ',' + ch.k1 + ',' + ch.sum + ',' + step(0, 1) }
export const nan = () => { const ch = chans[1]; ch.k1 = NaN; ch.k0 = -0; return Object.is(ch.k0, -0) + ' ' + ch.k1 + ' ' + (1 / ch.k0) }
export const str = () => { const ch = chans[0]; ch.k0 = 'x'; return typeof ch.k0 + ch.k0 + step(0, 1) }
export const undef = () => { const ch = chans[1]; ch.k1 = undefined; return typeof ch.k1 + (ch.k1 === undefined) }
const slots = new Array(3)
slots[0] = { a: 1, b: 2 }; slots[2] = { a: 3, b: 4 }
export const hole = () => { let s = ''; for (let i = 0; i < 3; i++) { try { const o = slots[i]; o.a = o.a * 1.5; s += o.a + ',' } catch (e) { s += 'threw,' } } return s }
export const holeRead = () => { let s = 0; for (let i = 0; i < 3; i += 2) { const o = slots[i]; s += o.a + o.b } return s }
const two = [{ a: 1, b: 2 }, { b: 5, a: 6 }, { a: 7 }]
export const shapes = () => { let s = ''; for (let i = 0; i < 3; i++) { const o = two[i]; o.a = o.a + 0.5; o.b = i; s += o.a + ':' + o.b + ',' } return s }
const cs = new Array(2)
cs[0] = { v: 1 }; cs[1] = { v: 2 }
const bump = (i, d) => { const c = cs[i]; c.v += d; return c.v }
export const wide = () => bump(0, 2147483647) + ',' + bump(1, -2147483650) + ',' + bump(0, 0.5) + ',' + bump(1, 1e300)
export const wideAfter = () => cs[0].v + ',' + cs[1].v + ',' + (cs[0].v | 0) + ',' + (cs[1].v > 1e299)
const ali = new Array(2)
ali[0] = { v: 1 }; ali[1] = ali[0]
export const aliased = () => { const a = ali[0], b = ali[1]; a.v = 5; b.v += 0.25; return a.v + ',' + b.v + ',' + ali[0].v }
const mix = new Array(2)
mix[0] = { v: 1 }; mix[1] = null
export const nullSlot = () => { let s = ''; for (let i = 0; i < 2; i++) { try { const o = mix[i]; o.v = o.v + 2.5; s += o.v } catch (e) { s += 'threw' } } return s }`

// What a cell inside an array's length holds, by what is done with it: eleven kinds of element,
// seven arrays of each (a literal with an elision, a count left unfilled, a length written, a
// store past the end: a hole at 1; undefined and null stored there; none missing), and what a
// program does through the element (a store, a compound store, a call, a length, a read), over
// a loop the array's length bounds. The walk runs to the missing cell and throws there where the
// use needs a receiver, after the cells before it (ECMA-262 13.3.2.1, 13.15.2: the receiver is
// evaluated and tested before the value is). Two forms: the use a statement of the loop, which
// the loop's bound holds inside the length for the compiler too, and the use's value in a string.
const KINDS = {
  typed: ['new Float64Array(2)', ['$[0] = 1', '$.fill(2)', '$[1] += 1', '$.length', '$.set([1, 2])', '$[0]']],
  ints: ['new Int32Array(2)', ['$[0] = 1', '$[1]++', '$.length', '$.indexOf(0)']],
  map: ['new Map()', ['$.set(1, 2)', '$.get(1)', '$.size', '$.has(1)', '$.clear()']],
  set: ['new Set()', ['$.add(1)', '$.size', '$.has(1)', '$.delete(1)']],
  arr: ['[1, 2]', ['$[0] = 1', '$.push(3)', '$.length', '$.pop()', '$[1]++', '$.length = 0']],
  str: ["'ab'", ['$.length', '$.charCodeAt(0)', '$.slice(1)', '$[0]', "$.indexOf('b')"]],
  obj: ['{ a: 1, b: 2 }', ['$.a = 2', '$.a += 1', '$.b++', '$.a', "$['b'] = 3"]],
  fn: ['((x) => x + 1)', ['$(1)', '$.call(null, 1)']],
  num: ['1.5', ['$.toFixed(1)', '$ + 1', '$.toString()']],
  big: ['5n', ['$ + 1n', '$.toString()']],
  bool: ['true', ['$.toString()', '!$']],
}
const MAKERS = {
  lit: v => `[${v}, , ${v}]`,
  cnt: v => `(() => { const a = new Array(3); a[0] = ${v}; a[2] = ${v}; return a })()`,
  len: v => `(() => { const a = [${v}]; a.length = 3; a[2] = ${v}; return a })()`,
  past: v => `(() => { const a = [${v}]; a[2] = ${v}; return a })()`,
  und: v => `[${v}, undefined, ${v}]`,
  nul: v => `[${v}, null, ${v}]`,
  full: v => `[${v}, ${v}, ${v}]`,
}
const cells = Object.entries(KINDS).flatMap(([kind, [v, uses]]) => [['a statement', (name, pre, recv, use) =>
  `export const ${name} = () => { ${pre}let n = 0; for (let i = 0; i < ${recv}.length; i++) { ${use}; n++ } return n }`],
['a value', (name, pre, recv, use) =>
  `export const ${name} = () => { ${pre}let s = ''; for (let i = 0; i < ${recv}.length; i++) s += String(${use}) + '|'; return s }`]].map(([form, fn]) => ({
  name: `a cell holding ${kind}, its use ${form}`,
  src: Object.entries(MAKERS).flatMap(([maker, mk]) => [`const g_${maker} = ${mk(v)}`, ...uses.flatMap((use, j) => [
    fn(`${maker}_${j}`, '', `g_${maker}`, use.replaceAll('$', `g_${maker}[i]`)),
    fn(`${maker}_${j}_local`, `const t = ${mk(v)}; `, 't', use.replaceAll('$', 't[i]'))])]).join('\n'),
})))

test(sampled('element receivers population: a row or a record read out of an array, missing, keyed and stored, against Node'), () => modules('element receivers', [
  { name: 'a missing receiver a loop may not reach', src: missing },
  { name: 'a key that is a fraction, a hull or past the end', src: keyed },
  { name: "a record read from an array, its fields stored", src: stored },
  ...cells,
], { configs: LEVELS }))
