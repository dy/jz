// A class's accessor is code of the program that no call names: `o.kind` runs a getter and
// `o.kind = v` a setter (ECMA-262 10.1.8.1 OrdinaryGetWithOwnDescriptor step 7, 10.1.9.2
// OrdinarySetWithOwnDescriptor step 7), which may throw, store what the function holds in a
// local (a module variable, a captured binding, a field, an array's element or length) or read
// it. Each program puts one in the way of a pass that keeps something across a statement: a
// `try` whose body throws nowhere else, a loop's bound and its loads, a held field or cell, a
// carried recurrence, a divisor, a dead store, a refinement. The receiver is of one class, of
// two that both have the accessor, of two of which one has a plain field of its name, and of
// two that a base makes and a derived class gives the accessor. Expected: Node's answers.
//
// The compiler asks the question in one place (src/evaluation-effects.js runsImplicitly). On
// the tree before it did (main 56277f758), 876 of the 7,866 answers these programs gave at
// levels 0, 2, size and speed differed: where the receiver was not known to be of one class,
// `catch` and `finally` around the access were dropped, and bounds, loads, cells and fields
// kept across it.
import test from 'tst'
import { levels } from './_matrix.js'
import { population, sampled } from './_population.js'

// name: [getter, setter, what `f(i)` does with `o`, the module's own bindings]
const PROGRAMS = {
  readThrow: [`throw new RangeError('no')`, '', 'let s = 0; try { s = o.kind } catch (e) { s = 100 } return s'],
  readThrowFinally: [`throw new RangeError('no')`, '', 'let s = 0; try { try { s = o.kind } finally { s += 5 } } catch (e) { s += 100 } return s'],
  storeThrow: ['return 1', `throw new RangeError('no')`, 'let s = 0; try { o.kind = 1 } catch (e) { s = 100 } return s'],
  storeThrowIf: ['return 1', `throw new RangeError('no')`, 'let s = 0; try { if (i > 0) o.kind = 1 } catch (e) { s = 100 } return s'],
  storeThrowFinally: ['return 1', `throw new RangeError('no')`, 'let s = 0; try { try { o.kind = 1 } finally { s += 5 } } catch (e) { s += 100 } return s'],
  updateThrow: ['return 1', `throw new RangeError('no')`, 'let s = 0; try { o.kind++ } catch (e) { s = 100 } return s'],
  addThrow: [`throw new RangeError('no')`, '', 'let s = 0; try { o.kind += 2 } catch (e) { s = 100 } return s'],
  compound: ['t = 50; return 2', '', 't = 1; t += o.kind; return t', 'let t = 1'],
  compoundLocal: ['return this.f()', '', 'let t = 1; o.f = () => { t = 50; return 2 }; t += o.kind; return t'],
  compoundEl: ['a[1] = 50; return 2', '', 'a[1] = 2; a[1] += o.kind; return a[1]', 'const a = [1, 2, 3]'],
  binary: ['t = 50; return 2', '', 't = 1; const r = t + o.kind + t; return r', 'let t = 1'],
  callArg: ['t = 50; return 2', '', 't = 1; return h(t, o.kind, t)', 'let t = 1; const h = (a, b, c) => a * 10000 + b * 100 + c'],
  moduleScalar: ['t = t + 1; return 2', '', 't = 1; let s = 0; for (let j = 0; j < 6; j++) { s += t * 10; s += o.kind } return s + t', 'let t = 1'],
  moduleBound: ['if (t > 3) t = t - 1; return 1', '', 't = 12; let s = 0; for (let j = 0; j < t; j++) s += o.kind; return s * 100 + t', 'let t = 1'],
  moduleInvariant: ['t = t + 1; return 2', '', 't = 3; let s = 0; for (let j = 0; j < 8; j++) { s += Math.sqrt(t * t + 2) ; s += o.kind } return s', 'let t = 1'],
  cut: ['if (a.length > 3) a.length = a.length - 1; return 1', '', 'a.length = 0; for (let j = 0; j < 8; j++) a.push(j + 1); let s = 0; for (let j = 0; j < a.length; j++) { s += o.kind; const v = a[j]; s += v === undefined ? 1000 : v } return s', 'const a = [1, 2, 3, 4, 5, 6, 7, 8]'],
  cutLen: ['if (a.length > 3) a.length = a.length - 1; return 1', '', 'a.length = 0; for (let j = 0; j < 8; j++) a.push(j + 1); const n = a.length; let s = 0; for (let j = 0; j < n; j++) { s += o.kind; const v = a[j]; s += v === undefined ? 1000 : v } return s', 'const a = [1, 2, 3, 4, 5, 6, 7, 8]'],
  growEl: ['a.push(7); return 1', '', 'a = [1, 2]; let s = 0; for (let j = 0; j < 4; j++) { a[0] = a[0] + 1; s += o.kind; s += a[0] * 10 + a.length } return s', 'let a = [1, 2]'],
  swap: ['const q = a; a = b; b = q; return 1', '', 'for (let j = 0; j < 4; j++) { a[j] = j; b[j] = 100 + j } let s = 0; for (let j = 0; j < 4; j++) { s += a[j]; s += o.kind; s += a[j] } return s', 'let a = new Float64Array(4), b = new Float64Array(4)'],
  cell: ['return this.f()', '', 'let t = 1; o.f = () => { t = t * 2; return 1 }; let s = 0; for (let j = 0; j < 5; j++) { s += t; s += o.kind; t = t + 1 } return s * 1000 + t'],
  refined: ['g = null; return 1', '', 'g = i > 1 ? { a: i } : null; let s = 0; if (g !== null) { s += g.a; s += o.kind; s += g === null ? 500 : g.a } return s', 'let g = null'],
  refinedStr: ['g = 5; return 1', '', `g = i > 1 ? 'abc' : 7; let s = 0; if (typeof g === 'string') { s += g.length; s += o.kind; s += typeof g === 'string' ? g.length : g * 10 } return s`, `let g = 'ab'`],
  sentinel: ['e = 0; return 1', '', 'const a = [3, 5, 9]; e = 0; let s = 0; for (let j = 0; j < 3; j++) { e = a[j]; if (e > 2) s += o.kind; s += e } return s', 'let e = 0'],
  field: ['this.k = this.k + 1; return this.k', 'this.k = v * 2', 'let s = o.k; s = s * 10 + o.kind; s = s * 10 + o.k; o.kind = 3; s = s * 10 + o.k; return s'],
  fieldLoop: ['this.k = this.k + 1; return 1', 'this.k = v', 'let s = 0; for (let j = 0; j < 5; j++) { s += o.k * 10; s += o.kind; o.k += 2 } return s + o.k'],
  fieldLoopStore: ['return 1', 'this.k = this.k + v', 'let s = 0; for (let j = 0; j < 5; j++) { o.k = o.k + 1; o.kind = j; s += o.k } return s + o.k'],
  dropped: ['t = t + 1; return 2', '', 't = 1; o.kind; const u = o.kind; return t', 'let t = 1'],
  spread: ['t = t + 1; return t', '', 't = 1; const q = [o.kind, t, o.kind, t]; return q[0] * 1000 + q[1] * 100 + q[2] * 10 + q[3]', 'let t = 1'],
  cond: ['t = t + 1; return t', '', 't = 1; const r = t > 0 ? o.kind : 0; return r * 10 + t', 'let t = 1'],
  shortAnd: ['t = t + 1; return t', '', 't = 1; const r = i > 1 && o.kind; return (r ? 100 : 0) + t', 'let t = 1'],
  index: ['t = t + 1; return 1', '', 't = 0; const r = a[t] + a[o.kind] + a[t]; a[t] = o.kind; return r * 1000 + a[1] * 10 + a[2]', 'let t = 1; const a = [10, 20, 30, 40]'],
  method: ['a[0] = a[0] + 1; return a[0]', '', 'a[0] = 4; const m = a.map(x => x + o.kind); return m[0] * 10000 + m[1] * 100 + m[2]', 'const a = [4, 2, 9]'],
  cmp: ['t = t + 1; return t', '', 't = 1; return (t < o.kind ? 1 : 0) + (o.kind > t ? 10 : 0) + (t === o.kind ? 100 : 0) + t * 1000', 'let t = 1'],
  carry: ['y[5] = y[5] + 100; y[3] = y[3] + 1; return 1', '', 'y.fill(0); y[0] = i; for (let j = 1; j < 12; j++) y[j] = y[j - 1] * 0.5 + o.kind; let s = 0; for (let j = 0; j < 12; j++) s = s * 0.9 + y[j]; return s', 'const y = new Float64Array(12)'],
  carryArr: ['y[2] = y[2] + 100; y[3] = y[3] + 1; return 1', '', 'for (let j = 0; j < 8; j++) y[j] = 0; y[0] = i; for (let j = 1; j < 8; j++) y[j] = y[j - 1] * 0.5 + o.kind; let s = 0; for (let j = 0; j < 8; j++) s = s * 0.9 + y[j]; return s', 'const y = [0, 0, 0, 0, 0, 0, 0, 0]'],
  reread: ['y[4] = y[4] + 100; return 1', '', 'for (let j = 0; j < 12; j++) y[j] = j; let s = 0; for (let j = 0; j < 12; j++) { const v = y[j]; s += o.kind; s = s * 0.5 + v + y[j] } return s', 'const y = new Float64Array(12)'],
  range: ['t = 1e10; return 1', '', 't = i & 3; let s = a[t]; s += o.kind; const v = a[t]; return s * 10 + (v === undefined ? 5 : v) + t % 7', 'let t = 0; const a = [1, 2, 3, 4]'],
  rangeCell: ['return this.f()', '', 'let t = i & 3; const a = [1, 2, 3, 4]; o.f = () => { t = t + 1e10; return 1 }; let s = a[t]; s += o.kind; const v = a[t]; return s * 10 + (v === undefined ? 5 : v) + t % 7'],
  divmod: ['M = M + 1; return 1', '', 'M = 5; let s = 0; for (let j = 0; j < 20; j++) { s = s * 0.5 + j % M; if (j === 7) s += o.kind } return s', 'let M = 5'],
  divmodAll: ['M = M + 1; return 1', '', 'M = 5; let s = 0; for (let j = 0; j < 20; j++) { s = s * 0.5 + j % M; s += o.kind } return s', 'let M = 5'],
  recip: ['M = M + 1; return 1', '', 'M = 4; let s = 0; for (let j = 0; j < 20; j++) { s = s * 0.5 + j / M; s += o.kind } return s', 'let M = 5'],
  probe: [`m.delete('a'); return 1`, '', `m.set('a', i + 1); let s = 0; if (m.has('a')) { s += o.kind; const v = m.get('a'); s += v === undefined ? 50 : v } return s`, 'const m = new Map()'],
  probeSet: [`m.set('a', 40); return 1`, '', `m.set('a', i + 1); let s = m.get('a'); s += o.kind; s += m.get('a'); return s`, 'const m = new Map()'],
  forward: ['t = 0; return 1', '', 't = i; const c = t > 1; let s = o.kind; if (c) s += 10; if (t > 1) s += 100; return s', 'let t = 1'],
  idxArr: ['ix[2] = 3; ix[3] = 2; return 1', '', 'ix[0] = 3; ix[1] = 2; ix[2] = 1; ix[3] = 0; let s = 0; for (let j = 0; j < 4; j++) { s = s * 3 + a[ix[j]]; s += o.kind } return s', 'const ix = [3, 2, 1, 0], a = [10, 20, 30, 40]'],
  constTrip: ['N = 2; return 1', '', 'N = 4; let s = 0; for (let j = 0; j < N; j++) { s = s * 10 + j; if (j === 1) s += o.kind } return s', 'let N = 4'],
  grown: ['a.push(9); return 1', '', 'a.length = 0; a.push(1); a.push(2); let s = 0; const n = a.length; s += o.kind; s = s * 10 + n; s = s * 10 + a.length; s = s * 10 + (a[2] ?? 0); return s', 'const a = [1, 2]'],
  square: ['t = t + 1; return t', '', 't = 1; const r = o.kind * o.kind; return r * 10 + t', 'let t = 1'],
  sameSub: ['t = t + 1; return t', '', 't = 1; const r = o.kind - o.kind; return r * 10 + t', 'let t = 1'],
  clamp: ['t = t + 1; return t', '', 't = i - 3; const r = o.kind < 0 ? 0 : o.kind; return r * 10 + t', 'let t = 1'],
  clampTwo: ['t = t + 1; return t', '', 't = i - 3; const r = o.kind > 1 ? 1 : o.kind < -1 ? -1 : o.kind; return r * 10 + t', 'let t = 1'],
  minMax: ['t = t + 1; return t', '', 't = i - 3; return Math.max(0, Math.min(2, o.kind)) * 10 + t', 'let t = 1'],
  abs: ['t = t + 1; return t', '', 't = i - 4; const r = o.kind < 0 ? -o.kind : o.kind; return r * 10 + t', 'let t = 1'],
  condFalse: ['t = t + 1; return t', '', 't = 1; const r = i > 3 ? o.kind : 5; return r * 10 + t', 'let t = 1'],
  condLoop: ['t = t + 1; return t', '', 't = 1; let r = 0; for (let j = 0; j < 6; j++) { r += j > i ? o.kind : 5 } return r * 10 + t', 'let t = 1'],
  ifStoreLoop: ['t = t + 1; return t', '', 't = 1; let m = 0; for (let j = 0; j < 6; j++) { if (j > i) m = o.kind } return m * 10 + t', 'let t = 1'],
  andPair: ['t = t + 1; return t', '', 't = 1; let r = 0; if (i > 2 && o.kind > 0) r = 5; return r * 10 + t', 'let t = 1'],
  orPair: ['t = t + 1; return t', '', 't = 1; let r = 0; if (i > 2 || o.kind > 7) r = 5; return r * 10 + t', 'let t = 1'],
  andVal: ['t = t + 1; return t', '', 't = 1; const r = o.kind && o.kind; return r * 10 + t', 'let t = 1'],
  nullish: ['t = t + 1; return t > 2 ? null : t', '', 't = i & 1; const r = o.kind ?? o.kind ?? 7; return r * 10 + t', 'let t = 1'],
  unused: ['t = t + 1; return t', '', 't = 1; const r = h(o.kind); return r * 10 + t', 'let t = 1; const h = (a) => 1'],
  twiceArg: ['t = t + 1; return t', '', 't = 1; const r = h(o.kind); return r * 10 + t', 'let t = 1; const h = (a) => a * a + a'],
  lateArg: ['t = t + 1; return t', '', 't = 1; const r = h(o.kind, t); return r * 10 + t', 'let t = 1; const h = (a, b) => b * 100 + a'],
  earlyArg: ['t = t + 1; return t', '', 't = 1; const r = h(t, o.kind); return r * 10 + t', 'let t = 1; const h = (a, b) => b * 100 + a'],
  pattern: ['t = t + 1; return t', '', 't = 1; const [a, b, c] = [o.kind, t, o.kind]; return a * 100 + b * 10 + c', 'let t = 1'],
  swapAssign: ['t = t + 1; return t', 't = t * 2 + v', 't = 1; let a = 1; [a, o.kind] = [o.kind, a]; return a * 100 + t', 'let t = 1'],
  update: ['t = t + 1; return t', 't = t * 10 + v', 't = 1; const r = o.kind++; const q = ++o.kind; return r * 1e5 + q * 1e3 + t', 'let t = 1'],
  updateLoop: ['t = t + 1; return t', 't = (t * 3 + v) % 1000', 't = 1; let r = 0; for (let j = 0; j < 5; j++) { o.kind += j; r += t } return r', 'let t = 1'],
  lenHeader: ['t = t + 1; return t > 6 ? [1] : [1, 2, 3, 4, 5, 6, 7, 8, 9]', '', 't = 1; let s = 0; for (let j = 0; j < o.kind.length; j++) s = s * 2 + j; return s * 10 + t', 'let t = 1'],
  elHeader: ['t = t + 1; return [t, t * 2, t * 3]', '', 't = 1; let s = 0; for (let j = 0; j < 3; j++) s = s * 7 + o.kind[j]; return s * 10 + t', 'let t = 1'],
  ofLoop: ['t = t + 1; return [t, t * 2, t * 3]', '', 't = 1; let s = 0; for (const x of o.kind) { s = s * 7 + x; t = t + 1 } return s * 10 + t', 'let t = 1'],
  whileT: ['t = t - 1; return t', '', 't = 5 + i; let s = 0, q = 0; while (o.kind > 0 && q++ < 20) { s = s * 2 + t } return s', 'let t = 1'],
  deadStore: ['return this.k', '', 'o.k = 1; const a = o.kind; o.k = 2; const b = o.kind; o.k = 3; return a * 100 + b * 10 + o.k'],
  deadStoreLoop: ['return this.k', '', 'let s = 0; for (let j = 0; j < 5; j++) { o.k = j; s = s * 3 + o.kind; o.k = j * 2 } return s + o.k'],
  keptRecord: ['last = this; return 1', '', 'last = null; let s = o.kind; const q = { a: i, b: 2 }; s += q.a + q.b; return s + (last === null ? 0 : last.k * 10)', 'let last = null'],
  freshArray: ['keep = [this.k, this.k + 1]; return keep', '', 'const a = o.kind; let s = 0; for (let j = 0; j < 40; j++) { const w = [j, j * 2, j * 3]; s += w[1] } a[0] = a[0] + 1; return s * 100 + keep[0] * 10 + keep[1]', 'let keep = null'],
  strCat: [`t = t + 1; return 'v' + t`, '', `t = 1; return o.kind + '-' + o.kind + '-' + t`, 'let t = 1'],
  jam: ['y[7] = y[7] + 1; return 1', '', 'y.fill(0); for (let j = 0; j < 8; j++) y[j] = j; for (let j = 0; j < 8; j++) y[j] = y[j] + o.kind; let s = 0; for (let j = 0; j < 8; j++) s = s * 0.5 + y[j]; return s', 'const y = new Float64Array(8)'],
  sumVec: ['y[7] = y[7] + 1; return 1', '', 'for (let j = 0; j < 8; j++) y[j] = j; let s = 0; for (let j = 0; j < 8; j++) { s += y[j] * o.kind } return s', 'const y = new Float64Array(8)'],
  minIdx: ['y[4] = -5; return 0', '', 'y[4] = 9; let m = 100, k = -1; for (let j = 0; j < 6; j++) { if (y[j] + o.kind < m) { m = y[j]; k = j } } return m * 10 + k', 'const y = [5, 3, 8, 1, 9, 2]'],
  fieldOther: ['w.n = w.n * 2; return w.q', '', 'w.n = 1; w.q = i; let s = 0; for (let j = 0; j < 5; j++) { w.n += 1; s += o.kind; w.q = w.n } return s * 100 + w.n', 'const w = { n: 1, q: 2 }'],
  valueOf: ['return { valueOf() { w.n = w.n * 2; return 3 } }', '', 'w.n = 1; let s = 0; for (let j = 0; j < 5; j++) { w.n += 1; s += o.kind * 2 } return s * 1000 + w.n', 'const w = { n: 1 }'],
}
const accessor = (name, g, s, fields = '') => `class ${name} { constructor(i) { ${fields}this.k = i; this.f = null } get kind() { ${g} } set kind(v) { ${s} } }`
const RECEIVERS = {
  'one class': [(g, s) => accessor('P', g, s), 'new P(i)'],
  'two classes': [(g, s) => accessor('P', g, s) + '\n' + accessor('Q', g, s, 'this.z = 1; '), 'i & 1 ? new P(i) : new Q(i)'],
  'a class and a field': [(g, s) => accessor('P', g, s) + '\nclass Q { constructor(i) { this.kind = i; this.k = i; this.f = null } }', 'i & 1 ? new P(i) : new Q(i)'],
  'derived classes': [(g, s) => `class B { constructor(i) { this.k = i; this.f = null } }
class P extends B { get kind() { ${g} } set kind(v) { ${s} } }
class Q extends B { constructor(i) { super(i); this.q = 1 } get kind() { ${g} } set kind(v) { ${s} } }`, 'i & 1 ? new P(i) : new Q(i)'],
}
const ARGS = [0, 1, 2, 3, 4, 5].map(i => [i])

