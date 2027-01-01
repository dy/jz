// Compile-time advisories (opts.warnings / ctx.warn).
import test from 'tst'
import { is, ok } from 'tst/assert.js'
import { belowOpt, levels, onWasi } from './_matrix.js'
import { jz, compile } from './util.js'
import { compile as publicCompile } from '../index.js'

function warningsFor(code, opts = {}) {
  const warnings = []
  compile(code, { ...opts, warnings: w => warnings.push(w) })
  return warnings
}

test('fixed length: the advisory names the first cause an array keeps its checks by', () => {
  const warnings = warningsFor(`const out = [0, 0, 0]\nexport const f = (k) => { out.push(k); return out[0] }`, { why: true })
  const entry = warnings.find(e => e.code === 'array-open')
  ok(entry && /3 elements/.test(entry.message) && /push/.test(entry.message), entry?.message)
})

// What a callback receives is the program's source and names, nothing of the
// compiler's own: no internal fields, no minted names, no helper it wrote.
test('warnings: a callback receives { code, message, file, line, column, fn } in the program\'s names', () => {
  const ws = []
  publicCompile('import { h } from "./dep.js"\nclass Q { constructor() { this.m = {} } g(k) { return this.m[k] } }\nexport let f = (o, k) => o[k] + h(k) + new Q().g(k)',
    { modules: { './dep.js': 'export let h = (x) => { let o = {}; o[x] = 1; return o[x] }' }, warnings: w => ws.push(w) })
  for (const w of ws) {
    ok(Object.keys(w).every(k => ['code', 'message', 'file', 'line', 'column', 'fn'].includes(k)), `public fields only: ${JSON.stringify(w)}`)
    ok(!/[-]|<expr>/.test(w.message + (w.fn ?? '')), `no minted name: ${JSON.stringify(w)}`)
  }
  const write = ws.find(w => w.code === 'deopt-dyn-write')
  is([write.file, write.fn, write.line, write.column], ['./dep.js', 'h', 1, 42], 'a bundled module\'s function, at its own source')
  ok(/`o\[…\] = …`/.test(write.message), write.message)
  is(ws.filter(w => w.line == null).length, 0, 'the helpers the compiler wrote for the dynamic reads report nothing')
})

