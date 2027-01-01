// A loop whose escapes the frame flags gives back each iteration's memory at
// the next one's start (emit/control-flow.js loopState, module/core/
// reach.js `__loop_give`): where the flag says no escape reached older
// storage the heap goes back to the iteration's mark, else the walk from the
// log keeps what the escapes reached. A loop storing what an iteration made
// into a binding declared outside it, or into what such a binding holds,
// keeps all (no flag names those stores); every program answers what the
// host answers, the memory read after the loop overwritten first.
import test from 'tst'
import { is, ok } from 'tst/assert.js'
import { instantiate } from '../index.js'
import { levels, onKernel, onWasi, stressed } from './_matrix.js'
import { oracle, run, jz, compile, funcWat } from './util.js'
import parseWat from 'watr/parse'
import { LOOP } from '../layout.js'

// (a loop opens past half a megabyte of its rounds, and at its first round where a compaction's slack is a page: `open`)
const agree = (src, ns = [1, 7, 200]) => {
  for (const level of levels(0, 2, 3, 'size', 'speed')) for (const open of level ? [false, true] : [false]) {
    const m = run(src, { optimize: open ? { level, compactSlack: 4096 } : level }), host = oracle(src)
    for (const n of ns) is(m.f(n), host.f(n), `${level}${open ? ', open' : ''}: f(${n})`)
  }
}
// the loops that release their rounds: the calls past a loop's due whose second argument says so (layout.js LOOP)
const due = (src, opts = {}) => [...compile(src, { ...opts, optimize: { level: 'speed', watr: false }, wat: true }).matchAll(/\(call \$__loop_due\s*\(local\.get \S+\)\s*\(i32\.const (\d+)\)/g)]
const releases = (src, opts) => due(src, opts).filter(m => m[1] & LOOP.RELEASES).length, keeps = (src) => due(src).filter(m => !(m[1] & LOOP.RELEASES)).length
// what the loop kept is read after this overwrites what it gave back
const CHURN = `const junk = []; for (let k = 0; k < 3000; k++) junk.push([k, k + 1, k + 2])`
// more than a release takes back at once (control-flow.js RELEASE_BYTES)
const BIG = `const big = []; for (let k = 0; k < 12000; k++) big.push(k)`
// a parser's state: the source in a module binding, a flag on the function
// (a global of its own, written with a boolean: no escape)
const PARSE = `let cur = '', idx = 0
  const parse = (s) => { cur = s; idx = 0; parse.semi = false; const out = []; while (idx < cur.length) { out.push([cur.charCodeAt(idx), idx]); if (cur.charCodeAt(idx) === 59) parse.semi = true; idx++ } return out }
  parse.semi = false
  const hash = (a) => { let h = 0; for (let i = 0; i < a.length; i++) h = (h * 31 + a[i][0] + a[i][1]) | 0; return h }\n`

test('iteration release: a parser loop runs in the memory of one parse', () => {
  const src = PARSE + `export let make = () => { let s = ''; for (let i = 0; i < 2000; i++) s += String.fromCharCode(97 + i % 26); return s }
    export let f = (n, s = make()) => { let cs = 0; for (let r = 0; r < n; r++) { const ast = parse(s); cs = (cs + hash(ast)) | 0 } return cs + cur.length }`
  agree(src, [0, 1, 7, 40])
  ok(releases(src) > 0, 'the loop releases its iterations')
  const grown = (n) => { const inst = jz(src, { optimize: 'speed' }), s = inst.exports.make(), at = inst.memory.buffer.byteLength; inst.exports.f(n, s); return inst.memory.buffer.byteLength - at }
  // (under the stress form every round walks, and the walk's scratch above the heap grows the memory)
  if (!stressed()) is(grown(1000), grown(50), 'a thousand parses grow what fifty do')
})

// A loop that only releases needs the walk (two kilobytes): at the size tier it gives back where a frame reads the flag,
// and in a module with none it leaves no trace. The clock and the seed make nothing a loop could give back.
test('iteration release: at the size tier a loop no frame reads for carries no state', () => {
  if (onWasi()) return  // `length` of what a handler caught asks the host
  const HEADED = `import { log } from 'host'\n` + PARSE
  const bare = HEADED + `export let main = (n) => { let cs = 0; for (let r = 0; r < n; r++) { const ast = parse('abcdef;gh'); cs = (cs * 31 + hash(ast)) | 0 } log(cs) }`
  const caught = HEADED + `export let main = (n) => { let cs = 0; for (let r = 0; r < n; r++) { try { const ast = parse('abcdef;gh'); if (r % 5 === 2) throw ast; cs = (cs * 31 + hash(ast)) | 0 } catch (x) { cs = (cs + x.length) | 0 } } log(cs) }`
  const framed = HEADED + `const g = (n, out) => { let cs = 0; for (let r = 0; r < n; r++) { const ast = parse('abcdef;gh'); if (r === 3) out.v = ast; cs = (cs * 31 + hash(ast)) | 0 } return cs }
    export let main = (n) => { let cs = 0; for (let r = 0; r < 3; r++) { const out = { v: null }; cs = (cs * 31 + g(n, out) + hash(out.v ?? [])) | 0 } log(cs) }`
  const clocked = HEADED.replace('import', `import { now } from 'performance'\nimport`) + `export let main = (n) => { let cs = 0; for (let r = 0; r < n; r++) { const t0 = now(); cs = (cs + (now() >= t0 ? r : 0)) | 0 } log(cs) }`
  for (const [what, src, size, speed] of [['no frame', bare, false, true], ['no frame, a handler', caught, false, true], ['a frame around', framed, true, true], ['a clock alone', clocked, false, false]]) {
    const out = [], imports = { host: { log: (v) => { out.push(v) } }, performance: { now: () => out.length } }
    for (const [optimize, state] of [['size', size], ['speed', speed]]) {
      const opts = { optimize, imports, alloc: false }
      is(/\$__loop_(due|close|unwind|left)\b/.test(compile(src, { ...opts, wat: true })), state, `${what}, ${optimize}: ${state ? 'a loop of its own' : 'no state'}`)
      jz(src, opts).exports.main(300)
    }
    oracle(src.replace(/import \{ (\w+) \} from '\w+'/g, (_, n) => n === 'log' ? 'const log = (v) => { globalThis.__logged = v }' : 'const now = () => 0')).main(300)
    is(out, [globalThis.__logged, globalThis.__logged], `${what}: what the host logs`)
  }
  delete globalThis.__logged
})

// The memory a call of `f` grows, on a fresh instance; `host` the functions a declared import takes.
const grownBy = (src, opts = {}, host = undefined) => (...args) => {
  const { exports, memory } = instantiate(new WebAssembly.Module(compile(src, { optimize: 'speed', ...opts })), host && { imports: host })
  const at = memory.buffer.byteLength
  exports.f(...args)
  return memory.buffer.byteLength - at
}

test('iteration release: a binding the next iteration replaces before reading carries the last one out, the rest goes', () => {
  // `ast` is read after the loop: the iteration that fails the test keeps it (frame-effects.js carriedBindings)
  const src = PARSE + `export let make = () => { let s = ''; for (let i = 0; i < 2000; i++) s += String.fromCharCode(97 + i % 26); return s }
    export let f = (n, s = make()) => { let ast = null, cs = 0; for (let r = 0; r < n; r++) { ast = parse(s); cs = (cs + hash(ast)) | 0 } ${CHURN}; return cs + hash(ast) + junk.length }`
  agree(src, [1, 7, 40])
  ok(releases(src) > 0, 'the loop releases its iterations')
  // a test that calls the runtime is not asked twice: the release stays behind it (optimize/loop-compact.js)
  const called = PARSE + `export let f = (n) => { let s = 'abcdef;gh', ast = null, cs = 0; for (let r = 0.5; r % 1000.5 < n; r++) { ast = parse(s); cs = (cs * 31 + hash(ast)) | 0 } ${CHURN}; return cs + hash(ast) + junk.length }`
  agree(called, [1, 7, 300])
  ok(releases(called) > 0, 'the loop behind a called test releases its iterations')
  const grown = (n) => { const inst = jz(src, { optimize: 'speed' }), s = inst.exports.make(), at = inst.memory.buffer.byteLength; inst.exports.f(n, s); return inst.memory.buffer.byteLength - at }
  // (the memory's growth is the policy's: under the stress form every round walks, a thousand parses five minutes)
  if (!stressed()) is(grown(1000), grown(50), 'a thousand parses grow what fifty do, where a compaction lets twice its slack pile up')
  // each a binding an iteration may read, or leave holding the one before, so its loop keeps all
  const keeps = [
    `let prev = null, ast = null; for (let r = 0; r < n; r++) { prev = ast; ast = parse(s) } ${CHURN}; return hash(ast) + (prev ? hash(prev) : 0)`,
    `let ast = null; for (let r = 0; r < n; r++) { if (r === 3) continue; ast = parse(s) } ${CHURN}; return hash(ast)`,
    `let ast = null; for (let r = 0; r < n; r++) { if (r === n - 1 && n > 2) break; ast = parse(s) } ${CHURN}; return hash(ast)`,
    `let ast = null; try { for (let r = 0; r < n; r++) { ast = parse(s + (r === 5 ? ast.length : '')) } } catch (e) { return -1 } ${CHURN}; return hash(ast)`,
    `let ast = null; const get = () => ast; for (let r = 0; r < n; r++) ast = parse(s); ${CHURN}; return hash(get())`,
    `let ast = parse(s); for (let r = 0; ast.length < 100000 && r < n; r++) ast = parse(s); ${CHURN}; return hash(ast)`,
  ]
  for (const body of keeps) agree(PARSE + `export let f = (n) => { let s = ''; for (let i = 0; i < 4000; i++) s += String.fromCharCode(97 + i % 26); ${body} }`, [1, 3, 9])
})

test('iteration release: an escape one iteration made leaves the next ones free to give their memory back', () => {
  // the first iteration hands the host a value (link lowers the flag to zero
  // there, an escape with no address); each release reads the flag the
  // iterations since the last one lowered, not one standing since the loop began
  const src = `import { keep } from "host"
    export let f = (n) => { let cs = 0
      for (let r = 0; r < n; r++) { const t = []; for (let k = 0; k < 4000; k++) t.push(k + r); if (r === 0) keep(t.length); cs = (cs + t[7]) | 0 }
      return cs }`
  const host = { host: { keep: () => 0 } }
  for (const n of [1, 9, 200]) is(instantiate(new WebAssembly.Module(compile(src, { optimize: 'speed', imports: host })), { imports: host }).exports.f(n), n * 7 + n * (n - 1) / 2, `f(${n})`)
  ok(releases(src, { imports: host }) > 0, 'the loop releases its iterations')
  // what the rounds make before the loop opens stays (a megabyte, layout.js LOOP_OPENS; 64 KiB where nothing
  // compacts), the walk keeps the first iteration, and a release takes back 64 KiB together (RELEASE_BYTES):
  // past them the memory stops growing
  const grown = grownBy(src, { imports: host }, host)
  is(grown(1000), grown(50), 'a thousand iterations grow what fifty do')
})

test('iteration release: a loop inside another keeps a state of its own, and its escapes reach the outer release', () => {
  // a loop's rounds pay one comparison and hold one local of it, whatever it does past its due (emit/control-flow.js
  // loopState): the perf corpus's slice kernel, whose inner loop copies `a[o + i]` on a receiver of no known kind
  // (`o + i` may concatenate), calls no kernel of it but past that test, and closes it past the one of its bit
  const kernel = `export let f = (a, offs, m, n) => { for (let b = 0; b < m; b = b + 1) { const o = offs[b]; for (let i = 0; i < n; i = i + 1) { a[o + i] = a[o + i] } } }`
  const KERNEL = /^\$__loop_(due|close)$/, bare = []
  const visit = (n, past) => {
    if (!Array.isArray(n)) return
    if (n[0] === 'call' && KERNEL.test(n[1]) && !past) bare.push(n[1])
    for (let i = 1; i < n.length; i++) visit(n[i], past || n[0] === 'if' && Array.isArray(n[i]) && n[i][0] === 'then' || n[0] === 'loop' && /lrc\d+again$/.test(n[1]))
  }
  for (const level of levels(2, 3, 'speed')) {
    const text = compile(kernel, { optimize: { level, watr: false }, wat: true })
    ok(text.includes('call $__loop_due') && text.includes('call $__loop_close'), `${level}: the loops give back what they make`)
    for (const f of parseWat(text)) if (Array.isArray(f) && f[0] === 'func' && !f[1].startsWith('$__')) visit(f, false)
    is(bare, [], `${level}: every one past a test`)
  }
  // the inner iterations store fresh keys into a parameter's table: the inner
  // releases and the outer one keep them, and the reads after the churn find them
  const src = `const tag = (a, offs, m, n) => { for (let b = 0; b < m; b++) { const o = offs[b]; for (let i = 0; i < n; i++) a[o + i] = b * 1000 + i } }
    export let f = (m, n) => {
      const a = [], offs = []
      for (let b = 0; b < m; b++) offs.push(b % 2 ? 'k' + b + '_' : b * n)
      tag(a, offs, m, n)
      const junk = []; for (let q = 0; q < ${stressed() ? 3000 : 40000}; q++) junk.push([q, q])
      let h = 0; for (let b = 1; b < m; b += 2) for (let i = 0; i < n; i += 7) h = (h * 31 + a['k' + b + '_' + i]) | 0
      return h + junk.length + a.length }`
  const host = oracle(src)
  for (const optimize of levels(0, 2, 3, 'size', 'speed')) {
    const m = run(src, { optimize })
    for (const [b, n] of stressed() ? [[1, 10], [4, 64], [6, 200]] : [[1, 10], [4, 3000], [6, 5000]]) is(m.f(b, n), host.f(b, n), `${optimize}: f(${b}, ${n})`)
  }
  // a parser made of closures (test/perf.js), over a string and over a parameter of no known kind, whose
  // `c.charCodeAt(0)` may run any closure stored under that name
  const parser = (input) => `export let f = (text) => {
    const s = ${input}
    let i = 0, n = s.length
    let peek = () => i < n ? s[i] : ''
    let next = () => { let c = peek(); i++; return c }
    let isDigit = (c) => c >= '0' && c <= '9'
    let total = 0
    while (i < n) { let c = next(); if (isDigit(c)) total = total * 10 + (c.charCodeAt(0) - 48) }
    return total
  }`
  for (const input of ['String(text)', 'text']) agree(parser(input), ['a1b22c333 ', '7', ''])
})

test('iteration release: a store through a receiver the site keeps names the receiver, re-read through its owner', () => {
  // `self.buf.chans` may run an accessor (Port's `get chans`), so the site keeps
  // the receiver as it is evaluated; the allocating value stages it through a
  // temp of its owner (emit/assignment.js stagedReference), which must keep it
  // too, or the flag goes to zero and every iteration stays
  const src = `class Buf { constructor(n) { this.chans = [new Float64Array(n)] } }
    class Port { constructor(n) { this.buf = new Buf(n) } get chans() { return 0 } }
    const tick = (self, n) => { for (let c = 0; c < 2; c++) self.buf.chans[c] = new Float64Array(n) }
    export let f = (n) => { let cs = 0
      for (let r = 0; r < n; r++) { const p = new Port(8); const q = r > 1e9 ? { buf: null } : p; tick(q, 4096); cs += q.buf.chans[1].length }
      return cs }`
  agree(src, [1, 7, 30])
  // (read as emitted: the helper has a zero of its own, for a value of no address, and the
  // optimizer after may splice it into `f`)
  const wat = compile(src, { optimize: { level: 'speed', watr: false }, wat: true })
  const f = funcWat(wat, 'f')
  ok(/call \$__esc_(val|elem)/.test(f) && !/global\.set \$__esc\s*\(i32\.const 0\)/.test(f), 'the store lowers the flag to its receiver, not to zero')
  const grown = grownBy(src)
  is(grown(300), grown(1), 'three hundred iterations grow what one does')
})

test('iteration release: a loop calling a function of the program stays a loop that releases', () => {
  // the loop indexes a small typed array by its counter, which a copy per value
  // would make literal (plan/literals.js unrollTypedArrayLoops): the copies
  // would have no boundary to give an iteration's memory back at.
  const src = `let report = null
    const make = (n) => { const o = { buf: new Float64Array(n), next: null }; o.next = { buf: new Float64Array(n) }; o.buf[0] = n; return o }
    const median = (a) => { const s = a.slice().sort(); return s[s.length >> 1] }
    export let f = (n) => { let out = null; const samples = new Float64Array(11)
      for (let i = 0; i < 11; i++) { out = make(n); samples[i] = out.buf[0] + i }
      report = [median(samples), out.buf[0], out.next.buf.length]
      return report[0] + report[1] + report[2] }`
  agree(src, [1, 8, 3000])
  const grown = grownBy(src)
  ok(grown(100000) <= 4 * 2 * 100000 * 8, `eleven iterations of 1.6 MB grow ${grown(100000)} bytes, not eleven times that`)
})

// A decoder made per call, its method filing a cell of its own, and a wrapper that tests
// what it made: 64 KB a decode, and a loop that keeps only its last one.
const DEC = `const decoder = () => { let buf = new Uint8Array(0); return { decode(chunk) { buf = buf.length ? chunk : chunk; const out = []
    for (let k = 0; k < 4; k++) { const d = new Float32Array(4096); d[0] = chunk[k] + k; out.push(d) }
    buf = buf.subarray(1); return { channelData: out, rate: 44100 } } } }
  const decode = (src) => { const out = decoder().decode(src); if (!out.channelData.length) throw new Error('no frame'); return out }\n`
const HEAD = `const src = new Uint8Array(64); for (let i = 0; i < 64; i++) src[i] = i\n      let out = null`
const TAIL = `return out.channelData[3][0] + out.channelData.length + out.rate`

test('iteration release: a loop in a local arrow calling a function that throws is still the function\'s own', () => {
  // A harness's shape: `const once = () => { for (…) out = decode(src) }`. Spliced where it
  // is called, the arrow's loop assigns a binding of the function, and the memory of a
  // decode goes as the next begins; kept a closure, the binding is a captured cell and
  // every decode stays. The speed tier's splice of a body that throws would have written
  // a `throw` into the arrow, which then stays a closure (plan/inline.js keptInClosure).
  // called from two loops, two decodes a call: the loop around the calls gives a call's
  // last decode back by compaction, which is the JS host's alone (module/core/stub-log.js
  // compactOn): under WASI it keeps one a call, with an arrow or with the loops written out
  const looped = DEC + `export let f = (n) => { ${HEAD}
      const once = () => { for (let r = 0; r < 2; r++) out = decode(src) }
      for (let i = 0; i < 3; i++) once()
      let t = 0
      for (let i = 0; i < n; i++) { const t0 = i; once(); t += i - t0 }
      ${TAIL} + t }`
  // called twice in a row: each call a loop of the function's own, which its release gives back on any host
  const twice = DEC + `export let f = (n) => { ${HEAD}
      const pass = (m) => { for (let r = 0; r < m; r++) out = decode(src) }
      pass(2); pass(n)
      ${TAIL} }`
  for (const [shape, src] of [['called in two loops', looped], ['called twice', twice]]) {
    agree(src, [0, 1, 7])
    if (stressed()) continue
    // (kept, a thousand calls are 128 MB, or 64; released, a few decodes and what the memory's doubling adds)
    const many = grownBy(src)(1000)
    ok(many <= 128 * 2 * 65536, `${shape}: a thousand calls grow ${many} bytes, not what they made`)
  }
})

test('iteration release: a jump of a loop inside the body is that loop\'s, and the iteration still releases', () => {
  // A callee that leaves a loop of its own by `break`, spliced before the assignment that
  // carries the result: the walk that finds a carried binding stopped at any jump
  // (frame-effects.js mayCutIteration), the loop gave nothing back, and under WASI, where
  // nothing compacts, a thousand decodes stayed (2,048 pages where 2).
  const inner = {
    'a break of an inner for': `let k = 0; for (let i = 0; i < 4; i++) { if (d.channelData[i][0] > 2) break; k++ }`,
    'a continue of an inner for': `let k = 0; for (let i = 0; i < 4; i++) { if (d.channelData[i][0] > 2) continue; k++ }`,
    'a break of an inner while': `let k = 0; while (k < 4) { if (d.channelData[k][0] > 2) break; k++ }`,
    'a jump two loops in': `let k = 0; for (let i = 0; i < 2; i++) for (let j = 0; j < 2; j++) { if (d.channelData[i * 2 + j][0] > 2) break; k++ }`,
  }
  for (const [shape, loop] of Object.entries(inner)) {
    const src = DEC + `export let f = (n) => { ${HEAD}
      for (let r = 0; r < n; r++) { const d = decode(src); ${loop}; d.rate = k; out = d }
      ${TAIL} }`
    agree(src, [1, 7])
    if (stressed()) continue
    const grown = grownBy(src)
    is(grown(1000), grown(40), `${shape}: a thousand decodes grow what forty do`)
  }
  // a jump that names a label is the labelled loop's, and a `continue` of the loop itself ends
  // its round: the last iteration assigns nothing, and what the one before stored is read after
  const ends = [
    `let ast = null; outer: for (let r = 0; r < n; r++) { for (let i = 0; i < 3; i++) { if (r === n - 1 && n > 2) break outer } ast = parse(s) } ${CHURN}; return hash(ast)`,
    `let ast = null; outer: for (let r = 0; r < n; r++) { for (let i = 0; i < 3; i++) { if (r === n - 1 && n > 2) continue outer } ast = parse(s) } ${CHURN}; return hash(ast)`,
    `let ast = null; for (let r = 0; r < n; r++) { if (r === n - 1 && n > 2) continue; ast = parse(s) } ${CHURN}; return hash(ast)`,
  ]
  for (const body of ends) agree(PARSE + `export let f = (n) => { let s = ''; for (let i = 0; i < 4000; i++) s += String.fromCharCode(97 + i % 26); ${body} }`, [1, 3, 9])
})

test('iteration release: a module binding keeps what it was given, the rest goes', () => {
  const src = `let g = null
    export let f = (n) => { let cs = 0; for (let i = 0; i < n; i++) { const t = []; for (let k = 0; k < 40; k++) t.push(k); g = [i, t.length]; cs += t[3] } ${CHURN}; return g[0] + g[1] + cs + junk.length }`
  agree(src)
  ok(releases(src) > 0)
  const put = `let held = null
    const put = (v) => { held = v }
    export let f = (n) => { for (let i = 0; i < n; i++) put([i, 4]); ${CHURN}; return held[0] + held[1] }`
  agree(put)
  ok(releases(put) > 0, 'a callee storing into a module binding is flagged where it runs')
})

test('iteration release: a store into a binding outside the loop, or into what one holds, keeps all', () => {
  // every iteration makes more than a release takes at once (BIG); what the
  // first one keeps must outlive the releases after it
  const cases = [
    `export let f = (n) => { let first = null; for (let i = 0; i < n; i++) { ${BIG}; if (i === 0) first = [i + 3, big.length] } ${CHURN}; return first[0] + first[1] + junk.length }`,
    `export let f = (n) => { let a = null, b = 0; for (let i = 0; i < n; i++) { ${BIG}; if (i === 0) [a, b] = [[i, 7], big.length] } ${CHURN}; return a[0] + a[1] + b + junk.length }`,
    `export let f = (n) => { const out = []; for (let i = 0; i < n; i++) { ${BIG}; out.push([i, big[1]]) } ${CHURN}; let s = 0; for (const p of out) s += p[0] + p[1]; return s }`,
    `export let f = (n) => { const fs = []; for (let i = 0; i < n; i++) { ${BIG}; const v = [i]; fs.push(() => v[0] + big.length) } ${CHURN}; return fs[0]() + fs[n >> 1]() + fs.length }`,
    `export let f = (n) => { const o = { x: null }; for (let i = 0; i < n; i++) { ${BIG}; if (i === 0) o.x = [i, 5] } ${CHURN}; return o.x[0] + o.x[1] }`,
    `export let f = (n) => { const m = new Map(); for (let i = 0; i < n; i++) { ${BIG}; m.set(i, [i * 3]) } ${CHURN}; return m.get(0)[0] + m.get(n - 1)[0] + m.size }`,
    `export let f = (n) => { let s = ''; for (let i = 0; i < n; i++) { ${BIG}; s += 'x' + i } ${CHURN}; return s.length + s.charCodeAt(1) }`,
    `const keep = (o, v) => { if (!o.v) o.v = v }
      export let f = (n) => { const o = { v: null }; for (let i = 0; i < n; i++) { ${BIG}; keep(o, [i, 9]) } ${CHURN}; return o.v[0] + o.v[1] }`,
    `export let f = (n) => { let head = null; for (let i = 0; i < n; i++) { ${BIG}; head = { v: i, next: head } } ${CHURN}; let s = 0; for (let p = head; p; p = p.next) s += p.v; return s }`,
    `let g = null
      export let f = (n) => { for (let i = 0; i < n; i++) { ${BIG}; if (i === 0) g = [i + 1, 3] } ${CHURN}; return g[0] + g[1] }`,
  ]
  for (const src of cases) agree(src, [1, 3, 9])
  // the parser's loop, which the walk releases, keeping a tree in each way
  const S = `let s = ''; for (let i = 0; i < 4000; i++) s += String.fromCharCode(97 + i % 26)`
  const kept = [
    `let first = null; for (let r = 0; r < n; r++) { const ast = parse(s); if (r === 0) first = ast; cs = (cs + hash(ast)) | 0 } ${CHURN}; return cs + hash(first)`,
    `const trees = []; for (let r = 0; r < n; r++) { const ast = parse(s); if (r % 2 === 0) trees.push(ast); cs = (cs + hash(ast)) | 0 } ${CHURN}; return cs + hash(trees[0]) + trees.length`,
    `const box = { t: null }; for (let r = 0; r < n; r++) { const ast = parse(s); if (r === 0) box.t = ast; cs = (cs + hash(ast)) | 0 } ${CHURN}; return cs + hash(box.t)`,
    `let get = null; for (let r = 0; r < n; r++) { const ast = parse(s); if (r === 0) get = () => ast; cs = (cs + hash(ast)) | 0 } ${CHURN}; return cs + hash(get())`,
  ]
  for (const body of kept) agree(PARSE + `export let f = (n) => { ${S}; let cs = 0; ${body} }`, [1, 3, 9])
})

test('iteration release: a receiver made before the loop, and after the outermost frame began, is logged while the loop runs', () => {
  // `o` is the caller's, younger than the frame that reads the flag: a store
  // into it is logged only as one older than the loop's mark
  const src = PARSE + `const fill = (o, s, n) => { let cs = 0; for (let r = 0; r < n; r++) { const ast = parse(s); if (r === 0) o.t = ast; cs = (cs + hash(ast)) | 0 } return cs }
    export let f = (n) => { let s = ''; for (let i = 0; i < 4000; i++) s += String.fromCharCode(97 + i % 26)
      const a = { t: null }, b = { t: null }
      const cs = fill(a, s, n) + fill(b, s.slice(1), n)
      ${CHURN}; return cs + hash(a.t) + hash(b.t) + junk.length }`
  agree(src, [1, 3, 9])
  ok(releases(src) > 0, 'the callee\'s loop releases its iterations')
})

test('iteration release: a compaction inside the loop starts the next release afresh', () => {
  // the walk keeps the growing array at the top, so the memory below it
  // piles up until the loop compacts it, which moves what the mark names
  const src = `let g = []
    export let f = (n) => { g = []; let cs = 0; for (let i = 0; i < n; i++) { const t = []; for (let k = 0; k < 64; k++) t.push(k + i); g = g.concat([t[i & 63]]); cs = (cs + t[5]) | 0 } ${CHURN}; let s = 0; for (const x of g) s = (s + x) | 0; return s + cs + g.length }`
  agree(src, [10, 3000])
  ok(releases(src) > 0)
  // a callee's loop compacts while the iteration runs: it moves what a module
  // binding took before the move emptied the log, so the release after it keeps all
  const nested = `let early = null
    const grow = (r) => { let acc = []; for (let i = 0; i < 3000; i++) { const t = []; for (let k = 0; k < 64; k++) t.push(k + i); if (r === 0 && i === 10) early = [i, 42, t[3]]; acc = acc.concat([t[(i + r) & 63]]) } return acc.length }
    export let f = (n) => { let cs = 0; for (let r = 0; r < n; r++) { const big = []; for (let k = 0; k < 20000; k++) big.push(k + r); cs = (cs + grow(r) + big[7]) | 0 } ${CHURN}; return cs + early[0] + early[1] + early[2] }`
  agree(nested, [1, 2, 3])
  ok(releases(nested) > 0)
})

test('iteration release: a return, a throw or a branch out of a released loop leaves what it holds', () => {
  agree(PARSE + `export let f = (n) => { let s = ''; for (let i = 0; i < 50; i++) s += 'ab'; for (let r = 0; r < n; r++) { const ast = parse(s); if (r === (n >> 1)) return hash(ast) + ast.length } return -1 }`)
  agree(PARSE + `export let f = (n) => { let s = 'abcdef'; try { for (let r = 0; r < n; r++) { const ast = parse(s); if (r === n - 1) throw ast } } catch (x) { ${CHURN}; return hash(x) + junk.length } return 0 }`)
  agree(PARSE + `export let f = (n) => { let s = 'abcdef', cs = 0; outer: for (let q = 0; q < 3; q++) { for (let r = 0; r < n; r++) { const ast = parse(s); cs = (cs + hash(ast)) | 0; if (r === 5) continue outer } } return cs }`)
  // a function returning from a released loop leaves the log's floor where it found it
  const src = PARSE + `const find = (s, c) => { for (let r = 0; r < 3; r++) { const ast = parse(s); for (let i = 0; i < ast.length; i++) if (ast[i][0] === c) return i } return -1 }
    export let f = (n) => { let cs = 0; for (let k = 0; k < n; k++) cs += find('hello world', 111) + find('abc', 99); return cs }`
  agree(src)
})

// What an exception leaves open the handler closes (module/core/reach.js `__loop_unwind`), as the host does
// for a call of its own that threw inside another (interop.js `leave`): what those loops told of is told to
// the loops around, whose next release would take what they stored.
test('iteration release: the loops an exception left open are closed where it is caught', () => {
  // (under the stress form every round walks what the ones before kept)
  const ns = stressed() ? [1, 7] : [1, 7, 90]
  const RISKY = `const risky = (into, s, k) => { for (let i = 0; i < 60; i++) { const ast = parse(s); if (i % 7 === 0) into.push(ast); if (i === k) throw new Error('at ' + i) } return into.length }`
  agree(PARSE + RISKY + `
    export let f = (n) => { const s = 'abcdef;gh', kept = [], into = []; let cs = 0
      for (let r = 0; r < n; r++) { try { cs = (cs + risky(into, s, r % 80)) | 0 } catch (x) { kept.push([r, x.message]) } cs = (cs + hash(parse(s))) | 0 }
      ${CHURN}; for (const k of kept) cs = (cs + k[0] + k[1].length) | 0; for (const k of into) cs = (cs * 31 + hash(k)) | 0; return cs + kept.length + junk.length }`, ns)
  // (the host called as a round begins, the heap where the loop opened, and past what the round made)
  for (const [first, last] of [['again(r % 80)', '0'], ['0', 'again(r % 80)']]) {
    const nested = PARSE + `const into = []
      export const inner = (k) => { for (let i = 0; i < 60; i++) { const ast = parse('abcdef;gh'); if (i % 7 === 0) into.push(ast); if (i === k) throw new Error('at ' + i) } return into.length }
      export const f = (n) => { const s = 'xyz;', kept = []; let cs = 0
        for (let r = 0; r < n; r++) { cs = (cs + ${first}) | 0; const ast = parse(s); if (r % 3 === 0) kept.push(ast); cs = (cs + ${last} + hash(ast)) | 0 }
        ${CHURN}; for (const k of kept) cs = (cs * 31 + hash(k)) | 0; for (const k of into) cs = (cs * 31 + hash(k)) | 0; return cs + kept.length + junk.length }`
    for (const level of levels(0, 2, 3, 'size', 'speed')) for (const open of level ? [false, true] : [false]) {
      const again = (k) => { try { return m.exports.inner(k) } catch (e) { return e.message.length } }
      const m = jz(`import { again } from 'host'\n` + nested, { optimize: open ? { level, compactSlack: 4096 } : level, imports: { host: { again } } })
      const host = oracle(`const again = (k) => { try { return inner(k) } catch (e) { return e.message.length } }\n` + nested)
      for (const n of ns) is(m.exports.f(n), host.f(n), `${level}${open ? ', open' : ''}: the host's own call, f(${n})`)
    }
  }
})

test('iteration release: a release after a compaction of the loop\'s own starts a mark of its own', () => {
  // The loop compacts what it keeps (optimize/loop-compact.js) and releases its
  // iterations: a compaction moves what the escapes before it reached, empties
  // the log and moves the epoch, which the release reads afresh.
  const src = `const keep = []
    export let f = (n, a, b) => { let s = 0
      for (let i = 0; i < n; i++) { const t = [i, i + 1, i + 2, i + 3]; if (i >= a && i < b) keep.push(t); s = (s + t[1]) | 0 }
      let h = 0; for (let k = 0; k < keep.length; k++) h = (h * 31 + keep[k][2]) | 0
      return s + h }`
  for (const compactSlack of [4096, 32768, undefined])
    for (const [n, a, b] of [[6000, 500, 3000], [20000, 3000, 4000], [50000, 10, 20000]])
      is(jz(src, { optimize: { level: 'speed', ...(compactSlack ? { compactSlack } : {}) } }).exports.f(n, a, b), oracle(src).f(n, a, b),
        `slack ${compactSlack ?? 'default'}: f(${n}, ${a}, ${b})`)
  ok(releases(src) > 0, 'the loop releases its iterations')
})

// The immutable-update idiom: each step replaces every record with a literal
// the emitter writes into the cells its element had (emit-assign.js
// tryStructInlineReplaceStore).
const IMMUTABLE = `const N = 256
  const init = () => { const ps = []; let s = 0x1234abcd | 0
    for (let i = 0; i < N; i++) { s ^= s << 13; s ^= s >>> 17; s ^= s << 5
      const vx = ((s >>> 4) & 15) - 8, vy = ((s >>> 8) & 15) - 8
      ps.push({ x: (s >>> 12) & 1023, y: (s >>> 20) & 1023, vx: (vx === 0 ? 1 : vx) | 0, vy: (vy === 0 ? 1 : vy) | 0 }) }
    return ps }
  const step = (ps) => { let h = 0x811c9dc5 | 0
    for (let it = 0; it < 16; it++) { let sum = it | 0
      for (let i = 0; i < N; i++) {
        const p = ps[i]
        const nx = (p.x + p.vx) | 0, ny = (p.y + p.vy) | 0
        const hitX = nx < 0 || nx > 1023, hitY = ny < 0 || ny > 1023
        const x = hitX ? p.x : nx, y = hitY ? p.y : ny
        const vx = hitX ? -p.vx | 0 : p.vx, vy = hitY ? -p.vy | 0 : p.vy
        ps[i] = { x: x, y: y, vx: vx, vy: vy }
        sum = (sum + x + Math.imul(y, 31)) | 0 }
      h = Math.imul(h ^ sum, 16777619) }
    return h >>> 0 }
  export let f = () => step(init())`
// a forward hop: `(if (result i32) (i32.eq (i32.load A) (i32.const -1)) …)`
const isHop = n => n[0] === 'if' && Array.isArray(n[2]) && n[2][0] === 'i32.eq' && Array.isArray(n[2][1]) && n[2][1][0] === 'i32.load' &&
  Array.isArray(n[2][2]) && n[2][2][0] === 'i32.const' && Number(n[2][2][1]) === -1
const find = (n, pred, out = []) => { if (Array.isArray(n)) { if (pred(n)) out.push(n); for (let i = 1; i < n.length; i++) find(n[i], pred, out) } return out }

test('iteration release: a loop that allocates nothing as emitted carries no compaction and no release', () => {
  is(run(IMMUTABLE, { optimize: 'speed' }).f(), oracle(IMMUTABLE).f(), 'f() as the host answers')
  if (onKernel()) return  // the kernel leg's WAT differs; the in-process leg owns the shape
  // before watr, which inlines the step into the export; the step and what the speed tier split off it
  const text = compile(IMMUTABLE, { optimize: { level: 'speed', watr: false }, wat: true })
  const steps = parseWat(text).filter(n => Array.isArray(n) && n[0] === 'func' && /^\$step(\$|$)/.test(n[1]))
  const body = JSON.stringify(steps)
  ok(steps.length > 0 && !/"call","\$__alloc/.test(body), 'the step allocates nothing as emitted')
  ok(!/"call","\$__(gc_begin|loop_\w+)"/.test(body), 'its loops test neither the compaction\'s threshold nor the release\'s')
  // and the receiver's forward hop leaves them (optimize/forward-hops.js): a compaction's forward rebound it
  // (every step function's: `find` reads a node's operands, from its second entry)
  const loops = steps.flatMap(f => find(f, n => n[0] === 'loop' && find(n.slice(1), m => m[0] === 'loop').length === 0))
  ok(loops.length > 0, 'the step keeps its loops')
  for (const l of loops) is(find(l, isHop).length, 0, `no hop inside ${l[1]}`)
  // a call keeps nothing: the memory twenty calls leave is what one leaves
  const { exports, memory } = jz(IMMUTABLE, { optimize: 'speed' })
  exports.f()
  const used = memory.used
  for (let k = 0; k < 20; k++) exports.f()
  is(memory.used, used, 'twenty calls keep what one does')
})

// The kernel bounded by the array's own length: every store of the loop is in
// bounds, so the loop saves the array for the reset once ahead of itself
// (emit/control-flow.js), a record the reset log keeps until the round's clear
// (core/durable-log.js).
test('iteration release: a loop whose one allocation is the reset log\'s save carries no compaction and no release', () => {
  const src = IMMUTABLE.replace(/i < N; i\+\+\) \{(\s+)const p = ps\[i\]/, 'i < ps.length; i++) {$1const p = ps[i]')
  ok(src !== IMMUTABLE, 'the kernel bounded by its own length')
  is(run(src, { optimize: 'speed' }).f(), oracle(src).f(), 'f() as the host answers')
  if (onKernel()) return  // the kernel leg's WAT differs; the in-process leg owns the shape
  const text = compile(src, { optimize: { level: 'speed', watr: false }, wat: true })
  const steps = parseWat(text).filter(n => Array.isArray(n) && n[0] === 'func' && /^\$step(\$|$)/.test(n[1]))
  ok(steps.length > 0 && !/"call","\$__(gc_begin|loop_\w+)"/.test(JSON.stringify(steps)), 'its loops test neither the compaction\'s threshold nor the release\'s')
})

// What a sequence makes ahead of its own throw is made on the way out of the
// loop (optimize/quiet-loops.js doomedTo). Caught inside the loop it is a
// round's, and where a branch may leave ahead of the throw it may be another's.
const TURNS = (turn, body) => `class Task { constructor(id, link) { this.id = id; this.link = link; this.held = null; this.n = 0 } }
  class Ring {
    constructor() { this.list = null; this.at = null; this.last = null }
    find(id) { let t = this.list; while (t !== null && t.id !== id) t = t.link; return t }
    turn(id) { const t = this.find(id); ${turn} t.held = this.at; this.at = t; t.n++; return t }
  }
  const make = (n) => { const r = new Ring(); for (let i = 0; i < n; i++) r.list = new Task(i, r.list); return r }
  const drive = (r, n, m) => { let s = 0; for (let i = 0; i < n; i++) { ${body} s = (s * 3 + t.n + (t.held === null ? 1 : t.held.id)) | 0 } return s }
  export const f = (n) => drive(make(5), n, 5) + drive(make(3), n + 1, 3)
  export const g = (n) => { try { return drive(make(3), n, 4) } catch (e) { return e.message.length } }`
const THROWN = `if (t === null) throw new Error('no task of the ring has the number ' + id);`

test('iteration release: what is made on the way to a throw is no round\'s', () => {
  const MACHINERY = /\$__(log_open|gc_begin|iter_release|iter_take)/
  for (const [what, quiet, src] of [
    ['a method that throws', true, TURNS(THROWN, 'const t = r.turn(i % m);')],
    ['caught in the loop', false, TURNS(THROWN, `let t = r.list; try { t = r.turn(i % m) } catch (e) { s += e.message.length }`)],
    ['one that keeps what it made and may go on', false, TURNS(`if (t === null) { this.last = ['no task', id]; if (id !== 7) return this.list; throw new Error('seven') }`, 'const t = r.turn(i % m);')],
  ]) {
    agree(src, [0, 3, 50])
    is(run(src).g(50), oracle(src).g(50), `${what}: the error reaches whoever catches it`)
    if (onKernel()) continue  // the kernel leg's WAT differs; the in-process leg owns the shape
    for (const level of [2, 3, 'speed'])
      is(!MACHINERY.test(funcWat(compile(src, { optimize: { level, watr: false }, wat: true }), 'drive')), quiet, `${what}: at ${level} the loop ${quiet ? 'carries neither' : 'keeps its machinery'}`)
  }
  // each round's error caught in the loop is given back as it goes
  const { exports, memory } = jz(TURNS(THROWN, `let t = r.list; try { t = r.turn(i % m) } catch (e) { s += e.message.length }`), { optimize: 2 })
  exports.g(40000)
  const used = memory.used
  exports.g(400000)
  ok(memory.used - used < 1 << 18, `ten times the rounds keep no more: ${memory.used - used} B`)
})

// A loop whose `+` may concatenate keeps its compaction and its release; the
// copy the speed tier makes for the slots that hold numbers (optimize/
// specialize.js), every other value left to the loop as written, allocates
// nothing and carries neither (optimize/quiet-loops.js quietOptimizedLoops).
const MIXED = `const N = 50
  const build = (n) => { const a = []; for (let i = 0; i < n; i++) a.push(i); a[N] = { value: 7 }; a[N + 1] = 'tail'; return a }
  const bump = (a) => {
    let sum = 0
    for (let r = 0; r < 3; r++) {
      for (let i = 0; i < N; i++) a[i] = a[i] + 1
      for (let i = N + 2; i < a.length; i++) a[i] = a[i] + 1
      sum = sum + a[0] + a[a.length - 1] + a[N].value
    }
    return sum
  }
  export const f = (n) => bump(build(n)) + bump(build(n + 1))`

test('iteration release: a specialized copy that allocates nothing carries no compaction and no release', () => {
  agree(MIXED, [0, 10, 50, 60])
  if (onKernel()) return  // the kernel leg's WAT differs; the in-process leg owns the shape
  const text = compile(MIXED, { optimize: { level: 'speed', sourceInline: false, watr: false }, wat: true })
  const bump = parseWat(text).find(n => Array.isArray(n) && n[0] === 'func' && n[1] === '$bump')
  const inner = find(bump, n => n[0] === 'loop' && find(n.slice(1), m => m[0] === 'loop').length === 0)
  const copy = l => /(\.f\d+)+$/.test(l[1]) && find(l, m => m[0] === 'br' && /^\$__sp/.test(m[1])).length > 0
  const heap = l => JSON.stringify(l).includes('"$__heap"')
  ok(inner.some(copy), 'the speed tier copies the loops for the slots that hold numbers')
  ok(inner.some(l => copy(l) && !heap(l)), 'a copy that allocates nothing tests neither the compaction\'s threshold nor the release\'s')
  ok(inner.some(l => !copy(l) && heap(l)), 'the loop as written keeps both')
})

// The walk of what a frame or a loop keeps reads the log of what the escapes wrote into only where the program
// logs one: here nothing stores into what a call did not make but a number into a module array, whose saved
// words the reset's own log holds, and the walk read the module's first two kilobytes as entries.
test('iteration release: a program that logs no receiver has no log to walk', () => {
  const src = `const b = [1, 2, 3]
    const o = { get x() { b[1] += 1; return 1 } }
    export let f = (n) => { b[1] = n; let s = 0; for (let i = 0; i < 5; i++) { s += Math.sqrt(b[1] * 4 + 1) * i; s += ({ ...o }).x } return Math.round(s * 1000) }`
  agree(src, [1, 3, 7])
  if (!onKernel()) ok(!/\(func \$__root\b/.test(compile(src, { optimize: 'size', wat: true })), 'it logs none')
})

// What a loop's rounds made before it opened stays below its mark for as long as what is around it runs. A function
// the host enters, or that its code calls outside every loop, opens its outermost loop at the first round.
test('iteration release: the first rounds of a loop entered seldom go with the rest', () => {
  if (stressed()) return   // (the walk's scratch grows the memory)
  const BODY = `const work = (r) => { const a = []; for (let k = 0; k < 30000; k++) a.push([k, r]); return a }
    const keep = { last: null }`
  const LOOP_OF = `let s = 0; for (let r = 0; r < n; r++) { const a = work(r); if (r % 50 === 7) keep.last = a; s = (s + a[r % 30000][0] + a.length) | 0 } return s`
  const programs = {
    'the host\'s own call': `${BODY}\n export let f = (n) => { ${LOOP_OF} }`,
    'a call outside a loop': `${BODY}\n const run = (n) => { ${LOOP_OF} }\n export let f = (n) => { try { return run(n) } finally { keep.last = null } }`,
  }
  for (const [what, src] of Object.entries(programs)) for (const optimize of levels(2, 'size', 'speed')) {
    const grown = (n) => {
      const { exports, memory } = jz(src, { optimize, memory: 64 }), at = memory.buffer.byteLength
      is(exports.f(n), oracle(src).f(n), `${what} at ${optimize}: ${n} rounds`)
      return memory.buffer.byteLength - at
    }
    is(grown(40), grown(1), `${what} at ${optimize}: forty rounds in the memory of one`)
  }
})

// A loop's specialized copy that meets what it did not assume leaves for the loop as written, whose round a dispatch
// enters ahead of its release. A site that asks no release of a record that has one due would be told of it for ever.
test('iteration release: a loop left from its specialized copy ends, its release past the dispatch', () => {
  agree(`class Bag {}
    class List {
      constructor() { this.items = null; this.hi = 0 }
      add(v) {
        if (this.items === null) this.items = new Array(10)
        else if (this.hi >= this.items.length) { const more = new Array(2 * this.items.length); for (let i = 0; i < this.hi; i++) more[i] = this.items[i]; this.items = more }
        this.items[this.hi] = v; this.hi += 1
      }
    }
    class Finder {
      constructor() { this.other = new List() }
      run(size) { this.head = new Array(size); this.nodes = new Array(size); for (let i = 0; i < size; i++) this.other.add(new Bag()); this.head[0] = 0 }
    }
    export let f = (n) => { let s = 0; for (let i = 0; i < 5; i++) { const w = new Finder(); w.run(n); s += w.other.hi + w.head.length } return s }`, [1, 40, 3000])
})

// A round that assigns a binding in a loop of a constant count assigns it on every way through: its first round runs.
test('iteration release: a binding assigned in a loop of a constant count inside is carried as one assigned outright', () => {
  const src = (count, before = '') => PARSE + `export let f = (n) => { let out = null, cs = 0; for (let i = 0; i < n; i++) { ${before} for (let r = 0; r < ${count}; r++) out = parse('abcdef;gh') } ${CHURN}; return (out === null ? 7 : hash(out)) + junk.length + cs }`
  for (const [what, s] of [['once', src(1)], ['three times', src(3)], ['never', src(0)], ['a count of the caller\'s', src('n & 3')],
    ['read before', src(1, 'if (out !== null) cs = (cs + out.length) | 0;')]]) agree(s, [0, 1, 6, 40])
  // (the loops that only compact: as many as where the round assigns it outright, more where the inner loop may not run)
  const plain = src(1).replace('for (let r = 0; r < 1; r++) out', 'out')
  if (!onKernel()) is([src(1), src(3), src('n & 3')].map(s => keeps(s) > keeps(plain)), [false, false, true], 'the outer loop releases where the inner one surely runs')
  // a jump out of the inner loop ahead of the assignment leaves it unassigned
  agree(PARSE + `export let f = (n) => { let out = null, cs = 0; for (let i = 0; i < n; i++) { for (let r = 0; r < 2; r++) { if (i % 3 === 1) break; out = parse('abcdef;gh') } cs = (cs + (out === null ? 1 : hash(out))) | 0 } ${CHURN}; return cs + junk.length }`, [0, 1, 6, 40])
})

// `a + b` was counted as an allocation where it may make text and `a += b`, as which the source's `a = a + b` is read, was not:
// its loop was given nothing, and each round's text, a copy of the one before, stayed until the call ended. 20000 rounds of a
// letter and a number left 440 MB.
test('iteration release: an assignment that adds may make text, and its loop gives it back', () => {
  if (stressed()) return   // (the walk's scratch grows the memory)
  // (the size tier compacts no loop)
  const LOOPS = {
    'a local': 'let s = 0; for (let i = 0; i < n; i++) s += q[i & 1]; return s.length',
    'a local added to outright': 'let s = 0; for (let i = 0; i < n; i++) s = s + q[i & 1]; return s.length',
    'a field': 'const o = { s: 0 }; for (let i = 0; i < n; i++) o.s += q[i & 1]; return o.s.length',
  }
  for (const [what, body] of Object.entries(LOOPS)) for (const optimize of levels(2, 'speed')) {
    const src = `const g = (n, q) => { ${body} }\n export let f = (n) => g(n, [1, "b"])`
    const { exports, memory } = jz(src, { optimize })
    is(exports.f(20000), oracle(src).f(20000), `${what} at ${optimize}: what the host answers`)
    ok(memory.buffer.byteLength < 2 ** 24, `${what} at ${optimize}: ${memory.buffer.byteLength >> 16} pages`)
  }
})

// A callback's body emitted in place is a copy wherever it names the callback's parameter (type/clone.js), and its loops were
// no longer the ones the census had let give back: each round stayed, 128 MB of 900000 in the second, 16 MB in the first.
// A function whose typed variants took its every call is in the list still, its sum read as one that may be text:
// the collector's state came with the release its loop was given (1,540 bytes became 2,002).
test('iteration release: a loop in a function nothing calls any more brings no collector into the module', () => {
  const src = `const sum = (w, t) => { let s = 0; for (let i = 0; i < t.length; i++) s += w[i] * t[i]; return s }
    export let fit = (t) => { const w = new Float64Array(t.length); for (let i = 0; i < w.length; i++) w[i] = i; return sum(w, t) }
    export let first = (a) => a[1] * 10 + a.length`
  for (const optimize of levels(2, 3, 'speed')) is(run(src, { optimize }).fit([1.5, 2, 4]), 10, `${optimize}: 0 * 1.5 + 1 * 2 + 2 * 4`)
  if (onKernel() || stressed()) return
  for (const optimize of levels(2, 3, 'speed')) ok(!compile(src, { optimize, wat: true }).includes('(global $__gc_epoch'), `${optimize}: no collector`)
})

test('iteration release: a loop in a callback emitted in place gives back as the loop written', () => {
  if (stressed()) return   // (the walk's scratch grows the memory)
  const ROUNDS = { 'dropped': 'const a = [i, v]; a.push(i); s += a.length', 'replaced': 'G.last = { x: i, t: [i, v] }; s += G.last.x' }
  const CALLS = { forEach: (b) => `R.forEach((v) => { ${b} })`, map: (b) => `s += R.map((v) => { ${b} return v }).length`, reduce: (b) => `s += R.reduce((z, v) => { ${b} return z + v }, 0)` }
  for (const [what, round] of Object.entries(ROUNDS)) for (const [name, call] of Object.entries(CALLS)) for (const optimize of levels(2, 'speed')) {
    const src = `const G = { last: null }, R = [1, 2, 3]\n export let f = (n) => { let s = 0; ${call(`for (let i = 0; i < n; i++) { ${round} }`)}; return s }`
    const { exports, memory } = jz(src, { optimize })
    is(exports.f(60000), oracle(src).f(60000), `${what} under ${name} at ${optimize}: what the host answers`)
    const at = memory.buffer.byteLength
    exports.f(180000)
    is(memory.buffer.byteLength, at, `${what} under ${name} at ${optimize}: three times the rounds in the same memory`)
  }
})