for (const [receiver, [classes, make]] of Object.entries(RECEIVERS)) {
  const all = Object.entries(PROGRAMS).map(([name, [get, set, body, own]]) => ({
    name: `${name} through ${receiver}`, args: ARGS,
    src: `${own ? own + '\n' : ''}${classes(get, set)}\nexport let f = (i) => { const o = ${make}; ${body} }`,
  }))
  test(sampled(`implicit code: ${all.length} programs an accessor of ${receiver} runs in the middle of, against Node`), () => population(`implicit code, ${receiver}`, all,
    { configs: levels(0, true, 3, 'size'), chunk: 6, own: ['P', 'Q', 'B', 't', 'a', 'h', 'b', 'e', 'y', 'M', 'm', 'ix', 'N', 'last', 'keep', 'w'] }))
}

// What is held of a name or of memory (a test's narrowing, a loop's bound, a value kept in a local, an array kept as scalars)
// ends where code that may change it runs, and a class's accessor is one way among others: an object's, a conversion's method,
// an iterator, a spread, a function some value holds, a callback (src/evaluation-effects.js runsUnnamed). Each program takes
// such a fact, runs one of them, and uses the fact after it. An array stands beside each typed one: a read or a store past an
// end shows there. On the tree before one question told them all (main 608770359), a store past a typed array's end, a value
// kept across a getter and a scratch array's stale scalar were among the answers.
// The ways code runs: its declaration, around the change `W` it makes, and the expression that runs it.
const WAYS = {
  'a getter': [W => `const o = { get x() { ${W}; return 1 } }`, 'o.x'],
  'a setter': [W => `const o = { set x(v) { ${W} } }`, '(o.x = 1)'],
  "a class's getter": [W => `class P { constructor(v) { this.v = v } get x() { ${W}; return this.v } }\nconst o = new P(1)`, 'o.x'],
  "a class's setter": [W => `class P { constructor(v) { this.v = v } set x(v) { ${W} } }\nconst o = new P(1)`, '(o.x = 1)'],
  'valueOf': [W => `const o = { valueOf() { ${W}; return 1 } }`, '(o * 1)'],
  'toString': [W => `const o = { toString() { ${W}; return '1' } }`, '`${o}`.length'],
  'a key': [W => `const o = { toString() { ${W}; return 'k' } }, r = { k: 1 }`, 'r[o]'],
  'an iterator': [W => `const o = { [Symbol.iterator]() { let w = 0; return { next() { ${W}; return { done: w++ > 0, value: 1 } } } } }`, '[...o].length'],
  'a spread': [W => `const o = { get x() { ${W}; return 1 } }`, '({ ...o }).x'],
  'a call': [W => `const go = (w) => { if (w > 0) return go(w - 1); ${W}; return 1 }`, 'go(2)'],
  'a function of a table': [W => `const go = [(w) => { ${W}; return w }, (w) => w + 1]`, 'go[0](1)'],
  'a callback': [W => `const go = (w) => { ${W}; return w }`, '[1].map(go)[0]'],
}