// The names a warning reads are the program's on a program of classes, their
// statics and helper functions (as a WebSocket server's SHA-1, compiled for WASI,
// read `d4._byte`, `self0f12_0._size`, `tf12_1[…]`, `ai100[…]`): a receiver an
// object pattern destructures, a class's member, a receiver held across its
// guard, a class's static method, each at its source position though a static
// member makes the compiler rewrite every function body.
test('warnings: classes, statics and helpers read in the program\'s names, at their positions', () => {
  const src = `class P {
  static n = 1
  constructor(k) { this.k = k }
  m() { const { zz: a, yy: b } = this; return a + b + P.n }
  static of(k) { return new P(k).m() }
}
let w
const init = () => { w = { sha1: 1 } }
var z = function (t) { return w[t] || w[t.toLowerCase()] }
export function _start(k) { init(); return P.of(k) + z('SHA1') }`
  const lines = src.split('\n')
  for (const host of ['js', 'wasi']) {
    const ws = []
    publicCompile(src, { host, warnings: w => ws.push(w) })
    for (const w of ws) {
      ok(!/[-]|<expr>|\$/.test(w.message + (w.fn ?? '')), `${host}: no minted name: ${JSON.stringify(w)}`)
      ok(w.line != null, `${host}: placed: ${JSON.stringify(w)}`)
    }
    // (`m` runs where `of` splices it and nowhere else: its reads stand where the pattern is written, in the function that runs them)
    const reads = ws.filter(w => w.code === 'deopt-prop-read'), names = new Set(reads.map(w => w.message.match(/`([^`]+)`/)[1]))
    is([...names], ['this.zz', 'this.yy'], `${host}: the pattern's reads, of \`this\``)
    ok(reads.every(w => /^P\.(m|of)$/.test(w.fn) && lines[w.line - 1].includes('const { zz: a, yy: b } = this')), `${host}: each on the pattern's line: ${JSON.stringify(reads)}`)
    const dyn = ws.filter(w => w.code === 'deopt-dyn-read')
    ok(dyn.length > 0 && dyn.every(w => /`w\[…\]`/.test(w.message) && lines[w.line - 1].includes('w[t')), `${host}: the captured receiver by its name, where it reads: ${JSON.stringify(dyn)}`)
    is(new Set(ws.map(w => `${w.code}:${w.line}:${w.column}:${w.message}`)).size, ws.length, `${host}: one advisory per site`)
  }
})

test('warnings: a read a pattern lowers to keeps its line through the name it is read off', () => {
  // the pattern's temporary is the receiver under a second name: the pass that reads the first name
  // for it (plan/alias.js) made the read over, and the node it made stood nowhere
  const src = `class P {
  constructor(k) { this.k = k }
  m() {
    let s = 0
    const { zz: a, yy: b } = this
    return a + b + s
  }
}
const p = new P(1)
export function f(k) { p.k = k; return p.m() }`
  const ws = []
  publicCompile(src, { warnings: w => ws.push(w) })
  const reads = ws.filter(w => w.code === 'deopt-prop-read')
  ok(reads.length >= 2, JSON.stringify(reads))
  for (const w of reads) is(w.line, 5, `on the pattern's line: ${JSON.stringify(w)}`)
})

test('warnings: why reports stand at their function', () => {
  if (belowOpt(2)) return
  const ws = []
  publicCompile('export let f = (n) => { let a = new Float64Array(n); for (let i = 1; i < n; i++) a[i] = a[i - 1] + 1; return a[0] }', { why: true, warnings: w => ws.push(w) })
  const simd = ws.find(w => w.code === 'simd-why-not')
  ok(simd && simd.fn === 'f' && simd.line === 1 && /^f: loop #1 not vectorized/.test(simd.message), JSON.stringify(simd))
})

test('fixed length: resize advisories retain their operation with diagnostics enabled', () => {
  for (const [name, args] of [['unshift', '4'], ['pop', ''], ['shift', ''], ['splice', '1, 1, 4']]) {
    const src = `const out = [1, 2, 3]; export function f() { out.${name}(${args}); return out.length }`
    for (const why of [false, true, true, false, true]) {
      const entries = warningsFor(src, { why }).filter(e => e.code === 'array-open')
      if (why) ok(entries.some(e => e.message.includes(`resized by ${name}`)), `${name}: ${JSON.stringify(entries)}`)
      else is(entries, [], `${name}: disabled diagnostics stay silent`)
    }
  }
})

test('warnings: heap-return on an exported result the host holds in the module\'s memory', () => {
  const ws = warningsFor('export let f = () => { let a = new Float64Array(3); return a }')
  is(ws.length, 1)
  is(ws[0].code, 'heap-return')
  ok(/memory\.reset\(\)/.test(ws[0].message))
  // the host takes a copy of an array, a string, an object: the call's memory goes
  is(warningsFor('export let f = () => { let a = [1, 2, 3]; return a }').length, 0)
  is(warningsFor('export let f = (n) => "value " + n + " of a string too long to pack"').filter(w => w.code.startsWith('heap-')).length, 0)
})

test('warnings: small inline array return is scalarized — no heap advisory', () => {
  is(warningsFor('export let f = () => [1, 2, 3]').length, 0)
})

// Told from the arena's verdict on the emitted code (optimize/arena-rewind.js `adviseLoop`), each loop at its own line.
const loopsTold = (src, opts) => warningsFor(src, opts).filter(w => w.code === 'heap-loop').map(w => w.line)
test('warnings: heap-loop names a loop whose rounds leave what they make, at its line', () => {
  const made = 'const a = [v, i]; a.push(i); s += a.length'
  const each = (round) => `const G = { last: null }\nexport let f = (n) => { const R = []; let s = 0\nfor (let i = 0; i < n; i++) R.push(i)\nR.forEach((v, i) => { ${round} })\nreturn s }`
  if (!belowOpt(2)) {
    // a loop the program writes gives back as it runs: what a round drops, and what the next one replaces
    is(loopsTold(`export let f = (n) => { let s = 0\nfor (let i = 0; i < n; i++) { const v = i; ${made} }\nreturn s }`), [])
    is(loopsTold('const G = { last: null }\nexport let f = (n) => { let s = 0\nfor (let i = 0; i < n; i++) { G.last = { x: i, t: [i] }; s += G.last.x }\nreturn s }'), [])
    is(loopsTold(each("s += ('a longer text ' + i).replace('longer', 'shorter').length")), [4], 'what a callback\'s round drops stays')
    is(loopsTold(each('G.last = { x: i, t: [i] }; s += G.last.x')), [4], 'and what its next round replaces')
  }
  // what the program keeps is its own, and a conversion's rare text no loop's habit
  is(loopsTold('export let f = (n) => { let xs = []; for (let i = 0; i < n; i++) xs.push(i); return xs.length }'), [])
  is(loopsTold(each('s += i & 3')), [])
  is(loopsTold('export let f = (n) => { const R = new Float64Array(n); let s = 0\nR.forEach((v, i) => { s += i & 3 })\nreturn s }'), [])
  // where nothing is given back, each loop that makes a thing
  is(loopsTold(`export let f = (n) => { let s = 0\nfor (let i = 0; i < n; i++) { const v = i; ${made} }\nreturn s }`, { optimize: false }), [2])
})

test('warnings: an fs.readSync options literal in a loop makes no object', () => {
  // module/fs.js reads the literal's keys at compile time; what its values allocate still counts
  const loop = (call) => `import fs from 'fs'
    export let _start = () => { const b = new Uint8Array(4); let n = 0; for (let k = 0; k < 3; k++) { n += ${call} } fs.writeSync(1, String(n)) }`
  is(loopsTold(loop('fs.readSync(0, b, { offset: 0, length: 4 })'), { host: 'wasi', optimize: false }), [])
  is(loopsTold(loop('fs.readSync(0, b, { offset: 0, length: [k, 4].concat([k]).length })'), { host: 'wasi', optimize: false }), [2])
})

test('warnings: an export whose calls keep nothing stays quiet, parameters and all', () => {
  is(warningsFor('export let f = (n) => { let xs = []; xs.push(n); return xs.length }').length, 0)
  is(warningsFor('export let f = (buf) => { let s = 0; const t = [0]; for (let i = 0; i < buf.length; i++) s += buf[i]; return s + t.length }').filter(w => w.code === 'heap-per-call').length, 0)
})

test('warnings: heap-per-call names what an export keeps and why', () => {
  if (belowOpt(2)) return  // this advisory is emitted from the arena-rewind verdict
  const ws = warningsFor('import { log } from "env"\nexport let f = (n) => { const o = { x: n }; log(o); return 1 }', { imports: { env: { log() {} } } }).filter(w => w.code === 'heap-per-call')
  is(ws.length, 1)
  ok(/export 'f' keeps what it allocates/.test(ws[0].message) && /calls log, the host's/.test(ws[0].message), ws[0].message)
  ok(/memory\.reset\(\)/.test(ws[0].message))
})

test('warnings: an export whose calls keep memory only when an escape runs stays quiet', () => {
  // made once, kept once: the rewind reads the escape flag (optimize/arena-rewind.js), `why` names the site
  is(warningsFor('let st = null\nexport let f = (n) => { if (!st) st = new Float64Array(n); st[0] += n; return st[0] }').filter(w => w.code === 'heap-per-call').length, 0)
})

test('warnings: arena-rewindable zero-arg scalar export stays quiet', () => {
  const ws = warningsFor('export let f = () => { let a = [1, 2, 3]; return a.length }')
  is(ws.length, 0)
})

test('warnings: pure scalar module stays quiet', () => {
  is(warningsFor('export let add = (a, b) => a + b').length, 0)
})

test('warnings: deopt-generic when an unresolved global is indexed in a loop', () => {
  // `g` assigned from an opaque param never resolves to a container → every `g[i]`
  // is runtime dynamic dispatch (the waves-class cliff). The advisory surfaces it.
  const ws = warningsFor(`
    let g
    export let init = (x) => { g = x }
    export let f = (w) => { let s = 0.0, i = 0; while (i < w) { s = s + g[i]; i++ } return s }
  `)
  is(ws.filter(e => e.code === 'deopt-generic').length, 1)
})

test('warnings: deopt-generic stays quiet when the global resolves to a typed array', () => {
  // The fix for the waves swap means a typed global (even ping-ponged) is proven —
  // no dynamic dispatch, no advisory. Pins the no-false-positive boundary.
  const typed = warningsFor(`
    let a, b
    export let init = (n) => { a = new Float64Array(n); b = new Float64Array(n) }
    export let f = (w) => { let s = 0.0, i = 0; while (i < w) { s = s + a[i] + b[i]; i++ } let t = a; a = b; b = t; return s }
  `)
  is(typed.filter(e => e.code === 'deopt-generic').length, 0)
})

test('warnings: deopt-generic suppressed when the global is instanceof-guarded', () => {
  // The user did the recommended fix — `g instanceof Float64Array` narrows the read
  // to a typed load (lowered to `__is_typed(g)` by jzify). Flagging it would be noise.
  const ws = warningsFor(`
    let g
    export let init = (x) => { g = x }
    export let f = (w) => {
      if (g instanceof Float64Array) { let s = 0.0, i = 0; while (i < w) { s = s + g[i]; i++ } return s }
      return 0.0
    }
  `)
  is(ws.filter(e => e.code === 'deopt-generic').length, 0)
})

test('warnings: strict mode errors on a generic-dispatch deopt', () => {
  // Strict already rejects dynamic features; a hot-loop generic index is one.
  let threw = false
  try {
    compile(`let g; export let init = (x) => { g = x }; export let f = (w) => { let s = 0.0, i = 0; while (i < w) { s = s + g[i]; i++ } return s }`,
      { strict: true })
  } catch (e) { threw = /strict mode:.*dynamic dispatch/.test(e.message) }
  ok(threw, 'strict mode must error on a loop-hot generic index')
})

test('warnings: deopt-dyn-read on a dynamic bracket read', () => {
  // `o[k]` with a non-literal key can't slot-resolve → runtime hash lookup.
  const ws = warningsFor('let o = {a:1,b:2}; let ks = ["a","b"]; export let f = (n) => { let s = 0; for (let i = 0; i < n; i++) { let k = ks[i & 1]; s += o[k] } return s }')
  is(ws.filter(e => e.code === 'deopt-dyn-read').length, 1)
})

// What a loop asks the runtime (src/compile/plan/advise.js adviseDynamicLoops, over the module as it ships;
// test/silent-cliffs.js lists the bench corpus by it): a call made each round is told at its own line, one a
// condition of the program's stands before too; those behind a test of the compiler's own, once a loop.
test('warnings: deopt-loop where a loop asks the runtime what a value is', () => {
  const loop = (src, optimize) => warningsFor(src, { optimize }).filter(w => w.code === 'deopt-loop')
  const each = (src, optimize) => loop(src, optimize).filter(w => /asks the runtime each round/.test(w.message)).map(w => [w.fn, w.line, w.column])
  const tests = (src, optimize) => loop(src, optimize).filter(w => /tests each round/.test(w.message))
  const made = `const o = JSON.parse('{"a":1}')`
  const keyed = `export let f = (ks, n) => {
  let s = 0; ${made}
  for (let i = 0; i < n; i++) s += o[ks[i]]
  return s
}`
  is(each(keyed, 0), [['f', 3, 37], ['f', 3, 40]], 'a key of no known kind and what it is read off, each at its read: nothing is laid out inline here')
  ok(/a property read by a key/.test(loop(keyed, 0)[0]?.message ?? ''), loop(keyed, 0)[0]?.message)
  for (const optimize of [2, 'speed']) {
    const [w, more] = tests(keyed, optimize)
    is([w?.fn, w?.line, w?.column, more], ['f', 3, 3, undefined], `the loop's tests are told once, at the loop, at ${optimize}`)
    ok(/an element of a value of no known kind or width \(line 3\)/.test(w?.message ?? ''), w?.message)
  }
  const chosen = `export let f = (ks, on, n) => {
  let s = 0; ${made}
  for (let i = 0; i < n; i++)
    if (on[i])
      s += o[ks[i]]
  return s
}`
  ok(each(chosen, 0).some(([, line]) => line === 5), 'a call under a condition of the program runs each round it holds')
  const closed = `export let f = (ks, n) => {
  const all = [1, 2].map((d) => {
    let t = 0; ${made}
    for (let i = 0; i < n; i++) t += o[ks[i]] * d
    return t
  })
  return all[0] + all[1]
}`
  for (const optimize of [2, 'speed']) is(tests(closed, optimize).map(w => w.line), [4], `a loop in a closure stands at its own line, at ${optimize}`)
  const quiet = {
    'a typed array the function makes': 'export let f = (n) => { const a = new Float64Array(8); let s = 0; for (let i = 0; i < n; i++) { a[i & 7] = i; s += a[(i + 3) & 7] } return s }',
    'a dynamic read ahead of the loop': 'export let f = (o, k, n) => { const v = o[k]; let s = 0; for (let i = 0; i < n; i++) s += i; return s + v }',
    'a sum of counters': 'export let f = (n) => { let s = 0; for (let i = 0; i < n; i++) s += i * i; return s }',
    'the loops of the compiler\'s own modules': 'export let f = async (a, b) => { const r = await Promise.all([a, b]); return r[0] + r[1] }',
  }
  for (const [what, src] of Object.entries(quiet)) for (const optimize of [0, 'speed']) is(loop(src, optimize).length, 0, `${what}, at ${optimize}: none`)
})

// An advisory names code of the program: what the compiler brings (a promise's functions, a collection's methods
// asked of a value of no known kind) no program can change.
test('warnings: no advisory stands in the compiler\'s own modules', () => {
  for (const optimize of [0, 2, 'speed'])
    for (const src of ['export let f = async (a, b) => { const r = await Promise.all([a, b]); return r[0] + r[1] }', 'export let f = (o, ks, n) => { let s = 0; for (let i = 0; i < n; i++) s += o[ks[i]]; return s }'])
      is(warningsFor(src, { optimize }).filter(w => w.line == null || w.fn !== 'f').map(w => `${w.code} ${w.fn}`), [], `each stands in the program, at ${optimize}`)
})

test('warnings: deopt-dyn-write on a dynamic bracket write', () => {
  const ws = warningsFor('let o = {a:0,b:0}; let ks = ["a","b"]; export let f = (n) => { for (let i = 0; i < n; i++) o[ks[i & 1]] = i; return o.a }')
  is(ws.filter(e => e.code === 'deopt-dyn-write').length, 1)
})

test('warnings: loop copies retain distinct source sites without duplicate advisories', () => {
  const src = `let o = {a: 1, b: 2}, ks = ['a', 'b'];
export function f(n) {
  let s = 0;
  for (let i = 0; i < n; i++) {
    let k = ks[i & 1];
    s += o[k];
    s += o[ks[(i + 1) & 1]];
  }
  return s;
}`
  for (const optimize of levels(0, 1, 2, 3, 'size')) {
    for (const code of [src, 'export function empty() {}', src, src]) {
      const entries = warningsFor(code, { optimize }).filter(e => e.code === 'deopt-dyn-read')
      is(entries.map(e => [e.fn, e.line, e.column]), code === src ? [['f', 6, 11], ['f', 7, 11]] : [], `O${optimize}: each original read owns its source location`)
    }
  }
})

test('warnings: deopt-method on an unknown-receiver method call', () => {
  // A method on a value whose type never resolves falls through to host __ext_call.
  // (js-host only — under wasi the call is a no-op `undefined`, not a host round-trip.)
  if (onWasi()) return
  const ws = warningsFor('export let f = (x) => x.frobnicate(1)')
  is(ws.filter(e => e.code === 'deopt-method').length, 1)
})

test('warnings: no deopt on for-in over a static schema (it unrolls/slot-folds)', () => {
  // The for-in over a fixed-shape object unrolls to static slot reads — the emit-site
  // advisory fires only when a slow path is actually emitted, so this stays quiet.
  // Below level 2 the loop is not unrolled (forInUnroll): its read is the slow path.
  if (belowOpt(2)) return
  const ws = warningsFor('let o = {a:1,b:2,c:3}; export let f = () => { let s = 0; for (let k in o) s += o[k]; return s }')
  is(ws.filter(e => e.code.startsWith('deopt-')).length, 0)
})

test('warnings: no deopt on static dot access or typed-array index', () => {
  is(warningsFor('let o = {a:1,b:2}; export let f = () => o.a + o.b').filter(e => e.code.startsWith('deopt-')).length, 0)
  is(warningsFor('let a = new Float64Array(8); export let f = (i) => a[i & 7]').filter(e => e.code.startsWith('deopt-')).length, 0)
})

test('warnings: alloc:false modules stay quiet', () => {
  const ws = warningsFor('export let f = () => [1, 2, 3]', { alloc: false })
  is(ws.length, 0)
})

test('warnings: jz() reports advisories through the callback', () => {
  const warnings = []
  jz('export let f = () => { let a = new Float64Array(1); return a }', { warnings: w => warnings.push(w) })
  is(warnings.length, 1)
  is(warnings[0].code, 'heap-return')
})

test('warnings: instanceof on Error types is sound, no warning (jzify, audit-#8 P0-1)', () => {
  const ws = warningsFor('export let f = (e) => e instanceof TypeError', { jzify: true })
  is(ws.length, 0)
})

// Map and Set keep insertion order (test/property-order.js) and JSON.stringify
// writes either as {}: iterating, spreading or serializing one is JS's answer.
test('warnings: iterating or serializing a Map or Set warns nothing', () => {
  const ws = warningsFor('export let f = () => { const m = new Map([[1, 2]]), s = new Set([3]); let n = 0; for (const [k] of m) n += k; m.forEach(v => n += v); return JSON.stringify([m, [...s], n]) }')
  is(ws.filter(w => w.code === 'set-map-order').length, 0)
})

test('warnings: jsstring-declined when concat blocks externref carrier', () => {
  if (onWasi()) return  // wasi: jsstring externref interop
  if (belowOpt(2)) return  // jsstring ABI (and its decline advisory) is engaged at optimize >= 2
  const ws = warningsFor(`export let f = (s = '') => s + '!'`)
  // The fresh string it returns is copied out by the host: no heap advisory rides along.
  is(ws.map(w => w.code).sort().join(), 'jsstring-declined')
  ok(/concatenation/.test(ws.find(w => w.code === 'jsstring-declined').message))
})

test('warnings: jsstring-declined when param is reassigned', () => {
  if (onWasi()) return  // wasi: jsstring externref interop
  if (belowOpt(2)) return  // jsstring ABI (and its decline advisory) is engaged at optimize >= 2
  // in an arm: a store in the function's own list is a binding of its own (prepare/split-bindings.js)
  const ws = warningsFor(`export let f = (s = '', c) => { if (c) s = s + s; return s.length }`)
  is(ws.length, 1)
  is(ws[0].code, 'jsstring-declined')
  ok(/reassign/.test(ws[0].message))
})

// The SIMD advisories speak after the lift (compile/plan/advise.js adviseSimdLoops): a loop
// that carries a scalar or indexes with a stride, where no copy of it lifted, with the cause the
// lift gave; nothing where some copy lifted. The advice to split only where splitting removes
// the cause.
const simdFor = (src, optimize) => warningsFor(src, { optimize }).filter(w => w.code.startsWith('simd-'))
const SUM = 'const a = new Float64Array(1024); export let f = () => { let s = 0; for (let i = 0; i < a.length; i++) s += a[i]; return s }'

test('warnings: simd-loop-carried on a recurrence', () => {
  if (belowOpt(2)) return  // advisory only emitted when vectorizeLaneLocal runs (optimize >= 2)
  const ws = warningsFor(`
    export let f = (xs) => {
      let s = 0
      for (let i = 0; i < xs.length; i++) s = Math.imul(s, 31) + xs[i] | 0
      return s
    }
  `)
  ok(ws.some(w => w.code === 'simd-loop-carried' && /is not vectorized: /.test(w.message)))
})

test('warnings: simd-loop-carried names the cause the lift refused the loop for', () => {
  for (const optimize of levels(true, 'speed')) {
    // a float sum lanes would add in another order: lifted with relaxed floats, at 'speed'
    const sum = simdFor(SUM, optimize)
    if (optimize === 'speed') is(sum, [], 'speed: lifted, no advisory')
    else ok(sum.length === 1 && sum[0].code === 'simd-loop-carried' && /another order/.test(sum[0].message) && /relaxed floats/.test(sum[0].message), sum[0]?.message)
    // a store beside a sum, one loop of lanes; beside a recurrence, which the split leaves alone to the loop as written
    const beside = (next) => simdFor(`const a = new Int32Array(1024), b = new Int32Array(1024)
export let f = () => { let s = 0; for (let i = 0; i < a.length; i++) { b[i] = a[i] * 2; ${next} } return s + b[3] }`, optimize)
    is(beside('s = (s + a[i]) | 0'), [], 'a store beside a sum: lifted together')
    const mixed = beside('s = Math.imul(s, 31) + a[i] | 0')
    ok(mixed.length === 1 && /split the recurrence into a loop of its own$/.test(mixed[0].message), mixed[0]?.message)
    // a recurrence, and one a store reads: no split advice
    const rec = simdFor('const a = new Float64Array(1024); export let f = () => { let s = 0; for (let i = 0; i < a.length; i++) s = s * 0.5 + a[i]; return s }', optimize)
    ok(rec.length === 1 && !/split/.test(rec[0].message), rec[0]?.message)
    const prng = simdFor('const out = new Uint8Array(1024); export let f = () => { let s = 7; for (let i = 0; i < out.length; i++) { s ^= s << 13; s ^= s >>> 17; s ^= s << 5; out[i] = (s >>> 0) & 255 } return out[9] }', optimize)
    ok(prng.length === 1 && !/split/.test(prng[0].message), prng[0]?.message)
  }
})

test('warnings: no SIMD advisory on a loop the lift took', () => {
  for (const optimize of levels(true, 'speed')) {
    is(simdFor('const xs = new Int32Array(64); export let f = () => { let s = 0; for (let i = 0; i < xs.length; i++) s ^= xs[i]; return s }', optimize), [], 'an integer reduction')
    is(simdFor('const a = new Float64Array(300); export let f = () => { for (let i = 0; i < 100; i++) a[i * 3] = 1; return a[3] }', optimize), [], 'a strided store')
    is(simdFor('export let f = (a) => { for (let i = 0; i < 10; i++) a[i * 3] = 1; return 0 }', optimize), [], 'a strided store, a typed copy of the export lifted')
  }
})

test('warnings: simd-aos-stride names its cause; a float sum over records wider than a gather takes lanes at the speed tier', () => {
  for (const optimize of levels(true, 'speed')) {
    // (the sum reads its records at the indices the counter gives, two at a time: vectorize/superword.js gathered)
    const wide = simdFor('const a = new Float64Array(1200); export let f = () => { let s = 0; for (let i = 0; i < 100; i++) s += a[i * 12] * a[i * 12 + 5]; return s }', optimize)
      .find(w => w.code === 'simd-aos-stride')
    if (optimize === 'speed') ok(!wide, wide?.message)
    else ok(wide && /stride 12/.test(wide.message) && /another order than the loop/.test(wide.message) && /optimize: 'speed'/.test(wide.message), wide?.message)
    const three = simdFor('const a = new Uint8Array(705), b = new Uint8Array(100); export let f = () => { for (let i = 0; i < 100; i++) b[i] = a[i * 7] + a[i * 7 + 5]; return b[7] }', optimize)
    ok(three.length === 1 && /cost more than the loop as written$/.test(three[0].message), three[0]?.message)
  }
})

// One source loop, several emitted copies (a kind clone per caller's array kind here): the
// advisory speaks once, and only where no copy lifted.
test('warnings: a SIMD advisory speaks for every copy of its loop', () => {
  const two = (k1, k2, next = 's ^= m[o + i]') => `const A = new ${k1}(37 * 8), B = new ${k2}(37 * 8)
const rowx = (m, o) => { let s = 0; for (let i = 0; i < 37; i++) ${next}; return s }
export let f = () => { let t = 0; for (let r = 0; r < 8; r++) t += rowx(A, r * 37); return t }
export let g = () => { let t = 0; for (let r = 0; r < 8; r++) t += rowx(B, r * 37); return t }`
  for (const optimize of levels(true, 'speed')) {
    is(simdFor(two('Int32Array', 'Float64Array'), optimize), [], 'the Int32Array copy lifted')
    const none = simdFor(two('Float64Array', 'Float32Array', 's = Math.imul(s, 31) + m[o + i] | 0'), optimize)
    ok(none.length === 1 && none[0].code === 'simd-loop-carried' && none[0].fn === 'rowx' && none[0].line === 2, JSON.stringify(none))
  }
})

test('warnings: the SIMD advisories leave the bytes as a compile without a sink makes them', () => {
  for (const optimize of levels(true, 'speed')) {
    const quiet = compile(SUM, { optimize }), ws = []
    is(compile(SUM, { optimize, warnings: w => ws.push(w) }), quiet, 'the reduction asked again with relaxed floats leaves no trace')
  }
})

// opts.whyNotSimd (CLI --why): per-loop diagnostic naming the op that blocked
// vectorization.
const remMap = `
  export let f = (n, k) => {
    let a = new Int32Array(n)
    for (let i = 0; i < n; i++) a[i] = a[i] % (k | 0)
    return a[0]
  }
`
test('warnings: simd-why-not names the blocking op when whyNotSimd is set', () => {
  if (belowOpt(2)) return  // only emitted when vectorizeLaneLocal runs (optimize >= 2)
  const ws = warningsFor(remMap, { whyNotSimd: true })
  const w = ws.find(w => w.code === 'simd-why-not')
  ok(w, 'simd-why-not emitted')
  ok(/i32\.rem_s/.test(w.message), `names the blocking op: ${w && w.message}`)
})

test('warnings: simd-why-not is off by default (noisy — opt-in only)', () => {
  is(warningsFor(remMap).filter(w => w.code === 'simd-why-not').length, 0)
})

// A module global fed from a parameter holds what the source holds: a word only
// where every read takes its word (`i & N`, ToInt32 of the Number each time), a
// Number where a read sees its magnitude (a comparison, a copy into a result).
// No storage truncates a fraction, so no advisory is due.
test('module globals: a parameter-fed global answers its Number at every read', () => {
  const masked = jz(`let N = 0
    export let init = (n) => { N = n; return 0 }
    export let inside = (i) => i & N`).exports
  masked.init(2.5)
  is([masked.inside(3), masked.inside(7)], [3 & 2.5, 7 & 2.5], 'a word read takes its word')
  const m = jz(`let N = 0
    export let init = (n) => { N = n; return 0 }
    export let inside = (i) => i < N ? 1 : 0`).exports
  m.init(2.5)
  is([m.inside(2), m.inside(3)], [1, 0], 'and its fraction is compared')
  const { process } = jz(`let x1 = 0, y1 = 0
    export let process = (inp, b0) => { let out = b0 * inp + x1; x1 = inp; y1 = out; return out }`).exports
  process(0.75, 0.5)
  is(process(0.25, 0.5), 0.5 * 0.25 + 0.75, 'filter state read back as a value')
  const { next } = jz('let n = 0; export let next = () => { n = n + 1; return n }').exports
  is([next(), next()], [1, 2], 'a counter')
})

test('warnings: deopt-prop-read names a property read with no static slot', () => {
  const ws = warningsFor('export let f = (o) => o.zz + 1').filter(e => e.code === 'deopt-prop-read')
  is(ws.length, 1)
  ok(/`o\.zz` has no static slot \(dynamic\)/.test(ws[0].message), `the site and how it lowered: ${ws[0].message}`)
  is(warningsFor('let o = {a: 1, b: 2}; export let f = () => o.a + o.b').filter(e => e.code === 'deopt-prop-read').length, 0)
})

// A program that asks more of prototypes than a layout made ahead can answer is compiled again with them as objects, right and
// far slower: the advisory names what asked, at its place, and those of the compilation given up are not told.
test('warnings: open-model names what has a program compiled with its prototypes as objects', () => {
  const told = (src, opts) => warningsFor(src, opts).filter(w => w.code === 'open-model')
  for (const [src, at, why, modules] of [
    ['const proto = (F) => F.prototype\nfunction A() {}\nexport let f = () => typeof proto(A)', [1, 23], /any function \(`f\.prototype`\)/],
    ['export let f = (n) => {\n  class P { constructor(x) { this.x = x } }\n  return new P(n) instanceof P\n}', [3, 19], /instanceof/],
    ['function P(x) { this.x = x }\nconst cs = [P]\nexport let f = (n) => new cs[0](n).x', [3, 23], /what `new` constructs where a variable holds it/],
    ['const mk = () => { class P { constructor(x) { this.x = x } } return P }\nconst R = mk(), Q = mk()\nexport let f = () => {\n  return [new R(5) instanceof R, new R(5) instanceof Q].join() }', [4, 20], /by a value that holds the class/],
    ["const o = { get v() { return 3 } }\nexport let f = () =>\n   typeof Object.getOwnPropertyDescriptor(o, 'v').get", [3, 42], /getters and setters/],
    ["import { g } from './lib/dep.js'\nexport let f = () => g()", ['./lib/dep.js', 2, 32], /makes no prototype object/, { './lib/dep.js': "class A { m() { return 1 } }\nexport const g = () => 'm' in A.prototype" }],
  ]) {
    const [w, ...more] = told(src, { modules })
    is([w?.file, w?.line, w?.column].filter(v => v !== undefined), at, src)
    ok(why.test(w?.message), w?.message)
    is(more.length, 0, 'told once')
  }
  is(told('class A { m() { return 1 } }\nexport let f = () => new A().m()').length, 0, 'nothing of a program the closed model takes')
  const codes = warningsFor('export let g = () => { class Q { constructor(x) { this.x = x } } return new Q(3).x }\nexport let f = (n) => { class P { constructor(x) { this.x = x } } return new P(n) instanceof P }').map(w => w.code)
  ok(codes.includes('open-model') && !codes.includes('class-generic'), `nothing of the compilation given up: ${codes}`)
})

test('warnings: class-generic names a class kept as closures and why', () => {
  const inner = warningsFor('const mk = () => { class Inner { m() { return 1 } } return new Inner().m() }; export let f = () => mk()').find(e => e.code === 'class-generic')
  ok(inner && /Inner/.test(inner.message) && /inside a function/.test(inner.message), 'a class inside a function')
  const base = warningsFor('class E extends Error { m() { return 1 } } export let f = () => new E().m()').find(e => e.code === 'class-generic')
  ok(base && /`Error`/.test(base.message), 'a base the module cannot see')
  is(warningsFor('class A { async m() { return 1 } *g() { yield 2 } } export let f = async () => (await new A().m()) + new A().g().next().value').filter(e => e.code === 'class-generic').length, 0, 'async and generator methods keep the schema lowering')
})

test('warnings: shape-lost names the first cause an object shape is lost by', () => {
  // a join with a value of unknown kind (the exported parameter) loses the literal's shape
  const ws = warningsFor('export let f = (x) => { const o = { a: 1 }; const p = x || o; return p.a }').filter(e => e.code === 'shape-lost')
  is(ws.length, 1)
  ok(/\{a\} is lost: joined with an unknown value$/.test(ws[0].message) && ws[0].fn === 'f', `${ws[0].message} in ${ws[0].fn}`)
})

test('warnings: shape-loss reports layouts for distinct construction sites', () => {
  const source = 'export const f = flag => { const a={x:1}, b={x:2}; return flag?a:b }'
  const quiet = compile(source), warnings = []
  is(compile(source,{warnings: w => warnings.push(w)}),quiet,'diagnostics preserve emitted bytes')
  const lost = warnings.filter(w => w.code === 'shape-lost')
  is(lost.length,1,'the two construction sites share one reported layout')
  ok(/^schema 0 /.test(lost[0].message), lost[0].message)
  ok(/\{x\}/.test(lost[0].message),'the report uses the registered field names')
})

test('warnings: shape-lost names the layout of each construction site', () => {
  // two literals of one layout are two sites; the second has no schema id of its own
  const ws = warningsFor('export let f = (x, k) => { const o = k ? { a: 1 } : { a: 2 }; const p = x || o; return p.a }').filter(e => e.code === 'shape-lost')
  ok(ws.length && ws.every(w => /\{a\}/.test(w.message)), ws.map(w => w.message).join('; '))
})

// A summary the compile supersedes may lose a shape the program keeps: here the
// first, taken before the spread of a spread has a layout, reads `opts.hop` as a
// value of any kind and loses `ctx` to the hook its test would call.
test('warnings: shape-lost reports what the emitted program loses, not an earlier summary', () => {
  const src = `let settings = (o) => ({ ...o, size: 2048 })
let run = (opts) => { const hop = opts.hop, fn = typeof hop === 'function' ? hop : null; const ctx = { a: 1, b: 2 }; let s = 0; for (let i = 0; i < 4; i++) { if (fn) ctx.a = fn(i, ctx); s += ctx.a * ctx.b + (fn ? 0 : hop) } return s }
export let f = () => run({ ...settings({ hop: 512 }), complex: true })`
  is(warningsFor(src).filter(e => e.code === 'shape-lost').map(e => e.message), [])
  is(jz(src).exports.f(), 2056)
})

test('warnings: numeric reseeding discards provisional shape losses only', () => {
  const numeric = `export function f(n) { const a = [{x: 1}, {x: 2}]; let s = 0;
    for (let i = 0; i < n; i++) s += a[i + n].x; return s }`
  const lost = `const a = [{x: 1}, {x: 2}]; export function f(k) { return a[String(k)]?.x }
    export function number(n) { return n * 2 }`
  for (const optimize of levels(0, 1, 2, 3, 'size')) {
    for (const src of [numeric, numeric, lost, numeric, 'export function empty() {}', lost]) {
      const messages = warningsFor(src, {optimize}).filter(w => w.code === 'shape-lost')
      if (src === lost) ok(messages.some(w => w.message.endsWith('is lost: joined with an unknown value')), `real loss O${optimize}`)
      else is(messages, [], `settled shape O${optimize}`)
    }
  }
})

test('warnings: shape-loss diagnostics leave emitted code unchanged across compilations', () => {
  const joined = 'export let f = (x) => { const o = { a: 1 }; const p = x || o; return p.a }'
  const hosted = 'const o = { items: [1], call: x => x, next: null }; o.next = o; export const f = () => o'
  for (const code of ['', joined, joined, 'export let f = () => 3', hosted, hosted, joined]) {
    const quiet = compile(code)
    const warnings = []
    is(compile(code, { warnings: w => warnings.push(w) }), quiet, 'enabling advisories preserves the complete module')
    const losses = warnings.filter(e => e.code === 'shape-lost')
    is(losses.length, code === joined || code === hosted ? 1 : 0, 'each compile owns its diagnostic state')
    if (code === joined) ok(losses[0].message.endsWith('is lost: joined with an unknown value'), losses[0].message)
    if (code === hosted) ok(losses[0].message.endsWith('is lost: handed to the host'), 'cyclic references keep the root cause')
  }
})

// An object's shape is lost where the program hands it over: the function that answers it, the closure's return, the
// call that takes it, the declaration of an exported binding. (It stood at whatever statement was walked last.)
test('warnings: a lost shape stands where the program hands the object over', () => {
  const at = (src) => warningsFor(src).filter(e => e.code === 'shape-lost').map(e => `${e.fn ?? ''}:${e.line}`)
  const rows = {
    'export const o = { a: 1 }\nlet n = 0\nn = 5\nexport const g = () => n': [':1'],
    'const o = { a: 1 }\nlet n = 0\nexport const f = () => o\nn = 5\nexport const g = () => n': ['f:3'],
    'const o = { a: 1 }\nlet n = 0\nexport const f = (k) => {\n  if (k) n++\n  return o\n}\nn = 5\nexport const g = () => n': ['f:3'],
    'const o = { a: 1 }\nlet n = 0\nexport const f = () => {\n  return () => o\n}\nexport const g = () => n': [':4'],
    'const o = { a: 1 }\nlet n = 0\nexport const f = (k, v) => {\n  o[k] = v\n}\nexport const g = () => n': [],
  }
  for (const [src, want] of Object.entries(rows)) is(at(src), want, src)
})

test('warnings: the summary keeps shapes through the forms it models', () => {
  const lost = (src) => warningsFor(src).filter(e => e.code === 'shape-lost').map(e => e.message)
  // a static method's argument through the lifted function; Object.defineProperty as the store it lowers to
  is(lost('class A { static check(o) { return o || { k: 3 } } m(o) { const q = A.check(o); return q.k } } export let f = () => new A().m(null) + new A().m({ k: 4 })'), [])
  is(lost('const mk = () => { const e = { t: 1, z: 0 }; Object.defineProperty(e, "z", { value: 2 }); return e }; export let f = () => mk().z + mk().t'), [])
  // `fn.call` and `fn.apply` call the closure: the event and the map of sets keep their shapes
  is(lost('const evs = new Map(); const add = (t, fn) => { let s = evs.get(t); if (!s) evs.set(t, s = new Set()); s.add(fn) }; const fire = (t, e) => { const s = evs.get(t); if (s) for (const fn of s) fn.call(null, e) }; export let f = () => { add("x", (e) => e.v); fire("x", { v: 1 }); return 1 }'), [])
  // an optional call on a nullish receiver answers undefined, so the default keeps its shape
  is(lost('const pick = (ms) => ms?.tracks?.()[0] ?? null; export let f = () => { const t = pick(null) ?? { id: 1 }; return t.id }'), [])
  // `apply` spreads its array; a call through a slot holding only null throws and hands its argument to no one
  is(lost('const evs = [(e) => e.v]; const fire = (e) => { let s = 0; for (const fn of evs) s += fn.apply(null, [e]); return s }; export let f = () => fire({ v: 1 })'), [])
  is(lost('const call = (o, e) => o.f(e); export let f = () => { const e = { k: 1 }; let r = 0; try { call({ f: null }, e) } catch { r = 1 } return e.k + r }'), [])
  // `includes`, `indexOf` and `lastIndexOf` compare by identity and keep nothing of their argument
  is(lost('const conns = []; const has = (p) => conns.includes(p) || conns.indexOf(p) >= 0; export let f = () => { const p = { id: 1 }; conns.push(p); return has(p) ? p.id : 0 }'), [])
  // the iterator over an array (`__it_from`) reads it by position: the elements keep their shape through the delegating for-of
  const wrapper = `class L { constructor() { this.a = [] }
    [Symbol.iterator]() { return this.a[Symbol.iterator]() } add(e) { this.a.push(e) } }
    export let f = () => { const l = new L(); l.add({ v: 1 }); l.add({ v: 2 }); let s = 0; for (const e of l) s += e.v; for (const e of [...l]) s += e.v; return s }`
  is(lost(wrapper), [])
  // the loop's probes of the provider are runtime lookups once per loop; the element reads are not
  is(warningsFor(wrapper).filter(e => e.code === 'deopt-prop-read' && /\.v\b/.test(e.message) && /\(dynamic/.test(e.message)).map(e => e.message), [])
  // a base initializer runs once per derived layout (initializer contexts): each class's field holds what its own construction stores
  is(lost('class P { constructor(n) { this.node = n } } class I extends P { constructor(n) { super(n) } } class O extends P { constructor(n) { super(n) } } class Src { tick() { return new Float32Array(4) } } export let f = () => { const o = new O(new Src()); const i = new I([1, 2]); return o.node.tick().length + i.node.length }'), [])
})

// The compiler's own modules (`jz:events`, `jz:buffer`) are no source of the program's: what
// their functions pay is not the program's to change.
test('warnings: no advisory on a function of the compiler\'s own modules', () => {
  for (const src of [`export let f = (s) => { const b = Buffer.from(s); return b.toString('hex') + b.readUInt8(0) }`,
    `export let f = () => { const t = new EventTarget(); let n = 0; t.addEventListener('x', () => n++); t.dispatchEvent(new Event('x')); return n }`])
    is(warningsFor(src).filter(w => w.fn != null && w.fn !== 'f').map(w => `${w.code} ${w.fn}`), [])
})