// What is held: the state it is of, the change made to it, and the statements that hold it, the code run at `U`.
const TYPED = 'let i = 0\nconst a = new Float64Array(8), z = new Float64Array(200)', BYTES = 'let i = 0\nconst a = new Uint8Array(8), z = new Uint8Array(200)'
const PLAIN = 'let i = 0\nconst a = [1, 2, 3, 4, 5, 6, 7, 8]'
const FROM = 'i = n; let s = 0; for (let q = 0; q < 200; q++) z[q] = 5'
const HELD = {
  // a test's narrowing of a name
  'a test': [TYPED, 'i = 100', `${FROM}; if (i >= 0 && i < 8) { s += U; s += a[i] ?? 1000 } return s`],
  'a test of a word': [TYPED, 'i = 100', `${FROM.replace('i = n', 'i = n | 0')}; if (i >= 0 && i < 8) { s += U; s += a[i] ?? 1000 } return s`],
  'a test ahead of a store': [BYTES, 'i = 100', `${FROM}; if (i >= 0 && i < 8) { s += U; a[i] = 7 } for (let q = 0; q < 200; q++) s += z[q] * q; return s`],
  'a part of the test ahead of it': [TYPED, 'i = 100', `${FROM}; if (i >= 0 && i < 8 && U > 0) s += a[i] ?? 1000; return s`],
  'a part of the test past it': [TYPED, 'i = 100', `${FROM}; if (U > 0 && i >= 0 && i < 8) s += a[i] ?? 1000; return s + i`],
  'a test around the test': [TYPED, 'i = 100', `${FROM}; if (i >= 0 && i < 8) { if (U > 0) s += a[i] ?? 1000 } return s`],
  'a choice': [TYPED, 'i = 100', `${FROM}; s += i >= 0 && i < 8 && U > 0 ? a[i] ?? 1000 : -1; return s`],
  'a test that leaves': [TYPED, 'i = 100', `${FROM}; if (i < 0 || i >= 8 || U < 0) return -1; s += a[i] ?? 1000; return s`],
  'a value of tests': [TYPED, 'i = 100', `${FROM}; s += i >= 0 && i < 8 && U > 0 && (a[i] ?? 1000); return s`],
  'a test held by a name': [TYPED, 'i = 100', `${FROM}; const inside = i >= 0 && i < 8 && U > 0; if (inside) s += a[i] ?? 1000; return s`],
  'an index': [TYPED, 'i = 100', `${FROM}; if (i >= 0 && i < 8) s += a[(U, i)] ?? 1000; return s`],
  'a sum': [TYPED, 'i = 100', `${FROM}; if (i >= 0 && i < 8) s += U + (a[i] ?? 1000); return s`],
  'the value of a store': [TYPED, 'i = 100', `${FROM}; if (i >= 0 && i < 8) { a[i] = U; s += i; s += a[i] ?? 1000 } return s`],
  'the test of a loop': [TYPED, 'i += 9', `${FROM}; let g = 0; while (i < 8 && U > 0 && g++ < 4) { s += a[i] ?? 1000; i++ } return s`],
  'the step of a loop': [TYPED, 'i += 9', `${FROM}; let g = 0; for (i = 0; i < a.length && g++ < 4; i++, U) s += a[i] ?? 1000; return s`],
  'a test, a plain array': [PLAIN, 'i = 100', 'i = n; let s = 0; if (i >= 0 && i < 8) { s += U; s += a[i] ?? 1000 } return s'],
  'a part of the test, a plain array': [PLAIN, 'i = 100', 'i = n; let s = 0; if (i >= 0 && i < 8 && U > 0) s += a[i] ?? 1000; return s'],
  'a bound, a plain array': [PLAIN, 'i += 6', 'let s = 0; for (i = 0; i < a.length; i++) { s += U; s += a[i] ?? 1000 } return s'],
  'the test of a loop, a plain array': [PLAIN, 'i += 9', 'let s = 0, g = 0; for (i = 0; i < a.length && U > 0 && g++ < 4; i++) s += a[i] ?? 1000; return s'],
  'the step of a loop, a plain array': [PLAIN, 'i += 9', 'let s = 0, g = 0; for (i = 0; i < a.length && g++ < 4; i++, U) s += a[i] ?? 1000; return s'],
  'a null': ['let b = [1]', 'b = null', 'b = [n]; let s = 0; if (b !== null) { s += U; s += b === null ? 100 : 1 } return s'],
  'a null, a part of the test': ['let b = [1]', 'b = null', 'b = [n]; let s = 0; if (b !== null && U > 0) s += b === null ? 100 : 1; return s'],
  'a kind': ['let b = 1', "b = 'q'", "b = n; let s = ''; if (typeof b === 'number') { s += U; s += b + 1 } return s"],
  'a kind, a part of the test': ['let b = 1', "b = 'q'", "b = n; if (typeof b === 'number' && U > 0) return b + 1; return 0"],
  // a number's range
  'a word': ['let i = 0', 'i = 0.5', 'i = n; let s = 0; if (i < 8) { s += U; s += (i * 2) | 0; s += i * 4 } return s'],
  'a sum of a word': ['let i = 0', 'i = 2147483647', 'i = n & 7; let s = 0; s += U; s += i + 1; return s'],
  'a sum past a sum': ['let i = 0', 'i = 2147483647', 'i = n & 7; return U + i + 1'],
  'a step': ['let i = 0', 'i = 2147483647', 'i = n & 7; if (U > 0) i++; return i'],
  'a sum held by a name': ['let i = 0', 'i = 2147483647', 'i = n & 7; const w = U, y = i + 1; return y + w'],
  'a count': ['let i = 0', 'i = 0.5', 'i = n | 0; const w = U, y = i * 2; return y + w'],
  'a sum in a loop': ['let i = 0, k = 0', 'if (++k === 3) i = 4294967296', 'k = 0; let s = 0; for (i = 0; i < n; i++) { s += U; s += i + 1 } return s'],
  'a whole number': ['let i = 0', 'i = NaN', 'i = n & 7; let s = 0; s += U; s += i === i ? 1 : 50; return s'],
  'a cursor of a string': ["let i = 0\nconst a = 'abcdef'", 'i = 2147483647', 'i = n & 3; let s = 0, g = 0; while (i < a.length) { s += U; i++; if (g++ > 3) break } return s * 10 + i / 7'],
  'a cursor of a string, its test': ["let i = 0\nconst a = 'abcdef'", 'i = 2147483647', 'i = n & 3; let s = 0, g = 0; while (i < a.length && U > 0) { i++; if (g++ > 3) break } return s * 10 + i / 7'],
  // a loop's bound: its counter, a cursor beside it, the array itself
  'a counter': [`${BYTES}\nlet k = 0`, 'if (++k === 3) i += 40', `${FROM}; k = 0; for (i = 0; i < n; i++) { s += U; a[i] = 7 } for (let q = 0; q < 200; q++) s += z[q] * q; return s + i`],
  'a counter from outside': [`${BYTES}\nlet k = 0`, 'if (++k === 3) i += 40', `${FROM}; k = 0; i = 0; while (i < n) { s += U; a[i] = 7; i++ } for (let q = 0; q < 200; q++) s += z[q] * q; return s + i`],
  'a cursor': [`${BYTES}\nlet k = 0`, 'if (++k === 3) i += 40', `${FROM}; k = 0; i = 0; for (let j = 0; j < n; j++) { s += U; a[i++] = 7 } for (let q = 0; q < 200; q++) s += z[q] * q; return s + i`],
  'a cursor beside a counter from outside': [`${BYTES}\nlet k = 0`, 'if (++k === 3) i += 40', `${FROM}; k = 0; i = 0; let j = 0; while (j < n) { s += U; a[i++] = 7; j++ } for (let q = 0; q < 200; q++) s += z[q] * q; return s + i`],
  'a typed array stored to': ['let b = new Uint8Array(64), z = new Uint8Array(200), k = 0', 'if (++k === 3) { b = new Uint8Array(4); z = new Uint8Array(200).fill(1) }', 'b = new Uint8Array(64); z = new Uint8Array(200).fill(5); k = 0; let s = 0; for (let i = 0; i < n * 8; i++) { s += U; b[i] = 7 } for (let q = 0; q < 200; q++) s += z[q] * q; return s + b[1]'],
  'a typed array missing': ['let b = new Uint8Array(64), k = 0', 'if (++k === 3) b = null', 'b = new Uint8Array(64); k = 0; let s = 0; for (let i = 0; i < n; i++) { s += U; b[i] = 7 } return s + (b ? b[1] : 100)'],
  'a typed array read': ['let b = new Float64Array(8)', 'b = new Float64Array(2)', 'b = new Float64Array(8).fill(1); let s = 0; for (let i = 0; i < b.length; i++) { s += U; s += b[i] ?? 1000 } return s'],
  'an array replaced by a shorter': ['let b = [1]', 'b = [9]', 'b = [1, 2, 3, 4, 5, 6, 7, 8]; let s = 0; for (let i = 0; i < b.length; i++) { s += U; s += b[i] ?? 1000 } return s'],
  'an array cut': ['let b = [1]', 'b.length = 1', 'b = [1, 2, 3, 4, 5, 6, 7, 8]; let s = 0; for (let i = 0; i < b.length; i++) { s += U; s += b[i] ?? 1000 } return s'],
  'an array grown': ['const b = [1, 2, 3]\nlet k = 0', 'b.push(k)', 'b.length = 0; b.push(n, 2, 3); k = 0; let s = 0; for (let i = 0; i < b.length && i < 8; i++) { s += b[i]; s += U } return s * 100 + b.length'],
  'a string replaced': ["let b = 'a'", "b = 'a'", "b = 'abcdef'; let s = 0; for (let i = 0; i < b.length; i++) { s += U; s += b.charCodeAt(i) || 1 } return s"],
  // a value read and read again, kept in a local, or stored late
  'an element': ['const b = [1, 2, 3, 4]', 'b[1] += 10', 'b[1] = n; const p = b[1], s = U; return p * 100 + b[1] + s'],
  'an element of a typed array': ['const b = new Float64Array(8)', 'b[1] += 10', 'b[1] = n; const p = b[1], s = U; return p * 100 + b[1] + s'],
  'an element in a sum': ['const b = [1, 2, 3, 4]', 'b[1] += 10', 'b[1] = n; return b[1] * 100 + U + b[1]'],
  'an element of a typed array in a sum': ['const b = new Int32Array(8)', 'b[1] += 10', 'b[1] = n; return b[1] * 100 + U + b[1]'],
  'an element across rounds': ['const b = new Float64Array(16)\nlet k = 0', 'b[k] += 5; b[k + 1] -= 3', 'for (let i = 0; i < 16; i++) b[i] = i; let s = 0; for (k = 1; k < 9; k++) { s += b[k] * b[k - 1]; s += U } return s'],
  'a recurrence': ['const b = new Float64Array(16)', 'b[3] = 50', 'for (let i = 0; i < 16; i++) b[i] = i; let s = 0; for (let i = 1; i < 9; i++) { b[i] = b[i - 1] * 2 + 1; s += U } return s + b[8]'],
  'a recurrence of a plain array': ['const b = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]', 'b[3] = 50', 'for (let i = 0; i < 10; i++) b[i] = i; let s = 0; for (let i = 1; i < 9; i++) { b[i] = b[i - 1] * 2 + 1; s += U } return s + b[8]'],
  'a field': ['const t = { p: 1, q: 2 }', 't.p += 10', 't.p = n; const p = t.p, s = U; return p * 100 + t.p + s'],
  'a field in a loop': ['const t = { p: 1, q: 2 }', 't.p += 10', 't.p = n; t.q = 0; for (let i = 0; i < 5; i++) { t.q += t.p; t.q += U } return t.q * 1000 + t.p'],
  'a field a loop adds to': ['const t = { p: 1, q: 2 }', 't.q += 10', 't.q = 0; for (let i = 0; i < 5; i++) { t.q += i; if (U > 5) t.q = 0 } return t.q + n'],
  'a name in a loop': ['let g = 0', 'g += 10', 'g = n; let s = 0; for (let i = 0; i < 5; i++) { s += g; s += U; g++ } return s * 1000 + g'],
  'a name a loop adds to': ['let g = 0', 'g *= 2', 'g = n; for (let i = 0; i < 5; i++) { g += i; if (U > 5) g = 0 } return g'],
  'an invariant': ['let g = 0', 'g += 1', 'g = n; let s = 0; for (let i = 0; i < 5; i++) { s += Math.sqrt(g * 4 + 1) * i; s += U } return Math.round(s * 1000)'],
  'an invariant of an element': ['const b = [1, 2, 3]', 'b[1] += 1', 'b[1] = n; let s = 0; for (let i = 0; i < 5; i++) { s += Math.sqrt(b[1] * 4 + 1) * i; s += U } return Math.round(s * 1000)'],
  'an array replaced': ['let b = [1, 2, 3]', 'b = [9, 8, 7]', 'b = [n, n + 1, n + 2]; let s = 0; for (let i = 0; i < 3; i++) { s += b[i]; s += U } return s * 100 + b[0]'],
  'a typed array replaced': ['let b = new Float64Array(3)', 'b = new Float64Array(3).fill(9)', 'b = new Float64Array(3).fill(n); let s = 0; for (let i = 0; i < 3; i++) { s += b[i]; s += U } return s * 100 + b[0]'],
  'a record replaced': ['let t = { p: 1 }', 't = { p: 9 }', 't = { p: n }; let s = 0; for (let i = 0; i < 3; i++) { s += t.p; s += U } return s * 100 + t.p'],
  'a record of an array': ['const b = [{ p: 1 }, { p: 2 }]', 'b[1] = { p: 9 }', 'b[1] = { p: n }; let s = 0; for (let i = 0; i < 3; i++) { s += b[1].p; s += U } return s * 100 + b[1].p'],
  'a row': ['const b = [[1, 2], [3, 4]]', 'b[1] = [9, 8]', 'b[1] = [n, n]; let s = 0; for (let i = 0; i < 2; i++) { s += b[1][i]; s += U } return s * 100 + b[1][0]'],
  'an element of a row': ['const b = [[1, 2], [3, 4]]', 'b[1][1] += 9', 'b[1][1] = n; let s = 0; for (let i = 0; i < 2; i++) { s += b[i][1]; s += U; s += b[i][1] * 3 } return s'],
  'an exchange': ['const b = new Float64Array(8)', 'b[2] = 40', 'for (let i = 0; i < 8; i++) b[i] = i + n; const p = b[2]; b[2] = b[3]; const s = U; b[3] = p; return b[2] * 100 + b[3] + s'],
  'a store read back': ['const b = new Float64Array(8)', 'b[2] = 40', 'b[2] = n; const s = U; return b[2] + s'],
  'a store replaced': ['const b = new Float64Array(8)\nlet seen = 0', 'seen = b[2]', 'seen = 0; b[2] = n; const s = U; b[2] = 5; return seen * 100 + b[2] + s'],
  'a store of a field replaced': ['const t = { p: 1 }\nlet seen = 0', 'seen = t.p', 'seen = 0; t.p = n; const s = U; t.p = 5; return seen * 100 + t.p + s'],
  'a store of a name replaced': ['let g = 0, seen = 0', 'seen = g', 'seen = 0; g = n; const s = U; g = 5; return seen * 100 + g + s'],
  'a store in a loop': ['const b = new Float64Array(8)\nlet seen = 0', 'seen += b[2]', 'seen = 0; b[2] = 0; for (let i = 0; i < 4; i++) { b[2] += i + n; if (U > 5) b[2] = 0 } return seen * 100 + b[2]'],
  'an entry of a Map': ['const m = new Map([[1, 2]])', 'm.set(1, 50)', 'm.set(1, n); const p = m.get(1), s = U; return p * 100 + m.get(1) + s'],
  'an entry of a dictionary': ['const e = {}\nlet k = 0', "e['k' + k] = 50", "k = 1; e['k' + k] = n; const p = e['k' + k], s = U; return p * 100 + e['k' + k] + s"],
  'a string a loop builds': ["let t = ''", "t += 'z'", "t = ''; let s = 0; for (let i = 0; i < 3; i++) { t += 'a' + n; s += U } return t + s"],
  // an array of the module kept as scalars
  'an array used as scratch': ['const A = [0, 0]', 'A[0] = 50; A[1] = 60', 'A[0] = n; A[1] = n * 2; const s = U; return A[0] * 1000 + A[1] * 10 + s'],
  'scratch in a sum': ['const A = [0, 0]', 'A[0] = 50; A[1] = 60', 'A[0] = n; A[1] = 7; return A[0] + U + A[0] * 100 + A[1] * 10000'],
  'scratch in a loop': ['const A = [0, 0]', 'A[0] = 50; A[1] = 60', 'let s = 0; for (let i = 0; i < 3; i++) { A[0] = i + n; A[1] = i; s += U; s += A[0] * 3 + A[1] } return s'],
  'scratch under a test': ['const A = [0, 0]', 'A[0] = 50; A[1] = 60', 'A[0] = n; A[1] = 3; let s = 0; if (n > 1) s = U; return A[0] * 1000 + A[1] * 10 + s'],
  'scratch, the code in a function': ['const A = [0, 0]\nconst via = (n, w) => { if (w > 0) return via(n, w - 1); return U }', 'A[0] = 50; A[1] = 60', 'A[0] = n; A[1] = n * 2; const s = via(n, 2); return A[0] * 1000 + A[1] * 10 + s'],
}
// Each fact meets one way in three, the state the module's for half of them, a function's own captured names for the others.
const held = Object.entries(HELD).flatMap(([held, [state, change, body]], h) => Object.entries(WAYS).flatMap(([way, [decl, use]], w) => {
  if ((h + w) % 3) return []
  const all = `${state}\n${decl(change)}`, at = (text) => text.replace(/\bU\b/g, () => use), inside = ((h + w) / 3 & 1) === 1
  return [{ name: `${held} | ${way}${inside ? ', captured' : ''}`, args: [[1], [3], [7]], src: inside
    ? `export let f = (n) => { ${at(all).replaceAll('\n', '; ')}; ${at(body)} }` : `${at(all)}\nexport let f = (n) => { ${at(body)} }` }]
}))

test(sampled('what is held of a name or of memory ends where code runs that the text does not name'), () =>
  population('held across code', held, { configs: [0, 2, 'size', 'speed'], chunk: 1 }))
